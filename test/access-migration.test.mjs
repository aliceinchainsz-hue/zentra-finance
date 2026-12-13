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
import { FinanceService as VersionFourService } from './artifacts/access-baseline-v050-20261003/src/core/service.mjs';
import { schemaDefinition as versionFourDefinition } from './artifacts/access-baseline-v050-20261003/src/core/schema.mjs';
import { migrate as versionFiveMigrate } from './artifacts/reconciliation-baseline-v061-20261003/src/core/schema.mjs';
import { FinanceService } from './support/fixture-service.mjs';
import { SCHEMA_VERSION, schemaDefinition, verifySchema, migrate } from '../src/core/schema.mjs';
import { createBackupFromPath, restoreBackup } from '../scripts/storage.mjs';

const COMPANY='demo-company';
const hash=bytes=>createHash('sha256').update(bytes).digest('hex');
const stringify=value=>JSON.stringify(value,(_key,item)=>typeof item==='bigint'?{integer:item.toString()}:item);
const fileHash=path=>hash(readFileSync(path));
const canonical=value=>value===null||typeof value!=='object'?JSON.stringify(value):Array.isArray(value)?'['+value.map(canonical).join(',')+']':'{'+Object.keys(value).sort().map(key=>JSON.stringify(key)+':'+canonical(value[key])).join(',')+'}';
const credentialDigest=user=>hash(canonical({passwordSalt:user.password_salt,passwordHash:user.password_hash}));

