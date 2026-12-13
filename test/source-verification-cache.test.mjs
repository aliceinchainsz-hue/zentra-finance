import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { FinanceService } from './support/fixture-service.mjs';
import { allTablesFingerprint } from '../scripts/scale-acceptance.mjs';
import { proofReference } from '../src/core/proof-storage.mjs';
import { containsSourceSnapshotReference } from '../src/core/source-snapshot-contract.mjs';

const COMPANY='demo-company';
const canonical=value=>value===null||typeof value!=='object'?JSON.stringify(value):Array.isArray(value)?'['+value.map(canonical).join(',')+']':'{'+Object.keys(value).sort().map(key=>JSON.stringify(key)+':'+canonical(value[key])).join(',')+'}';
const sha=value=>createHash('sha256').update(value).digest('hex');
function fixture(count=32) {
  const service=new FinanceService(':memory:');service.seedDemo();const admin=service.getUser('admin-user'),year=service.read(admin,COMPANY,'periods')[0].start.slice(0,4),saleDate=`${year}-10-01`,paymentDate=`${year}-10-02`,sales=[];
  for(let index=0;index<count;index++) {
    const input={number:`CACHE-SALE-${index}`,kind:'sale',partyId:'demo-customer',date:saleDate,dueDate:paymentDate,lines:[{description:'Synthetic independent cache verification source',quantity:'1',unitPrice:'10.00',taxRate:'0'}]};
    const sale=service.command(admin,COMPANY,'document.post',input,`cache-sale-${index}`);sales.push(sale);
    if(index<count/2)service.command(admin,COMPANY,'payment.post',{number:`CACHE-RECEIPT-${index}`,kind:'receipt',documentId:sale.id,cashAccountId:'demo-bank',date:paymentDate,amount:'4.00'},`cache-receipt-${index}`);
  }
  return {service,admin,sales,count,paymentDate};
}
function actualQueryCounts(service,fn) {
  const original=service.db.prepare,counts={auditExecutions:0,pointSourceAuditExecutions:0,journalLineExecutions:0,pointJournalLineExecutions:0,allExecutions:0};
  service.db.prepare=function(sql) {
    const statement=original.call(this,sql);
    return new Proxy(statement,{get(target,name){const value=Reflect.get(target,name,target);if(typeof value!=='function')return value;return function(...args){if(['get','all','iterate'].includes(name)){counts.allExecutions++;if(/\bFROM\s+(?:main\.)?"?audit\b/iu.test(sql)){counts.auditExecutions++;if(/\baction\s*=\s*\?/iu.test(sql)&&/\bentity_id\s*=\s*\?/iu.test(sql))counts.pointSourceAuditExecutions++;}if(/\bFROM\s+(?:main\.)?"?journal_lines\b/iu.test(sql)){counts.journalLineExecutions++;if(/\bjournal_id\s*=\s*\?/iu.test(sql))counts.pointJournalLineExecutions++;}}return value.apply(target,args);};}});
  };
  try {return {result:fn(),counts};}finally {service.db.prepare=original;}
}
function guardedMutation(db,fn,name='audit_no_update') {
  const guard=db.prepare('SELECT sql FROM sqlite_schema WHERE name=?').get(name).sql;
  db.exec(`DROP TRIGGER "${name}"`);try{fn();}finally{db.exec(guard);}
}
function rehash(db) {
  let previous='0'.repeat(64);
  for(const row of db.prepare('SELECT * FROM audit ORDER BY id').all()) {
    const event={tenantId:row.tenant_id,companyId:row.company_id,actorId:row.actor_id,action:row.action,entityType:row.entity_type,entityId:row.entity_id,occurredAt:row.occurred_at,payload:row.payload,prevHash:previous},hash=sha(canonical(event));
    db.prepare('UPDATE audit SET prev_hash=?,hash=? WHERE id=?').run(previous,hash,row.id);previous=hash;
  }
}

