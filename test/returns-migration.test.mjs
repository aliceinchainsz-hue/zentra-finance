import {mkdtemp} from './support/fixture-paths.mjs';
import {MIGRATION_CHAIN} from './support/schema-version.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { createHash } from 'node:crypto';
import {readdir, rm} from 'node:fs/promises';
import {existsSync, readFileSync, writeFileSync} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve, dirname, basename } from 'node:path';
import { FinanceService as VersionTwoService } from './artifacts/returns-baseline-v030-20261003/src/core/service.mjs';
import { schemaDefinition as versionTwoDefinition } from './artifacts/returns-baseline-v030-20261003/src/core/schema.mjs';
import { FinanceService } from './support/fixture-service.mjs';
import { SCHEMA_VERSION, schemaDefinition, verifySchema } from '../src/core/schema.mjs';
import { createBackupFromPath, restoreBackup } from '../scripts/storage.mjs';

const COMPANY='demo-company';
const hash=bytes=>createHash('sha256').update(bytes).digest('hex');
const stringify=value=>JSON.stringify(value,(_key,item)=>typeof item==='bigint'?{integer:item.toString()}:item);
const fileHash=path=>hash(readFileSync(path));
async function owned(t) {
  const directory=await mkdtemp(join(tmpdir(),'finance-returns-migration-'));
  t.after(async()=>{
    assert.equal(dirname(resolve(directory)),resolve(tmpdir())); assert.ok(basename(directory).startsWith('finance-returns-migration-'));
    await rm(directory,{recursive:true,force:true});
  }); return directory;
}
function statement(db,sql) { const result=db.prepare(sql);result.setReadBigInts(true);return result; }
function originalState(db) {
  const columns=new Map(db.prepare("SELECT name FROM sqlite_schema WHERE type='table' ORDER BY name").all()
    .map(row=>[row.name,db.prepare(`PRAGMA table_info("${row.name}")`).all().map(column=>column.name)]));
  return {columns,rows:stateFor(db,columns)};
}
function stateFor(db,columns,{excludeNew=false}={}) {
  return Object.fromEntries([...columns].map(([table,names])=>{
    const extra=excludeNew?(table==='accounts'?" WHERE code<>'689'":table==='schema_migrations'?' WHERE version<=2':table==='sqlite_sequence'?" WHERE name<>'refunds'":''):'';
    const rows=statement(db,`SELECT ${names.map(name=>`"${name}"`).join(',')} FROM "${table}"${extra}`).all().map(stringify).sort();
    return [table,rows];
  }));
}
function catalog(db) { return db.prepare('SELECT type,name,tbl_name,sql FROM sqlite_schema ORDER BY type,name').all(); }
function fixture(path) {
  // Execute the immutable archived 0.3 implementation against a new synthetic
  // Temp DB. No pre-existing database or personal installation is copied.
  const old=new VersionTwoService(path);let result;
  try {
    old.seedDemo();const admin=old.getUser('admin-user');
    const command=(action,input,key)=>old.command(admin,COMPANY,action,input,key??`legacy-${action}-${crypto.randomUUID()}`);
    const read=(resource,params={})=>old.read(admin,COMPANY,resource,params);
    const product=command('product.create',{code:'RETURN-MIGRATION',name:'Synthetic v2 inventory',unit:'adet'});
    const buy=command('document.post',{kind:'purchase',number:'V2-BUY',partyId:'demo-supplier',date:'2026-10-01',dueDate:'2026-10-31',
      lines:[{productId:product.id,description:'Synthetic old purchase',quantity:'3',unitPrice:'7',taxRate:'20'}]});
    const buyLine=read('document',{id:buy.id}).lines[0];
    const receiptInput={documentId:buy.id,number:'V2-RECEIPT',date:'2026-10-02',lines:[{documentLineId:buyLine.id,quantity:'3'}]};
    const receipt=command('stock.receipt.post',receiptInput,'v2-preserved-receipt');
    const sale=command('document.post',{kind:'sale',number:'V2-SALE',partyId:'demo-customer',date:'2026-10-02',dueDate:'2026-10-31',
      lines:[{productId:product.id,description:'Synthetic old sale',quantity:'2',unitPrice:'10',taxRate:'20'}]});
    const saleLine=read('document',{id:sale.id}).lines[0];
    command('payment.post',{documentId:sale.id,cashAccountId:'demo-bank',date:'2026-10-03',number:'V2-PAID',amount:'24'});
    const delivery=command('stock.delivery.post',{documentId:sale.id,number:'V2-DELIVERY',date:'2026-10-03',lines:[{documentLineId:saleLine.id,quantity:'2'}]});
    const firstReturn=command('stock.return.post',{deliveryId:delivery.id,number:'V2-RETURN',date:'2026-10-04',reason:'Synthetic old return',lines:[{deliveryLineId:delivery.lines[0].id,quantity:'0.500'}]});
    command('stock.reverse',{id:firstReturn.id,date:'2026-10-05',reason:'Synthetic old return reversal'});
    command('stock.return.post',{deliveryId:delivery.id,number:'V2-ACTIVE-RETURN',date:'2026-10-06',reason:'Synthetic retained customer credit',lines:[{deliveryLineId:delivery.lines[0].id,quantity:'0.250'}]});
    assert.equal(old.verifyAll().ok,true);assert.equal(read('document',{id:sale.id}).outstanding,'-3.00');
    const oldState=originalState(old.db);const oldCatalog=catalog(old.db);
    result={product,receipt,sale,receiptInput,oldState,oldCatalog,auditHead:read('audit')[0].hash};
  } finally {old.close();}
  // Put this owned fixture in DELETE mode, making preflight byte/sidecar tests
  // precise. This is local synthetic DB setup, not an OS or deployment change.
  const db=new DatabaseSync(path);
  try {db.exec('PRAGMA journal_mode=DELETE;');assert.equal(verifySchema(db,{version:2}).ok,true);}
  finally {db.close();}
  return result;
}
function mutate(path,fn) {const db=new DatabaseSync(path);try {fn(db);}finally {db.close();}}
async function prewriteRejected(path,directory,code) {
  const before=fileHash(path);const entries=await readdir(directory);
  assert.throws(()=>new FinanceService(path),error=>error.code===code);
  assert.equal(fileHash(path),before);assert.deepEqual(await readdir(directory),entries);
  assert.equal(existsSync(path+'-wal'),false);assert.equal(existsSync(path+'-shm'),false);
}

