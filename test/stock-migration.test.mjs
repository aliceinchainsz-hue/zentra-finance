import {mkdtemp} from './support/fixture-paths.mjs';
import {MIGRATION_PAIRS, MIGRATION_VERSIONS} from './support/schema-version.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { createHash, scryptSync } from 'node:crypto';
import {readFile, readdir, rm} from 'node:fs/promises';
import {existsSync, readFileSync, writeFileSync} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve, dirname, basename } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import { FinanceService } from './support/fixture-service.mjs';
import { SCHEMA_VERSION, schemaDefinition, verifySchema } from '../src/core/schema.mjs';
import { restoreBackup } from '../scripts/storage.mjs';

const hash=value=>createHash('sha256').update(value).digest('hex');
const canonical=value=>value===null||typeof value!=='object'?JSON.stringify(value):Array.isArray(value)?'['+value.map(canonical).join(',')+']':'{'+Object.keys(value).sort().map(key=>JSON.stringify(key)+':'+canonical(value[key])).join(',')+'}';
const COMPANY='legacy-company',USER='legacy-admin',DATE='2026-10-01';
const oldTables=['tenants','users','companies','memberships','periods','parties','cash_accounts','documents','document_lines','journals','journal_lines','audit','outbox','idempotency'];

async function ownedDirectory(t) {
  const directory=await mkdtemp(join(tmpdir(),'finance-stock-migration-'));
  t.after(async()=>{
    assert.equal(dirname(resolve(directory)),resolve(tmpdir()));assert.ok(basename(directory).startsWith('finance-stock-migration-'));
    await rm(directory,{recursive:true,force:true});
  });return directory;
}
function tableState(db,columns) {
  return hash(oldTables.map(table=>{
    const names=columns.get(table);const s=db.prepare(`SELECT ${names.map(name=>`"${name}"`).join(',')} FROM "${table}" ORDER BY rowid`);s.setReadBigInts(true);
    return table+'\n'+JSON.stringify(s.all(),(_key,value)=>typeof value==='bigint'?{integer:value.toString()}:value);
  }).join('\n'));
}
function legacyFixture(path) {
  // Synthetic v1 is installed directly from the preserved registered definition;
  // no existing/personal database is copied and no current service downgrades.
  const db=new DatabaseSync(path);let fixture;
  try {
    db.exec(`PRAGMA foreign_keys=ON;PRAGMA journal_mode=DELETE;BEGIN IMMEDIATE;${schemaDefinition(1).ddl}PRAGMA user_version=1;`);
    const at='2026-10-01T09:00:00.000Z',salt='00112233445566778899aabbccddeeff';
    db.prepare('INSERT INTO tenants VALUES(?,?)').run('legacy-tenant','Synthetic legacy tenant');
    db.prepare('INSERT INTO users(id,tenant_id,username,name,role,password_salt,password_hash) VALUES(?,?,?,?,?,?,?)').run(USER,'legacy-tenant','legacy@synthetic.local','Synthetic legacy administrator','admin',salt,scryptSync('Synthetic-Legacy-Test',salt,64).toString('hex'));
    db.prepare('INSERT INTO companies VALUES(?,?,?,?,?)').run(COMPANY,'legacy-tenant','Synthetic legacy company','TRY',at);
    db.prepare('INSERT INTO memberships VALUES(?,?)').run(USER,COMPANY);
    for(const code of ['100','102','120','191','320','391','500','600','740'])db.prepare('INSERT INTO accounts VALUES(?,?,?)').run(COMPANY,code,'Legacy '+code);
    db.prepare('INSERT INTO periods(id,company_id,start_date,end_date) VALUES(?,?,?,?)').run('legacy-period',COMPANY,'2026-01-01','2026-12-31');
    db.prepare('INSERT INTO parties VALUES(?,?,?,?,?,?)').run('legacy-customer',COMPANY,'LC1','Synthetic legacy customer','customer',at);
    db.prepare('INSERT INTO cash_accounts(id,company_id,name,kind,created_at) VALUES(?,?,?,?,?)').run('legacy-bank',COMPANY,'Synthetic legacy bank','bank',at);
    const input={kind:'sale',number:'LEGACY-SALE',partyId:'legacy-customer',date:DATE,dueDate:'2026-10-31',lines:[{description:'Synthetic legacy service',quantity:'1',unitPrice:'100',taxRate:'20'}]};
    db.prepare('INSERT INTO documents(id,company_id,number,kind,party_id,date,due_date,net,tax,total,journal_id,rule_version,created_at,created_by) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?)').run('legacy-document',COMPANY,input.number,'sale',input.partyId,DATE,input.dueDate,10000n,2000n,12000n,'legacy-journal','TRY-LINE-HALF-UP-v1',at,USER);
    db.prepare('INSERT INTO document_lines VALUES(?,?,?,?,?,?,?,?,?,?)').run('legacy-line','legacy-document',1,'Synthetic legacy service','1.000','100.0000','20.00',10000n,2000n,12000n);
    db.prepare("INSERT INTO journals(id,company_id,number,date,description,source_type,source_id,status,rule_version,created_at,created_by) VALUES(?,?,?,?,?,?,?,'building',?,?,?)").run('legacy-journal',COMPANY,'LEGACY-J1',DATE,'Synthetic legacy sale','document','legacy-document','TRY-LINE-HALF-UP-v1',at,USER);
    for(const [n,code,debit,credit,party] of [[1,'120',12000n,0n,'legacy-customer'],[2,'600',0n,10000n,null],[3,'391',0n,2000n,null]])db.prepare('INSERT INTO journal_lines VALUES(?,?,?,?,?,?,?,?,?,?)').run('legacy-jline-'+n,'legacy-journal',COMPANY,n,code,debit,credit,party,null,'Synthetic legacy sale');
    db.prepare("UPDATE journals SET status='posted' WHERE id='legacy-journal'").run();
    const response={id:'legacy-document',number:input.number,kind:'sale',partyId:input.partyId,partyName:'Synthetic legacy customer',date:DATE,dueDate:input.dueDate,net:'100.00',tax:'20.00',total:'120.00',outstanding:'120.00',status:'posted',currentStatus:'posted',journalId:'legacy-journal',reversalJournalId:null,reversalDate:null,reversalReason:null,ruleVersion:'TRY-LINE-HALF-UP-v1',currency:'TRY'};
    const payload=canonical(response),previous='0'.repeat(64);
    const event={tenantId:'legacy-tenant',companyId:COMPANY,actorId:USER,action:'document.post',entityType:'document',entityId:response.id,occurredAt:at,payload,prevHash:previous};
    const auditHash=hash(canonical(event));
    db.prepare('INSERT INTO audit(tenant_id,company_id,actor_id,action,entity_type,entity_id,occurred_at,payload,prev_hash,hash) VALUES(?,?,?,?,?,?,?,?,?,?)').run('legacy-tenant',COMPANY,USER,'document.post','document',response.id,at,payload,previous,auditHash);
    db.prepare('INSERT INTO outbox VALUES(?,?,?,?,?,?,?)').run('legacy-event','legacy-tenant',COMPANY,'document.posted',response.id,payload,at);
    db.prepare('INSERT INTO idempotency VALUES(?,?,?,?,?,?,?,?)').run('legacy-tenant',COMPANY,USER,'document.post','legacy-key',hash(canonical(input)),JSON.stringify(response),at);
    db.exec('COMMIT');
    const columns=new Map(oldTables.map(table=>[table,db.prepare(`PRAGMA table_info("${table}")`).all().map(column=>column.name)]));
    fixture={path,input,response,auditHash,columns,state:tableState(db,columns)};
    assert.equal(verifySchema(db,{version:1}).ok,true);
  }finally{db.close();}return fixture;
}
function noTarget(path) {for(const file of [path,path+'-wal',path+'-shm'])assert.equal(existsSync(file),false,file);}

