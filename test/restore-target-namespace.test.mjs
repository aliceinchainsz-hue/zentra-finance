import test from 'node:test';import assert from 'node:assert/strict';import fs from 'node:fs';import path from 'node:path';import os from 'node:os';
import {createHash} from 'node:crypto';import {DatabaseSync} from 'node:sqlite';import {syncBuiltinESMExports} from 'node:module';
import {mkdtempSync} from './support/fixture-paths.mjs';import {FinanceService} from './support/fixture-service.mjs';
import {createBackupFromPath,restoreBackup} from '../scripts/storage.mjs';
const hash=p=>createHash('sha256').update(fs.readFileSync(p)).digest('hex'),occupied=/zaten|izole|exist/i;
const suffixes=['','-wal','-shm','-journal'];
function fixture(t){
 const root=mkdtempSync(path.join(os.tmpdir(),'finance-restore-namespace-')),identity=fs.lstatSync(root,{bigint:true}),source=path.join(root,'source.sqlite'),s=new FinanceService(source);
 try{s.seedDemo();}finally{s.close();}const backup=createBackupFromPath(source,{directory:path.join(root,'backups')});
 const protectedFiles=[source,backup.backupPath,backup.manifestPath].map(p=>({path:p,sha256:hash(p)}));
 t.after(()=>{try{for(const f of protectedFiles)assert.equal(hash(f.path),f.sha256);}finally{const current=fs.lstatSync(root,{bigint:true});assert.equal(path.dirname(root),path.resolve(os.tmpdir()));assert.ok(current.isDirectory()&&!current.isSymbolicLink()&&current.ino===identity.ino&&current.dev===identity.dev);fs.rmSync(root,{recursive:true});}});
 return {root,backup,restore:targetPath=>restoreBackup({backupPath:backup.backupPath,manifestPath:backup.manifestPath,targetPath})};
}
function nativeHotJournal(root){
 const file=path.join(root,'unrelated.sqlite'),db=new DatabaseSync(file);let journal;
 try{db.exec('PRAGMA journal_mode=DELETE;PRAGMA synchronous=FULL;PRAGMA user_version=123;CREATE TABLE unrelated_marker(id INTEGER PRIMARY KEY,value TEXT);BEGIN;');const insert=db.prepare('INSERT INTO unrelated_marker VALUES(?,?)');for(let i=1;i<=700;i++)insert.run(i,'old synthetic '+String(i)+'x'.repeat(900));db.exec('COMMIT;PRAGMA cache_size=1;PRAGMA cache_spill=ON;BEGIN IMMEDIATE;PRAGMA user_version=777;UPDATE unrelated_marker SET value=replace(value,\'old synthetic\',\'new synthetic\');');journal=fs.readFileSync(file+'-journal');assert.equal(journal.subarray(0,8).toString('hex'),'d9d505f920a163d7');assert(journal.length>512);db.exec('ROLLBACK');}finally{db.close();}return journal;
}

test('restore refuses a native hot rollback journal before publishing any database',t=>{
 const f=fixture(t),target=path.join(f.root,'target.sqlite'),journal=target+'-journal';fs.writeFileSync(journal,nativeHotJournal(f.root),{flag:'wx'});const before=hash(journal);
 assert.throws(()=>f.restore(target),occupied);assert.equal(fs.existsSync(target),false);assert.equal(hash(journal),before);
 assert.equal(fs.readdirSync(f.root).some(name=>name.startsWith('finance-restore-stage-')),false);
});

test('every occupied restore filename and SQLite sidecar remains byte-exact',t=>{
 const f=fixture(t);for(const [index,suffix] of suffixes.entries()){
  const target=path.join(f.root,'occupied-'+index+'.sqlite'),entry=target+suffix;fs.writeFileSync(entry,'Owned namespace sentinel '+suffix,{flag:'wx'});const before=hash(entry);
  assert.throws(()=>f.restore(target),occupied);assert.equal(hash(entry),before);if(suffix)assert.equal(fs.existsSync(target),false);
 }
});

test('dangling aliases count as occupied restore filenames and sidecars without being followed',t=>{
 const f=fixture(t);for(const [index,suffix] of suffixes.entries()){
  const target=path.join(f.root,'dangling-'+index+'.sqlite'),entry=target+suffix;fs.symlinkSync(path.join(f.root,'missing-'+index),entry,process.platform==='win32'?'junction':'file');
  assert.equal(fs.existsSync(entry),false);assert.equal(fs.lstatSync(entry).isSymbolicLink(),true);
  assert.throws(()=>f.restore(target),occupied);assert.equal(fs.lstatSync(entry).isSymbolicLink(),true);assert.equal(fs.existsSync(target),false);
 }
});

test('a rollback journal arriving during stage copy blocks final publication and survives stage cleanup',t=>{
 const f=fixture(t),target=path.join(f.root,'late.sqlite'),journal=target+'-journal',copy=fs.copyFileSync;let injected=false;
 fs.copyFileSync=function(source,destination,...args){const result=copy(source,destination,...args);if(path.basename(destination)==='restore.sqlite'&&path.basename(path.dirname(destination)).startsWith('finance-restore-stage-')){assert.equal(path.dirname(path.dirname(destination)),f.root);fs.writeFileSync(journal,'Owned late rollback journal',{flag:'wx'});injected=true;}return result;};syncBuiltinESMExports();
 try{assert.throws(()=>f.restore(target),occupied);}finally{fs.copyFileSync=copy;syncBuiltinESMExports();}
 assert.equal(injected,true);assert.equal(fs.existsSync(target),false);assert.equal(fs.readFileSync(journal,'utf8'),'Owned late rollback journal');
 assert.equal(fs.readdirSync(f.root).some(name=>name.startsWith('finance-restore-stage-')),false);
});

test('driver-injected ENOSPC after a partial stage copy leaves no target and allows one exact retry',t=>{
 const f=fixture(t),target=path.join(f.root,'partial.sqlite'),copy=fs.copyFileSync;let injected=false;
 fs.copyFileSync=function(source,destination,...args){if(path.basename(destination)==='restore.sqlite'&&path.basename(path.dirname(destination)).startsWith('finance-restore-stage-')){assert.equal(path.dirname(path.dirname(destination)),f.root);fs.writeFileSync(destination,fs.readFileSync(source).subarray(0,4096),{flag:'wx'});injected=true;throw Object.assign(new Error('Synthetic partial-copy disk-full fault'),{code:'ENOSPC'});}return copy(source,destination,...args);};syncBuiltinESMExports();
 try{assert.throws(()=>f.restore(target),{code:'ENOSPC'});}finally{fs.copyFileSync=copy;syncBuiltinESMExports();}
 assert.equal(injected,true);assert.equal(fs.existsSync(target),false);assert.equal(fs.readdirSync(f.root).some(name=>name.startsWith('finance-restore-stage-')),false);
 const result=f.restore(target);assert.equal(result.ok,true);const reopened=new FinanceService(target);try{assert.equal(reopened.verifyAll().ok,true);}finally{reopened.close();}
});
