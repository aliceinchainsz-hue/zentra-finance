import {mkdtemp} from './support/fixture-paths.mjs';
import {MIGRATION_CHAIN} from './support/schema-version.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { createHash, randomUUID, scryptSync } from 'node:crypto';
import {readdir, rm} from 'node:fs/promises';
import {existsSync, readFileSync} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve, dirname, basename } from 'node:path';
import { FinanceService as VersionThreeService } from './artifacts/orders-baseline-v040-20261003/src/core/service.mjs';
import { schemaDefinition as versionThreeDefinition } from './artifacts/orders-baseline-v040-20261003/src/core/schema.mjs';
import { FinanceService as VersionTwoService } from './artifacts/returns-baseline-v030-20261003/src/core/service.mjs';
import { FinanceService as VersionFourService } from './artifacts/access-baseline-v050-20261003/src/core/service.mjs';
import { FinanceService } from './support/fixture-service.mjs';
import { SCHEMA_VERSION, schemaDefinition, verifySchema, migrate } from '../src/core/schema.mjs';
import { createBackupFromPath, restoreBackup } from '../scripts/storage.mjs';

const COMPANY='demo-company';
const hash=bytes=>createHash('sha256').update(bytes).digest('hex');
const stringify=value=>JSON.stringify(value,(_key,item)=>typeof item==='bigint'?{integer:item.toString()}:item);
const fileHash=path=>hash(readFileSync(path));
const canonical=value=>value===null||typeof value!=='object'?JSON.stringify(value):Array.isArray(value)?'['+value.map(canonical).join(',')+']':'{'+Object.keys(value).sort().map(key=>JSON.stringify(key)+':'+canonical(value[key])).join(',')+'}';
async function owned(t) {
  const directory=await mkdtemp(join(tmpdir(),'finance-orders-migration-'));
  t.after(async()=>{
    assert.equal(dirname(resolve(directory)),resolve(tmpdir()));assert.ok(basename(directory).startsWith('finance-orders-migration-'));
    await rm(directory,{recursive:true,force:true});
  });return directory;
}
function statement(db,sql) {const result=db.prepare(sql);result.setReadBigInts(true);return result;}
function originalState(db) {
  const columns=new Map(db.prepare("SELECT name FROM sqlite_schema WHERE type='table' ORDER BY name").all()
    .map(row=>[row.name,db.prepare(`PRAGMA table_info("${row.name}")`).all().map(column=>column.name)]));
  return {columns,rows:stateFor(db,columns)};
}
function stateFor(db,columns,{sourceVersion=null}={}) {
  return Object.fromEntries([...columns].map(([table,names])=>{
    const extra=sourceVersion===null?'':table==='schema_migrations'?` WHERE version<=${sourceVersion}`:table==='sqlite_sequence'?" WHERE name<>'order_events'":sourceVersion<3&&table==='accounts'?" WHERE code<>'689'":'';
    return [table,statement(db,`SELECT ${names.map(name=>`"${name}"`).join(',')} FROM "${table}"${extra}`).all().map(stringify).sort()];
  }));
}
function catalog(db) {return db.prepare('SELECT type,name,tbl_name,sql FROM sqlite_schema ORDER BY type,name').all();}
function mutate(path,fn) {const db=new DatabaseSync(path);try{fn(db);}finally{db.close();}}
function deleteMode(path) {mutate(path,db=>db.exec('PRAGMA journal_mode=DELETE;'));}
async function prewriteRejected(path,directory,code) {
  const before=fileHash(path),entries=(await readdir(directory)).sort();
  assert.throws(()=>new FinanceService(path),error=>error.code===code);
  assert.equal(fileHash(path),before);assert.deepEqual((await readdir(directory)).sort(),entries);
  assert.equal(existsSync(path+'-wal'),false);assert.equal(existsSync(path+'-shm'),false);
}
function stockFixture(path,{version=3}={}) {
  // Run immutable archived implementations against new synthetic Temp files.
  // This is a real registered v2/v3 source, never a relabeled current database.
  const old=new (version===3?VersionThreeService:VersionTwoService)(path);let result;
  try {
    old.seedDemo();const admin=old.getUser('admin-user');
    const command=(action,input,key)=>old.command(admin,COMPANY,action,input,key??`orders-legacy-${randomUUID()}`);
    const read=(resource,params={})=>old.read(admin,COMPANY,resource,params);
    const product=command('product.create',{code:'ORDER-LEGACY',name:'Synthetic archived inventory',unit:'adet'});
    const buy=command('document.post',{kind:'purchase',number:'ORDER-LEGACY-BUY',partyId:'demo-supplier',date:'2026-10-01',dueDate:'2026-10-31',
      lines:[{productId:product.id,description:'Synthetic preserved purchase',quantity:'3',unitPrice:'7',taxRate:'20'}]});
    command('payment.post',{documentId:buy.id,cashAccountId:'demo-bank',date:'2026-10-02',number:'ORDER-LEGACY-BUY-PAID',amount:'25.20'});
    const buyLine=read('document',{id:buy.id}).lines[0];
    const receiptInput={documentId:buy.id,number:'ORDER-LEGACY-RECEIPT',date:'2026-10-02',lines:[{documentLineId:buyLine.id,quantity:'3'}]};
    const receipt=command('stock.receipt.post',receiptInput,'orders-preserved-receipt');
    const sale=command('document.post',{kind:'sale',number:'ORDER-LEGACY-SALE',partyId:'demo-customer',date:'2026-10-02',dueDate:'2026-10-31',
      lines:[{productId:product.id,description:'Synthetic preserved sale',quantity:'2',unitPrice:'10',taxRate:'20'}]});
    command('payment.post',{documentId:sale.id,cashAccountId:'demo-bank',date:'2026-10-03',number:'ORDER-LEGACY-SALE-PAID',amount:'24'});
    const saleLine=read('document',{id:sale.id}).lines[0];
    const delivery=command('stock.delivery.post',{documentId:sale.id,number:'ORDER-LEGACY-DELIVERY',date:'2026-10-03',lines:[{documentLineId:saleLine.id,quantity:'2'}]});
    const customerReturn=command('stock.return.post',{deliveryId:delivery.id,number:'ORDER-LEGACY-CUSTOMER-RETURN',date:'2026-10-04',reason:'Synthetic preserved customer credit',lines:[{deliveryLineId:delivery.lines[0].id,quantity:'0.500'}]});
    if(version===3) {
      const customerRefund=command('refund.post',{documentId:sale.id,returnId:customerReturn.id,cashAccountId:'demo-bank',number:'ORDER-LEGACY-CUSTOMER-REFUND',date:'2026-10-05',amount:'2',reason:'Synthetic preserved cash source'});
      const supplierReturn=command('stock.supplier-return.post',{receiptId:receipt.id,number:'ORDER-LEGACY-SUPPLIER-RETURN',date:'2026-10-06',reason:'Synthetic preserved supplier credit',lines:[{receiptLineId:receipt.lines[0].id,quantity:'0.250'}]});
      const supplierRefund=command('refund.post',{documentId:buy.id,returnId:supplierReturn.id,cashAccountId:'demo-bank',number:'ORDER-LEGACY-SUPPLIER-REFUND',date:'2026-10-07',amount:'1',reason:'Synthetic preserved supplier cash source'});
      command('refund.reverse',{id:supplierRefund.id,date:'2026-10-08',reason:'Synthetic preserved reverse'});
      command('refund.reverse',{id:customerRefund.id,date:'2026-10-09',reason:'Synthetic preserved reverse'});
    }
    assert.equal(old.verifyAll().ok,true);assert.equal(verifySchema(old.db,{version}).ok,true);
    result={product,receipt,receiptInput,sale,oldState:originalState(old.db),oldCatalog:catalog(old.db),auditHead:read('audit')[0].hash};
  }finally{old.close();}
  deleteMode(path);return result;
}
function versionOneFixture(path) {
  const db=new DatabaseSync(path);let result;
  try {
    db.exec(`PRAGMA foreign_keys=ON;PRAGMA journal_mode=DELETE;BEGIN IMMEDIATE;${versionThreeDefinition(1).ddl}PRAGMA user_version=1;`);
    const at='2026-10-01T09:00:00.000Z',user='orders-v1-admin',company='orders-v1-company',salt='00112233445566778899aabbccddeeff';
    db.prepare('INSERT INTO tenants VALUES(?,?)').run('orders-v1-tenant','Synthetic v1 tenant');
    db.prepare('INSERT INTO users(id,tenant_id,username,name,role,password_salt,password_hash) VALUES(?,?,?,?,?,?,?)').run(user,'orders-v1-tenant','orders-v1@synthetic.local','Synthetic v1 administrator','admin',salt,scryptSync('Synthetic-Orders-V1',salt,64).toString('hex'));
    db.prepare('INSERT INTO companies VALUES(?,?,?,?,?)').run(company,'orders-v1-tenant','Synthetic v1 company','TRY',at);
    db.prepare('INSERT INTO memberships VALUES(?,?)').run(user,company);
    for(const code of ['100','102','120','191','320','391','500','600','740'])db.prepare('INSERT INTO accounts VALUES(?,?,?)').run(company,code,'Synthetic old '+code);
    db.prepare('INSERT INTO periods(id,company_id,start_date,end_date) VALUES(?,?,?,?)').run('orders-v1-period',company,'2026-01-01','2026-12-31');
    db.prepare('INSERT INTO parties VALUES(?,?,?,?,?,?)').run('orders-v1-customer',company,'OLD1','Synthetic v1 customer','customer',at);
    const input={kind:'sale',number:'ORDER-V1-SALE',partyId:'orders-v1-customer',date:'2026-10-01',dueDate:'2026-10-31',lines:[{description:'Synthetic v1 service',quantity:'1',unitPrice:'100',taxRate:'20'}]};
    db.prepare('INSERT INTO documents(id,company_id,number,kind,party_id,date,due_date,net,tax,total,journal_id,rule_version,created_at,created_by) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?)').run('orders-v1-document',company,input.number,'sale',input.partyId,input.date,input.dueDate,10000n,2000n,12000n,'orders-v1-journal','TRY-LINE-HALF-UP-v1',at,user);
    db.prepare('INSERT INTO document_lines VALUES(?,?,?,?,?,?,?,?,?,?)').run('orders-v1-line','orders-v1-document',1,'Synthetic v1 service','1.000','100.0000','20.00',10000n,2000n,12000n);
    db.prepare("INSERT INTO journals(id,company_id,number,date,description,source_type,source_id,status,rule_version,created_at,created_by) VALUES(?,?,?,?,?,?,?,'building',?,?,?)").run('orders-v1-journal',company,'ORDER-V1-J1',input.date,'Synthetic v1 sale','document','orders-v1-document','TRY-LINE-HALF-UP-v1',at,user);
    for(const [n,code,debit,credit,party] of [[1,'120',12000n,0n,input.partyId],[2,'600',0n,10000n,null],[3,'391',0n,2000n,null]])db.prepare('INSERT INTO journal_lines VALUES(?,?,?,?,?,?,?,?,?,?)').run('orders-v1-jline-'+n,'orders-v1-journal',company,n,code,debit,credit,party,null,'Synthetic v1 sale');
    db.exec("UPDATE journals SET status='posted' WHERE id='orders-v1-journal';");
    const response={id:'orders-v1-document',number:input.number,kind:'sale',partyId:input.partyId,partyName:'Synthetic v1 customer',date:input.date,dueDate:input.dueDate,net:'100.00',tax:'20.00',total:'120.00',outstanding:'120.00',status:'posted',currentStatus:'posted',journalId:'orders-v1-journal',reversalJournalId:null,reversalDate:null,reversalReason:null,ruleVersion:'TRY-LINE-HALF-UP-v1',currency:'TRY'};
    const payload=canonical(response),previous='0'.repeat(64),event={tenantId:'orders-v1-tenant',companyId:company,actorId:user,action:'document.post',entityType:'document',entityId:response.id,occurredAt:at,payload,prevHash:previous},auditHead=hash(canonical(event));
    db.prepare('INSERT INTO audit(tenant_id,company_id,actor_id,action,entity_type,entity_id,occurred_at,payload,prev_hash,hash) VALUES(?,?,?,?,?,?,?,?,?,?)').run(event.tenantId,company,user,event.action,event.entityType,event.entityId,at,payload,previous,auditHead);
    db.prepare('INSERT INTO outbox VALUES(?,?,?,?,?,?,?)').run('orders-v1-outbox',event.tenantId,company,'document.posted',response.id,payload,at);
    db.prepare('INSERT INTO idempotency VALUES(?,?,?,?,?,?,?,?)').run(event.tenantId,company,user,'document.post','orders-v1-key',hash(canonical(input)),JSON.stringify(response),at);
    db.exec('COMMIT');assert.equal(verifySchema(db,{version:1}).ok,true);
    result={company,user,input,response,auditHead,oldState:originalState(db)};
  }finally{db.close();}return result;
}

