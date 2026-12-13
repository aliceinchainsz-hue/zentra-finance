import {mkdtemp} from './support/fixture-paths.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import {readFile, writeFile, copyFile, readdir, rm} from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { FinanceService } from './support/fixture-service.mjs';
import { FinanceService as VersionSevenService } from './artifacts/closure-baseline-v0110-20261004/src/core/service.mjs';
import { FinanceService as VersionFiveService } from './artifacts/reconciliation-baseline-v061-20261003/src/core/service.mjs';
import { SCHEMA_VERSION, verifySchema } from '../src/core/schema.mjs';
import { restoreBackup } from '../scripts/storage.mjs';
import { persisted } from './orders-helpers.mjs';
import { reconciliationCounts, exactCents, independentLedgerBalance } from './reconciliation-helpers.mjs';

const COMPANY='demo-company',AS_OF='2026-10-03',END='2026-12-31';
const hash=value=>createHash('sha256').update(value).digest('hex');
const stringify=value=>JSON.stringify(value,(_key,item)=>typeof item==='bigint'?{integer:item.toString()}:item);
const canonical=value=>value===null||typeof value!=='object'?JSON.stringify(value):Array.isArray(value)?'['+value.map(canonical).join(',')+']':'{'+Object.keys(value).sort().map(key=>JSON.stringify(key)+':'+canonical(value[key])).join(',')+'}';

async function owned(t) {
  const directory=await mkdtemp(path.join(os.tmpdir(),'finance-reconciliation-backup-')),opened=new Set();
  const open=(file,Service=FinanceService)=>{const service=new Service(file);opened.add(service);return service;};
  const close=service=>{service.close();opened.delete(service);};
  t.after(async()=>{
    try {for(const service of opened)service.close();}
    finally {
      assert.equal(path.dirname(path.resolve(directory)),path.resolve(os.tmpdir()));
      assert.ok(path.basename(directory).startsWith('finance-reconciliation-backup-'));
      await rm(directory,{recursive:true,force:true});
    }
  });
  return {directory,open,close};
}

function cli(name,args,directory,env={},success=true) {
  const result=spawnSync(process.execPath,[fileURLToPath(new URL(`../scripts/${name}.mjs`,import.meta.url)),...args],{
    cwd:directory,env:{...process.env,...env},encoding:'utf8',timeout:20000,windowsHide:true,maxBuffer:4*1024*1024,
  });
  assert.equal(result.error,undefined,`${name} CLI must complete`);
  if(!success){assert.notEqual(result.status,0);return result;}
  assert.equal(result.status,0,`${name} CLI failed: ${result.stderr}`);
  return JSON.parse(result.stdout);
}

function tableProjection(service,columns) {
  const selected=columns??new Map(service.db.prepare("SELECT name FROM sqlite_schema WHERE type='table' ORDER BY name").all()
    .map(row=>[row.name,service.db.prepare(`PRAGMA table_info("${row.name}")`).all().map(column=>column.name)]));
  return Object.fromEntries([...selected].map(([table,names])=>{
    const statement=service.db.prepare(`SELECT ${names.map(name=>`"${name}"`).join(',')} FROM "${table}"${columns&&table==='schema_migrations'?' WHERE version<=5':''}`);
    statement.setReadBigInts(true);
    return [table,statement.all().map(stringify).sort()];
  }));
}

function capture(service) {
  const admin=service.getUser('admin-user'),read=(resource,params={})=>service.read(admin,COMPANY,resource,params);
  const reconciliations=read('reconciliations');
  return {stored:tableProjection(service),storedSha256:hash(stringify(tableProjection(service))),counts:reconciliationCounts(service),
    views:persisted({reconciliations,reconciliationDetails:reconciliations.map(row=>read('reconciliation',{id:row.id})),
      periods:read('periods'),readiness:read('period-readiness',{id:`${COMPANY}-2026`}),
      documents:read('documents').map(row=>read('document',{id:row.id})),payments:read('payments'),
      journals:read('journals').map(row=>read('journal',{id:row.id})),trial:read('trial-balance'),overview:read('overview'),audit:read('audit'),
      customer:read('party-ledger',{partyId:'demo-customer'}),supplier:read('party-ledger',{partyId:'demo-supplier'}),bank:read('cash-ledger',{cashAccountId:'demo-bank'}),
      history:[AS_OF,END].map(asOf=>({asOf,trial:read('trial-balance',{asOf}),customer:read('party-ledger',{partyId:'demo-customer',asOf}),bank:read('cash-ledger',{cashAccountId:'demo-bank',asOf})})),
    })};
}

