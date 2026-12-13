import {mkdtemp} from './support/fixture-paths.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import {readdir, rm} from 'node:fs/promises';
import {existsSync, readFileSync, writeFileSync} from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { FinanceService } from './support/fixture-service.mjs';
import { FinanceService as VersionTwoService } from './artifacts/returns-baseline-v030-20261003/src/core/service.mjs';
import { SCHEMA_VERSION, verifySchema } from '../src/core/schema.mjs';
import { restoreBackup } from '../scripts/storage.mjs';

const COMPANY='integrity-company';
const hash=bytes=>createHash('sha256').update(bytes).digest('hex');
const fileHash=path=>hash(readFileSync(path));
const canonical=value=>value&&typeof value==='object'
  ?Array.isArray(value)?'['+value.map(canonical).join(',')+']'
    :'{'+Object.keys(value).sort().map(key=>JSON.stringify(key)+':'+canonical(value[key])).join(',')+'}'
  :JSON.stringify(value);

async function owned(t) {
  const prefix='finance-returns-source-integrity-';
  const directory=await mkdtemp(join(tmpdir(),prefix));
  t.after(async()=>{
    assert.equal(dirname(resolve(directory)),resolve(tmpdir()));
    assert.ok(basename(directory).startsWith(prefix));
    await rm(directory,{recursive:true,force:true});
  });
  return directory;
}

function fixture(Service,path) {
  const service=new Service(path),createdAt='2026-10-01T00:00:00.000Z';
  // The isolated operator is never authenticated. Fixed format-valid synthetic
  // credential bytes permit source validation without external credential setup.
  service._transaction(()=>{
    service._run('INSERT INTO tenants(id,name) VALUES(?,?)','integrity-tenant','Synthetic integrity tenant');
    service._run('INSERT INTO users(id,tenant_id,username,name,role,password_salt,password_hash) VALUES(?,?,?,?,?,?,?)',
      'integrity-user','integrity-tenant','synthetic-integrity@invalid','Synthetic operator','admin','00112233445566778899aabbccddeeff','0'.repeat(128));
    service._installCompany(COMPANY,'integrity-tenant','Synthetic integrity company',createdAt);
    service._run('INSERT INTO memberships(user_id,company_id) VALUES(?,?)','integrity-user',COMPANY);
    for(const [id,kind] of [['integrity-customer','customer'],['integrity-supplier','supplier']])
      service._run('INSERT INTO parties(id,company_id,code,name,kind,created_at) VALUES(?,?,?,?,?,?)',id,COMPANY,id,id,kind,createdAt);
    for(const id of ['integrity-bank','integrity-cash'])
      service._run('INSERT INTO cash_accounts(id,company_id,name,kind,created_at) VALUES(?,?,?,?,?)',id,COMPANY,id,id.endsWith('bank')?'bank':'cash',createdAt);
    const admin=service.getUser('integrity-user');
    service._postJournal(admin,COMPANY,{journalId:'integrity-opening',date:'2026-10-01',description:'Synthetic opening',sourceType:'opening',sourceId:'integrity-bank',
      lines:[{accountCode:'102',cashAccountId:'integrity-bank',debit:10000n,credit:0n},{accountCode:'500',debit:0n,credit:10000n}]});
    service._audit(admin,COMPANY,'demo.seed','opening','integrity-bank',{amount:'100.00',synthetic:true});
    service._captureAccessBaselines?.();
    service._captureReconciliationBaselines?.(COMPANY);
  });
  const admin=service.getUser('integrity-user');
  const command=(action,input)=>service.command(admin,COMPANY,action,input,randomUUID());
  const read=(resource,params={})=>service.read(admin,COMPANY,resource,params);
  const product=command('product.create',{code:'SYNTHETIC-TEMPORAL',name:'Synthetic temporal fixture',unit:'adet'});
  function document(kind,quantity,unitPrice,number) {
    const source=command('document.post',{kind,number,partyId:kind==='sale'?'integrity-customer':'integrity-supplier',date:'2026-10-01',dueDate:'2026-10-31',
      lines:[{productId:product.id,description:'Synthetic temporal source',quantity,unitPrice,taxRate:'0'}]});
    return read('document',{id:source.id});
  }
  return {service,command,read,product,document};
}

function journalAmounts(db) {
  const statement=db.prepare('SELECT id,journal_id,account_code,debit,credit,party_id,cash_account_id FROM journal_lines ORDER BY id');
  statement.setReadBigInts(true);
  return statement.all();
}

