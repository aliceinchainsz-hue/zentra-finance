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
import { SCHEMA_VERSION, verifySchema } from '../src/core/schema.mjs';
import { PROOF_COLUMNS, proofReference, readProof, proofOwner } from '../src/core/proof-storage.mjs';
import { createBackupFromPath, restoreBackup } from '../scripts/storage.mjs';

const COMPANY='orders-integrity-company';
const hash=bytes=>createHash('sha256').update(bytes).digest('hex');
const fileHash=path=>hash(readFileSync(path));
const canonical=value=>value&&typeof value==='object'
  ?Array.isArray(value)?'['+value.map(canonical).join(',')+']'
    :'{'+Object.keys(value).sort().map(key=>JSON.stringify(key)+':'+canonical(value[key])).join(',')+'}'
  :JSON.stringify(value);

async function owned(t) {
  const prefix='finance-orders-source-integrity-';
  const directory=await mkdtemp(join(tmpdir(),prefix));
  t.after(async()=>{
    assert.equal(dirname(resolve(directory)),resolve(tmpdir()));
    assert.ok(basename(directory).startsWith(prefix));
    await rm(directory,{recursive:true,force:true});
  });
  return directory;
}

function fixture(path) {
  const service=new FinanceService(path),createdAt='2026-10-01T00:00:00.000Z';
  // The isolated operator is never authenticated. Fixed format-valid synthetic
  // credential bytes permit source validation without external credential setup.
  service._transaction(()=>{
    service._run('INSERT INTO tenants(id,name) VALUES(?,?)','orders-integrity-tenant','Synthetic order integrity tenant');
    service._run('INSERT INTO users(id,tenant_id,username,name,role,password_salt,password_hash) VALUES(?,?,?,?,?,?,?)',
      'orders-integrity-user','orders-integrity-tenant','synthetic-orders-integrity@invalid','Synthetic operator','admin','00112233445566778899aabbccddeeff','0'.repeat(128));
    service._installCompany(COMPANY,'orders-integrity-tenant','Synthetic order integrity company',createdAt);
    service._run('INSERT INTO memberships(user_id,company_id) VALUES(?,?)','orders-integrity-user',COMPANY);
    for(const [id,kind] of [['orders-integrity-customer','customer'],['orders-integrity-supplier','supplier']])
      service._run('INSERT INTO parties(id,company_id,code,name,kind,created_at) VALUES(?,?,?,?,?,?)',id,COMPANY,id,id,kind,createdAt);
    service._captureAccessBaselines();
    service._captureReconciliationBaselines(COMPANY);
  });
  const admin=service.getUser('orders-integrity-user');
  const command=(action,input,key=randomUUID())=>service.command(admin,COMPANY,action,input,key);
  const read=(resource,params={})=>service.read(admin,COMPANY,resource,params);
  const product=command('product.create',{code:'SYNTHETIC-ORDER-TEMPORAL',name:'Synthetic order source integrity fixture',unit:'adet'});
  const order=command('order.create',{kind:'sale',number:'SOURCE-ORDER',partyId:'orders-integrity-customer',date:'2026-10-01',expectedDate:'2026-10-31',
    lines:[{productId:product.id,description:'Synthetic source-bound order',quantity:'2',unitPrice:'5',taxRate:'0'}]});
  const orderLine=service._get('SELECT * FROM order_lines WHERE company_id=? AND order_id=?',COMPANY,order.id);
  assert.ok(orderLine?.id,'The source order must have its immutable line');
  function receipt(financialDate) {
    const buy=command('document.post',{kind:'purchase',number:'SOURCE-PURCHASE',partyId:'orders-integrity-supplier',date:financialDate,dueDate:'2026-10-31',
      lines:[{productId:product.id,description:'Synthetic physical inventory source',quantity:'4',unitPrice:'5',taxRate:'0'}]});
    const line=service._get('SELECT * FROM document_lines WHERE document_id=?',buy.id);
    return command('stock.receipt.post',{documentId:buy.id,number:'SOURCE-RECEIPT',date:financialDate,lines:[{documentLineId:line.id,quantity:'4'}]});
  }
  return {service,command,read,product,order,orderLine,receipt};
}

function journalAmounts(db) {
  const statement=db.prepare('SELECT id,journal_id,account_code,debit,credit,party_id,cash_account_id FROM journal_lines ORDER BY id');
  statement.setReadBigInts(true);
  return statement.all();
}

