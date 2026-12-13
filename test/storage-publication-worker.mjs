/** Separate ROOT-run harness. No product or frozen helper is patched. */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import {pathToFileURL,fileURLToPath} from 'node:url';
import {syncBuiltinESMExports} from 'node:module';
import {hash,norm,below,ordinary,errorRecord} from './storage-publication-helpers.mjs';
const jobPath=path.resolve(process.argv[2]??''),job=JSON.parse(fs.readFileSync(jobPath,'utf8'));
const projectRoot=path.resolve(path.dirname(fileURLToPath(import.meta.url)),'..');
assert.equal(norm(job.appDir),norm(projectRoot));assert(below(os.tmpdir(),job.runRoot));assert(path.basename(job.runRoot).startsWith('zentra-publication-0123-'));
assert.equal(norm(path.dirname(jobPath)),norm(job.caseDirectory));ordinary(job.runRoot);
assert.equal(job.nonce,process.argv[3]);assert.equal(job.parentPID,process.ppid);assert(below(job.runRoot,job.caseDirectory)&&below(job.caseDirectory,jobPath));
assert(['manifest-cleanup-error','postpublication-cleanup-error','normal-restore','prepublication-primary-and-cleanup-error'].includes(job.mode));
ordinary(job.caseDirectory);ordinary(job.appDir);
for(const key of ['sourcePath','backupPath','manifestPath','targetPath','freshTargetPath','directory'])assert(below(job.runRoot,job[key]));
for(const file of job.foreignFiles)assert(below(job.caseDirectory,file));
const raw=Object.fromEntries(['readFileSync','writeFileSync','writeSync','openSync','unlinkSync','rmSync','mkdtempSync','linkSync'].map(k=>[k,fs[k].bind(fs)]));
const put=(name,value)=>raw.writeFileSync(path.join(job.caseDirectory,name),JSON.stringify(value,null,2)+'\n',{flag:'wx',encoding:'utf8'});
put('worker-owner.json',{pid:process.pid,parentPID:process.ppid,nonce:job.nonce,jobPath,appDir:job.appDir,caseDirectory:job.caseDirectory,mode:job.mode,priority:os.getPriority(0),argv:process.argv,createdAt:new Date().toISOString()});
const baselineFiles=[job.sourcePath,job.backupPath,job.manifestPath,...job.foreignFiles].map(p=>({path:p,sha256:hash(p)}));
const stageDirectories=new Map(),tempDirectories=new Map();let faultEnabled=true,manifestPath=null,manifestDescriptor=null,backupPath=null,stagePath=null,published=false,primaryHook=false,cleanupHook=false,publication=null;
const injected=(code,label)=>Object.assign(new Error('Harness injected '+code+' at '+label),{code,acceptanceInjected:true});
fs.mkdtempSync=function(prefix,...args){const result=raw.mkdtempSync(prefix,...args),resolved=path.resolve(result);const entry={path:resolved,parent:path.dirname(resolved),createdByNativeMkdtemp:true};
  if(path.basename(resolved).startsWith('finance-restore-stage-')&&norm(entry.parent)===norm(path.dirname(job.targetPath))){stageDirectories.set(norm(resolved),entry);assert(below(job.caseDirectory,resolved));ordinary(resolved);}
  else if(path.basename(resolved).startsWith('finance-backup-verify-')&&norm(entry.parent)===norm(os.tmpdir())){tempDirectories.set(norm(resolved),entry);ordinary(resolved);}
  else throw Error('Unexpected product temporary directory');return result;};