function coherentDateRewrite(service,entityTable,source,changedDate,version,originalInput) {
  const db=service.db,before=journalAmounts(db);
  const guards=db.prepare("SELECT name,sql FROM sqlite_schema WHERE type='trigger' ORDER BY name").all();
  const rewrite=value=>{
    if(!value||typeof value!=='object')return value;
    if(Array.isArray(value))return value.map(rewrite);
    const result=Object.fromEntries(Object.entries(value).map(([key,item])=>[key,rewrite(item)]));
    if(result.id===source.id||result.id===source.journalId)result.date=changedDate;
    return result;
  };
  // This models an already-corrupt imported file under full local file access,
  // not an HTTP exploit. Restore the exact registered guards before checking.
  db.exec('BEGIN IMMEDIATE');
  try {
    for(const guard of guards)db.exec(`DROP TRIGGER "${guard.name}"`);
    db.prepare(`UPDATE "${entityTable}" SET date=? WHERE id=?`).run(changedDate,source.id);
    if(source.journalId)db.prepare('UPDATE journals SET date=? WHERE id=?').run(changedDate,source.journalId);
    let previous='0'.repeat(64);
    for(const row of db.prepare('SELECT * FROM audit ORDER BY id').all()) {
      const payload=canonical(rewrite(JSON.parse(row.payload)));
      const event={tenantId:row.tenant_id,companyId:row.company_id,actorId:row.actor_id,action:row.action,entityType:row.entity_type,entityId:row.entity_id,occurredAt:row.occurred_at,payload,prevHash:previous};
      const current=hash(canonical(event));
      db.prepare('UPDATE audit SET payload=?,prev_hash=?,hash=? WHERE id=?').run(payload,previous,current,row.id);
      previous=current;
    }
    for(const row of db.prepare('SELECT id,payload FROM outbox').all())
      db.prepare('UPDATE outbox SET payload=? WHERE id=?').run(canonical(rewrite(JSON.parse(row.payload))),row.id);
    for(const row of db.prepare('SELECT rowid AS ordinal,response FROM idempotency').all()) {
      const response=JSON.parse(row.response);
      db.prepare('UPDATE idempotency SET response=? WHERE rowid=?').run(JSON.stringify(rewrite(response)),row.ordinal);
      if(response.id===source.id)db.prepare('UPDATE idempotency SET payload_hash=? WHERE rowid=?')
        .run(hash(canonical({...originalInput,date:changedDate})),row.ordinal);
    }
    for(const guard of guards)db.exec(guard.sql+';');
    db.exec('COMMIT');
  }catch(error){db.exec('ROLLBACK');throw error;}
  assert.equal(verifySchema(db,{version}).ok,true,'Exact registered catalog must be intact after the fixture rewrite');
  assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(),[]);
  assert.deepEqual(journalAmounts(db),before,'No persisted debit, credit, cash or party amount changed');
  assert.equal(service._verifyAudit().ok,true,'Failure must come from temporal source semantics, not a broken audit hash chain');
}

function deleteMode(path) {
  const db=new DatabaseSync(path);
  try {db.exec('PRAGMA journal_mode=DELETE;');}finally {db.close();}
}

function omitPaymentAudit(service,paymentId) {
  const db=service.db,before=journalAmounts(db);
  const guards=['audit_no_delete','audit_no_update'].map(name=>db.prepare('SELECT name,sql FROM sqlite_schema WHERE type=\'trigger\' AND name=?').get(name));
  db.exec('BEGIN IMMEDIATE');
  try {
    for(const guard of guards)db.exec(`DROP TRIGGER "${guard.name}"`);
    const result=db.prepare("DELETE FROM audit WHERE action='payment.post' AND entity_id=?").run(paymentId);
    assert.equal(result.changes,1);
    let previous='0'.repeat(64);
    for(const row of db.prepare('SELECT * FROM audit ORDER BY id').all()) {
      const event={tenantId:row.tenant_id,companyId:row.company_id,actorId:row.actor_id,action:row.action,entityType:row.entity_type,entityId:row.entity_id,occurredAt:row.occurred_at,payload:row.payload,prevHash:previous};
      const current=hash(canonical(event));
      db.prepare('UPDATE audit SET prev_hash=?,hash=? WHERE id=?').run(previous,current,row.id);
      previous=current;
    }
    for(const guard of guards)db.exec(guard.sql+';');
    db.exec('COMMIT');
  }catch(error){db.exec('ROLLBACK');throw error;}
  assert.equal(verifySchema(db,{version:2}).ok,true);
  assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(),[]);
  assert.deepEqual(journalAmounts(db),before);
  assert.equal(service._verifyAudit().ok,true,'The remaining chain is valid; missing source evidence must independently fail closed');
}