function coherentSourceMutation(service,mutate) {
  const db=service.db,before=journalAmounts(db);
  const guards=db.prepare("SELECT name,sql FROM sqlite_schema WHERE type='trigger' ORDER BY name").all();
  // Model an already-corrupt imported file under full local file access,
  // not an HTTP exploit. Restore the exact registered catalog afterwards.
  db.exec('BEGIN IMMEDIATE');
  try {
    for(const guard of guards)db.exec(`DROP TRIGGER "${guard.name}"`);
    // This fixture models a coherently rewritten imported file. Materialize
    // exact original proof text before its semantic edits; otherwise rehashing
    // a storage reference would accidentally break the audit-chain premise.
    for(const [table,columns]of Object.entries(PROOF_COLUMNS))for(const row of db.prepare(`SELECT rowid AS proof_rowid,* FROM "${table}"`).all())for(const column of columns)if(proofReference(row[column])) {
      const original=readProof(db,row[column],proofOwner(db,table,row));
      db.prepare(`UPDATE "${table}" SET "${column}"=? WHERE rowid=?`).run(original,row.proof_rowid);
    }
    db.exec('DELETE FROM proof_objects');
    mutate(db);
    let previous='0'.repeat(64);
    for(const row of db.prepare('SELECT * FROM audit ORDER BY id').all()) {
      const event={tenantId:row.tenant_id,companyId:row.company_id,actorId:row.actor_id,action:row.action,entityType:row.entity_type,entityId:row.entity_id,
        occurredAt:row.occurred_at,payload:row.payload,prevHash:previous};
      const current=hash(canonical(event));
      db.prepare('UPDATE audit SET prev_hash=?,hash=? WHERE id=?').run(previous,current,row.id);
      previous=current;
    }
    for(const guard of guards)db.exec(guard.sql+';');
    db.exec('COMMIT');
  }catch(error){db.exec('ROLLBACK');throw error;}
  assert.equal(db.prepare('PRAGMA user_version').get().user_version,SCHEMA_VERSION,'This independent source fixture uses the current registered target schema');
  assert.equal(verifySchema(db,{version:SCHEMA_VERSION}).ok,true,'Exact registered guards must be intact');
  assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(),[]);
  assert.deepEqual(journalAmounts(db),before,'No persisted debit, credit, party or cash amount changed');
  assert.equal(service._verifyAudit().ok,true,'Rejection must come from source semantics, not a broken audit hash chain');
}

function rewriteEventDate(service,eventId,changedDate,originalInput,key) {
  const rewrite=value=>{
    if(!value||typeof value!=='object')return value;
    if(Array.isArray(value))return value.map(rewrite);
    const result=Object.fromEntries(Object.entries(value).map(([name,item])=>[name,rewrite(item)]));
    if(result.id===eventId)result.date=changedDate;
    return result;
  };
  coherentSourceMutation(service,db=>{
    assert.equal(db.prepare('UPDATE order_events SET date=? WHERE id=?').run(changedDate,eventId).changes,1);
    for(const row of db.prepare('SELECT id,payload FROM audit').all())
      db.prepare('UPDATE audit SET payload=? WHERE id=?').run(canonical(rewrite(JSON.parse(row.payload))),row.id);
    for(const row of db.prepare('SELECT id,payload FROM outbox').all())
      db.prepare('UPDATE outbox SET payload=? WHERE id=?').run(canonical(rewrite(JSON.parse(row.payload))),row.id);
    for(const row of db.prepare('SELECT rowid AS ordinal,response FROM idempotency').all())
      db.prepare('UPDATE idempotency SET response=? WHERE rowid=?').run(JSON.stringify(rewrite(JSON.parse(row.response))),row.ordinal);
    assert.equal(db.prepare("UPDATE idempotency SET payload_hash=? WHERE company_id=? AND action='order.reserve' AND key=?")
      .run(hash(canonical({...originalInput,date:changedDate})),COMPANY,key).changes,1);
  });
}

function deleteMode(path) {
  const db=new DatabaseSync(path);
  try {db.exec('PRAGMA journal_mode=DELETE;');}finally {db.close();}
}

