import {mkdtempSync} from './support/fixture-paths.mjs';
import {EXPECTED_SCHEMA_VERSION} from './support/schema-version.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import {rmSync} from 'node:fs';
import { tmpdir } from 'node:os';
import { resolve, dirname, basename } from 'node:path';
import { FinanceService } from './support/fixture-service.mjs';
import { FinanceService as GoldenService } from './artifacts/closure-baseline-v0110-20261004/src/core/service.mjs';
import { schemaDefinition as goldenDefinition } from './artifacts/closure-baseline-v0110-20261004/src/core/schema.mjs';
import { schemaDefinition, verifySchema, migrate } from '../src/core/schema.mjs';
import { sourceCanonical, sourceSnapshotReference, orderSourceSnapshot, materializeSourceTemplate, containsSourceSnapshotReference, SOURCE_SNAPSHOT_MAX_BYTES } from '../src/core/source-snapshot-contract.mjs';
import { preparePeriodReview } from './reconciliation-helpers.mjs';
import { allTablesFingerprint } from '../scripts/scale-acceptance.mjs';

const C='demo-company',TENANT='demo-tenant',sha=text=>createHash('sha256').update(text).digest('hex');
const domain=(status=409)=>error=>error.status===status&&error.code===(status===413?'RECONCILIATION_SOURCE_TOO_LARGE':'INTEGRITY_FAILED');
function fixture(count=2,Service=FinanceService,path=':memory:') {
  const service=new Service(path);service.seedDemo();const admin=service.getUser('admin-user'),period=service.read(admin,C,'periods')[0],date=`${period.start.slice(0,4)}-10-01`,sales=[];
  for(let index=0;index<count;index++)sales.push(service.command(admin,C,'document.post',{number:`SOURCE-RECIPE-${index}`,kind:'sale',partyId:'demo-customer',date,dueDate:date,lines:[{description:'Synthetic exact UTF-8 source: Ödeme, quoted "row", tab\tand newline\r\n preserved',quantity:'1',unitPrice:'10.00',taxRate:'0'}]},`source-recipe-sale-${index}`));
  const preview=(kind='party',targetId='demo-customer',asOf=period.end)=>service.read(admin,C,'reconciliation-preview',{kind,targetId,asOf});
  const create=(kind='party',targetId='demo-customer',asOf=period.end,key=randomUUID())=>{const p=preview(kind,targetId,asOf),input={kind,targetId,asOf,declaredBalance:p.balance,expectedSnapshot:p.sourceDigest,reason:'Synthetic original external statement'};return {input,key,result:service.command(admin,C,'reconciliation.create',input,key)};};
  return {service,admin,period,date,sales,preview,create};
}
function guarded(db,name,fn) {const ddl=db.prepare('SELECT sql FROM sqlite_schema WHERE name=?').get(name).sql;db.exec(`DROP TRIGGER "${name}"`);try{return fn();}finally{db.exec(ddl);}}
function rawProof(service,action,id) {return service._get('SELECT * FROM audit WHERE action=? AND entity_id=?',action,id);}
function eventHash(row,payload) {return sha(sourceCanonical({tenantId:row.tenant_id,companyId:row.company_id,actorId:row.actor_id,action:row.action,entityType:row.entity_type,entityId:row.entity_id,occurredAt:row.occurred_at,payload:sourceCanonical(payload),prevHash:row.prev_hash}));}
function projection(db) {return Object.fromEntries(db.prepare("SELECT name FROM sqlite_schema WHERE type='table' AND name NOT IN ('document_invoice_refs','document_files') ORDER BY name").all().map(({name})=>{const s=db.prepare(`SELECT * FROM "${name}"${name==='schema_migrations'?' WHERE version<=7':''} ORDER BY ${name==='sqlite_sequence'?'name':'rowid'}`);s.setReadBigInts(true);return [name,s.all()];}));}
function temporary(t) {const directory=mkdtempSync(resolve(tmpdir(),'finance-source-contract-'));t.after(()=>{const target=resolve(directory);assert.equal(dirname(target),resolve(tmpdir()));assert.ok(basename(target).startsWith('finance-source-contract-'));rmSync(target,{recursive:true,force:true});});return directory;}
function sourceQueryExecutions(service,fn,{budget=false}={}) {
  const original=service.db.prepare,counts={fullAudit:0,companyJournals:0,creatorPoint:0,creatorBatch:0,periodPoint:0,...(budget?{registeredAuditBudget:0}:{})};
  service.db.prepare=function(sql){const statement=original.call(this,sql);return new Proxy(statement,{get(target,name){const member=Reflect.get(target,name,target);if(typeof member!=='function')return member;return function(...args){if(['get','all','iterate'].includes(name)){if(sql==='SELECT * FROM audit ORDER BY id')counts.fullAudit++;if(sql==='SELECT * FROM journals WHERE company_id=? ORDER BY id')counts.companyJournals++;if(/^SELECT created_by FROM (?:documents|payments|transfers|refunds|stock_movements) WHERE id=\? AND company_id=\?$/u.test(sql))counts.creatorPoint++;if(/^SELECT id,company_id,created_by FROM "(?:documents|payments|transfers|refunds)" WHERE company_id=\? ORDER BY id$/u.test(sql))counts.creatorBatch++;if(sql==='SELECT * FROM periods WHERE company_id=? AND ? BETWEEN start_date AND end_date')counts.periodPoint++;if(budget&&/^SELECT COUNT\(\*\) AS count,COALESCE\(SUM\(.*\),0\) AS bytes FROM "audit"$/u.test(sql))counts.registeredAuditBudget++;}return member.apply(target,args);};}});};
  try{return {result:fn(),counts};}finally{service.db.prepare=original;}
}