test('genuine v3 follows registered current upgrades while preserving every old business field, refund/stock/audit sequence, manifest and cached receipt with empty order sources',async t=>{
  const directory=await owned(t),path=join(directory,'v3.sqlite'),old=stockFixture(path);
  for(const version of [1,2,3])assert.equal(schemaDefinition(version).sha256,versionThreeDefinition(version).sha256,`Registered version ${version} is immutable`);
  const current=new FinanceService(path);
  try {
    assert.equal(current._get('PRAGMA user_version').user_version,BigInt(SCHEMA_VERSION));assert.equal(verifySchema(current.db).ok,true);
    assert.deepEqual(stateFor(current.db,old.oldState.columns,{sourceVersion:3}),old.oldState.rows);
    assert.deepEqual(current._all('SELECT version,from_version FROM schema_migrations ORDER BY version').map(row=>({...row})),MIGRATION_CHAIN);
    assert.equal(current._get('PRAGMA foreign_keys').foreign_keys,1n);assert.deepEqual(current._all('PRAGMA foreign_key_check'),[]);assert.deepEqual(current._all('SELECT * FROM sqlite_temp_schema'),[]);
    for(const table of ['orders','order_lines','order_events','order_event_lines'])assert.equal(current._get(`SELECT COUNT(*) AS count FROM ${table}`).count,0n);
    const admin=current.getUser('admin-user');
    assert.deepEqual(current.command(admin,COMPANY,'stock.receipt.post',old.receiptInput,'orders-preserved-receipt'),old.receipt);
    assert.deepEqual(stateFor(current.db,old.oldState.columns,{sourceVersion:3}),old.oldState.rows);
    assert.equal(current.read(admin,COMPANY,'audit')[0].hash,old.auditHead);
    assert.deepEqual([current.read(admin,COMPANY,'stock-ledger',{productId:old.product.id}).quantity,current.read(admin,COMPANY,'stock-ledger',{productId:old.product.id}).value],['1.250','8.75']);
    assert.equal(current.read(admin,COMPANY,'document',{id:old.sale.id}).outstanding,'-6.00');
    assert.throws(()=>current.db.exec("UPDATE schema_migrations SET applied_at='changed' WHERE version=4"),/MIGRATION_APPEND_ONLY/u);
    assert.equal(current.verifyAll().ok,true);
  }finally{current.close();}
  const restarted=new FinanceService(path);try{assert.equal(restarted.verifyAll().ok,true);assert.deepEqual(stateFor(restarted.db,old.oldState.columns,{sourceVersion:3}),old.oldState.rows);}finally{restarted.close();}
});

