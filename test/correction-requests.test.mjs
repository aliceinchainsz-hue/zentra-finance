import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { stockFixture,stockHttpFixture,expectDomain,COMPANY } from './stock-helpers.mjs';
import { preparePeriodReview } from './reconciliation-helpers.mjs';
import { updateUser } from './access-helpers.mjs';
import { validateOutcome } from '../public/api-client.mjs';
const stable=v=>Array.isArray(v)?v.map(stable):v&&typeof v==='object'?Object.fromEntries(Object.entries(v).filter(([k])=>k!=='generatedAt').map(([k,x])=>[k,stable(x)])):v;
const financial=service=>Object.fromEntries(['periods','period_close_reviews','documents','document_lines','payments','journals','journal_lines'].map(table=>[table,service._all(`SELECT * FROM ${table} ORDER BY rowid`)]));
const counts=s=>Object.fromEntries(['audit','outbox','idempotency'].map(table=>[table,Number(s.db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get().n)]));
function closeSource(service,actor,c,partyId,bankId) {
  const cmd=(action,input,key=randomUUID())=>service.command(service.getUser(actor.id),c,action,input,key);
  const invoice=cmd('document.post',{kind:'sale',number:'CORRECTION-ORIGINAL',partyId,date:'2026-12-20',dueDate:'2027-01-15',lines:[{description:'Synthetic December source',quantity:'1',unitPrice:'120',taxRate:'0'}]});
  cmd('payment.post',{documentId:invoice.id,cashAccountId:bankId,number:'CORRECTION-PART',date:'2026-12-22',amount:'40'});
  assert.equal(service.read(actor,c,'document',{id:invoice.id}).outstanding,'80.00');
  const period=service.read(actor,c,'periods')[0],closeInput=preparePeriodReview(service,actor,c,period),closeKey=randomUUID(),closed=cmd('period.review-close',closeInput,closeKey);
  return {cmd,invoice,period,closed,closeInput,closeKey,bankId};
}
async function fixture(t) {
  t.mock.timers.enable({apis:['Date'],now:Date.parse('2026-10-07T12:00:00.000Z')});
  const f=await stockFixture(t),c=f.service.createCompany(f.admin,{name:'Synthetic correction review'},randomUUID()).id,actor=f.service.getUser(f.admin.id);
  const party=f.service.command(actor,c,'party.create',{code:'CORRECTION-C',name:'Synthetic customer',kind:'customer'},randomUUID()),bank=f.service.command(actor,c,'cash-account.create',{name:'Synthetic bank',kind:'bank'},randomUUID());
  const source=closeSource(f.service,actor,c,party.id,bank.id),read=(resource,params={})=>f.service.read(f.service.getUser(actor.id),c,resource,params);
  const preview=read('correction-preview',{journalId:source.invoice.journalId});
  const input={journalId:preview.sourceJournalId,periodId:preview.periodId,reason:'Synthetic closed-year review',expectedSourceDigest:preview.sourceDigest,expectedClosureHash:preview.closureAuditHash};
  return {...f,...source,c,actor,read,preview,input};
}
test('immutable correction request preserves every financial row, original closure replay and December balances after January receipt',async t=>{
  const f=await fixture(t),key=randomUUID(),before=financial(f.service),meta=counts(f.service),historical=stable(f.read('period-activity',{periodId:f.period.id})),readiness=stable(f.read('period-readiness',{id:f.period.id}));
  const result=f.cmd('correction-request.create',{...f.input,reason:'  '+f.input.reason+'  '},key);
  assert.equal(result.status,'accountant-review-required');assert.equal(result.financialEffect,'none');assert.equal(result.legalApplicability,'unassessed');
  assert.deepEqual(financial(f.service),before);for(const k of Object.keys(meta))assert.equal(counts(f.service)[k],meta[k]+1);
  assert.deepEqual(f.cmd('correction-request.create',f.input,key),result);assert.equal(f.read('correction-requests').length,1);
  assert.deepEqual(f.read('correction-request',{id:result.id}),result);assert.equal(result.closureReviewId,f.closed.review.id);
  assert.deepEqual(f.cmd('period.review-close',f.closeInput,f.closeKey),f.closed);
  f.cmd('period.create',{start:'2027-01-01',end:'2027-12-31',reason:'Synthetic next operation'});
  f.cmd('payment.post',{documentId:f.invoice.id,cashAccountId:f.bankId,number:'CORRECTION-JAN',date:'2027-01-05',amount:'80'});
  assert.equal(f.read('document',{id:f.invoice.id,asOf:'2026-12-31'}).outstanding,'80.00');assert.equal(f.read('document',{id:f.invoice.id}).outstanding,'0.00');
  assert.deepEqual(stable(f.read('period-activity',{periodId:f.period.id})),historical);assert.deepEqual(stable(f.read('period-readiness',{id:f.period.id})),readiness);
  assert.deepEqual(f.read('correction-request',{id:result.id}),result);assert.deepEqual(f.cmd('correction-request.create',f.input,key),result);assert.equal(f.service.verifyAll().ok,true);
  assert.equal(validateOutcome(`/api/companies/${f.c}/correction-requests`,result,{method:'POST',body:f.input,key,expectedActor:f.actor}),result);
});
test('strict source/closure identity and body validation refuse without financial or metadata writes',async t=>{
  const f=await fixture(t);
  for(const [body,code,status] of [[{...f.input,expectedClosureHash:'0'.repeat(64)},'CORRECTION_SOURCE_STALE',409],[{...f.input,expectedSourceDigest:'0'.repeat(64)},'CORRECTION_SOURCE_STALE',409],[{...f.input,periodId:'other-period'},'CORRECTION_SOURCE_STALE',409],[{...f.input,reason:' '},'VALIDATION',400],[{...f.input,amount:'1'},'VALIDATION',400],[{...f.input,journalId:'missing'},'NOT_FOUND',404]]) {
    const before=financial(f.service),meta=counts(f.service);assert.throws(()=>f.cmd('correction-request.create',body),expectDomain(code,status));assert.deepEqual(financial(f.service),before);assert.deepEqual(counts(f.service),meta);
  }
  assert.throws(()=>f.read('correction-preview',{journalId:f.invoice.journalId,asOf:'2026-12-19'}),expectDomain('OUTSIDE_DATE_SCOPE',404));
  const key=randomUUID();f.cmd('correction-request.create',f.input,key);assert.throws(()=>f.cmd('correction-request.create',{...f.input,reason:'Different review'},key),expectDomain('IDEMPOTENCY_CONFLICT',409));
});
test('audit ordinal preserves causality when the local clock moves behind the original closure time',async t=>{
  const f=await fixture(t);t.mock.timers.setTime(Date.parse('2026-10-07T11:59:00.000Z'));
  const key=randomUUID(),result=f.cmd('correction-request.create',f.input,key);
  assert.ok(result.createdAt<result.closedAt);assert.ok(BigInt(result.auditId)>BigInt(result.closureAuditId));
  assert.equal(validateOutcome(`/api/companies/${f.c}/correction-requests`,result,{method:'POST',body:f.input,key,expectedActor:f.actor}),result);
  assert.deepEqual(f.cmd('correction-request.create',f.input,key),result);assert.equal(f.service.verifyAll().ok,true);
});
test('actual HTTP gates roles, CSRF, strict URL, session revocation and company change before a retry',async t=>{
  t.mock.timers.enable({apis:['Date'],now:Date.parse('2026-10-07T12:00:00.000Z')});
  const f=await stockHttpFixture(t),admin=await f.login(),accountant=await f.login('accountant@demo.local'),viewer=await f.login('viewer@demo.local'),outsider=await f.login('outsider@demo.local');
  const actor=f.service.getUser('admin-user'),source=closeSource(f.service,actor,COMPANY,'demo-customer','demo-bank');
  const path=`/api/companies/${COMPANY}/correction-requests`,preview=f.service.read(actor,COMPANY,'correction-preview',{journalId:source.invoice.journalId});
  const body={journalId:preview.sourceJournalId,periodId:preview.periodId,reason:'Synthetic accountant review',expectedSourceDigest:preview.sourceDigest,expectedClosureHash:preview.closureAuditHash},key=randomUUID();
  const before=counts(f.service);
  for(const session of [viewer,outsider])assert.equal((await f.request(path,{method:'POST',session,body})).status,403);
  assert.equal((await f.request(path,{method:'POST',session:admin,body,csrf:'wrong'})).status,403);
  assert.equal((await f.request(path+'?asOf=2026-12-31',{method:'POST',session:admin,body})).status,400);assert.deepEqual(counts(f.service),before);
  const result=await f.request(path,{method:'POST',session:accountant,body,key});assert.equal(result.status,201);
  assert.deepEqual((await f.request(path,{method:'POST',session:accountant,body,key})).data,result.data);
  const financialBeforeReads=financial(f.service),metadataBeforeReads=counts(f.service);
  for(const [asOf,expected] of [['2026-12-19',[]],['2026-12-20',[result.data]],['2026-12-31',[result.data]]]) {
    const response=await f.request(path+'?asOf='+asOf,{session:viewer});
    assert.equal(response.status,200);assert.deepEqual(response.data,expected);
    assert.deepEqual(validateOutcome(path+'?asOf='+asOf,response.data),expected);
  }
  assert.equal((await f.request(path+'?asOf=2026-02-30',{session:viewer})).status,400);
  assert.equal((await f.request(path+'?asOf=2026-12-20&asOf=2026-12-31',{session:viewer})).status,400);
  assert.equal((await f.request(path+'?createdAt=2026-12-20',{session:viewer})).status,400);
  assert.deepEqual(financial(f.service),financialBeforeReads);assert.deepEqual(counts(f.service),metadataBeforeReads);
  assert.equal((await f.request(path+'/'+result.data.id,{session:viewer})).status,200);
  assert.equal((await f.request(path,{session:outsider})).status,403);
  const other=f.service.createCompany(actor,{name:'Synthetic other company'},randomUUID()).id;
  assert.equal((await f.request(`/api/companies/${other}/correction-requests/${result.data.id}`,{session:admin})).status,404);
  assert.equal((await f.request(`/api/companies/${other}/correction-requests`,{method:'POST',session:admin,body,key})).status,404);
  assert.equal((await f.request(`/api/companies/${COMPANY}/correction-preview?journalId=${source.invoice.journalId}&journalId=other`,{session:admin})).status,400);
  const user=f.service.accessRead(f.service.getUser(actor.id)).users.find(u=>u.id==='accountant-user');
  f.service.accessCommand(f.service.getUser(actor.id),'user.update',updateUser(user,{role:'viewer'}),randomUUID());
  assert.equal((await f.request(path,{method:'POST',session:accountant,body,key})).status,401);
  const current=await f.login('accountant@demo.local');assert.equal((await f.request(path,{method:'POST',session:current,body,key})).status,403);
  assert.equal(f.service.read(f.service.getUser(actor.id),COMPANY,'correction-requests').length,1);assert.equal(f.service.verifyAll().ok,true);
});
test('typed orphan audit, outbox and unknown-company receipt cannot escape global source checking',async t=>{
  const f=await fixture(t),u=f.service.getUser(f.actor.id);
  f.service._audit(u,null,'correction-request.create','correction-request','correction-request-'+randomUUID(),{});
  f.service.db.prepare('INSERT INTO outbox(id,tenant_id,company_id,event_type,entity_id,payload,created_at) VALUES(?,?,?,?,?,?,?)').run(randomUUID(),u.tenantId,f.c,'correction-request.created','missing','{}',new Date().toISOString());
  f.service.db.prepare('INSERT INTO idempotency VALUES(?,?,?,?,?,?,?,?)').run(u.tenantId,'unknown-synthetic-company',u.id,'correction-request.create',randomUUID(),'0'.repeat(64),'null',new Date().toISOString());
  const result=f.service.verifyAll();assert.equal(result.ok,false);for(const type of ['audit','outbox','receipt'])assert.ok(result.errors.some(e=>e.includes('correction request '+type+' namespace')));
});
test('shape-valid unrelated or financially effective responses stay ambiguous and retain retry identity',async t=>{
  const f=await fixture(t),result=f.cmd('correction-request.create',f.input),path=`/api/companies/${f.c}/correction-requests`;
  for(const mutate of [r=>r.reason='Other request',r=>r.periodId='other-period',r=>r.sourceJournalId='other-journal',r=>r.closureAuditHash='0'.repeat(64),r=>r.sourceDigest='0'.repeat(64),r=>r.financialEffect='posted',r=>r.status='approved',r=>r.legalApplicability='approved',r=>r.createdBy='other-user',r=>r.auditId=r.closureAuditId]) {
    const changed=structuredClone(result);mutate(changed);assert.throws(()=>validateOutcome(path,changed,{method:'POST',body:f.input,key:'synthetic-key',expectedActor:f.actor}),e=>e.code==='AMBIGUOUS_RESPONSE'&&e.ambiguous);
  }
});
test('correction request list applies the source financial date cutoff, not request wall-clock time',async t=>{
  const f=await fixture(t),before=financial(f.service);
  t.mock.timers.setTime(Date.parse('2027-01-05T12:00:00.000Z'));
  const request=f.cmd('correction-request.create',f.input),meta=counts(f.service);
  assert.equal(request.sourceDate,'2026-12-20');assert.ok(request.createdAt.startsWith('2027-01-05'));
  assert.deepEqual(f.read('correction-requests',{asOf:'2026-12-19'}),[]);
  assert.deepEqual(f.read('correction-requests',{asOf:'2026-12-20'}),[request]);
  assert.deepEqual(f.read('correction-requests',{asOf:'2026-12-31'}),[request]);
  assert.deepEqual(f.read('correction-requests'),[request]);
  assert.equal(validateOutcome(`/api/companies/${f.c}/correction-requests?asOf=2026-12-20`,f.read('correction-requests',{asOf:'2026-12-20'}))[0].id,request.id);
  assert.throws(()=>f.read('correction-request',{id:request.id,asOf:'2026-12-19'}),expectDomain('OUTSIDE_DATE_SCOPE',404));
  assert.deepEqual(financial(f.service),before);assert.deepEqual(counts(f.service),meta);
});
test('date filtering cannot conceal a corrupt correction receipt outside the requested financial scope',async t=>{
  const f=await fixture(t),request=f.cmd('correction-request.create',f.input),before=financial(f.service);
  f.service.db.prepare('INSERT INTO outbox(id,tenant_id,company_id,event_type,entity_id,payload,created_at) SELECT ?,tenant_id,company_id,event_type,entity_id,payload,created_at FROM outbox WHERE entity_id=?').run(randomUUID(),request.id);
  const meta=counts(f.service);
  assert.throws(()=>f.read('correction-requests',{asOf:'2026-12-19'}),expectDomain('INTEGRITY_FAILED',409));
  assert.deepEqual(financial(f.service),before);assert.deepEqual(counts(f.service),meta);
});