test('pinned source renderer preserves exact UTF-8, every duplicate row, canonical and receipt key orders',()=>{
  const row={id:'line-1',journalId:'journal-1',lineNo:1,date:'2026-10-01',accountCode:'120',partyId:'party-1',cashAccountId:null,debit:'0.01',credit:'0.00',balance:'0.01',sourceType:'document',sourceId:'document-1',reversalOf:null,journalNumber:'F-1',description:'Ödeme "quoted"\t\r\n😀',sourceAuditId:'7'},snapshot={companyId:C,kind:'party',targetId:'party-1',asOf:'2026-12-31',currency:'TRY',ruleVersion:'RECONCILIATION-LEDGER-PREFIX-v1',balance:'0.02',rows:[row,{...row,id:'line-2',lineNo:2,balance:'0.02'}]};
  const owner={tenantId:TENANT,companyId:C};
  for(const order of ['canonical-v1','ledger-v1']) {
    const ref=sourceSnapshotReference(snapshot,{...owner,anchorId:'7',anchorHash:'a'.repeat(64),order}),expected=orderSourceSnapshot(snapshot,order),template={outer:'literal',sourceSnapshot:ref,after:'literal'},result=materializeSourceTemplate(template,['sourceSnapshot'],owner,()=>snapshot);
    assert.equal(JSON.stringify(result.sourceSnapshot),JSON.stringify(expected));assert.deepEqual(Object.keys(result),['outer','sourceSnapshot','after']);
    assert.equal(ref.jsonSha256,sha(JSON.stringify(expected)));assert.equal(ref.canonicalSha256,sha(sourceCanonical(snapshot)));assert.equal(ref.jsonBytes,Buffer.byteLength(JSON.stringify(expected)));assert.equal(ref.rowCount,2);assert.equal(result.sourceSnapshot.rows[1].id,'line-2');
    assert.throws(()=>materializeSourceTemplate({...template,sourceSnapshot:{...ref,jsonSha256:'0'.repeat(64)}},['sourceSnapshot'],owner,()=>snapshot),domain());
    assert.throws(()=>materializeSourceTemplate(template,['sourceSnapshot'],{...owner,tenantId:'foreign'},()=>snapshot),domain());
  }
});