test('registered v1 upgrade preserves every legacy business row, audit head and idempotent receipt',async t=>{
  const d=await ownedDirectory(t),f=legacyFixture(join(d,'legacy.sqlite'));
  const expectedMigrationVersions=MIGRATION_VERSIONS;
  const app=new FinanceService(f.path);
  try {
    assert.equal(app.db.prepare('PRAGMA user_version').get().user_version,SCHEMA_VERSION);assert.equal(verifySchema(app.db).ok,true);assert.equal(tableState(app.db,f.columns),f.state);
    assert.equal(app.db.prepare('SELECT hash FROM audit ORDER BY id DESC LIMIT 1').get().hash,f.auditHash);
    assert.equal(app.db.prepare('SELECT product_id FROM document_lines').get().product_id,null);
    assert.deepEqual(app.db.prepare("SELECT code FROM accounts WHERE code IN ('153','159','621','689') ORDER BY code").all().map(row=>row.code),['153','159','621','689']);
    const manifests=app.db.prepare('SELECT * FROM schema_migrations ORDER BY version').all();
    assert.deepEqual(manifests.map(row=>[row.version,row.from_version]),MIGRATION_PAIRS.map(([v,f])=>[Number(v),Number(f)]));
    for(const manifest of manifests){assert.match(manifest.legacy_sha256,/^[a-f0-9]{64}$/);assert.match(manifest.ddl_sha256,/^[a-f0-9]{64}$/);assert.ok(Number.isFinite(Date.parse(manifest.applied_at)));}
    const user=app.getUser(USER);assert.deepEqual(app.command(user,COMPANY,'document.post',f.input,'legacy-key'),f.response);
    assert.equal(tableState(app.db,f.columns),f.state,'replay adds no new audit/source/outbox/idempotency effect');
    assert.equal(app.read(user,COMPANY,'overview').receivables,'120.00');assert.equal(app.verifyAll().ok,true);
    assert.throws(()=>app.db.exec("UPDATE schema_migrations SET applied_at='changed'"),/MIGRATION_APPEND_ONLY/);
  }finally{app.close();}
  const restarted=new FinanceService(f.path);try{assert.equal(tableState(restarted.db,f.columns),f.state);assert.deepEqual(restarted.db.prepare('SELECT version FROM schema_migrations ORDER BY version').all().map(row=>row.version),expectedMigrationVersions);assert.equal(restarted.verifyAll().ok,true);}finally{restarted.close();}
});