async function owned(t) {
  const directory=await mkdtemp(join(tmpdir(),'finance-access-migration-'));
  t.after(async()=>{
    assert.equal(dirname(resolve(directory)),resolve(tmpdir()));assert.ok(basename(directory).startsWith('finance-access-migration-'));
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
    const extra=sourceVersion===null?'':table==='schema_migrations'?` WHERE version<=${sourceVersion}`:'';
    return [table,statement(db,`SELECT ${names.map(name=>`"${name}"`).join(',')} FROM "${table}"${extra}`).all().map(stringify).sort()];
  }));
}
function catalog(db) {return db.prepare('SELECT type,name,tbl_name,sql FROM sqlite_schema ORDER BY type,name').all();}
function mutate(path,fn) {const db=new DatabaseSync(path);try{fn(db);}finally{db.close();}}
function deleteMode(path) {mutate(path,db=>db.exec('PRAGMA journal_mode=DELETE;'));}
function guardedMutation(db,trigger,fn) {
  const sql=db.prepare('SELECT sql FROM sqlite_schema WHERE name=?').get(trigger).sql;
  db.exec(`DROP TRIGGER "${trigger}";`);try{fn();}finally{db.exec(sql+';');}
}
async function prewriteRejected(path,directory,code) {
  const before=fileHash(path),entries=(await readdir(directory)).sort();
  assert.throws(()=>new FinanceService(path),error=>error.code===code);
  assert.equal(fileHash(path),before);assert.deepEqual((await readdir(directory)).sort(),entries);
  assert.equal(existsSync(path+'-wal'),false);assert.equal(existsSync(path+'-shm'),false);
}
function archivedFixture(path,{financial=true,zeroCompany=false}={}) {
  // The immutable 0.5 implementation creates real registered v4 sources.
  // Changing PRAGMA on a current file would not exercise an actual migration.
  const old=new VersionFourService(path);let result;
  try {
    old.seedDemo();const admin=old.getUser('admin-user');
    const command=(action,input,key)=>old.command(admin,COMPANY,action,input,key??`access-legacy-${randomUUID()}`);
    const read=(resource,params={})=>old.read(admin,COMPANY,resource,params);
    const order=(kind,number,product,quantity,unitPrice)=>{
      const created=command('order.create',{kind,number,partyId:kind==='purchase'?'demo-supplier':'demo-customer',date:'2026-10-01',expectedDate:'2026-10-31',
        lines:[{productId:product.id,description:'Synthetic preserved '+number,quantity,unitPrice,taxRate:'20'}]});
      return read('order',{id:created.id});
    };
    const fulfill=(source,quantity,number,date,key)=>command('order.fulfill',{id:source.id,date,dueDate:'2026-10-31',documentNumber:number+'-INV',stockNumber:number+'-STOCK',
      lines:[{orderLineId:source.lines[0].id,quantity}]},key);
    let product,buy,sale,fulfillmentInput,fulfillment;
    if(financial) {
      product=command('product.create',{code:'ACCESS-LEGACY',name:'Synthetic archived order inventory',unit:'adet'});
      buy=order('purchase','ACCESS-LEGACY-BUY',product,'5','7');
      const purchase=fulfill(buy,'5','ACCESS-LEGACY-BUY','2026-10-02');
      command('payment.post',{documentId:purchase.documentId,cashAccountId:'demo-bank',date:'2026-10-03',number:'ACCESS-LEGACY-BUY-PAID',amount:'42'});
      sale=order('sale','ACCESS-LEGACY-SALE',product,'3','10');
      command('order.reserve',{id:sale.id,date:'2026-10-03',reason:'Synthetic preserved reservation',lines:[{orderLineId:sale.lines[0].id,quantity:'2'}]});
      command('order.release',{id:sale.id,date:'2026-10-03',reason:'Synthetic preserved release',lines:[{orderLineId:sale.lines[0].id,quantity:'0.5'}]});
      fulfillmentInput={id:sale.id,date:'2026-10-04',dueDate:'2026-10-31',documentNumber:'ACCESS-LEGACY-SALE-INV',stockNumber:'ACCESS-LEGACY-SALE-STOCK',
        lines:[{orderLineId:sale.lines[0].id,quantity:'1.5'}]};
      fulfillment=command('order.fulfill',fulfillmentInput,'access-preserved-fulfillment');
      command('payment.post',{documentId:fulfillment.documentId,cashAccountId:'demo-bank',date:'2026-10-05',number:'ACCESS-LEGACY-SALE-PAID',amount:'18'});
      const delivery=read('stock-movement',{id:fulfillment.stockMovementId});
      const customerReturn=command('stock.return.post',{deliveryId:delivery.id,number:'ACCESS-LEGACY-CUSTOMER-RETURN',date:'2026-10-06',reason:'Synthetic preserved credit',
        lines:[{deliveryLineId:delivery.lines[0].id,quantity:'0.5'}]});
      command('refund.post',{documentId:fulfillment.documentId,returnId:customerReturn.id,cashAccountId:'demo-bank',number:'ACCESS-LEGACY-CUSTOMER-REFUND',date:'2026-10-07',amount:'2',reason:'Synthetic preserved refund'});
      const receipt=read('stock-movement',{id:purchase.stockMovementId});
      const supplierReturn=command('stock.supplier-return.post',{receiptId:receipt.id,number:'ACCESS-LEGACY-SUPPLIER-RETURN',date:'2026-10-07',reason:'Synthetic preserved supplier credit',
        lines:[{receiptLineId:receipt.lines[0].id,quantity:'0.25'}]});
      command('refund.post',{documentId:purchase.documentId,returnId:supplierReturn.id,cashAccountId:'demo-bank',number:'ACCESS-LEGACY-SUPPLIER-REFUND',date:'2026-10-08',amount:'1',reason:'Synthetic preserved supplier refund'});
      const temporary=order('purchase','ACCESS-LEGACY-CANCELED',product,'3','7'),temporaryFulfillment=fulfill(temporary,'1','ACCESS-LEGACY-TEMP','2026-10-08');
      command('order.cancel',{id:temporary.id,date:'2026-10-08',reason:'Synthetic preserved cancellation'});
      command('order.fulfillment.reverse',{id:temporaryFulfillment.id,date:'2026-10-09',reason:'Synthetic preserved technical reversal'});
    }
    if(zeroCompany) {
      old._run('INSERT INTO tenants VALUES(?,?)','access-zero-tenant','Synthetic no-company legacy tenant');
      old._run('INSERT INTO tenants VALUES(?,?)','access-empty-tenant','Synthetic empty legacy tenant');
      const salt='00112233445566778899aabbccddeeff';
      for(const [id,role,active] of [['access-zero-viewer','viewer',1],['access-zero-inactive','accountant',0]]) {
        old._run('INSERT INTO users(id,tenant_id,username,name,role,password_salt,password_hash,active) VALUES(?,?,?,?,?,?,?,?)',
          id,'access-zero-tenant',id+'@synthetic.local','Synthetic zero-company '+id,role,salt,scryptSync('Synthetic-Zero-Legacy',salt,64).toString('hex'),active);
      }
    }
    assert.equal(old.verifyAll().ok,true);assert.equal(verifySchema(old.db,{version:4}).ok,true);
    result={product,buy,sale,fulfillmentInput,fulfillment,oldState:originalState(old.db),oldCatalog:catalog(old.db),
      users:old._all('SELECT * FROM users ORDER BY id'),tenantIds:old._all('SELECT id FROM tenants ORDER BY id').map(tenant=>tenant.id),
      anchor:old._get('SELECT COALESCE(MAX(id),0) AS id FROM audit').id,auditHead:read('audit')[0].hash};
  }finally{old.close();}
  deleteMode(path);return result;
}