test('new create/confirm/void retain exact original audit hashes and replay captured source with receipt-prefix freshness after backdated neutral postings',()=>{
  const f=fixture();try {
    const created=f.create(),confirmInput={id:created.result.id,expectedSnapshot:created.result.sourceDigest,reason:'Synthetic confirm'},confirmed=f.service.command(f.admin,C,'reconciliation.confirm',confirmInput,'source-contract-confirm'),originals=new Map([[created.result.id,created.result],[confirmed.event.id,confirmed]]);
    const captured=f.service._get('SELECT * FROM reconciliations WHERE id=?',created.result.id),ref=JSON.parse(captured.source_snapshot),confirmation=JSON.parse(rawProof(f.service,'reconciliation.confirm',confirmed.event.id).payload).reconciliation.sourceSnapshot;
    assert.equal(ref.$financeSourceSnapshot,1);assert.equal(ref.order,'canonical-v1');assert.equal(confirmation.anchorId,captured.audit_anchor_id.toString());assert.notEqual(confirmation.anchorId,confirmed.event.auditAnchorId);assert.equal(ref.anchorHash,f.service._get('SELECT hash FROM audit WHERE id=?',captured.audit_anchor_id).hash);
    assert.equal(containsSourceSnapshotReference(JSON.parse(f.service._get('SELECT payload FROM audit WHERE action=? AND entity_id=?','reconciliation.create',created.result.id).payload)),true,'Generic proof hydration remains compact.');
    const before=f.preview(),payment=f.service.command(f.admin,C,'payment.post',{number:'SOURCE-NEUTRAL-IN',documentId:f.sales[0].id,cashAccountId:'demo-bank',date:f.date,amount:'1.00'},'source-neutral-in');
    f.service.command(f.admin,C,'payment.reverse',{id:payment.id,date:f.date,reason:'Synthetic exact neutral inverse'},'source-neutral-inverse');
    const after=f.preview();assert.equal(after.balance,before.balance);assert.notEqual(after.sourceDigest,before.sourceDigest);assert.equal(f.service.read(f.admin,C,'reconciliation',{id:created.result.id}).freshness.isCurrent,false);
    assert.equal(JSON.stringify(f.service.command(f.admin,C,'reconciliation.create',created.input,created.key)),JSON.stringify(created.result));
    assert.equal(JSON.stringify(f.service.command(f.admin,C,'reconciliation.confirm',confirmInput,'source-contract-confirm')),JSON.stringify(confirmed));
    const voidInput={id:created.result.id,reason:'Synthetic stale withdrawal'},voided=f.service.command(f.admin,C,'reconciliation.void',voidInput,'source-contract-void');originals.set(voided.event.id,voided);
    assert.equal(voided.reconciliation.freshness.isCurrent,false);assert.equal(JSON.stringify(voided.reconciliation.sourceSnapshot),JSON.stringify(created.result.sourceSnapshot));
    assert.equal(JSON.stringify(f.service.command(f.admin,C,'reconciliation.void',voidInput,'source-contract-void')),JSON.stringify(voided));
    for(const [id,original] of originals){const row=f.service._get('SELECT * FROM audit WHERE entity_id=?',id);assert.equal(row.hash,eventHash(row,original));assert.notEqual(row.hash,eventHash(row,JSON.parse(row.payload)));}
    assert.equal(f.service._verifyAudit().ok,true);assert.equal(f.service.verifyAll().ok,true);
    const publicAudit=f.service.read(f.admin,C,'audit');for(const [id,original] of originals)assert.equal(sourceCanonical(publicAudit.find(a=>a.entityId===id).payload),sourceCanonical(original));
    assert.equal(JSON.parse(rawProof(f.service,'document.post',f.sales[0].id).payload).$financeSourceSnapshot,undefined);
    const revoked={...f.admin,authVersion:'999'};assert.throws(()=>f.service.command(revoked,C,'reconciliation.create',created.input,created.key),error=>error.status===401);
  }finally{f.service.close();}
});

test('review-close reconstructs the exact pre-close open readiness and natural receipt order after current period closes',()=>{
  const f=fixture();try {
    const input=preparePeriodReview(f.service,f.admin,C,f.period),result=f.service.command(f.admin,C,'period.review-close',input,'source-contract-close'),review=f.service._get('SELECT * FROM period_close_reviews WHERE id=?',result.review.id),saved=JSON.parse(review.readiness_snapshot);
    assert.equal(saved.status,'open');assert.equal(saved.sourceSnapshot.$financeSourceSnapshot,1);assert.equal(saved.sourceSnapshot.kind,'company');assert.equal(saved.sourceSnapshot.order,'ledger-v1');assert.equal(saved.sourceSnapshot.anchorId,result.review.auditAnchorId);
    assert.deepEqual(Object.keys(result.review.readinessSnapshot.sourceSnapshot),['companyId','kind','targetId','asOf','currency','ruleVersion','balance','rows']);
    assert.equal(f.service.read(f.admin,C,'period-readiness',{id:f.period.id}).status,'closed');
    const replay=f.service.command(f.admin,C,'period.review-close',input,'source-contract-close');assert.equal(JSON.stringify(replay),JSON.stringify(result));assert.equal(replay.review.readinessSnapshot.status,'open');assert.equal(rawProof(f.service,'period.review-close',result.review.id).hash,eventHash(rawProof(f.service,'period.review-close',result.review.id),result));assert.equal(f.service.verifyAll().ok,true);
  }finally{f.service.close();}
});

test('coherent valid alternate-order audit recipe keeps canonical audit hash valid but deterministic source verification and replay reject it',()=>{
  const f=fixture();try {
    const created=f.create(),audit=rawProof(f.service,'reconciliation.create',created.result.id),template=JSON.parse(audit.payload),old=template.sourceSnapshot;
    const alternate=sourceSnapshotReference(created.result.sourceSnapshot,{tenantId:TENANT,companyId:C,anchorId:old.anchorId,anchorHash:old.anchorHash,order:'ledger-v1'});assert.equal(alternate.canonicalSha256,old.canonicalSha256);assert.notEqual(alternate.jsonSha256,old.jsonSha256);
    guarded(f.service.db,'audit_no_update',()=>f.service.db.prepare('UPDATE audit SET payload=? WHERE id=?').run(sourceCanonical({...template,sourceSnapshot:alternate}),audit.id));
    assert.equal(f.service._verifyAudit().ok,true,'Original canonical audit body is still exact.');assert.ok(f.service._verifyReconciliations(C,{schemaVersion:8}).some(message=>message.includes('audit/outbox/receipt mismatch')));assert.equal(f.service._verifySourceSnapshotContracts().ok,false);assert.throws(()=>f.service.command(f.admin,C,'reconciliation.create',created.input,created.key),domain());
  }finally{f.service.close();}
});

