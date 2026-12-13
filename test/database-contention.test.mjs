import {mkdtemp} from './support/fixture-paths.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import {rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join,dirname,resolve,basename} from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import {createApp} from './support/fixture-server.mjs';
import {allTablesFingerprint} from '../scripts/scale-acceptance.mjs';

async function fixture(t){
  const prefix='zentra-contention-',directory=await mkdtemp(join(tmpdir(),prefix));
  const app=createApp({seed: true, dbPath:join(directory,'owned.sqlite')});
  t.after(async()=>{app.server.closeAllConnections();await app.close();assert.equal(dirname(resolve(directory)),resolve(tmpdir()));assert(basename(directory).startsWith(prefix));await rm(directory,{recursive:true,force:true});});
  await new Promise(done=>app.server.listen(0,'127.0.0.1',done));
  const origin='http://127.0.0.1:'+app.server.address().port;
  const login=await fetch(origin+'/api/login',{method:'POST',headers:{Origin:origin,'Content-Type':'application/json'},body:JSON.stringify({username:'admin@demo.local',password:'Demo-2026!'})});assert.equal(login.status,200);
  const {csrfToken}=await login.json(),cookie=login.headers.get('set-cookie').split(';')[0];
  async function command(){
    const response=await fetch(origin+'/api/companies/demo-company/parties',{method:'POST',headers:{Origin:origin,'Content-Type':'application/json',Cookie:cookie,'X-CSRF-Token':csrfToken,'Idempotency-Key':'owned-contention-key'},body:JSON.stringify({code:'OWNED-CONTENTION',name:'Synthetic busy acceptance',kind:'customer'}),signal:AbortSignal.timeout(20000)});
    const text=await response.text();return{status:response.status,text,body:JSON.parse(text),headers:response.headers};
  }
  return{app,command};
}

test('actual HTTP writer-lock refusal preserves new and previously committed idempotent requests',async t=>{
  const {app,command}=await fixture(t),service=app.service,locker=new DatabaseSync(service.dbPath);
  try{
    assert.equal(service.db.prepare('PRAGMA busy_timeout').get().timeout,5000);
    const fresh=allTablesFingerprint(service);locker.exec('BEGIN IMMEDIATE');
    const refused=await command();assert.equal(refused.status,409);assert.equal(refused.body.error.code,'DATABASE_BUSY');
    assert.match(refused.body.error.message,/Bu denemede yeni kayıt oluşturulmadı/);assert.match(refused.body.error.message,/aynı işlem anahtarıyla/);
    assert.doesNotMatch(refused.text,/ERR_SQLITE_ERROR|database is locked|BEGIN IMMEDIATE|ROLLBACK|stack/);
    assert.equal(refused.headers.get('x-content-type-options'),'nosniff');assert.equal(refused.headers.get('x-frame-options'),'DENY');assert.equal(refused.headers.get('cache-control'),'no-store');
    assert.equal(service.db.isTransaction,false);locker.exec('ROLLBACK');assert.deepEqual(allTablesFingerprint(service),fresh);
    const accepted=await command();assert.equal(accepted.status,201);const committed=allTablesFingerprint(service);
    assert.equal(service.db.prepare("SELECT COUNT(*) AS n FROM parties WHERE code='OWNED-CONTENTION'").get().n,1);
    assert.equal(service.db.prepare("SELECT COUNT(*) AS n FROM idempotency WHERE key='owned-contention-key'").get().n,1);
    locker.exec('BEGIN IMMEDIATE');const blockedReplay=await command();assert.equal(blockedReplay.status,409);assert.equal(blockedReplay.body.error.code,'DATABASE_BUSY');
    assert.match(blockedReplay.body.error.message,/Bu denemede yeni kayıt oluşturulmadı/);assert.doesNotMatch(blockedReplay.body.error.message,/Bu işlem kaydedilmedi/);
    assert.equal(service.db.isTransaction,false);locker.exec('ROLLBACK');assert.deepEqual(allTablesFingerprint(service),committed);
    const replay=await command();assert.equal(replay.status,201);assert.equal(replay.text,accepted.text);assert.deepEqual(allTablesFingerprint(service),committed);
    assert.equal(service.verifyAll().ok,true);
  }finally{if(locker.isTransaction)locker.exec('ROLLBACK');locker.close();}
});

test('a failed nested BEGIN does not erase a caller-owned transaction or misclassify a nonbusy SQL error',async t=>{
  const {app}=await fixture(t),service=app.service,before=allTablesFingerprint(service),actor=service.getUser('admin-user');
  const priorProof={written:service._proofStorageWritten,source:service._sourceContractWritten,templates:service._sourceProofTemplates},callerTemplates=new WeakMap();
  service.db.exec('BEGIN IMMEDIATE');service._proofStorageWritten=true;service._sourceContractWritten=true;service._sourceProofTemplates=callerTemplates;
  try{
    assert.throws(()=>service.command(actor,'demo-company','party.create',{code:'NO-NESTED-COMMIT',name:'Synthetic rejected nested call',kind:'customer'},'no-nested-commit'),error=>{
      assert.equal(error.code,'ERR_SQLITE_ERROR');assert.equal(error.errcode,1);assert.notEqual(error.code,'DATABASE_BUSY');return true;
    });
    assert.equal(service.db.isTransaction,true,'The failed inner BEGIN cannot rollback an existing caller transaction');
    assert.equal(service._proofStorageWritten,true);assert.equal(service._sourceContractWritten,true);assert.equal(service._sourceProofTemplates,callerTemplates);
    assert.deepEqual(allTablesFingerprint(service),before);
  }finally{if(service.db.isTransaction)service.db.exec('ROLLBACK');service._proofStorageWritten=priorProof.written;service._sourceContractWritten=priorProof.source;service._sourceProofTemplates=priorProof.templates;}
  assert.equal(service.db.isTransaction,false);assert.deepEqual(allTablesFingerprint(service),before);assert.equal(service.verifyAll().ok,true);
});