test('altered v1 cannot receive a migration or writing PRAGMA and original bytes survive rejection',async t=>{
  const d=await ownedDirectory(t);
  for(const kind of ['missing','noop']){
    const path=join(d,kind+'.sqlite');legacyFixture(path);const edit=new DatabaseSync(path);
    try{edit.exec('DROP TRIGGER posted_journal_immutable');if(kind==='noop')edit.exec("CREATE TRIGGER posted_journal_immutable BEFORE UPDATE ON journals WHEN OLD.status='posted' BEGIN SELECT 1;END");}finally{edit.close();}
    const before=await readFile(path),files=(await readdir(d)).sort();
    assert.throws(()=>new FinanceService(path),error=>error.code==='SCHEMA_INVALID');assert.deepEqual(await readFile(path),before);assert.deepEqual((await readdir(d)).sort(),files);
  }
});

test('canonical v1 with corrupted audit data is rejected before its file is changed',async t=>{
  const d=await ownedDirectory(t),path=join(d,'damaged-audit.sqlite');legacyFixture(path);const edit=new DatabaseSync(path);
  try{const guard=edit.prepare("SELECT sql FROM sqlite_schema WHERE name='audit_no_update'").get().sql;edit.exec("DROP TRIGGER audit_no_update;UPDATE audit SET payload='{}';");edit.exec(guard);assert.equal(verifySchema(edit,{version:1}).ok,true);}finally{edit.close();}
  const before=await readFile(path);assert.throws(()=>new FinanceService(path),error=>error.code==='MIGRATION_DATA_INVALID');assert.deepEqual(await readFile(path),before);
});

test('late registered migration failure rolls back all v2 DDL, manifest and legacy data',async t=>{
  const d=await ownedDirectory(t),f=legacyFixture(join(d,'rollback.sqlite'));const edit=new DatabaseSync(f.path);
  try{edit.prepare('INSERT INTO accounts VALUES(?,?,?)').run(COMPANY,'153','Synthetic conflicting legacy row');}finally{edit.close();}
  assert.throws(()=>new FinanceService(f.path),/UNIQUE constraint/);
  const probe=new DatabaseSync(f.path,{readOnly:true});try{assert.equal(verifySchema(probe,{version:1}).ok,true);assert.equal(tableState(probe,f.columns),f.state);assert.equal(probe.prepare("SELECT name FROM sqlite_schema WHERE name IN ('products','stock_movements','stock_lines','schema_migrations')").all().length,0);assert.equal(probe.prepare("SELECT name FROM accounts WHERE code='153'").get().name,'Synthetic conflicting legacy row');}finally{probe.close();}
});