function liveGraph(service) {
  service.seedDemo();const admin=service.getUser('admin-user');let next=0;
  const read=(resource,params={})=>service.read(admin,COMPANY,resource,params);
  const command=(action,input,key=`reconciliation-backup-${++next}`)=>service.command(admin,COMPANY,action,input,key);
  const sale=command('document.post',{kind:'sale',number:'RECON-BACKUP-SALE',partyId:'demo-customer',date:'2026-10-01',dueDate:'2026-10-31',
    lines:[{description:'Synthetic backup sale',quantity:'1',unitPrice:'1000',taxRate:'20'}]});
  const purchase=command('document.post',{kind:'purchase',number:'RECON-BACKUP-PURCHASE',partyId:'demo-supplier',date:'2026-10-01',dueDate:'2026-10-31',
    lines:[{description:'Synthetic backup purchase',quantity:'1',unitPrice:'500',taxRate:'20'}]});
  command('payment.post',{documentId:sale.id,cashAccountId:'demo-bank',date:AS_OF,number:'RECON-BACKUP-RECEIPT',amount:'400'});
  command('payment.post',{documentId:purchase.id,cashAccountId:'demo-bank',date:AS_OF,number:'RECON-BACKUP-PAYMENT',amount:'250'});
  const create=(kind,targetId,declaredBalance,asOf=AS_OF,key)=>{
    const preview=read('reconciliation-preview',{kind,targetId,asOf});
    assert.equal(independentLedgerBalance(preview.rows),exactCents(preview.balance));
    const input={kind,targetId,asOf,declaredBalance,reason:'Synthetic independent external statement',expectedSnapshot:preview.sourceDigest};
    return {record:command('reconciliation.create',input,key),input,key};
  };
  const confirm=(record,key)=>{const input={id:record.id,reason:'Synthetic backup confirmation',expectedSnapshot:record.sourceDigest};return {receipt:command('reconciliation.confirm',input,key),input,key};};
  const customer=create('party','demo-customer','800.00',AS_OF,'recon-backup-customer-create');
  assert.equal(customer.record.ledgerBalance,'800.00');
  const confirmed=confirm(customer.record,'recon-backup-customer-confirm');
  const draft=create('party','demo-supplier','-351.00',AS_OF,'recon-backup-supplier-created');
  assert.equal(draft.record.ledgerBalance,'-350.00');assert.equal(draft.record.difference,'1.00');
  const withdrawn=create('cash','demo-cash','0.00',AS_OF,'recon-backup-cash-create');
  command('reconciliation.void',{id:withdrawn.record.id,reason:'Synthetic withdrawn statement'},'recon-backup-cash-void');
  const closing=[];
  for(const [kind,targetId,balance] of [['party','demo-customer','800.00'],['party','demo-supplier','-350.00'],['cash','demo-bank','20150.00']]) {
    const created=create(kind,targetId,balance,END);assert.equal(created.record.ledgerBalance,balance);confirm(created.record);closing.push(created.record);
  }
  const readiness=read('period-readiness',{id:`${COMPANY}-2026`});assert.equal(readiness.ready,true);assert.deepEqual(readiness.blockers,[]);
  assert.deepEqual(readiness.requirements.map(row=>[row.kind,row.targetId,row.ledgerBalance]).sort(),
    [['cash','demo-bank','20150.00'],['party','demo-customer','800.00'],['party','demo-supplier','-350.00']]);
  const closeInput={id:`${COMPANY}-2026`,reason:'Synthetic reviewed backup period close',expectedSnapshot:readiness.snapshotId},closeKey='recon-backup-period-close';
  const closeReceipt=command('period.review-close',closeInput,closeKey);
  assert.equal(closeReceipt.status,'closed');assert.equal(closeReceipt.review.readinessDigest,readiness.snapshotId);
  assert.equal(read('reconciliation',{id:customer.record.id}).status,'confirmed');
  assert.equal(read('reconciliation',{id:draft.record.id}).status,'created');
  assert.equal(read('reconciliation',{id:withdrawn.record.id}).status,'void');
  assert.equal(read('trial-balance').difference,'0.00');assert.equal(read('overview').cashBalance,'20150.00');
  assert.equal(service.verifyAll().ok,true);
  return {customer,confirmed,draft,withdrawn,closing,closeInput,closeKey,closeReceipt};
}

