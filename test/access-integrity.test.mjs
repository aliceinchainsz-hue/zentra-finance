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
import { createBackupFromPath, restoreBackup } from '../scripts/storage.mjs';

const TENANT='access-integrity-tenant',ADMIN='access-integrity-admin',VIEWER='access-integrity-viewer';
const PASSWORD='Synthetic-Access-Integrity-2026!';
const hash=bytes=>createHash('sha256').update(bytes).digest('hex');
const fileHash=path=>hash(readFileSync(path));
const canonical=value=>value&&typeof value==='object'
  ?Array.isArray(value)?'['+value.map(canonical).join(',')+']'
    :'{'+Object.keys(value).sort().map(key=>JSON.stringify(key)+':'+canonical(value[key])).join(',')+'}'
  :JSON.stringify(value);

async function owned(t) {
  const prefix='finance-access-source-integrity-',directory=await mkdtemp(join(tmpdir(),prefix));
  t.after(async()=>{
    assert.equal(dirname(resolve(directory)),resolve(tmpdir()));
    assert.ok(basename(directory).startsWith(prefix));
    await rm(directory,{recursive:true,force:true});
  });
  return directory;
}

function fixture(path) {
  const service=new FinanceService(path);
  // Fixed, format-valid synthetic credential bytes are never authenticated.
  // This baseline has no company, proving installation-wide source validation.
  service._transaction(()=>{
    service._run('INSERT INTO tenants(id,name) VALUES(?,?)',TENANT,'Synthetic access integrity tenant');
    for(const [id,role]of [[ADMIN,'admin'],[VIEWER,'viewer']])service._run(
      'INSERT INTO users(id,tenant_id,username,name,role,password_salt,password_hash) VALUES(?,?,?,?,?,?,?)',
      id,TENANT,id+'@fixture.local','Synthetic '+role,role,'00112233445566778899aabbccddeeff','0'.repeat(128));
    service._captureAccessBaselines();
  });
  const admin=()=>service.getUser(ADMIN);
  return {service,admin,command:(action,input,key=randomUUID())=>service.accessCommand(admin(),action,input,key)};
}

function journalAmounts(db) {
  const statement=db.prepare('SELECT id,journal_id,account_code,debit,credit,party_id,cash_account_id FROM journal_lines ORDER BY id');
  statement.setReadBigInts(true);return statement.all();
}

function coherentMutation(service,mutate) {
  const db=service.db,before=journalAmounts(db),guards=db.prepare("SELECT name,sql FROM sqlite_schema WHERE type='trigger' ORDER BY name").all();
  // Model a corrupt imported file under full local file authority, not an API
  // exploit. Exact registered guards are restored before any verification.
  db.exec('BEGIN IMMEDIATE');
  try {
    for(const guard of guards)db.exec(`DROP TRIGGER "${guard.name}"`);
    mutate(db);
    let previous='0'.repeat(64);
    for(const row of db.prepare('SELECT * FROM audit ORDER BY id').all()) {
      const event={tenantId:row.tenant_id,companyId:row.company_id,actorId:row.actor_id,action:row.action,entityType:row.entity_type,entityId:row.entity_id,
        occurredAt:row.occurred_at,payload:row.payload,prevHash:previous};
      const current=hash(canonical(event));db.prepare('UPDATE audit SET prev_hash=?,hash=? WHERE id=?').run(previous,current,row.id);previous=current;
    }
    for(const guard of guards)db.exec(guard.sql+';');
    db.exec('COMMIT');
  }catch(error){db.exec('ROLLBACK');throw error;}
  assert.equal(db.prepare('PRAGMA user_version').get().user_version,SCHEMA_VERSION,'This independent fixture uses the current registered target schema');
  assert.equal(verifySchema(db,{version:SCHEMA_VERSION}).ok,true,'The exact registered catalog must remain intact');
  assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(),[]);
  assert.deepEqual(journalAmounts(db),before,'No persisted financial journal amount changed');
  assert.equal(service._verifyAudit().ok,true,'Source rejection must not rely on a broken hash chain');
}