test('genuine populated v1 follows registered 1 to 2 to 3 to 4 to 5 without changing financial sources, audit or idempotent replay',async t=>{
  const directory=await owned(t),path=join(directory,'v1.sqlite'),old=versionOneFixture(path),current=new FinanceService(path);
  try {
    assert.equal(verifySchema(current.db).ok,true);
    // v1 accounts gain only the existing registered stock/return account seeds.
    const preserved=new Map([...old.oldState.columns].filter(([table])=>table!=='accounts'));
    assert.deepEqual(stateFor(current.db,preserved,{sourceVersion:1}),Object.fromEntries(Object.entries(old.oldState.rows).filter(([table])=>table!=='accounts')));
    assert.deepEqual(current._all('SELECT version,from_version FROM schema_migrations ORDER BY version').map(row=>({...row})),MIGRATION_CHAIN);
    const user=current.getUser(old.user);assert.deepEqual(current.command(user,old.company,'document.post',old.input,'orders-v1-key'),old.response);
    assert.equal(current.read(user,old.company,'audit')[0].hash,old.auditHead);assert.equal(current.verifyAll().ok,true);
  }finally{current.close();}
});

test('genuine archived v2 follows registered 2 to 3 to 4 to 5 while retaining stock history, old DTO receipts and exact v2 fields',async t=>{
  const directory=await owned(t),path=join(directory,'v2.sqlite'),old=stockFixture(path,{version:2}),current=new FinanceService(path);
  try {
    assert.deepEqual(stateFor(current.db,old.oldState.columns,{sourceVersion:2}),old.oldState.rows);
    assert.deepEqual(current._all('SELECT version,from_version FROM schema_migrations ORDER BY version').map(row=>({...row})),MIGRATION_CHAIN);
    const admin=current.getUser('admin-user');assert.deepEqual(current.command(admin,COMPANY,'stock.receipt.post',old.receiptInput,'orders-preserved-receipt'),old.receipt);
    assert.equal(current.read(admin,COMPANY,'audit')[0].hash,old.auditHead);assert.equal(current.verifyAll().ok,true);
  }finally{current.close();}
});