test('real CLI backup and new-target restore retain created, confirmed and void reconciliation source graphs, reviewed closure and exact cached receipts across restart',async t=>{
  const f=await owned(t),sourcePath=path.join(f.directory,'source.sqlite'),service=f.open(sourcePath),graph=liveGraph(service),expected=capture(service);
  const originalAuditHead=service.verifyAll().audit.lastHash;f.close(service);
  const sourceBytes=await readFile(sourcePath),sourceHash=hash(sourceBytes);
  const backup=cli('backup',[],f.directory,{FINANCE_DB:sourcePath});
  assert.equal(backup.schemaVersion,SCHEMA_VERSION);assert.equal(backup.verificationSchemaVersion,SCHEMA_VERSION);assert.equal(backup.migratedForVerification,false);assert.equal(backup.integrity.ok,true);
  const backupBytes=await readFile(backup.backupPath),manifestBytes=await readFile(backup.manifestPath),manifest=JSON.parse(manifestBytes);
  assert.equal(hash(backupBytes),backup.sha256);assert.equal(manifest.sha256,backup.sha256);assert.deepEqual(await readFile(sourcePath),sourceBytes);
  const targetPath=path.join(f.directory,'isolated-restore','restored.sqlite'),restored=cli('restore',[backup.backupPath,backup.manifestPath,targetPath],f.directory);
  assert.equal(restored.ok,true);assert.equal(restored.sourceId,backup.id);assert.equal(restored.restoredSchemaVersion,SCHEMA_VERSION);assert.equal(restored.migrated,false);assert.equal(restored.integrity.ok,true);
  for(const file of [sourcePath,targetPath,targetPath]) {
    const app=f.open(file),admin=app.getUser('admin-user');
    assert.deepEqual(capture(app),expected,'Every stored source, audit, outbox, receipt and historical/current report survives');
    assert.equal(app.verifyAll().audit.lastHash,originalAuditHead);
    for(const record of graph.closing)assert.equal(app.read(admin,COMPANY,'reconciliation',{id:record.id}).freshness.isCurrent,true);
    assert.deepEqual(app.command(admin,COMPANY,'reconciliation.confirm',graph.confirmed.input,graph.confirmed.key),graph.confirmed.receipt);
    assert.deepEqual(app.command(admin,COMPANY,'period.review-close',graph.closeInput,graph.closeKey),graph.closeReceipt);
    assert.deepEqual(capture(app),expected,'Cached historic receipts add no records after period close');assert.equal(app.verifyAll().ok,true);f.close(app);
  }
  assert.equal(hash(await readFile(sourcePath)),sourceHash);assert.deepEqual(await readFile(backup.backupPath),backupBytes);assert.deepEqual(await readFile(backup.manifestPath),manifestBytes);
});

test('genuine version-five CLI snapshot remains byte-identical while isolated restore registers version-six foundations and preserves the old closed-period receipt',async t=>{
  const f=await owned(t),sourcePath=path.join(f.directory,'genuine-v5.sqlite'),legacy=f.open(sourcePath,VersionFiveService);
  legacy.seedDemo();const admin=legacy.getUser('admin-user'),closeInput={id:`${COMPANY}-2026`},closeKey='genuine-v5-backup-closed';
  const closeReceipt=legacy.command(admin,COMPANY,'period.close',closeInput,closeKey);
  assert.equal(legacy.verifyAll().ok,true);assert.equal(legacy.db.prepare('PRAGMA user_version').get().user_version,5);
  const columns=new Map(legacy.db.prepare("SELECT name FROM sqlite_schema WHERE type='table' ORDER BY name").all().map(row=>[row.name,legacy.db.prepare(`PRAGMA table_info("${row.name}")`).all().map(column=>column.name)]));
  const expected=tableProjection(legacy,columns),closed=legacy.db.prepare('SELECT * FROM periods WHERE id=?').get(closeInput.id);f.close(legacy);
  const sourceBytes=await readFile(sourcePath),backup=cli('backup',[],f.directory,{FINANCE_DB:sourcePath});
  assert.equal(backup.schemaVersion,5);assert.equal(backup.verificationSchemaVersion,SCHEMA_VERSION);assert.equal(backup.migratedForVerification,true);assert.equal(backup.integrity.ok,true);
  assert.deepEqual(await readFile(sourcePath),sourceBytes);const backupBytes=await readFile(backup.backupPath);assert.equal(hash(backupBytes),backup.sha256);
  const targetPath=path.join(f.directory,'migrated-isolated.sqlite'),restored=cli('restore',[backup.backupPath,backup.manifestPath,targetPath],f.directory);
  assert.equal(restored.sourceSchemaVersion,5);assert.equal(restored.restoredSchemaVersion,SCHEMA_VERSION);assert.equal(restored.migrated,true);
  for(let restart=0;restart<2;restart++) {
    const app=f.open(targetPath),actor=app.getUser('admin-user');assert.deepEqual(tableProjection(app,columns),expected);
    const baseline=app.db.prepare('SELECT snapshot FROM reconciliation_baselines WHERE company_id=?').get(COMPANY),foundation=JSON.parse(baseline.snapshot);
    assert.deepEqual(foundation.journalIds,['demo-opening-journal']);
    assert.deepEqual(foundation.closedPeriods,[{id:closed.id,start:closed.start_date,end:closed.end_date,closedAt:closed.closed_at,closedBy:closed.closed_by}]);
    assert.equal(app.db.prepare('SELECT COUNT(*) AS n FROM period_close_reviews').get().n,0);
    assert.deepEqual(app.command(actor,COMPANY,'period.close',closeInput,closeKey),closeReceipt);
    assert.deepEqual(tableProjection(app,columns),expected);assert.equal(app.verifyAll().ok,true);f.close(app);
  }
  assert.deepEqual(await readFile(sourcePath),sourceBytes);assert.deepEqual(await readFile(backup.backupPath),backupBytes);
});

