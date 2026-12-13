import test from 'node:test';
import {EXPECTED_SCHEMA_VERSION} from './support/schema-version.mjs';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { stockFixture,stockHttpFixture,expectDomain,COMPANY } from './stock-helpers.mjs';
import { preparePeriodReview } from './reconciliation-helpers.mjs';
import { validateOutcome } from '../public/api-client.mjs';
import { suggestOperationalPeriod } from '../public/period-ui.mjs';
import { FinanceService } from './support/fixture-service.mjs';
import { FinanceService as LegacyService } from './artifacts/reconciliation-baseline-v061-20261003/src/core/service.mjs';
import { proofReference,encodeProof } from '../src/core/proof-storage.mjs';
import { join } from 'node:path';
const stable=value=>Array.isArray(value)?value.map(stable):value && typeof value==='object'?Object.fromEntries(Object.entries(value).filter(([key])=>key!=='generatedAt').map(([key,item])=>[key,stable(item)])):value;
const periodInput=(start='2027-01-01',end='2027-12-31')=>({start,end,reason:'Synthetic operational continuity'});
const count=service=>Object.fromEntries(['periods','documents','payments','journals','journal_lines','audit','outbox','idempotency'].map(table=>[table,service.db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get().n]));
async function freshCompany(t) {
  t.mock.timers.enable({apis:['Date'],now:Date.parse('2026-10-07T12:00:00.000Z')});
  const f=await stockFixture(t),c=f.service.createCompany(f.admin,{name:'Synthetic operational periods'},randomUUID()).id;
  const user=()=>f.service.getUser(f.admin.id),command=(action,input,key=randomUUID())=>f.service.command(user(),c,action,input,key);
  return {...f,c,user,command,read:(resource,params={})=>f.service.read(user(),c,resource,params)};
}
test('calendar defaults, short transition period and configured July–June operation are explicit',()=>{
  assert.deepEqual(suggestOperationalPeriod([{end:'2026-12-31'}]),{start:'2027-01-01',end:'2027-12-31'});
  assert.deepEqual(suggestOperationalPeriod([{end:'2027-06-30'}]),{start:'2027-07-01',end:'2027-12-31'});
  assert.equal(suggestOperationalPeriod([{end:'9999-12-31'}]),null);
});
test('an admin defines future periods once, preserves initial range and can replay the normalized receipt',async t=>{
  const f=await freshCompany(t),original=f.read('periods'),before=count(f.service),key=randomUUID();
  const input={...periodInput('2027-01-01','2027-06-30'),reason:'  Synthetic operational continuity  '};
  const created=f.command('period.create',input,key),after=count(f.service);
  assert.equal(created.reason,'Synthetic operational continuity');assert.equal(created.scope,'operational');
  assert.deepEqual(f.command('period.create',input,key),created);assert.deepEqual(count(f.service),after);
  assert.deepEqual(f.read('periods').filter(period=>period.id===original[0].id),original);
  assert.equal(after.periods,before.periods+1);assert.equal(after.journals,before.journals);assert.equal(after.documents,before.documents);
  for(const name of ['audit','outbox','idempotency'])assert.equal(after[name],before[name]+1);
  const special=f.command('period.create',periodInput('2027-07-01','2028-06-30'));assert.equal(special.end,'2028-06-30');
  assert.throws(()=>f.command('period.create',periodInput('2029-01-01','2029-12-31'),key),expectDomain('IDEMPOTENCY_CONFLICT',409));
  assert.equal(validateOutcome(`/api/companies/${f.c}/periods`,created,{method:'POST',body:input,key}),created);
  assert.equal(f.service.verifyAll().ok,true);assert.equal(f.service.db.prepare('PRAGMA user_version').get().user_version,EXPECTED_SCHEMA_VERSION);
});
test('invalid dates, extra fields and a range before the last defined end create no records',async t=>{
  const f=await freshCompany(t);
  for(const [input,code,status] of [
    [periodInput('2027-12-31','2027-01-01'),'DATE_ORDER',400],
    [periodInput('2027-02-30','2027-12-31'),'VALIDATION',400],
    [periodInput('2026-12-31','2027-12-31'),'PERIOD_ORDER',409],
    [periodInput('2026-01-01','2026-02-01'),'PERIOD_ORDER',409],
    [{...periodInput(),reason:' '},'VALIDATION',400],
    [{...periodInput(),id:'supplied-id'},'VALIDATION',400],
  ]) {const before=count(f.service);assert.throws(()=>f.command('period.create',input),expectDomain(code,status));assert.deepEqual(count(f.service),before);}
});
test('December invoice and January receipt retain one source and historical closed-period balances',async t=>{
  const f=await freshCompany(t),party=f.command('party.create',{code:'YEAR-C',name:'Synthetic customer',kind:'customer'}),bank=f.command('cash-account.create',{name:'Synthetic bank',kind:'bank'});
  const invoice=f.command('document.post',{kind:'sale',number:'DEC-ORIGINAL',partyId:party.id,date:'2026-12-20',dueDate:'2027-01-15',lines:[{description:'Synthetic December sale',quantity:'1',unitPrice:'120',taxRate:'0'}]});
  f.command('payment.post',{documentId:invoice.id,cashAccountId:bank.id,number:'DEC-PART',date:'2026-12-22',amount:'40'});
  const old=f.read('periods')[0],closeKey=randomUUID(),closeInput=preparePeriodReview(f.service,f.user(),f.c,old),review=f.command('period.review-close',closeInput,closeKey);
  const historical=stable(f.read('period-activity',{periodId:old.id})),oldReadiness=stable(f.read('period-readiness',{id:old.id}));
  const before=count(f.service),next=f.command('period.create',periodInput()),after=count(f.service);
  assert.equal(after.journals,before.journals);assert.equal(after.documents,before.documents);
  const payment=f.command('payment.post',{documentId:invoice.id,cashAccountId:bank.id,number:'JAN-REMAINDER',date:'2027-01-05',amount:'80'});
  assert.equal(payment.documentId,invoice.id);assert.equal(payment.date,'2027-01-05');
  assert.equal(f.read('document',{id:invoice.id}).outstanding,'0.00');
  const december=f.read('document',{id:invoice.id,asOf:'2026-12-31'});assert.equal(december.outstanding,'80.00');assert.equal(december.payments.length,1);
  assert.equal(f.read('documents').length,1);assert.equal(f.read('journals').length,3);
  assert.deepEqual(stable(f.read('period-activity',{periodId:old.id})),historical);
  assert.deepEqual(stable(f.read('period-readiness',{id:old.id})),oldReadiness);
  assert.deepEqual(stable(f.command('period.review-close',closeInput,closeKey)),stable(review));
  const report=f.read('period-activity',{periodId:next.id}),row=code=>report.rows.find(row=>row.accountCode===code);
  assert.deepEqual([row('120').openingBalance,row('120').movementDebit,row('120').movementCredit,row('120').closingBalance],['80.00','0.00','80.00','0.00']);
  assert.deepEqual([row('600').openingBalance,row('600').movementDebit,row('600').movementCredit,row('600').closingBalance],['-120.00','0.00','0.00','-120.00']);
  assert.deepEqual([row('102').openingBalance,row('102').movementDebit,row('102').closingBalance],['40.00','80.00','120.00']);
  assert.equal(report.difference,'0.00');assert.equal(row('120').sources[0].sourceId,payment.id);
  assert.equal(f.read('period-activity',{periodId:next.id,asOf:'2027-01-04'}).rows.find(row=>row.accountCode==='120').closingBalance,'80.00');
  assert.equal(validateOutcome(`/api/companies/${f.c}/period-activity?periodId=${next.id}`,report),report);
  const tampered=structuredClone(report);tampered.rows.find(row=>row.accountCode==='120').closingBalance='1.00';assert.throws(()=>validateOutcome(`/api/companies/${f.c}/period-activity?periodId=${next.id}`,tampered),e=>e.code==='INVALID_RESPONSE');
  const final=count(f.service);assert.throws(()=>f.command('document.post',{kind:'sale',number:'CLOSED-ERROR',partyId:party.id,date:'2026-12-31',dueDate:'2027-01-15',lines:[{description:'Synthetic forbidden closed-year write',quantity:'1',unitPrice:'1',taxRate:'0'}]}),expectDomain('PERIOD_CLOSED',409));assert.deepEqual(count(f.service),final);
  assert.equal(review.status,'closed');assert.equal(f.service.verifyAll().ok,true);
});
test('extra creation evidence fails integrity checking in a disposable synthetic fixture',async t=>{
  const f=await freshCompany(t),period=f.command('period.create',periodInput()),user=f.user();
  f.service.db.prepare('INSERT INTO outbox(id,tenant_id,company_id,event_type,entity_id,payload,created_at) VALUES(?,?,?,?,?,?,?)').run(randomUUID(),user.tenantId,f.c,'wrong-period-event',period.id,'{}',new Date().toISOString());
  assert.ok(f.service.verifyAll().errors.some(error=>error.includes('Operational period creation source mismatch')));
});
test('an unclaimed new UUID period fails integrity and cannot admit financial writes',async t=>{
  const f=await freshCompany(t),periodId='period-'+randomUUID();
  f.service.db.prepare('INSERT INTO periods(id,company_id,start_date,end_date) VALUES(?,?,?,?)').run(periodId,f.c,'2027-01-01','2027-12-31');
  assert.equal(f.service._verifyCompany(f.c).ok,false);assert.equal(f.service.verifyAll().ok,false);
  assert.throws(()=>f.service._openPeriod(f.c,'2027-01-05'),expectDomain('INTEGRITY_FAILED',409));
});
test('an orphan new period outbox cannot disappear from source verification',async t=>{
  const f=await freshCompany(t),u=f.user();
  f.service.db.prepare('INSERT INTO outbox(id,tenant_id,company_id,event_type,entity_id,payload,created_at) VALUES(?,?,?,?,?,?,?)').run(randomUUID(),u.tenantId,f.c,'period.created','period-'+randomUUID(),'{}',new Date().toISOString());
  assert.ok(f.service.verifyAll().errors.some(error=>error.includes('Orphan operational period creation outbox')));
});
test('orphan period receipts fail in both a known and an unknown company namespace',async t=>{
  const f=await freshCompany(t),u=f.user(),key=randomUUID();
  const insert=f.service.db.prepare('INSERT INTO idempotency(tenant_id,company_id,user_id,action,key,payload_hash,response,created_at) VALUES(?,?,?,?,?,?,?,?)');
  insert.run(u.tenantId,f.c,u.id,'period.create',key,'0'.repeat(64),JSON.stringify({id:'period-'+randomUUID()}),new Date().toISOString());
  assert.ok(f.service._verifyCompany(f.c).errors.some(error=>error.includes('Orphan operational period creation receipt')));
  assert.equal(f.service._verifyOperationalPeriodNamespaces().length,1);
  insert.run(u.tenantId,'unknown-synthetic-company',u.id,'period.create',randomUUID(),'0'.repeat(64),'null',new Date().toISOString());
  assert.equal(f.service.verifyAll().errors.filter(error=>error.includes('Unowned operational period creation receipt namespace')).length,2);
});
test('a hash-valid typed period audit with no company cannot evade global source checking',async t=>{
  const f=await freshCompany(t);
  for(const companyId of ['unknown-synthetic-company',null]) {
    f.service._audit(f.user(),companyId,'period.create','period','period-'+randomUUID(),{});
    assert.equal(f.service._verifyAudit().ok,true);
  }
  assert.equal(f.service.verifyAll().errors.filter(error=>error.includes('Unowned operational period creation audit namespace')).length,2);
});
test('a valid compressed foundation retains its company owner and exact original legacy bytes',async t=>{
  const f=await freshCompany(t),path=join(f.directory,'large-legacy-foundation.sqlite');let legacy,current;
  try {
    legacy=new LegacyService(path);legacy.seedDemo();const admin=legacy.getUser('admin-user');
    for(let i=0;i<240;i++)legacy.command(admin,COMPANY,'party.create',{code:'LEGACY-'+i,name:'Synthetic legacy party '+i,kind:'customer'},randomUUID());
    legacy.close();legacy=null;current=new FinanceService(path);
    // Migration preserves the original inline carrier. Exercise the supported
    // physical encoding solely in this owned fixture and restore its SQL guard.
    const original=current._get('SELECT * FROM reconciliation_baselines WHERE company_id=?',COMPANY).snapshot;
    const guard=current.db.prepare("SELECT sql FROM sqlite_schema WHERE name='reconciliation_baseline_no_update'").get().sql;
    current.db.exec('BEGIN');
    try {
      const reference=encodeProof(current.db,original,{tenantId:current.getUser('admin-user').tenantId,companyId:COMPANY});assert.ok(proofReference(reference));
      current.db.exec('DROP TRIGGER reconciliation_baseline_no_update');
      current.db.prepare('UPDATE reconciliation_baselines SET snapshot=? WHERE company_id=?').run(reference,COMPANY);
      current.db.exec(guard);current.db.exec('COMMIT');
    } catch(error) {current.db.exec('ROLLBACK');throw error;}
    assert.ok(proofReference(current.db.prepare('SELECT snapshot FROM reconciliation_baselines WHERE company_id=?').get(COMPANY).snapshot));
    assert.equal(current._get('SELECT company_id,snapshot FROM reconciliation_baselines WHERE company_id=?',COMPANY).snapshot,original);
    assert.deepEqual(current._verifyOperationalPeriods(COMPANY),[]);assert.equal(current.verifyAll().ok,true);
  } finally {current?.close();legacy?.close();}
});
test('HTTP roles, CSRF, parameters and company isolation protect explicit period creation and reads',async t=>{
  t.mock.timers.enable({apis:['Date'],now:Date.parse('2026-10-07T12:00:00.000Z')});
  const f=await stockHttpFixture(t),admin=await f.login(),accountant=await f.login('accountant@demo.local'),viewer=await f.login('viewer@demo.local'),outsider=await f.login('outsider@demo.local');
  const path=`/api/companies/${COMPANY}/periods`,body=periodInput(),before=count(f.service);
  for(const session of [accountant,viewer])assert.equal((await f.request(path,{method:'POST',session,body})).status,403);
  assert.equal((await f.request(path,{method:'POST',session:admin,csrf:'wrong',body})).status,403);
  assert.deepEqual(count(f.service),before);
  const result=await f.request(path,{method:'POST',session:admin,body});assert.equal(result.status,201);
  const reportPath=`/api/companies/${COMPANY}/period-activity?periodId=${result.data.id}`;
  const report=await f.request(reportPath,{session:viewer});assert.equal(report.status,200);assert.equal(validateOutcome(reportPath,report.data),report.data);
  assert.equal((await f.request(reportPath,{session:outsider})).status,403);
  assert.equal((await f.request(reportPath+'&periodId=other',{session:admin})).status,400);
  assert.equal((await f.request(path+'?asOf=2027-01-01',{method:'POST',session:admin,body})).status,400);
  assert.equal((await f.request(reportPath+'&asOf=2026-12-31',{session:admin})).status,404);
  assert.equal((await f.request(`/api/companies/${COMPANY}/period-activity?periodId=missing`,{session:admin})).status,404);
  assert.equal(f.service.verifyAll().ok,true);
});