test('altered genuine v3 catalog is refused before writing PRAGMA, migration, WAL or any source-byte change',async t=>{
  const directory=await owned(t),path=join(directory,'v3.sqlite');stockFixture(path);
  mutate(path,db=>db.exec('DROP TRIGGER refund_source_budget;'));
  await prewriteRejected(path,directory,'SCHEMA_INVALID');
});

test('canonical genuine v3 with FK-valid stock-source taint and unchanged balanced journals is refused before any writing PRAGMA',async t=>{
  const directory=await owned(t),path=join(directory,'v3.sqlite'),old=stockFixture(path);
  mutate(path,db=>{
    const guard=db.prepare("SELECT sql FROM sqlite_schema WHERE name='stock_line_no_update'").get().sql;
    db.exec('DROP TRIGGER stock_line_no_update;');db.prepare('UPDATE stock_lines SET value_delta=value_delta+1,value_after=value_after+1 WHERE movement_id=?').run(old.receipt.id);db.exec(guard+';');
    assert.equal(verifySchema(db,{version:3}).ok,true);assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(),[]);
    assert.ok(db.prepare("SELECT j.id FROM journals j JOIN journal_lines l ON l.journal_id=j.id WHERE j.status='posted' GROUP BY j.id HAVING SUM(l.debit)<>SUM(l.credit)").all().length===0);
  });
  await prewriteRejected(path,directory,'INTEGRITY_FAILED');
});