test('balanced but source-inconsistent v1 is rejected by financial preflight before migration writes',async t=>{
  const d=await ownedDirectory(t),path=join(d,'source-mismatch.sqlite');legacyFixture(path);const edit=new DatabaseSync(path);
  try {
    const guard=edit.prepare("SELECT sql FROM sqlite_schema WHERE name='posted_line_no_update'").get().sql;
    edit.exec("DROP TRIGGER posted_line_no_update;UPDATE journal_lines SET debit=12001 WHERE id='legacy-jline-1';UPDATE journal_lines SET credit=10001 WHERE id='legacy-jline-2';");
    edit.exec(guard);assert.equal(verifySchema(edit,{version:1}).ok,true);
  }finally{edit.close();}
  const bytes=await readFile(path),files=(await readdir(d)).sort();
  assert.throws(()=>new FinanceService(path),error=>error.code==='MIGRATION_DATA_INVALID'||error.code==='INTEGRITY_FAILED');
  assert.deepEqual(await readFile(path),bytes);assert.deepEqual((await readdir(d)).sort(),files);
});

test('legacy backup CLI snapshots v1 without upgrading its source; isolated restore upgrades only the new target',async t=>{
  const d=await ownedDirectory(t),f=legacyFixture(join(d,'cli-legacy.sqlite'));const before=await readFile(f.path);
  const run=spawnSync(process.execPath,[fileURLToPath(new URL('../scripts/backup.mjs',import.meta.url))],{cwd:d,env:{...process.env,FINANCE_DB:f.path},encoding:'utf8',timeout:10000,windowsHide:true,maxBuffer:1024*1024});
  assert.equal(run.error,undefined);assert.equal(run.status,0,run.stderr);const backup=JSON.parse(run.stdout);
  assert.equal(backup.schemaVersion,1);assert.equal(backup.verificationSchemaVersion,SCHEMA_VERSION);assert.equal(backup.migratedForVerification,true);assert.equal(backup.integrity.ok,true);assert.deepEqual(await readFile(f.path),before);
  const source=new DatabaseSync(f.path,{readOnly:true});try{assert.equal(verifySchema(source,{version:1}).ok,true);assert.equal(tableState(source,f.columns),f.state);}finally{source.close();}
  const bytes=readFileSync(backup.backupPath),target=join(d,'restored.sqlite');const restored=restoreBackup({backupPath:backup.backupPath,manifestPath:backup.manifestPath,targetPath:target});
  assert.equal(restored.ok,true);assert.equal(restored.sourceSchemaVersion,1);assert.equal(restored.restoredSchemaVersion,SCHEMA_VERSION);assert.equal(restored.migrated,true);assert.equal(restored.integrity.ok,true);assert.deepEqual(readFileSync(backup.backupPath),bytes);assert.deepEqual(await readFile(f.path),before);
  const app=new FinanceService(target);try{assert.equal(tableState(app.db,f.columns),f.state);assert.equal(app.verifyAll().ok,true);}finally{app.close();}
});

test('manifest cannot mislabel a valid v1 snapshot as v2 before restore',async t=>{
  const d=await ownedDirectory(t),f=legacyFixture(join(d,'mislabel.sqlite')),target=join(d,'target.sqlite');
  const bytes=await readFile(f.path),manifestPath=join(d,'mislabel.manifest.json');
  writeFileSync(manifestPath,JSON.stringify({format:'finance-workbench-backup-v1',schemaVersion:2,file:basename(f.path),sha256:hash(bytes),id:'synthetic-mislabel'}));
  assert.throws(()=>restoreBackup({backupPath:f.path,manifestPath,targetPath:target}),error=>error.code==='SCHEMA_INVALID');noTarget(target);assert.deepEqual(await readFile(f.path),bytes);
});