test('live scope, exact anchor, canonical digest, original TEXT and escaped reserved-key corruption fail on the next read',async t=>{
  for(const [name,mutate] of [['tenant',ref=>({...ref,tenantId:'foreign'})],['anchor',ref=>({...ref,anchorHash:'0'.repeat(64)})],['canonical',ref=>({...ref,canonicalSha256:'0'.repeat(64)})],['original-text',ref=>({...ref,jsonSha256:'0'.repeat(64)})],['unknown-order',ref=>({...ref,keyOrder:[...ref.keyOrder].reverse()})]])await t.test(name,()=>{
    const f=fixture();try{const created=f.create(),row=f.service._get('SELECT * FROM reconciliations WHERE id=?',created.result.id),ref=mutate(JSON.parse(row.source_snapshot));guarded(f.service.db,'reconciliation_no_update',()=>f.service.db.prepare('UPDATE reconciliations SET source_snapshot=? WHERE id=?').run(sourceCanonical(ref).replace('"$financeSourceSnapshot"','"\\u0024financeSourceSnapshot"'),row.id));assert.throws(()=>f.service.read(f.admin,C,'reconciliation',{id:row.id}),domain());assert.equal(f.service.verifyAll().ok,false);}finally{f.service.close();}
  });
});

test('a live query with many valid repeated capture recipes rejects full output fanout before any snapshot reconstruction',()=>{
  const f=fixture(128);try {
    const created=f.create(),row=rawProof(f.service,'reconciliation.create',created.result.id),fullBytes=Buffer.byteLength(sourceCanonical(created.result)),copies=Math.floor(SOURCE_SNAPSHOT_MAX_BYTES/fullBytes)+1;
    assert.ok(copies<=500&&copies>1,'Actual original body size makes the public 500-row query exceed 16 MiB.');let previous=f.service._get('SELECT hash FROM audit ORDER BY id DESC LIMIT 1').hash;
    for(let index=0;index<copies;index++){const event={...row,prev_hash:previous};previous=eventHash(event,created.result);f.service.db.prepare('INSERT INTO audit(tenant_id,company_id,actor_id,action,entity_type,entity_id,occurred_at,payload,prev_hash,hash) VALUES(?,?,?,?,?,?,?,?,?,?)').run(row.tenant_id,row.company_id,row.actor_id,row.action,row.entity_type,row.entity_id,row.occurred_at,row.payload,event.prev_hash,previous);}
    f.service._cashflowVerificationBudget();let reconstructed=0;const original=f.service._resolveSourceSnapshot;f.service._resolveSourceSnapshot=function(...args){reconstructed++;return original.apply(this,args);};
    assert.throws(()=>f.service.read(f.admin,C,'audit'),domain(413));assert.equal(reconstructed,0);
  }finally{f.service.close();}
});

// 0.13.1: every new idempotent command first passes the post-write command capacity gate
// (_idempotent maps CASHFLOW_SOURCE_TOO_LARGE to FINANCIAL_CAPACITY_EXCEEDED/413), then the
// precommit source-contract guard in _transaction. Both stages must roll back every table.
const INLINE_CAPACITY_STAGES=[
  {stage:'command-gate',throwOn:1,code:'FINANCIAL_CAPACITY_EXCEEDED'},
  {stage:'precommit-guard',throwOn:2,code:'CASHFLOW_SOURCE_TOO_LARGE'}
];
test('all four inline control writes run the full precommit guard and roll back every table including period metadata and sqlite_sequence',async t=>{
  for(const {stage,throwOn,code} of INLINE_CAPACITY_STAGES)for(const action of ['reconciliation.create','reconciliation.confirm','reconciliation.void','period.review-close'])await t.test(action+' ('+stage+')',()=>{
    const f=fixture();try {
      let input,key='source-atomic-refusal';
      if(action==='period.review-close')input=preparePeriodReview(f.service,f.admin,C,f.period);
      else if(action==='reconciliation.create'){const p=f.preview();input={kind:'party',targetId:'demo-customer',asOf:f.period.end,declaredBalance:p.balance,expectedSnapshot:p.sourceDigest,reason:'Synthetic refused inline capture'};}
      else {const created=f.create();input={id:created.result.id,reason:'Synthetic refused inline transition',...(action==='reconciliation.confirm'?{expectedSnapshot:created.result.sourceDigest}:{})};}
      const before=allTablesFingerprint(f.service),original=f.service._cashflowVerificationBudget;let checked=0,observed=false;
      f.service._cashflowVerificationBudget=function(...args){if(this._sourceContractWritten&&++checked===throwOn){assert.equal(this.db.isTransaction,true);assert.equal(this._proofStorageWritten,false,'Inline recipes must not rely on the compression flag.');assert.ok(this._get('SELECT 1 AS found FROM idempotency WHERE action=? AND key=?',action,key));if(action==='period.review-close'){assert.equal(this._get('SELECT status FROM periods WHERE id=?',f.period.id).status,'closed');observed=true;}const error=new Error('Synthetic capacity boundary reached after complete control write.');error.status=413;error.code='CASHFLOW_SOURCE_TOO_LARGE';throw error;}return original.apply(this,args);};
      assert.throws(()=>f.service.command(f.admin,C,action,input,key),error=>error.status===413&&error.code===code);assert.equal(checked,throwOn);if(action==='period.review-close')assert.equal(observed,true);assert.deepEqual(allTablesFingerprint(f.service),before);f.service._cashflowVerificationBudget=original;assert.equal(f.service.verifyAll().ok,true);
    }finally{f.service.close();}
  });
});