test('v2 rebuild and registered current upgrade preserve every old field, stock order, forward reversal pointer, manifest and cached command receipt',async t=>{
  const directory=await owned(t);const path=join(directory,'v2.sqlite');const old=fixture(path);
  assert.equal(schemaDefinition(1).sha256,versionTwoDefinition(1).sha256);
  assert.equal(schemaDefinition(2).sha256,versionTwoDefinition(2).sha256,'The known v2 registry must retain its exact definition');
  const current=new FinanceService(path);
  try {
    assert.equal(current._get('PRAGMA user_version').user_version,BigInt(SCHEMA_VERSION));assert.equal(verifySchema(current.db).ok,true);
    assert.deepEqual(stateFor(current.db,old.oldState.columns,{excludeNew:true}),old.oldState.rows);
    assert.equal(current._get('PRAGMA foreign_keys').foreign_keys,1n);
    assert.deepEqual(current._all('PRAGMA foreign_key_check'),[]);
    assert.deepEqual(current._all('SELECT * FROM sqlite_temp_schema'),[]);
    assert.deepEqual(current._all('SELECT version,from_version FROM schema_migrations ORDER BY version').map(row=>({...row})),MIGRATION_CHAIN);
    const admin=current.getUser('admin-user');
    const replay=current.command(admin,COMPANY,'stock.receipt.post',old.receiptInput,'v2-preserved-receipt');
    assert.deepEqual(replay,old.receipt,'The original JSON receipt is replayed rather than remapped to new DTO fields');
    assert.deepEqual(stateFor(current.db,old.oldState.columns,{excludeNew:true}),old.oldState.rows);
    assert.equal(current.read(admin,COMPANY,'audit')[0].hash,old.auditHead);
    const ledger=current.read(admin,COMPANY,'stock-ledger',{productId:old.product.id});
    assert.equal(ledger.quantity,'1.250');assert.equal(ledger.value,'8.75');
    assert.equal(current.read(admin,COMPANY,'document',{id:old.sale.id}).outstanding,'-3.00');
    assert.ok(current._all('SELECT receipt_id,original_receipt_cost,valuation_variance,allocation_residual FROM stock_movements').every(row=>row.receipt_id===null&&row.original_receipt_cost===0n&&row.valuation_variance===0n&&row.allocation_residual===0n));
    assert.ok(current._all('SELECT receipt_line_id,original_receipt_cost,valuation_variance,allocation_residual FROM stock_lines').every(row=>row.receipt_line_id===null&&row.original_receipt_cost===0n&&row.valuation_variance===0n&&row.allocation_residual===0n));
    assert.equal(current._get('SELECT COUNT(*) AS count FROM refunds').count,0n);
    assert.equal(current._get("SELECT COUNT(*) AS count FROM accounts WHERE code='689'").count,3n);
    assert.throws(()=>current._run("UPDATE schema_migrations SET legacy_sha256=? WHERE version=3",'0'.repeat(64)),/MIGRATION_APPEND_ONLY/u);
    assert.equal(current.verifyAll().ok,true);
  } finally {current.close();}
  const restarted=new FinanceService(path);try {assert.equal(restarted.verifyAll().ok,true);}finally {restarted.close();}
});

test('altered v2 stock guard is rejected before WAL, DDL or any source bytes change',async t=>{
  const directory=await owned(t);const path=join(directory,'v2.sqlite');fixture(path);
  mutate(path,db=>db.exec('DROP TRIGGER stock_line_state;'));
  await prewriteRejected(path,directory,'SCHEMA_INVALID');
});