function rewriteSourceEvidence(service,eventId,{actorId,input}={}) {
  const db=service.db,event=service._safeAccessEvent(service._get('SELECT * FROM access_events WHERE id=?',eventId));
  db.prepare('UPDATE audit SET actor_id=?,occurred_at=?,payload=? WHERE entity_id=? AND entity_type=?')
    .run(event.actorId,event.occurredAt,canonical(event),eventId,'access-event');
  db.prepare('UPDATE outbox SET payload=? WHERE entity_id=?').run(canonical(event),eventId);
  const receipt=db.prepare('SELECT rowid AS ordinal,* FROM idempotency WHERE tenant_id=? AND action=?').all(TENANT,event.action).find(row=>JSON.parse(row.response).event?.id===eventId);
  assert.ok(receipt,'The exact generic receipt must exist');
  const result={tenantId:TENANT,action:event.action,event};
  db.prepare('UPDATE idempotency SET user_id=?,response=?,payload_hash=? WHERE rowid=?')
    .run(actorId??receipt.user_id,JSON.stringify(result),input?hash(canonical(input)):receipt.payload_hash,receipt.ordinal);
  return event;
}

async function rejectedEntrypoints(directory,path) {
  const db=new DatabaseSync(path);try{db.exec('PRAGMA journal_mode=DELETE;');}finally{db.close();}
  const before=fileHash(path),initialEntries=await readdir(directory);
  for(const suffix of ['-wal','-shm'])assert.equal(existsSync(path+suffix),false);
  assert.throws(()=>new FinanceService(path),error=>error.code==='INTEGRITY_FAILED','Current corrupt source must be rejected before writing PRAGMA');
  assert.equal(fileHash(path),before,'Rejected startup must preserve original source bytes');
  assert.deepEqual(await readdir(directory),initialEntries,'Rejected startup must create no source sidecars');
  const backupDirectory=join(directory,basename(path)+'.rejected-backups');
  assert.throws(()=>createBackupFromPath(path,{directory:backupDirectory}));
  assert.equal(fileHash(path),before,'Read-only backup must preserve its source');
  assert.deepEqual(await readdir(backupDirectory),[],'No rejected snapshot may remain as an accepted backup');
  const manifestPath=join(directory,basename(path)+'.manifest.json'),targetPath=join(directory,basename(path)+'.restore.sqlite');
  writeFileSync(manifestPath,JSON.stringify({format:'finance-workbench-backup-v1',id:'synthetic-access-source',schemaVersion:SCHEMA_VERSION,file:basename(path),sha256:before}),{flag:'wx'});
  assert.throws(()=>restoreBackup({backupPath:path,manifestPath,targetPath}));
  assert.equal(fileHash(path),before,'Rejected restore must preserve its original source');
  for(const candidate of [targetPath,targetPath+'-wal',targetPath+'-shm'])assert.equal(existsSync(candidate),false,'Only a new owned rejected target may be removed');
  for(const suffix of ['-wal','-shm'])assert.equal(existsSync(path+suffix),false,'Read-only validation must leave no source WAL/SHM');
}

test('coherent grant before its company creation audit fails chronological access replay and all file entrypoints with exact guards and source bytes preserved',async t=>{
  const directory=await owned(t),path=join(directory,'future-company-grant.sqlite'),f=fixture(path);
  try {
    const baseline=JSON.parse(f.service._get('SELECT snapshot FROM access_baselines WHERE tenant_id=?',TENANT).snapshot);
    assert.deepEqual(baseline.companyIds,[]);
    const company=f.service.createCompany(f.admin(),{name:'Synthetic future access company'},randomUUID());
    const input={id:VIEWER,companyId:company.id,granted:true,expectedRevision:'0',reason:'Synthetic grant after company creation'};
    const granted=f.command('membership.set',input);
    assert.equal(f.service.verifyAll().ok,true,'The original valid chronology must be accepted');
    coherentMutation(f.service,db=>{
      const creation=db.prepare("SELECT * FROM audit WHERE action='company.create' AND entity_id=?").get(company.id);
      const grant=db.prepare("SELECT * FROM audit WHERE action='membership.set' AND entity_id=?").get(granted.event.id);
      assert.ok(creation.id<grant.id);
      const earlier=new Date(Date.parse(creation.occurred_at)-1000).toISOString();
      db.prepare('UPDATE access_events SET occurred_at=? WHERE id=?').run(earlier,granted.event.id);
      const event=rewriteSourceEvidence(f.service,granted.event.id);
      const update=db.prepare('UPDATE audit SET tenant_id=?,company_id=?,actor_id=?,action=?,entity_type=?,entity_id=?,occurred_at=?,payload=? WHERE id=?');
      update.run(TENANT,null,ADMIN,'membership.set','access-event',event.id,earlier,canonical(event),creation.id);
      update.run(creation.tenant_id,creation.company_id,creation.actor_id,creation.action,creation.entity_type,creation.entity_id,creation.occurred_at,creation.payload,grant.id);
    });
    const result=f.service.verifyAll();assert.equal(result.ok,false);
    assert.ok(result.errors.some(error=>/Access event authority or source mismatch/iu.test(error)),JSON.stringify(result.errors));
  }finally{f.service.close();}
  await rejectedEntrypoints(directory,path);
});