test('registered source and evidence migrations preserve every old schema definition, raw row, pool object, audit hash and original receipt byte',t=>{
  for(let version=1;version<=7;version++)assert.equal(schemaDefinition(version).ddl,goldenDefinition(version).ddl);
  const directory=temporary(t),file=resolve(directory,'legacy.sqlite'),f=fixture(24,GoldenService,file),created=f.create(),confirmInput={id:created.result.id,reason:'Synthetic exact legacy confirm',expectedSnapshot:created.result.sourceDigest},confirmed=f.service.command(f.admin,C,'reconciliation.confirm',confirmInput,'legacy-source-confirm'),before=projection(f.service.db),oldReceipt=f.service._get('SELECT * FROM idempotency WHERE action=? AND key=?','reconciliation.create',created.key).response;assert.ok(f.service._get('SELECT COUNT(*) AS n FROM proof_objects').n>0n);f.service.close();
  const service=new FinanceService(file);try{assert.equal(verifySchema(service.db).schemaVersion,EXPECTED_SCHEMA_VERSION);assert.deepEqual(projection(service.db),before);const user=service.getUser('admin-user');assert.equal(JSON.stringify(service.command(user,C,'reconciliation.create',created.input,created.key)),JSON.stringify(created.result));assert.equal(JSON.stringify(service.command(user,C,'reconciliation.confirm',confirmInput,'legacy-source-confirm')),JSON.stringify(confirmed));assert.equal(service._get('SELECT * FROM idempotency WHERE action=? AND key=?','reconciliation.create',created.key).response,oldReceipt);assert.equal(service.verifyAll().ok,true);}finally{service.close();}
});

test('typed current database reopen requires an explicit exact source materializer and preserves all raw tables on refusal',()=>{
  const f=fixture();try{f.create();const before=allTablesFingerprint(f.service);assert.throws(()=>migrate(f.service.db),domain());assert.deepEqual(allTablesFingerprint(f.service),before);}finally{f.service.close();}
});

test('actual source SQL executions remain constant as document count and historical prefix reads double in one bounded pass',()=>{
  const runs=[];
  for(const count of [32,64]) {
    const f=fixture(count);try {
      const created=f.create(),confirmed=f.service.command(f.admin,C,'reconciliation.confirm',{id:created.result.id,reason:'Synthetic bounded pass confirmation',expectedSnapshot:created.result.sourceDigest},'bounded-pass-confirm'),baseline=f.service._get('SELECT audit_anchor_id FROM reconciliation_baselines WHERE company_id=?',C),capture=BigInt(created.result.auditAnchorId),end=BigInt(rawProof(f.service,'reconciliation.confirm',confirmed.event.id).id),before=allTablesFingerprint(f.service);
      const run=sourceQueryExecutions(f.service,()=>f.service._withSourceReadPass(()=>{
        const contexts=[];for(let index=0;index<count/8;index++)for(const anchor of [baseline.audit_anchor_id,capture,end])contexts.push(f.service._reconciliationContext(C,anchor));
        assert.equal(contexts[0].journalIds.size,1);assert.equal(contexts.at(-1).journalIds.size,count+1);
        const snapshot=f.service._reconciliationSnapshot(C,'party','demo-customer',f.period.end,contexts.at(-1));assert.equal(snapshot.balance,count===32?'320.00':'640.00');assert.equal(snapshot.rows.length,count);assert.equal(sha(sourceCanonical(snapshot)),created.result.sourceDigest);
        const first=f.service._verifyAudit();assert.equal(first.ok,true);assert.strictEqual(f.service._verifyAudit(),first,'The same stable pass shares one original audit verification result.');return contexts.length;
      }));runs.push(run.counts);assert.equal(run.result,3*count/8);assert.deepEqual(run.counts,{fullAudit:1,companyJournals:1,creatorPoint:0,creatorBatch:1,periodPoint:1});assert.deepEqual(allTablesFingerprint(f.service),before);assert.equal(f.service._sourceReadPass,null);assert.equal(f.service.db.isTransaction,false);
    }finally{f.service.close();}
  }
  assert.deepEqual(runs[0],runs[1],'Doubling actual source rows and historical reads must not add per-prefix creator or period SQL scans.');
});