function guardedMutation(db,trigger,mutate) {
  const definition=db.prepare('SELECT sql FROM sqlite_schema WHERE name=?').get(trigger)?.sql;assert.ok(definition);
  db.exec(`DROP TRIGGER "${trigger}"`);try{mutate();}finally{db.exec(definition+';');}
}
async function absent(file) {await assert.rejects(readFile(file),{code:'ENOENT'});}

test('catalog-valid omitted reconciliation sources and forged closed review proofs are rejected despite recomputed backup checksums without source rewrites or surviving restore targets',async t=>{
  // Keep this original omitted-full-snapshot corruption case on an actual v7
  // producer. Schema8 recipe tampering has separate exact-anchor/order tests.
  const f=await owned(t),sourcePath=path.join(f.directory,'valid-source.sqlite'),service=new VersionSevenService(sourcePath),graph=liveGraph(service);service.close();
  const sourceBytes=await readFile(sourcePath),backup=cli('backup',[],f.directory,{FINANCE_DB:sourcePath}),manifest=JSON.parse(await readFile(backup.manifestPath,'utf8'));
  for(const variant of ['omitted-source','forged-review']) {
    const damagedPath=path.join(f.directory,variant+'.sqlite');await copyFile(backup.backupPath,damagedPath);
    const db=new DatabaseSync(damagedPath);
    try {
      db.exec('PRAGMA journal_mode=DELETE;');
      if(variant==='omitted-source') {
        const row=db.prepare('SELECT source_snapshot FROM reconciliations WHERE id=?').get(graph.customer.record.id),snapshot=JSON.parse(row.source_snapshot);
        assert.ok(snapshot.rows.length>=2);snapshot.rows=snapshot.rows.slice(1);const source=canonical(snapshot);
        guardedMutation(db,'reconciliation_no_update',()=>db.prepare('UPDATE reconciliations SET source_snapshot=?,source_digest=? WHERE id=?').run(source,hash(source),graph.customer.record.id));
      } else {
        const row=db.prepare('SELECT readiness_snapshot FROM period_close_reviews WHERE id=?').get(graph.closeReceipt.review.id),snapshot=JSON.parse(row.readiness_snapshot);
        assert.equal(snapshot.ready,true);assert.ok(snapshot.requirements.length>=3);snapshot.requirements=[];snapshot.sourceSnapshot.rows=[];
        const source=canonical(snapshot);guardedMutation(db,'period_review_no_update',()=>db.prepare('UPDATE period_close_reviews SET readiness_snapshot=?,readiness_digest=? WHERE id=?').run(source,hash(source),graph.closeReceipt.review.id));
      }
      assert.equal(verifySchema(db,{version:7}).ok,true,'Frozen canonical guards are restored; rejection must concern sources');
      assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(),[]);
    } finally {db.close();}
    const damagedBytes=await readFile(damagedPath),damagedHash=hash(damagedBytes),entries=(await readdir(f.directory)).sort();
    assert.throws(()=>new FinanceService(damagedPath),error=>error.code==='INTEGRITY_FAILED');
    assert.deepEqual(await readFile(damagedPath),damagedBytes);assert.deepEqual((await readdir(f.directory)).sort(),entries);
    cli('backup',[],f.directory,{FINANCE_DB:damagedPath},false);assert.equal(hash(await readFile(damagedPath)),damagedHash);
    const manifestPath=path.join(f.directory,variant+'.manifest.json');await writeFile(manifestPath,JSON.stringify({...manifest,file:path.basename(damagedPath),sha256:damagedHash}));
    const targetPath=path.join(f.directory,'rejected-'+variant+'.sqlite');
    assert.throws(()=>restoreBackup({backupPath:damagedPath,manifestPath,targetPath}));
    for(const file of [targetPath,targetPath+'-wal',targetPath+'-shm'])await absent(file);
    assert.deepEqual(await readFile(damagedPath),damagedBytes);assert.deepEqual(await readFile(sourcePath),sourceBytes);
  }
  assert.equal(hash(await readFile(backup.backupPath)),backup.sha256);
});