test('recognized orphan access outbox in a zero-company installation fails source verification, prewrite startup, read-only backup and isolated restore',async t=>{
  const directory=await owned(t),path=join(directory,'orphan-access-outbox.sqlite'),f=fixture(path);
  try {
    assert.equal(f.service._get('SELECT COUNT(*) AS count FROM companies').count,0n);
    assert.equal(f.service.verifyAll().ok,true);
    coherentMutation(f.service,db=>db.prepare('INSERT INTO outbox(id,tenant_id,company_id,event_type,entity_id,payload,created_at) VALUES(?,?,?,?,?,?,?)')
      .run('synthetic-orphan-access-outbox',TENANT,'tenant','user.sessions.revoke','access-event-with-no-source','{}',new Date().toISOString()));
    const result=f.service.verifyAll();assert.equal(result.ok,false);
    assert.ok(result.errors.some(error=>/Orphan or mismatched access outbox/iu.test(error)),JSON.stringify(result.errors));
  }finally{f.service.close();}
  await rejectedEntrypoints(directory,path);
});

test('coherent access role commitments, borrowed pre-event viewer authority and secret receipt plaintext taints fail all file entrypoints without financial or source-byte changes',async t=>{
  const directory=await owned(t);
  // Three different source fixtures share this one group; no extra test count.
  for(const variant of ['correlated-public-role','borrowed-viewer-authority','secret-receipt-plaintext']) {
    const path=join(directory,variant+'.sqlite'),f=fixture(path);
    try {
      assert.equal(f.service._get('SELECT COUNT(*) AS count FROM companies').count,0n);
      if(variant==='secret-receipt-plaintext') {
        const result=f.command('user.create',{username:'access-created@fixture.local',name:'Synthetic created viewer',role:'viewer',password:PASSWORD,companyIds:[],reason:'Synthetic secret receipt proof'});
        assert.equal(f.service.verifyAll().ok,true);
        for(const table of ['audit','outbox','idempotency'])for(const row of f.service._all('SELECT * FROM '+table))assert.equal(JSON.stringify(row,(_key,value)=>typeof value==='bigint'?value.toString():value).includes(PASSWORD),false);
        coherentMutation(f.service,db=>{
          const receipt=db.prepare('SELECT rowid AS ordinal,* FROM access_receipts WHERE target_user_id=?').get(result.event.targetUserId),input=JSON.parse(receipt.public_input);
          assert.equal(receipt.public_input.includes(PASSWORD),false);assert.equal(receipt.response.includes(PASSWORD),false);
          input.password=PASSWORD;
          db.prepare('UPDATE access_receipts SET public_input=?,payload_hash=? WHERE rowid=?').run(canonical(input),hash(canonical(input)),receipt.ordinal);
        });
      }else{
        const input={id:VIEWER,name:'Synthetic updated viewer',role:'viewer',active:true,expectedRevision:'0',reason:'Synthetic original public-role commitment'};
        const result=f.command('user.update',input);assert.equal(f.service.verifyAll().ok,true);
        coherentMutation(f.service,db=>{
          const source=db.prepare('SELECT * FROM access_events WHERE id=?').get(result.event.id),after=JSON.parse(source.after_state);after.role='admin';
          db.prepare('UPDATE users SET role=? WHERE id=?').run('admin',VIEWER);
          db.prepare('UPDATE access_events SET after_state=?,actor_id=? WHERE id=?').run(canonical(after),variant==='borrowed-viewer-authority'?VIEWER:ADMIN,source.id);
          rewriteSourceEvidence(f.service,source.id,variant==='borrowed-viewer-authority'?{actorId:VIEWER,input:{...input,role:'admin'}}:{});
        });
      }
      const result=f.service.verifyAll();assert.equal(result.ok,false);
      const expected=variant==='secret-receipt-plaintext'?/Private access receipt input mismatch/iu:variant==='correlated-public-role'?/Public access receipt commitment mismatch/iu:/Access event authority or source mismatch/iu;
      assert.ok(result.errors.some(error=>expected.test(error)),JSON.stringify(result.errors));
    }finally{f.service.close();}
    await rejectedEntrypoints(directory,path);
  }
});