fs.openSync=function(file,...args){const fd=raw.openSync(file,...args);if(faultEnabled&&job.mode==='manifest-cleanup-error'&&!manifestPath&&args[0]==='wx'&&typeof file==='string'&&below(job.directory,file)&&file.endsWith('.sqlite.manifest.json')){assert(Number.isInteger(fd)&&fd>=0);manifestPath=path.resolve(file);backupPath=manifestPath.slice(0,-'.manifest.json'.length);manifestDescriptor=fd;}return fd;};
fs.writeFileSync=function(file,...args){if(faultEnabled&&job.mode==='manifest-cleanup-error'&&file===manifestDescriptor&&!primaryHook){primaryHook=true;const bytes=Buffer.from(args[0],'utf8');raw.writeSync(file,bytes.subarray(0,Math.floor(bytes.length/2)));put('primary-boundary.json',{mode:job.mode,faultClass:'driver-injected-partial-manifest-EIO',manifestPath,backupPath,partialManifestBytes:fs.statSync(manifestPath).size,partialManifestSHA:hash(manifestPath),nativeWriteInterrupted:false});throw injected('EIO','partial owned manifest write');}return raw.writeFileSync(file,...args);};
fs.unlinkSync=function(file,...args){if(faultEnabled&&job.mode==='manifest-cleanup-error'&&manifestPath&&norm(file)===norm(manifestPath)&&!cleanupHook){cleanupHook=true;ordinary(manifestPath);put('cleanup-boundary.json',{mode:job.mode,operation:'unlinkSync',exactOwnedManifestPath:manifestPath,throwBeforeNativeUnlink:true});throw injected('EACCES','owned manifest cleanup');}return raw.unlinkSync(file,...args);};
fs.readFileSync=function(file,...args){if(faultEnabled&&job.mode==='prepublication-primary-and-cleanup-error'&&typeof file==='string'&&stageDirectories.has(norm(path.dirname(file)))&&path.basename(file)==='restore.sqlite'&&!primaryHook){primaryHook=true;stagePath=path.resolve(file);put('primary-boundary.json',{mode:job.mode,operation:'stage hash read',stagePath,stageSHA:hash(stagePath),nativeCopyCompleted:true,finalTargetPublished:false});throw injected('EIO','stage hash read');}return raw.readFileSync(file,...args);};
fs.linkSync=function(source,target,...args){if(norm(target)!==norm(job.targetPath))return raw.linkSync(source,target,...args);assert(stageDirectories.has(norm(path.dirname(source))));ordinary(source);const result=raw.linkSync(source,target,...args);published=true;stagePath=path.resolve(source);publication={operation:'native linkSync returned successfully',stagePath,targetPath:path.resolve(target),postVerificationStageSHA:hash(stagePath),publishedTargetSHA:hash(target),stageDirectory:path.dirname(stagePath),verifiedClosedByProductBeforeLink:true};assert.equal(publication.postVerificationStageSHA,publication.publishedTargetSHA);put('publication-boundary.json',publication);return result;};
fs.rmSync=function(candidate,...args){const key=norm(candidate),owned=stageDirectories.get(key)??tempDirectories.get(key);assert(owned,'Only native-registered exact product temp directories may be removed');assert.equal(norm(path.dirname(candidate)),norm(owned.parent));ordinary(candidate);
  const shouldFail=faultEnabled&&!cleanupHook&&stageDirectories.has(key)&&((job.mode==='postpublication-cleanup-error'&&published)||(job.mode==='prepublication-primary-and-cleanup-error'&&primaryHook));
  if(shouldFail){cleanupHook=true;put('cleanup-boundary.json',{mode:job.mode,operation:'rmSync',exactNativeRegisteredStageDirectory:owned.path,published,throwBeforeNativeRecursiveRemove:true});throw injected('EACCES','owned restore stage cleanup');}
  const result=raw.rmSync(candidate,...args);owned.nativeRemovalReturned=true;owned.absentAfterNativeRemoval=!fs.existsSync(candidate);return result;};