test('post-migration full-source rejection under the writer lock rolls back new order/access DDL, manifest and every v3 source row',async t=>{
  const directory=await owned(t),path=join(directory,'v3.sqlite'),old=stockFixture(path),db=new DatabaseSync(path),calls=[];
  try {
    assert.throws(()=>migrate(db,{validateLegacy:version=>{calls.push(version);if(version===SCHEMA_VERSION)throw new Error('Synthetic current-source verification failure');}}),/Synthetic current-source verification failure/u);
    assert.deepEqual(calls,[3,3,SCHEMA_VERSION]);assert.equal(db.prepare('PRAGMA user_version').get().user_version,3);
    assert.deepEqual(catalog(db),old.oldCatalog);assert.deepEqual(stateFor(db,old.oldState.columns),old.oldState.rows);assert.deepEqual(db.prepare('SELECT * FROM sqlite_temp_schema').all(),[]);
    assert.equal(verifySchema(db,{version:3}).ok,true);
  }finally{db.close();}
});

test('read-only genuine v3 backup keeps original bytes/version while verification clone and new restore target upgrade safely to the current version',async t=>{
  const directory=await owned(t),path=join(directory,'v3.sqlite'),old=stockFixture(path),before=fileHash(path);
  const backup=createBackupFromPath(path,{directory:join(directory,'backups')});
  assert.equal(backup.schemaVersion,3);assert.equal(backup.verificationSchemaVersion,SCHEMA_VERSION);assert.equal(backup.migratedForVerification,true);assert.equal(backup.integrity.ok,true);
  assert.equal(fileHash(path),before);assert.equal(fileHash(backup.backupPath),backup.sha256);assert.equal(existsSync(path+'-wal'),false);assert.equal(existsSync(path+'-shm'),false);
  const snapshotHash=fileHash(backup.backupPath),raw=new DatabaseSync(backup.backupPath,{readOnly:true});
  try{assert.equal(verifySchema(raw,{version:3}).ok,true);assert.deepEqual(stateFor(raw,old.oldState.columns),old.oldState.rows);}finally{raw.close();}
  const target=join(directory,'restored','new.sqlite'),restored=restoreBackup({backupPath:backup.backupPath,manifestPath:backup.manifestPath,targetPath:target});
  assert.equal(restored.sourceSchemaVersion,3);assert.equal(restored.restoredSchemaVersion,SCHEMA_VERSION);assert.equal(restored.migrated,true);assert.equal(restored.integrity.ok,true);
  assert.equal(fileHash(path),before);assert.equal(fileHash(backup.backupPath),snapshotHash);
  const current=new FinanceService(target);try{assert.deepEqual(stateFor(current.db,old.oldState.columns,{sourceVersion:3}),old.oldState.rows);assert.equal(current.verifyAll().ok,true);}finally{current.close();}
});

test('forged v4 registered migration manifest fails closed before source bytes or WAL sidecars change',async t=>{
  const directory=await owned(t),path=join(directory,'v4.sqlite');const legacy=new VersionFourService(path);legacy.seedDemo();legacy.close();deleteMode(path);
  mutate(path,db=>{
    const guard=db.prepare("SELECT sql FROM sqlite_schema WHERE name='schema_migration_no_update'").get().sql;
    db.exec('DROP TRIGGER schema_migration_no_update;');db.prepare('UPDATE schema_migrations SET ddl_sha256=? WHERE version=4').run('0'.repeat(64));db.exec(guard+';');
  });
  await prewriteRejected(path,directory,'SCHEMA_INVALID');
});