test('company verification executes bounded audit scans as valid document/payment sources double, with exact source fingerprints unchanged',()=>{
  const runs=[];
  for(const count of [32,64]) {
    const f=fixture(count);
    try {
      const before=allTablesFingerprint(f.service);let commandChecks=0;
      const original=f.service._sourceCommandAudit;f.service._sourceCommandAudit=function(...args){commandChecks++;return original.apply(this,args);};
      const run=actualQueryCounts(f.service,()=>f.service._verifyCompany(COMPANY));runs.push(run.counts);
      assert.equal(run.result.ok,true);assert.equal(run.result.documentCount,count);assert.equal(run.result.journalCount,1+count+count/2);
      assert.equal(commandChecks,count+count/2);assert.equal(run.counts.pointSourceAuditExecutions,0);
      assert.ok(run.counts.auditExecutions>0&&run.counts.auditExecutions<=16);
      assert.equal(run.counts.pointJournalLineExecutions,0);assert.ok(run.counts.journalLineExecutions>0&&run.counts.journalLineExecutions<=16);
      assert.deepEqual(allTablesFingerprint(f.service),before);
      const overview=f.service.read(f.admin,COMPANY,'overview',{asOf:f.paymentDate});
      assert.equal(overview.receivables,count===32?'256.00':'512.00');assert.equal(overview.cashBalance,count===32?'20064.00':'20128.00');
    }finally{f.service.close();}
  }
  assert.equal(runs[0].auditExecutions,runs[1].auditExecutions,'Doubling sources must not add one audit query per source.');
  assert.equal(runs[0].journalLineExecutions,runs[1].journalLineExecutions,'Doubling journals must not add one company-line scan per journal.');
});

test('balanced direct SQL line taint after one verification is rejected by the next fresh full line-map pass',()=>{
  const f=fixture();
  try {
    assert.equal(f.service._verifyCompany(COMPANY).ok,true);
    guardedMutation(f.service.db,()=>f.service.db.prepare('UPDATE journal_lines SET debit=CASE WHEN debit>0 THEN debit+100 ELSE debit END,credit=CASE WHEN credit>0 THEN credit+100 ELSE credit END WHERE journal_id=?').run(f.sales[0].journalId),'posted_line_no_update');
    const totals=f.service.db.prepare('SELECT SUM(debit) AS debit,SUM(credit) AS credit FROM journal_lines WHERE journal_id=?').get(f.sales[0].journalId);
    assert.equal(totals.debit,1100);assert.equal(totals.credit,1100);assert.equal(f.service._verifyAudit().ok,true);
    const before=allTablesFingerprint(f.service),failed=f.service._verifyCompany(COMPANY);
    assert.equal(failed.ok,false);assert.ok(failed.errors.includes(`Document ledger mismatch ${f.sales[0].id}`));assert.deepEqual(allTablesFingerprint(f.service),before);
  }finally{f.service.close();}
});

test('the complete journal-ID view retains corrupt foreign-company lines while the company balance view keeps its original scope',()=>{
  const f=fixture();
  try {
    const other=f.service.createCompany(f.admin,{name:'Synthetic foreign line scope'},'cache-other-company');
    const original=f.service.db.prepare("SELECT * FROM journal_lines WHERE journal_id=? AND account_code='600'").get(f.sales[0].journalId);
    f.service.db.exec('PRAGMA foreign_keys=OFF');
    try {guardedMutation(f.service.db,()=>f.service.db.prepare('INSERT INTO journal_lines(id,journal_id,company_id,line_no,account_code,debit,credit,party_id,cash_account_id,description) VALUES(?,?,?,?,?,?,?,?,?,?)').run('cache-corrupt-foreign-line',original.journal_id,other.id,99,original.account_code,original.debit,original.credit,null,null,'Synthetic corrupt foreign-company line'),'posted_line_no_insert');}
    finally {f.service.db.exec('PRAGMA foreign_keys=ON');}
    assert.equal(f.service.db.prepare('SELECT COUNT(*) AS n FROM journal_lines WHERE company_id=? AND journal_id=?').get(COMPANY,original.journal_id).n,2);
    assert.equal(f.service.db.prepare('SELECT COUNT(*) AS n FROM journal_lines WHERE journal_id=?').get(original.journal_id).n,3);
    const before=allTablesFingerprint(f.service),failed=f.service._verifyCompany(COMPANY);
    assert.equal(failed.ok,false);assert.ok(failed.errors.includes(`Document ledger mismatch ${f.sales[0].id}`));assert.deepEqual(allTablesFingerprint(f.service),before);
  }finally{f.service.close();}
});