test('a creator mutation between successful source read passes is rejected by fresh facts and does not reuse the previous audit result',()=>{
  const f=fixture();try {
    f.create();assert.equal(f.service._verifyCompany(C).ok,true);assert.equal(f.service._sourceReadPass,null);
    guarded(f.service.db,'posted_journal_immutable',()=>f.service.db.prepare('UPDATE journals SET created_by=? WHERE id=?').run('accountant-user',f.sales[0].journalId));
    const before=allTablesFingerprint(f.service),next=sourceQueryExecutions(f.service,()=>f.service._verifyCompany(C));assert.equal(next.result.ok,false);assert.ok(next.result.errors.some(message=>/creator|actor/u.test(message)),JSON.stringify(next.result.errors));assert.ok(next.counts.creatorBatch>0);assert.equal(f.service._sourceReadPass,null);assert.deepEqual(allTablesFingerprint(f.service),before);
  }finally{f.service.close();}
});

test('source scopes clean up on exceptions, reject writes and preserve caller-owned transaction lifetime',()=>{
  const f=fixture();try {
    const before=allTablesFingerprint(f.service),sentinel=new Error('Synthetic read-scope exception');
    assert.throws(()=>f.service._withSourceReadPass(()=>{f.service._reconciliationContext(C);throw sentinel;}),error=>error===sentinel);assert.equal(f.service._sourceReadPass,null);assert.equal(f.service.db.isTransaction,false);assert.deepEqual(allTablesFingerprint(f.service),before);
    f.service.db.exec('BEGIN IMMEDIATE');try {
      f.service._withSourceReadPass(pass=>{assert.equal(f.service.db.isTransaction,true);assert.strictEqual(f.service._withSourceReadPass(inner=>inner),pass);assert.throws(()=>f.service._run('UPDATE companies SET name=? WHERE id=?','Forbidden inside source pass',C),domain());});assert.equal(f.service.db.isTransaction,true);assert.equal(f.service._sourceReadPass,null);
      assert.throws(()=>f.service._withSourceReadPass(()=>{throw sentinel;}),error=>error===sentinel);assert.equal(f.service.db.isTransaction,true);assert.equal(f.service._sourceReadPass,null);
    }finally{f.service.db.exec('ROLLBACK');}
    assert.deepEqual(allTablesFingerprint(f.service),before);
  }finally{f.service.close();}
});

test('close reuses only the unchanged pre-write readiness pass and precommit builds fresh facts after every closure write',()=>{
  const f=fixture();try {
    const input=preparePeriodReview(f.service,f.admin,C,f.period);let readinessPass,precommitPass,writes=0;
    const readiness=f.service._periodReadinessPass,guard=f.service._verifySourceSnapshotContractsPass,run=f.service._run;
    f.service._periodReadinessPass=function(...args){readinessPass??=this._sourceReadPass;return readiness.apply(this,args);};
    f.service._run=function(sql,...args){writes++;assert.equal(this._sourceReadPass,null,'Every control write occurs after the read scope was disposed.');return run.call(this,sql,...args);};
    f.service._verifySourceSnapshotContractsPass=function(...args){if(this._sourceContractWritten){precommitPass=this._sourceReadPass;assert.ok(readinessPass);assert.notStrictEqual(precommitPass,readinessPass);assert.equal(precommitPass.auditRows,null);assert.equal(precommitPass.verificationBudget,null);assert.equal(precommitPass.companies.size,0);assert.equal(this._get('SELECT status FROM periods WHERE id=?',f.period.id).status,'closed');assert.ok(this._get('SELECT 1 AS found FROM idempotency WHERE action=? AND key=?','period.review-close','fresh-postwrite-close'));}return guard.apply(this,args);};
    const result=f.service.command(f.admin,C,'period.review-close',input,'fresh-postwrite-close');assert.equal(result.status,'closed');assert.ok(writes>=5);assert.ok(precommitPass);assert.equal(f.service._sourceReadPass,null);assert.equal(f.service.verifyAll().ok,true);
  }finally{f.service.close();}
});

test('locally reused captured snapshot still validates exact original text hash and all reference metadata',()=>{
  const f=fixture();try{const created=f.create(),row=f.service._get('SELECT * FROM reconciliations WHERE id=?',created.result.id),ref=JSON.parse(row.source_snapshot),owner={tenantId:TENANT,companyId:C};assert.equal(JSON.stringify(f.service._sourceStoredValue(row.source_snapshot,owner,[],{snapshot:created.result.sourceSnapshot})),JSON.stringify(created.result.sourceSnapshot));for(const changed of [{...ref,jsonSha256:'0'.repeat(64)},{...ref,canonicalBytes:ref.canonicalBytes-1},{...ref,rowKeyOrder:[...ref.rowKeyOrder].reverse()},{...ref,anchorHash:'0'.repeat(64)}])assert.throws(()=>f.service._sourceStoredValue(sourceCanonical(changed),owner,[],{snapshot:created.result.sourceSnapshot}),domain());}finally{f.service.close();}
});