async function rejectedEntrypoints(directory,path) {
  deleteMode(path);
  const before=fileHash(path),initialEntries=await readdir(directory);
  for(const suffix of ['-wal','-shm'])assert.equal(existsSync(path+suffix),false);
  assert.throws(()=>new FinanceService(path),error=>error.code==='INTEGRITY_FAILED',
    'Current-version corrupt source must fail before write-affecting PRAGMA');
  assert.equal(fileHash(path),before,'Rejected startup must leave the original source bytes intact');
  assert.deepEqual(await readdir(directory),initialEntries,'Rejected startup must not create source sidecars');
  const backupDirectory=join(directory,basename(path)+'.rejected-backups');
  assert.throws(()=>createBackupFromPath(path,{directory:backupDirectory}));
  assert.equal(fileHash(path),before,'Read-only backup validation must preserve its corrupt source');
  assert.deepEqual(await readdir(backupDirectory),[],'Rejected snapshot must not remain as an accepted backup');
  const manifestPath=join(directory,basename(path)+'.manifest.json'),targetPath=join(directory,basename(path)+'.restore.sqlite');
  writeFileSync(manifestPath,JSON.stringify({format:'finance-workbench-backup-v1',id:'synthetic-order-source',schemaVersion:SCHEMA_VERSION,file:basename(path),sha256:before}),{flag:'wx'});
  assert.throws(()=>restoreBackup({backupPath:path,manifestPath,targetPath}));
  assert.equal(fileHash(path),before,'Rejected restore must preserve its original source bytes');
  for(const candidate of [targetPath,targetPath+'-wal',targetPath+'-shm'])assert.equal(existsSync(candidate),false,'Rejected restore must remove only its new owned target');
  for(const suffix of ['-wal','-shm'])assert.equal(existsSync(path+suffix),false,'Read-only source must have no WAL/SHM afterwards');
}

test('coherent current-schema reservation before the receipt funding it fails source verification, startup, backup and restore without modifying its source',async t=>{
  const directory=await owned(t),path=join(directory,'future-funded-reservation.sqlite');
  const f=fixture(path);
  try {
    f.receipt('2026-10-05');
    const reserveInput={id:f.order.id,date:'2026-10-06',reason:'Synthetic reserved source',lines:[{orderLineId:f.orderLine.id,quantity:'2'}]},key=randomUUID();
    f.command('order.reserve',reserveInput,key);
    const event=f.service._get("SELECT * FROM order_events WHERE company_id=? AND order_id=? AND kind='reserve'",COMPANY,f.order.id);
    assert.ok(event?.id);
    assert.equal(f.service.verifyAll().ok,true,'The original source must be accepted before controlled corruption');
    rewriteEventDate(f.service,event.id,'2026-10-04',reserveInput,key);
    const result=f.service.verifyAll();
    assert.equal(result.ok,false,'A future receipt cannot fund an earlier-dated reservation');
    assert.ok(result.errors.some(error=>/date|chronolog|temporal/iu.test(error)),JSON.stringify(result.errors));
  }finally {f.service.close();}
  await rejectedEntrypoints(directory,path);
});