test('a coherently rehashed direct SQL source taint after successful verification is rejected on the next invocation',()=>{
  const f=fixture();
  try {
    assert.equal(f.service._verifyCompany(COMPANY).ok,true);
    guardedMutation(f.service.db,()=>{
      const row=f.service.db.prepare("SELECT id,payload FROM audit WHERE action='document.post' AND entity_id=?").get(f.sales[0].id),payload=JSON.parse(row.payload);payload.dueDate='2026-12-31';
      f.service.db.prepare('UPDATE audit SET payload=? WHERE id=?').run(canonical(payload),row.id);rehash(f.service.db);
    });
    assert.equal(f.service._verifyAudit().ok,true,'This test preserves a valid hash chain and exercises source evidence rather than hash rejection.');
    const before=allTablesFingerprint(f.service),failed=f.service._verifyCompany(COMPANY);
    assert.equal(failed.ok,false);assert.ok(failed.errors.some(error=>error.includes(`Document post command audit mismatch ${f.sales[0].id}`)));
    assert.deepEqual(allTablesFingerprint(f.service),before);
    assert.equal(f.service.read(f.admin,COMPANY,'integrity').ok,false);
  }finally{f.service.close();}
});

test('a second audit with the wrong entity type remains a duplicate origin instead of disappearing from the typed index',()=>{
  const f=fixture();
  try {
    assert.equal(f.service._verifyCompany(COMPANY).ok,true);
    const original=f.service.db.prepare("SELECT * FROM audit WHERE action='document.post' AND entity_id=?").get(f.sales[0].id),previous=f.service.db.prepare('SELECT hash FROM audit ORDER BY id DESC LIMIT 1').get().hash;
    const event={tenantId:original.tenant_id,companyId:original.company_id,actorId:original.actor_id,action:original.action,entityType:'synthetic-wrong-type',entityId:original.entity_id,occurredAt:'2026-10-04T00:00:00.000Z',payload:original.payload,prevHash:previous};
    f.service.db.prepare('INSERT INTO audit(tenant_id,company_id,actor_id,action,entity_type,entity_id,occurred_at,payload,prev_hash,hash) VALUES(?,?,?,?,?,?,?,?,?,?)').run(event.tenantId,event.companyId,event.actorId,event.action,event.entityType,event.entityId,event.occurredAt,event.payload,event.prevHash,sha(canonical(event)));
    assert.equal(f.service._verifyAudit().ok,true);
    const failed=f.service._verifyCompany(COMPANY);assert.equal(failed.ok,false);assert.ok(failed.errors.some(error=>error.includes(`Document post command audit mismatch ${f.sales[0].id}`)));
  }finally{f.service.close();}
});

test('one-pass source indexing preserves original decoded large evidence, audit chain and receipt replay without writing any cached state',()=>{
  const f=fixture(64);
  try {
    const preview=f.service.read(f.admin,COMPANY,'reconciliation-preview',{kind:'party',targetId:'demo-customer',asOf:f.paymentDate});assert.equal(preview.balance,'512.00');
    const input={kind:'party',targetId:'demo-customer',asOf:f.paymentDate,declaredBalance:'512.00',expectedSnapshot:preview.sourceDigest,reason:'Synthetic exact decoded verification proof'};
    const receipt=f.service.command(f.admin,COMPANY,'reconciliation.create',input,'cache-large-proof');
    const stored=f.service.db.prepare('SELECT payload FROM audit WHERE entity_id=?').get(receipt.id).payload;
    assert.ok(proofReference(stored)||containsSourceSnapshotReference(JSON.parse(stored)));
    assert.deepEqual(f.service.read(f.admin,COMPANY,'audit').find(row=>row.entityId===receipt.id).payload,receipt,'Actual stored proof still materializes the full original public DTO');
    const before=allTablesFingerprint(f.service),verified=f.service._verifyCompany(COMPANY);
    assert.equal(verified.ok,true);assert.equal(verified.auditHashVerified,true);assert.deepEqual(allTablesFingerprint(f.service),before);
    assert.deepEqual(f.service.command(f.admin,COMPANY,'reconciliation.create',input,'cache-large-proof'),receipt);assert.deepEqual(allTablesFingerprint(f.service),before);
  }finally{f.service.close();}
});