test('genuine v4 to v5 preserves every financial/order actor, immutable source, sequence, manifest and cached fulfillment while anchoring access state',async t=>{
  const directory=await owned(t),path=join(directory,'v4.sqlite'),old=archivedFixture(path),current=new FinanceService(path);
  try {
    assert.equal(current._get('PRAGMA user_version').user_version,BigInt(SCHEMA_VERSION));assert.equal(verifySchema(current.db).ok,true);
    for(const version of [1,2,3,4])assert.equal(schemaDefinition(version).sha256,versionFourDefinition(version).sha256,`Registered version ${version} remains immutable`);
    assert.deepEqual(stateFor(current.db,old.oldState.columns,{sourceVersion:4}),old.oldState.rows);
    assert.deepEqual(current._all('SELECT version,from_version FROM schema_migrations ORDER BY version').map(row=>({...row})),
      MIGRATION_CHAIN);
    assert.equal(current._get('PRAGMA foreign_keys').foreign_keys,1n);assert.deepEqual(current._all('PRAGMA foreign_key_check'),[]);assert.deepEqual(current._all('SELECT * FROM sqlite_temp_schema'),[]);
    for(const table of ['access_events','access_receipts'])assert.equal(current._get(`SELECT COUNT(*) AS count FROM ${table}`).count,0n);
    assert.equal(current._get('SELECT COUNT(*) AS count FROM access_security').count,BigInt(old.users.length));
    const baselines=current._all('SELECT * FROM access_baselines ORDER BY tenant_id');assert.deepEqual(baselines.map(b=>b.tenant_id),old.tenantIds);
    for(const baseline of baselines) {
      assert.equal(baseline.audit_anchor_id,old.anchor);const snapshot=JSON.parse(baseline.snapshot);
      assert.equal(snapshot.tenantId,baseline.tenant_id);assert.equal(canonical(snapshot),baseline.snapshot);
      assert.deepEqual(snapshot.companyIds,current._all('SELECT id FROM companies WHERE tenant_id=? ORDER BY id',baseline.tenant_id).map(company=>company.id));
      const expected=old.users.filter(user=>user.tenant_id===baseline.tenant_id).map(user=>({id:user.id,tenantId:user.tenant_id,username:user.username,name:user.name,
        role:user.role,active:user.active===1n,companyIds:current._all('SELECT company_id FROM memberships WHERE user_id=? ORDER BY company_id',user.id).map(m=>m.company_id),revision:'0',credentialDigest:credentialDigest(user)}));
      assert.deepEqual(snapshot.users,expected);
      for(const user of expected)assert.deepEqual({...current._get('SELECT * FROM access_security WHERE user_id=?',user.id)},
        {user_id:user.id,auth_version:0n,credential_digest:user.credentialDigest});
    }
    const admin=current.getUser('admin-user');assert.deepEqual(current.command(admin,COMPANY,'order.fulfill',old.fulfillmentInput,'access-preserved-fulfillment'),old.fulfillment);
    assert.deepEqual(stateFor(current.db,old.oldState.columns,{sourceVersion:4}),old.oldState.rows);assert.equal(current.read(admin,COMPANY,'audit')[0].hash,old.auditHead);
    assert.deepEqual([current.read(admin,COMPANY,'stock-ledger',{productId:old.product.id}).quantity,current.read(admin,COMPANY,'stock-ledger',{productId:old.product.id}).value],['3.750','26.25']);
    assert.equal(current.read(admin,COMPANY,'document',{id:old.fulfillment.documentId}).outstanding,'-4.00');assert.equal(current.verifyAll().ok,true);
  }finally{current.close();}
  const restarted=new FinanceService(path);try{assert.equal(restarted.verifyAll().ok,true);assert.deepEqual(stateFor(restarted.db,old.oldState.columns,{sourceVersion:4}),old.oldState.rows);}finally{restarted.close();}
});