test('the bounded review-audit index retains actual duplicate and wrong-type rows with exact old company/action/entity/ordinal semantics',()=>{
  const f=fixture();try {
    const input=preparePeriodReview(f.service,f.admin,C,f.period),closed=f.service.command(f.admin,C,'period.review-close',input,'review-index-close'),original=rawProof(f.service,'period.review-close',closed.review.id);let previous=original.hash;
    for(const [company,action,entity,type] of [[C,'period.review-close',closed.review.id,'wrong-review-type'],['synthetic-foreign-company','period.review-close',closed.review.id,'wrong-review-type'],[C,'period.review-close.ignored',closed.review.id,'wrong-review-type'],[C,'period.review-close','synthetic-other-review','wrong-review-type']]) {
      const event={tenantId:TENANT,companyId:company,actorId:f.admin.id,action,entityType:type,entityId:entity,occurredAt:original.occurred_at,payload:'{}',prevHash:previous},hash=sha(sourceCanonical(event));f.service.db.prepare('INSERT INTO audit(tenant_id,company_id,actor_id,action,entity_type,entity_id,occurred_at,payload,prev_hash,hash) VALUES(?,?,?,?,?,?,?,?,?,?)').run(event.tenantId,event.companyId,event.actorId,event.action,event.entityType,event.entityId,event.occurredAt,event.payload,event.prevHash,hash);previous=hash;
    }
    f.service._withSourceReadPass(()=>{
      const facts=f.service._reconciliationFacts(C),matches=facts.reviewAudits.get(closed.review.id);assert.equal(matches.length,2);assert.equal(matches[0].id,original.id);assert.equal(matches[1].entity_type,'wrong-review-type');assert.equal(facts.reviewsByPeriod.get(f.period.id).length,1);
      for(const ordinal of [0n,...facts.audit.map(a=>a.id),facts.audit.at(-1).id+1n]) {
        const old=facts.reviewRows.some(review=>review.period_id===f.period.id&&facts.audit.some(a=>a.entity_id===review.id&&a.action==='period.review-close'&&a.company_id===C&&a.id<ordinal)),indexed=(facts.reviewsByPeriod.get(f.period.id)??[]).some(review=>(facts.reviewAudits.get(review.id)??[]).some(a=>a.id<ordinal));assert.equal(indexed,old);
      }
    });
    assert.ok(f.service._verifyReconciliations(C,{schemaVersion:8}).some(message=>/Duplicate reconciliation source audit/u.test(message)));assert.equal(f.service._sourceReadPass,null);
  }finally{f.service.close();}
});