test('canonical v2 with balanced journals but inconsistent stock source state is rejected by the full prewrite verifier',async t=>{
  const directory=await owned(t);const path=join(directory,'v2.sqlite');const old=fixture(path);
  mutate(path,db=>{
    const guard=db.prepare("SELECT sql FROM sqlite_schema WHERE name='stock_line_no_update'").get().sql;
    db.exec('DROP TRIGGER stock_line_no_update;');
    db.prepare('UPDATE stock_lines SET value_delta=value_delta+1,value_after=value_after+1 WHERE movement_id=?').run(old.receipt.id);
    db.exec(guard+';');assert.equal(verifySchema(db,{version:2}).ok,true);
    assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(),[]);
  });
  await prewriteRejected(path,directory,'INTEGRITY_FAILED');
});

test('a late registered account collision rolls back rebuilt tables, all old rows, v2 manifest and catalog',async t=>{
  const directory=await owned(t);const path=join(directory,'v2.sqlite');fixture(path);
  mutate(path,db=>db.prepare('INSERT INTO accounts(company_id,code,name) VALUES(?,?,?)').run(COMPANY,'689','Synthetic collision must survive'));
  const probe=new DatabaseSync(path);let before,definitions;
  try {before=originalState(probe);definitions=catalog(probe);}finally {probe.close();}
  assert.throws(()=>new FinanceService(path),/UNIQUE constraint failed/u);
  const after=new DatabaseSync(path);
  try {
    assert.equal(after.prepare('PRAGMA user_version').get().user_version,2);
    assert.deepEqual(catalog(after),definitions);assert.deepEqual(stateFor(after,before.columns),before.rows);
    assert.equal(verifySchema(after,{version:2}).ok,true);assert.deepEqual(after.prepare('SELECT * FROM sqlite_temp_schema').all(),[]);
  } finally {after.close();}
});

test('read-only v2 backup preserves source and snapshot bytes while verification and a new restore target safely upgrade to v3',async t=>{
  const directory=await owned(t);const path=join(directory,'v2.sqlite');const old=fixture(path);const before=fileHash(path);
  const backup=createBackupFromPath(path,{directory:join(directory,'backups')});
  assert.equal(backup.schemaVersion,2);assert.equal(backup.verificationSchemaVersion,SCHEMA_VERSION);assert.equal(backup.migratedForVerification,true);
  assert.equal(backup.integrity.ok,true);assert.equal(fileHash(path),before);
  const snapshotHash=fileHash(backup.backupPath);assert.equal(snapshotHash,backup.sha256);
  const raw=new DatabaseSync(backup.backupPath,{readOnly:true});
  try {assert.equal(verifySchema(raw,{version:2}).ok,true);assert.deepEqual(stateFor(raw,old.oldState.columns),old.oldState.rows);}finally {raw.close();}
  const target=join(directory,'restored','new.sqlite');
  const restored=restoreBackup({backupPath:backup.backupPath,manifestPath:backup.manifestPath,targetPath:target});
  assert.equal(restored.sourceSchemaVersion,2);assert.equal(restored.restoredSchemaVersion,SCHEMA_VERSION);assert.equal(restored.migrated,true);assert.equal(restored.integrity.ok,true);
  assert.equal(fileHash(path),before);assert.equal(fileHash(backup.backupPath),snapshotHash);
  const migrated=new FinanceService(target);
  try {assert.deepEqual(stateFor(migrated.db,old.oldState.columns,{excludeNew:true}),old.oldState.rows);assert.equal(migrated.verifyAll().ok,true);}finally {migrated.close();}
});

test('a mislabeled legacy backup and a forged current migration manifest fail closed without source changes or an accidental restore target',async t=>{
  const directory=await owned(t);const path=join(directory,'v2.sqlite');fixture(path);
  const backup=createBackupFromPath(path,{directory:join(directory,'backups')});const sourceHash=fileHash(backup.backupPath);
  const mislabeled=join(directory,'mislabeled.json');
  writeFileSync(mislabeled,JSON.stringify({...backup,schemaVersion:3}),{flag:'wx'});
  const target=join(directory,'must-not-exist','restore.sqlite');
  assert.throws(()=>restoreBackup({backupPath:backup.backupPath,manifestPath:mislabeled,targetPath:target}),error=>error.code==='SCHEMA_INVALID');
  assert.equal(existsSync(dirname(target)),false);assert.equal(fileHash(backup.backupPath),sourceHash);
  const upgraded=new FinanceService(path);upgraded.close();
  mutate(path,db=>{
    db.exec('PRAGMA journal_mode=DELETE;');
    const guard=db.prepare("SELECT sql FROM sqlite_schema WHERE name='schema_migration_no_update'").get().sql;
    db.exec('DROP TRIGGER schema_migration_no_update;');db.prepare('UPDATE schema_migrations SET ddl_sha256=? WHERE version=3').run('0'.repeat(64));db.exec(guard+';');
  });
  await prewriteRejected(path,directory,'SCHEMA_INVALID');
  assert.notEqual(schemaDefinition(2).sha256,schemaDefinition(3).sha256);
});