test('missing zero-journal release audit and coherently borrowed fulfillment or journal actors fail source verification and all file entrypoints despite valid audit chains',async t=>{
  const directory=await owned(t);
  // Three distinct corrupt-source fixtures share this acceptance group. They are
  // not counted as extra tests or extra runtime executions.
  for(const variant of ['missing-release-audit','borrowed-fulfillment-actor','borrowed-journal-actor']) {
  const path=join(directory,variant+'.sqlite');
  const f=fixture(path);
  try {
    f.receipt('2026-10-01');
    f.command('order.reserve',{id:f.order.id,date:'2026-10-02',reason:'Synthetic reserve before release',lines:[{orderLineId:f.orderLine.id,quantity:'2'}]});
    if(variant==='missing-release-audit') {
    f.command('order.release',{id:f.order.id,date:'2026-10-03',reason:'Synthetic zero-journal release',lines:[{orderLineId:f.orderLine.id,quantity:'1'}]});
    const event=f.service._get("SELECT * FROM order_events WHERE company_id=? AND order_id=? AND kind='release'",COMPANY,f.order.id);
    assert.ok(event?.id);
    assert.equal(event.document_id,null);
    assert.equal(event.stock_movement_id,null);
    assert.equal(f.service.verifyAll().ok,true,'The original source must be accepted before audit omission');
    coherentSourceMutation(f.service,db=>{
      assert.equal(db.prepare("DELETE FROM audit WHERE action='order.release' AND entity_id=?").run(event.id).changes,1,
        'Exactly the independent release source command audit is omitted');
    });
    const result=f.service.verifyAll();
    assert.equal(result.ok,false,'A hash-valid remaining chain cannot substitute for a required command source');
    assert.ok(result.errors.some(error=>/audit|source/iu.test(error)),JSON.stringify(result.errors));
    } else {
      const otherActor=f.service.accessCommand(f.service.getUser('orders-integrity-user'),'user.create',{
        username:'synthetic-orders-other@synthetic.local',name:'Synthetic other operator',role:'accountant',password:'Synthetic-Other-Operator',
        companyIds:[COMPANY],reason:'Create an independently authorized actor for the coherent source fixture'},randomUUID()).event.targetUserId;
      const fulfillment=f.command('order.fulfill',{id:f.order.id,date:'2026-10-03',dueDate:'2026-10-31',documentNumber:'SOURCE-FULFILL-INVOICE',stockNumber:'SOURCE-FULFILL-DELIVERY',
        lines:[{orderLineId:f.orderLine.id,quantity:'1'}]});
      const journalOnly=variant==='borrowed-journal-actor';
      const sourceIds=new Set((journalOnly?[fulfillment.documentJournalId,fulfillment.stockJournalId]
        :[fulfillment.documentId,fulfillment.stockMovementId,fulfillment.documentJournalId,fulfillment.stockJournalId]).filter(Boolean));
      const rewrite=value=>{
        if(!value||typeof value!=='object')return value;
        if(Array.isArray(value))return value.map(rewrite);
        const result=Object.fromEntries(Object.entries(value).map(([name,item])=>[name,rewrite(item)]));
        if(sourceIds.has(result.id)&&Object.hasOwn(result,'createdBy'))result.createdBy=otherActor;
        return result;
      };
      assert.equal(f.service.verifyAll().ok,true,'The original source must be accepted before the coherent actor rewrite');
      coherentSourceMutation(f.service,db=>{
        if(!journalOnly) {
          assert.equal(db.prepare('UPDATE documents SET created_by=? WHERE id=?').run(otherActor,fulfillment.documentId).changes,1);
          assert.equal(db.prepare('UPDATE stock_movements SET created_by=? WHERE id=?').run(otherActor,fulfillment.stockMovementId).changes,1);
          assert.equal(db.prepare("UPDATE audit SET actor_id=? WHERE (action='document.post' AND entity_id=?) OR (action='stock.delivery.post' AND entity_id=?)")
            .run(otherActor,fulfillment.documentId,fulfillment.stockMovementId).changes,2);
        }
        assert.equal(db.prepare('UPDATE journals SET created_by=? WHERE id IN (?,?)')
          .run(otherActor,fulfillment.documentJournalId,fulfillment.stockJournalId).changes,2);
        for(const row of db.prepare('SELECT id,payload FROM audit').all())
          db.prepare('UPDATE audit SET payload=? WHERE id=?').run(canonical(rewrite(JSON.parse(row.payload))),row.id);
        for(const row of db.prepare('SELECT id,payload FROM outbox').all())
          db.prepare('UPDATE outbox SET payload=? WHERE id=?').run(canonical(rewrite(JSON.parse(row.payload))),row.id);
        for(const row of db.prepare('SELECT rowid AS ordinal,response FROM idempotency').all())
          db.prepare('UPDATE idempotency SET response=? WHERE rowid=?').run(JSON.stringify(rewrite(JSON.parse(row.response))),row.ordinal);
      });
      assert.equal(f.service._get('SELECT created_by FROM order_events WHERE id=?',fulfillment.id).created_by,'orders-integrity-user',
        'The parent fulfillment command actor remains the original authorized operator');
      const sourceActor=journalOnly?'orders-integrity-user':otherActor;
      assert.equal(f.service._get('SELECT created_by FROM documents WHERE id=?',fulfillment.documentId).created_by,sourceActor);
      assert.equal(f.service._get('SELECT created_by FROM stock_movements WHERE id=?',fulfillment.stockMovementId).created_by,sourceActor);
      for(const journalId of [fulfillment.documentJournalId,fulfillment.stockJournalId])
        assert.equal(f.service._get('SELECT created_by FROM journals WHERE id=?',journalId).created_by,otherActor);
      if(journalOnly)for(const [action,entityId] of [['document.post',fulfillment.documentId],['stock.delivery.post',fulfillment.stockMovementId]])
        assert.equal(f.service._get('SELECT actor_id FROM audit WHERE action=? AND entity_id=?',action,entityId).actor_id,'orders-integrity-user',
          'The ordinary financial command audit remains bound to the original operator; only journal creator metadata is corrupted');
      const result=f.service.verifyAll();
      assert.equal(result.ok,false,journalOnly?'The monetary journals cannot claim another actor while their atomic source and command audits retain the original operator'
        :'An order fulfillment cannot coherently borrow another operator\'s ordinary invoice and stock source');
      assert.ok(result.errors.some(error=>/creator|actor/iu.test(error)),JSON.stringify(result.errors));
    }
  }finally {f.service.close();}
  await rejectedEntrypoints(directory,path);
  }
});