test('a genuine closed compound financial read shares one raw audit and creator batch while both cuts run every integrity and scoped preflight',()=>{
  const f=fixture(32);try {
    const actualAsOf=`${f.date.slice(0,4)}-10-02`,horizonEnd=`${f.date.slice(0,4)}-10-04`;
    f.service.command(f.admin,C,'payment.post',{number:'SOURCE-COMPOUND-PAYMENT',documentId:f.sales[0].id,cashAccountId:'demo-bank',date:actualAsOf,amount:'5.00'},'source-compound-payment');
    const closeInput=preparePeriodReview(f.service,f.admin,C,f.period);f.service.command(f.admin,C,'period.review-close',closeInput,'source-compound-close');
    const before=allTablesFingerprint(f.service),passes=new Set(),paths={company:0,global:0,access:0,scoped:0},originals={};
    for(const [method,key] of [['_verifyCompany','company'],['_verifyReconciliationGlobal','global'],['_verifyAccess','access'],['_cashflowPreflight','scoped']]) {
      originals[method]=f.service[method];f.service[method]=function(...args){assert.ok(this._sourceReadPass);assert.equal(this.db.isTransaction,true);passes.add(this._sourceReadPass);paths[key]++;return originals[method].apply(this,args);};
    }
    const params={asOf:f.date,actualAsOf,horizonEnd},run=sourceQueryExecutions(f.service,()=>f.service.read(f.admin,C,'cash-comparison',params),{budget:true}),report=run.result;
    assert.deepEqual(paths,{company:2,global:2,access:2,scoped:2},'Both cutoff models retain all independent verifiers and scoped source budgets.');assert.equal(passes.size,1);
    assert.equal(run.counts.fullAudit,1);assert.equal(run.counts.creatorPoint,0);assert.equal(run.counts.creatorBatch,2,'Documents and payment creators each load once for the entire real comparison.');assert.equal(run.counts.companyJournals,3,'Two complete company checks still execute, alongside one raw context preparation.');assert.equal(run.counts.registeredAuditBudget,1);
    assert.equal(report.plan.sourceSnapshot.documents.length,32);assert.equal(report.actual.sourceSnapshot.documents.length,32);assert.equal(report.plan.sourceSnapshot.payments.length,0);assert.equal(report.actual.sourceSnapshot.payments.length,1);assert.equal(report.plan.forecastInflow,'320.00');assert.equal(report.actual.totals.receivables,'315.00');assert.equal(report.totals.actualInflow,'5.00');assert.equal(report.totals.actualNet,'5.00');assert.equal(BigInt(report.totals.actualClosingBalance.replace('.',''))-BigInt(report.totals.openingBalance.replace('.','')),500n);assert.equal(BigInt(report.totals.actualClosingBalance.replace('.','')),report.actual.sourceSnapshot.ledger.rows.filter(row=>row.cashAccountId!==null).reduce((cents,row)=>cents+BigInt(row.debit.replace('.',''))-BigInt(row.credit.replace('.','')),0n));
    assert.equal(f.service._sourceReadPass,null);assert.equal(f.service.db.isTransaction,false);assert.deepEqual(allTablesFingerprint(f.service),before);
    for(const [resource,resourceParams] of [['settlement-list',{asOf:actualAsOf,referenceDate:actualAsOf}],['settlement-preview',{documentId:f.sales[0].id}],['cash-flow',{asOf:f.date,referenceDate:actualAsOf,horizonEnd}]]) {
      const next=sourceQueryExecutions(f.service,()=>f.service.read(f.admin,C,resource,resourceParams),{budget:true});assert.equal(next.counts.fullAudit,1);assert.equal(next.counts.creatorBatch,2);assert.equal(next.counts.registeredAuditBudget,1);assert.equal(f.service._sourceReadPass,null);assert.equal(f.service.db.isTransaction,false);
    }
    assert.equal(passes.size,4,'Each authorized resource starts a fresh read pass.');assert.deepEqual(allTablesFingerprint(f.service),before);
    const denied=sourceQueryExecutions(f.service,()=>assert.throws(()=>f.service.read({...f.admin,authVersion:'999'},C,'cash-comparison',params),error=>error.status===401),{budget:true});assert.equal(denied.counts.fullAudit,0);assert.equal(denied.counts.registeredAuditBudget,0);assert.equal(passes.size,4,'Authorization must finish before the source pass begins.');
    guarded(f.service.db,'document_immutable',()=>f.service.db.prepare('UPDATE documents SET created_by=? WHERE id=?').run('accountant-user',f.sales[0].id));const corrupted=allTablesFingerprint(f.service),next=sourceQueryExecutions(f.service,()=>assert.throws(()=>f.service.read(f.admin,C,'cash-comparison',params),domain()),{budget:true});assert.equal(next.counts.fullAudit,1);assert.ok(next.counts.creatorBatch>0);assert.equal(next.counts.registeredAuditBudget,1);assert.equal(f.service._sourceReadPass,null);assert.equal(f.service.db.isTransaction,false);assert.deepEqual(allTablesFingerprint(f.service),corrupted);
  }finally{f.service.close();}
});

test('direct cash-flow integrity batches company, global and access checks in one fresh read pass',()=>{
  const f=fixture();try {
    f.create();const before=allTablesFingerprint(f.service),run=sourceQueryExecutions(f.service,()=>f.service._cashflowIntegrity(C),{budget:true});assert.equal(run.counts.fullAudit,1);assert.equal(run.counts.creatorBatch,1);assert.equal(run.counts.registeredAuditBudget,1);assert.equal(f.service._sourceReadPass,null);assert.equal(f.service.db.isTransaction,false);assert.deepEqual(allTablesFingerprint(f.service),before);
  }finally{f.service.close();}
});

test('a subsequent oversized financial read measures the mutated graph again and typed 413 failures never persist as a cached budget',()=>{
  const f=fixture();try {
    const params={asOf:f.date,actualAsOf:f.date,horizonEnd:`${f.date.slice(0,4)}-10-04`},first=sourceQueryExecutions(f.service,()=>f.service.read(f.admin,C,'cash-comparison',params),{budget:true});assert.equal(first.counts.registeredAuditBudget,1);assert.equal(f.service._sourceReadPass,null);
    guarded(f.service.db,'idempotency_no_update',()=>f.service.db.prepare('UPDATE idempotency SET response=? WHERE action=? AND key=?').run('x'.repeat(SOURCE_SNAPSHOT_MAX_BYTES+1),'document.post','source-recipe-sale-0'));const before=allTablesFingerprint(f.service);
    for(let attempt=0;attempt<2;attempt++) {
      const next=sourceQueryExecutions(f.service,()=>assert.throws(()=>f.service.read(f.admin,C,'cash-comparison',params),error=>error.status===413&&error.code==='CASHFLOW_SOURCE_TOO_LARGE'),{budget:true});assert.equal(next.counts.registeredAuditBudget,1);assert.equal(next.counts.fullAudit,0,'The physical graph guard refuses before raw source context loading.');assert.equal(f.service._sourceReadPass,null);assert.equal(f.service.db.isTransaction,false);
    }
    assert.deepEqual(allTablesFingerprint(f.service),before);
  }finally{f.service.close();}
});