syncBuiltinESMExports();
let result;
try{
  const storage=await import(pathToFileURL(path.join(job.appDir,'scripts/storage.mjs')).href);
  let output=null,error=null;try{output=job.mode==='manifest-cleanup-error'?storage.createBackupFromPath(job.sourcePath,{directory:job.directory}):storage.restoreBackup({backupPath:job.backupPath,manifestPath:job.manifestPath,targetPath:job.targetPath});}catch(e){error=errorRecord(e);}
  const originalOperation=JSON.parse(JSON.stringify({ok:error===null,output,error,successReceiptIssued:error===null,published,publication}));
  put('original-operation.json',originalOperation);faultEnabled=false;
  let sameTargetRetry=null,freshRecovery=null;
  if(job.mode==='manifest-cleanup-error'){
    assert(primaryHook&&cleanupHook&&error?.code==='EIO');assert.equal(error.cleanupErrors.length,1);assert.equal(error.cleanupErrors[0].code,'EACCES');assert(fs.existsSync(manifestPath));assert(!fs.existsSync(backupPath));assert.throws(()=>JSON.parse(raw.readFileSync(manifestPath,'utf8')));
    const fresh=storage.createBackupFromPath(job.sourcePath,{directory:job.directory});freshRecovery={backup:fresh,restore:storage.restoreBackup({backupPath:fresh.backupPath,manifestPath:fresh.manifestPath,targetPath:job.targetPath})};
  }else if(job.mode==='postpublication-cleanup-error'){
    assert(cleanupHook&&published&&publication&&fs.existsSync(job.targetPath));assert.equal(hash(job.targetPath),publication.publishedTargetSHA);assert(fs.existsSync(publication.stageDirectory));
    if(job.expectation==='legacy'){assert.equal(output,null);assert.equal(error?.code,'EACCES');}
    else{assert.equal(error,null);assert.equal(output.ok,true);assert.equal(output.published,true);assert.equal(output.cleanup.ok,false);assert.equal(output.cleanup.ownedStageDirectory,publication.stageDirectory);assert(output.cleanup.warnings.length>=1);for(const warning of output.cleanup.warnings){assert.equal(warning.code,'EACCES');assert.equal(typeof warning.message,'string');assert(!warning.message.includes('Harness injected'));assert(!warning.message.includes(job.runRoot));}}
    const before=hash(job.targetPath);try{storage.restoreBackup({backupPath:job.backupPath,manifestPath:job.manifestPath,targetPath:job.targetPath});throw Error('Same target retry unexpectedly succeeded');}catch(e){assert.match(e.message,/zaten|izole|exist/i);sameTargetRetry={refused:true,error:errorRecord(e),publishedTargetByteExact:hash(job.targetPath)===before};}assert(sameTargetRetry.publishedTargetByteExact);
    freshRecovery={restore:storage.restoreBackup({backupPath:job.backupPath,manifestPath:job.manifestPath,targetPath:job.freshTargetPath})};
  }else if(job.mode==='prepublication-primary-and-cleanup-error'){
    assert(primaryHook&&cleanupHook&&error?.code==='EIO');assert.equal(error.cleanupErrors.length,1);assert.equal(error.cleanupErrors[0].code,'EACCES');assert(!published&&!fs.existsSync(job.targetPath));assert(fs.existsSync(stagePath));
    sameTargetRetry={refused:false,restore:storage.restoreBackup({backupPath:job.backupPath,manifestPath:job.manifestPath,targetPath:job.targetPath})};
  }else{assert.equal(error,null);assert.equal(output.ok,true);assert(published&&fs.existsSync(job.targetPath));assert(!fs.existsSync(publication.stageDirectory));if(job.expectation!=='legacy'){assert.equal(output.published,true);assert.equal(output.cleanup.ok,true);} }
  for(const file of baselineFiles)assert.equal(hash(file.path),file.sha256,file.path);
  result={ok:true,mode:job.mode,expectation:job.expectation,originalOperation,sameTargetRetry,freshRecovery,manifestResidue:manifestPath?{path:manifestPath,exists:fs.existsSync(manifestPath),sha256:hash(manifestPath),ownedSnapshotRemoved:!fs.existsSync(backupPath)}:null,registeredStageDirectories:[...stageDirectories.values()],registeredVerificationTempDirectories:[...tempDirectories.values()],protectedSourceBackupManifestAndForeignFilesByteExact:true,bugReproduced:job.mode==='postpublication-cleanup-error'&&job.expectation==='legacy',physicalPowerLossClaimed:false,OSDiskFullClaimed:false,nativeCopyInterruptedClaimed:false,forceKillUsed:false};
}catch(error){result={ok:false,mode:job.mode,expectation:job.expectation,error:errorRecord(error),published,publication,registeredStageDirectories:[...stageDirectories.values()],registeredVerificationTempDirectories:[...tempDirectories.values()]};process.exitCode=23;}
finally{for(const [key,value]of Object.entries(raw))fs[key]=value;syncBuiltinESMExports();}
put('worker-result.json',result);