test('migration anchors all no-company and empty legacy tenants without promoting inactive users or inventing an administrator, and protects historical user identity',async t=>{
  const directory=await owned(t),path=join(directory,'zero.sqlite'),old=archivedFixture(path,{financial:false,zeroCompany:true}),current=new FinanceService(path);
  try {
    assert.deepEqual(stateFor(current.db,old.oldState.columns,{sourceVersion:4}),old.oldState.rows);
    const baseline=JSON.parse(current._get('SELECT snapshot FROM access_baselines WHERE tenant_id=?','access-zero-tenant').snapshot);
    assert.deepEqual(baseline.users.map(user=>[user.id,user.role,user.active,user.companyIds,user.revision]),
      [['access-zero-inactive','accountant',false,[],'0'],['access-zero-viewer','viewer',true,[],'0']]);
    assert.deepEqual(baseline.companyIds,[]);
    assert.deepEqual(JSON.parse(current._get('SELECT snapshot FROM access_baselines WHERE tenant_id=?','access-empty-tenant').snapshot),{tenantId:'access-empty-tenant',companyIds:[],users:[]});
    for(const tenant of ['access-zero-tenant','access-empty-tenant'])assert.equal(current._get('SELECT audit_anchor_id FROM access_baselines WHERE tenant_id=?',tenant).audit_anchor_id,old.anchor);
    assert.equal(current.getUser('access-zero-inactive'),null);assert.equal(current.getUser('access-zero-viewer').role,'viewer');
    for(const sql of ["UPDATE users SET username='changed@synthetic.local' WHERE id='viewer-user'", "UPDATE users SET tenant_id='other-tenant' WHERE id='viewer-user'",
      "UPDATE users SET id='changed-user' WHERE id='viewer-user'", "DELETE FROM users WHERE id='viewer-user'"])assert.throws(()=>current.db.exec(sql),/USER_IDENTITY_IMMUTABLE/u);
    assert.throws(()=>current.db.exec("UPDATE access_security SET auth_version=auth_version+2 WHERE user_id='viewer-user'"),/ACCESS_EPOCH_TRANSITION/u);
    assert.throws(()=>current.db.exec("DELETE FROM access_security WHERE user_id='viewer-user'"),/ACCESS_SECURITY_IDENTITY_IMMUTABLE/u);
    assert.throws(()=>current.db.exec("UPDATE access_baselines SET snapshot='{}' WHERE tenant_id='access-zero-tenant'"),/ACCESS_SOURCE_IMMUTABLE/u);
    assert.throws(()=>current.db.exec("DELETE FROM access_baselines WHERE tenant_id='access-empty-tenant'"),/ACCESS_SOURCE_IMMUTABLE/u);
    assert.deepEqual(stateFor(current.db,old.oldState.columns,{sourceVersion:4}),old.oldState.rows);assert.equal(current.verifyAll().ok,true);
  }finally{current.close();}
});

test('altered genuine v4 catalog is rejected before any writing PRAGMA, access migration, WAL or source-byte change',async t=>{
  const directory=await owned(t),path=join(directory,'v4.sqlite');archivedFixture(path,{financial:false});
  mutate(path,db=>db.exec('DROP TRIGGER membership_same_tenant_update;'));
  await prewriteRejected(path,directory,'SCHEMA_INVALID');
});

test('canonical v4 with malformed no-company credentials or FK-valid cross-tenant membership is rejected before source bytes or sidecars change',async t=>{
  const directory=await owned(t);
  for(const variant of ['salt','hash','membership']) {
    const path=join(directory,variant+'.sqlite');archivedFixture(path,{financial:false,zeroCompany:true});
    mutate(path,db=>{
      if(variant==='membership')guardedMutation(db,'membership_same_tenant_insert',()=>db.prepare('INSERT INTO memberships VALUES(?,?)').run('viewer-user','other-company'));
      else db.prepare(`UPDATE users SET password_${variant}=? WHERE id=?`).run(variant==='salt'?'not-a-valid-salt':'f'.repeat(127),'access-zero-viewer');
      assert.equal(verifySchema(db,{version:4}).ok,true);assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(),[]);
    });
    await prewriteRejected(path,directory,'INTEGRITY_FAILED');
  }
});

test('post-upgrade full-source rejection under the writer lock rolls back all access DDL, baselines, security and manifest without modifying v4 rows',async t=>{
  const directory=await owned(t),path=join(directory,'v4.sqlite'),old=archivedFixture(path,{financial:false,zeroCompany:true}),db=new DatabaseSync(path),calls=[];
  try {
    // Preserve the actual registered v4 -> v5 failure contract; v5 -> v6
    // rollback is exercised independently by the reconciliation migration tests.
    assert.throws(()=>versionFiveMigrate(db,{validateLegacy:version=>{calls.push(version);if(version===5)throw new Error('Synthetic access verifier rejection');}}),/Synthetic access verifier rejection/u);
    assert.deepEqual(calls,[4,4,5]);assert.equal(db.prepare('PRAGMA user_version').get().user_version,4);
    assert.deepEqual(catalog(db),old.oldCatalog);assert.deepEqual(stateFor(db,old.oldState.columns),old.oldState.rows);assert.deepEqual(db.prepare('SELECT * FROM sqlite_temp_schema').all(),[]);
    assert.equal(verifySchema(db,{version:4}).ok,true);
  }finally{db.close();}
});