test('schema-valid balanced refund dated before a prior cash movement fails full verification and restore without changing its source or leaving a target',async t=>{
  const directory=await owned(t),path=join(directory,'refund-source.sqlite');
  const f=fixture(FinanceService,path);
  try {
    const buy=f.document('purchase','2','5','TEMPORAL-BUY');
    f.command('stock.receipt.post',{documentId:buy.id,number:'TEMPORAL-RECEIPT',date:'2026-10-01',lines:[{documentLineId:buy.lines[0].id,quantity:'2'}]});
    const sale=f.document('sale','2','10','TEMPORAL-SALE');
    f.command('payment.post',{documentId:sale.id,cashAccountId:'integrity-bank',number:'TEMPORAL-PAYMENT',date:'2026-10-02',amount:'20'});
    const delivery=f.command('stock.delivery.post',{documentId:sale.id,number:'TEMPORAL-DELIVERY',date:'2026-10-02',lines:[{documentLineId:sale.lines[0].id,quantity:'2'}]});
    const returned=f.command('stock.return.post',{deliveryId:delivery.id,number:'TEMPORAL-RETURN',date:'2026-10-03',reason:'Synthetic source return',lines:[{deliveryLineId:delivery.lines[0].id,quantity:'1'}]});
    f.command('transfer.post',{fromCashAccountId:'integrity-bank',toCashAccountId:'integrity-cash',date:'2026-10-05',amount:'1',reference:'Synthetic earlier-created cash movement'});
    const refundInput={documentId:sale.id,returnId:returned.id,cashAccountId:'integrity-bank',number:'TEMPORAL-REFUND',date:'2026-10-06',amount:'5',reason:'Synthetic source-bound refund'};
    const refund=f.command('refund.post',refundInput);
    assert.equal(f.service.verifyAll().ok,true);
    coherentDateRewrite(f.service,'refunds',refund,'2026-10-04',SCHEMA_VERSION,refundInput);
    const result=f.service.verifyAll();
    assert.equal(result.ok,false,'A refund before an earlier-created cash movement must fail full source verification');
    assert.ok(result.errors.some(error=>/date|chronolog|temporal/iu.test(error)),JSON.stringify(result.errors));
  }finally {f.service.close();}
  deleteMode(path);
  const before=fileHash(path),manifestPath=join(directory,'manifest.json'),targetPath=join(directory,'new-restore.sqlite');
  writeFileSync(manifestPath,JSON.stringify({format:'finance-workbench-backup-v1',id:'synthetic-temporal-source',schemaVersion:SCHEMA_VERSION,file:basename(path),sha256:before}),{flag:'wx'});
  assert.throws(()=>restoreBackup({backupPath:path,manifestPath,targetPath}));
  assert.equal(fileHash(path),before);
  for(const candidate of [targetPath,targetPath+'-wal',targetPath+'-shm'])assert.equal(existsSync(candidate),false,'Rejected restore must remove only its new owned target');
});

test('legacy v2 zero-journal return before an earlier-created invoice payment fails prewrite validation with original bytes and sidecars unchanged',async t=>{
  const directory=await owned(t);
  for(const variant of ['earlier-return-date','missing-payment-audit']) {
  const path=join(directory,`v2-zero-return-${variant}.sqlite`);
  const f=fixture(VersionTwoService,path);
  try {
    const buy=f.document('purchase','3','0.3333','V2-TINY-BUY');
    f.command('stock.receipt.post',{documentId:buy.id,number:'V2-TINY-RECEIPT',date:'2026-10-01',lines:[{documentLineId:buy.lines[0].id,quantity:'3'}]});
    const sale=f.document('sale','3','0.3333','V2-TINY-SALE');
    const delivery=f.command('stock.delivery.post',{documentId:sale.id,number:'V2-TINY-DELIVERY',date:'2026-10-02',lines:[{documentLineId:sale.lines[0].id,quantity:'3'}]});
    const payment=f.command('payment.post',{documentId:sale.id,cashAccountId:'integrity-bank',number:'V2-TINY-PAYMENT',date:'2026-10-05',amount:'1'});
    const returnInput={deliveryId:delivery.id,number:'V2-ZERO-RETURN',date:'2026-10-06',reason:'Synthetic zero-effect return',lines:[{deliveryLineId:delivery.lines[0].id,quantity:'0.001'}]};
    const returned=f.command('stock.return.post',returnInput);
    assert.equal(returned.journalId,null);
    assert.equal(returned.creditTotal,'0.00');
    assert.equal(returned.cost,'0.00');
    assert.equal(f.service.verifyAll().ok,true);
    if(variant==='earlier-return-date')coherentDateRewrite(f.service,'stock_movements',returned,'2026-10-04',2,returnInput);
    else omitPaymentAudit(f.service,payment.id);
    assert.equal(f.service.verifyAll().ok,true,'The immutable v2 verifier misses incomplete temporal source evidence; the current prewrite verifier must reject it');
  }finally {f.service.close();}
  deleteMode(path);
  const before=fileHash(path),entries=await readdir(directory);
  assert.throws(()=>new FinanceService(path),error=>error.code==='INTEGRITY_FAILED');
  assert.equal(fileHash(path),before,'Legacy temporal rejection must occur before journal-mode or migration writes');
  assert.deepEqual(await readdir(directory),entries);
  for(const suffix of ['-wal','-shm'])assert.equal(existsSync(path+suffix),false);
  }
});