test('read-only genuine v4 backup preserves source version and bytes while verification clone and an isolated restored target upgrade to v5 with full source identity',async t=>{
  const directory=await owned(t),path=join(directory,'v4.sqlite'),old=archivedFixture(path,{zeroCompany:true}),before=fileHash(path);
  const backup=createBackupFromPath(path,{directory:join(directory,'backups')});
  assert.equal(backup.schemaVersion,4);assert.equal(backup.verificationSchemaVersion,SCHEMA_VERSION);assert.equal(backup.migratedForVerification,true);assert.equal(backup.integrity.ok,true);
  assert.equal(fileHash(path),before);assert.equal(fileHash(backup.backupPath),backup.sha256);assert.equal(existsSync(path+'-wal'),false);assert.equal(existsSync(path+'-shm'),false);
  const snapshotHash=fileHash(backup.backupPath),raw=new DatabaseSync(backup.backupPath,{readOnly:true});
  try{assert.equal(verifySchema(raw,{version:4}).ok,true);assert.deepEqual(stateFor(raw,old.oldState.columns),old.oldState.rows);}finally{raw.close();}
  const target=join(directory,'restored','new.sqlite'),restored=restoreBackup({backupPath:backup.backupPath,manifestPath:backup.manifestPath,targetPath:target});
  assert.equal(restored.sourceSchemaVersion,4);assert.equal(restored.restoredSchemaVersion,SCHEMA_VERSION);assert.equal(restored.migrated,true);assert.equal(restored.integrity.ok,true);
  assert.equal(fileHash(path),before);assert.equal(fileHash(backup.backupPath),snapshotHash);
  const current=new FinanceService(target);try{assert.deepEqual(stateFor(current.db,old.oldState.columns,{sourceVersion:4}),old.oldState.rows);
    assert.equal(current._get('SELECT COUNT(*) AS count FROM access_baselines').count,BigInt(old.tenantIds.length));assert.equal(current.verifyAll().ok,true);}finally{current.close();}
});

test('canonical current v5 with untracked role, valid-shaped credential or epoch/digest tampering is rejected read-only even for users outside company sources',async t=>{
  const directory=await owned(t);
  for(const variant of ['role','credential','epoch']) {
    const path=join(directory,variant+'.sqlite');archivedFixture(path,{financial:false,zeroCompany:true});const current=new FinanceService(path);current.close();deleteMode(path);
    mutate(path,db=>{
      if(variant==='role')db.prepare('UPDATE users SET role=? WHERE id=?').run('admin','access-zero-viewer');
      else if(variant==='credential')db.prepare('UPDATE users SET password_hash=? WHERE id=?').run('f'.repeat(128),'access-zero-viewer');
      else db.prepare('UPDATE access_security SET auth_version=auth_version+1,credential_digest=? WHERE user_id=?').run('0'.repeat(64),'access-zero-viewer');
      assert.equal(verifySchema(db,{version:SCHEMA_VERSION}).ok,true);assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(),[]);
    });
    await prewriteRejected(path,directory,'INTEGRITY_FAILED');
    const before=fileHash(path);assert.throws(()=>createBackupFromPath(path,{directory:join(directory,'rejected-backups-'+variant)}));
    assert.equal(fileHash(path),before);assert.equal(existsSync(path+'-wal'),false);assert.equal(existsSync(path+'-shm'),false);
    assert.deepEqual(await readdir(join(directory,'rejected-backups-'+variant)),[]);
  }
});

test('forged v5 registered manifest fails before writing PRAGMA while a canonical v4 order-source taint also prevents access baseline creation',async t=>{
  const directory=await owned(t),currentPath=join(directory,'v5.sqlite');archivedFixture(currentPath,{financial:false});
  const current=new FinanceService(currentPath);current.close();deleteMode(currentPath);
  mutate(currentPath,db=>guardedMutation(db,'schema_migration_no_update',()=>db.prepare('UPDATE schema_migrations SET ddl_sha256=? WHERE version=5').run('0'.repeat(64))));
  await prewriteRejected(currentPath,directory,'SCHEMA_INVALID');
  const legacyPath=join(directory,'v4-source.sqlite'),old=archivedFixture(legacyPath);
  mutate(legacyPath,db=>{
    guardedMutation(db,'order_event_line_no_update',()=>db.prepare('UPDATE order_event_lines SET reservation_delta=0 WHERE event_id=?').run(old.fulfillment.id));
    assert.equal(verifySchema(db,{version:4}).ok,true);assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(),[]);
  });
  await prewriteRejected(legacyPath,directory,'INTEGRITY_FAILED');
});
