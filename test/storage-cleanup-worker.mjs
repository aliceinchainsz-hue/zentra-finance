/** ROOT-only synthetic boundary worker. Does not edit product source. */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import {DatabaseSync} from 'node:sqlite';
import {pathToFileURL,fileURLToPath} from 'node:url';
import {syncBuiltinESMExports} from 'node:module';
import {hash,norm,below,ordinary,errorRecord} from './storage-cleanup-helpers.mjs';
const jobPath=path.resolve(process.argv[2]??''),job=JSON.parse(fs.readFileSync(jobPath,'utf8'));
const project=path.resolve(path.dirname(fileURLToPath(import.meta.url)),'..');
assert.equal(norm(job.appDir),norm(project));assert(below(os.tmpdir(),job.runRoot));
assert(path.basename(job.runRoot).startsWith('zentra-cleanup-0123-'));ordinary(job.runRoot);
assert.equal(norm(path.dirname(jobPath)),norm(job.caseDirectory));
assert.equal(job.nonce,process.argv[3]);assert.equal(job.parentPID,process.ppid);
assert(below(job.runRoot,job.caseDirectory)&&below(job.caseDirectory,jobPath));
assert(['verify-close-primary','source-close-primary','source-close-success','vacuum-owned-output','schema-primary-probe-close'].includes(job.mode));
assert(['legacy','primary-first'].includes(job.expectation));
for(const key of ['sourcePath','backupPath','manifestPath','directory','targetPath','freshTargetPath'])assert(below(job.runRoot,job[key]));
for(const p of job.foreignFiles)assert(below(job.caseDirectory,p));
assert(below(job.caseDirectory,job.probePath));
ordinary(job.caseDirectory);ordinary(job.appDir);
const raw=Object.fromEntries(['writeFileSync','writeSync','openSync','closeSync','unlinkSync','rmSync','mkdtempSync','copyFileSync'].map(k=>[k,fs[k].bind(fs)]));
const rawPrepare=DatabaseSync.prototype.prepare,rawDBClose=DatabaseSync.prototype.close;
const put=(name,value)=>raw.writeFileSync(path.join(job.caseDirectory,name),JSON.stringify(value,null,2)+'\n',{flag:'wx',encoding:'utf8'});
const captured=p=>({path:p,exists:fs.existsSync(p),...(fs.existsSync(p)?{size:fs.statSync(p).size,sha256:hash(p)}:{})});
const snapshotValue=v=>JSON.parse(JSON.stringify(v));
const injection=(code,label,cause)=>Object.assign(new Error('Harness injected '+code+' at '+label,cause?{cause}:undefined),{code,acceptanceInjected:true});
const baselines=[job.sourcePath,job.backupPath,job.manifestPath,job.probePath,...job.foreignFiles].map(p=>({path:p,sha256:hash(p)}));
const temporary=new Map(),reservations=new Map(),closeEvents=[];
let driverWriteDepth=0;
function driverWrite(file,bytes,options){driverWriteDepth++;try{return raw.writeFileSync(file,bytes,options);}finally{driverWriteDepth--;}}
let state={label:'initial',enabled:true,primary:false,secondary:false,source:null,probe:null,verification:null,manifestDescriptor:null,manifestPath:null,selectedBackupPath:null,nativeVacuum:null,collision:null};
put('worker-owner.json',{pid:process.pid,parentPID:process.ppid,nonce:job.nonce,jobPath,appDir:job.appDir,caseDirectory:job.caseDirectory,mode:job.mode,priority:os.getPriority(0),createdAt:new Date().toISOString()});
fs.mkdtempSync=function(prefix,...args){const p=path.resolve(raw.mkdtempSync(prefix,...args)),parent=path.dirname(p);assert((norm(parent)===norm(os.tmpdir())&&path.basename(p).startsWith('finance-backup-verify-'))||(norm(parent)===norm(job.caseDirectory)&&path.basename(p).startsWith('finance-restore-stage-')));ordinary(p);temporary.set(norm(p),{path:p,parent,nativeCreated:true,rmAttempted:false,rmReturned:false,copiedFrom:null});return p;};
fs.copyFileSync=function(source,destination,...args){const r=raw.copyFileSync(source,destination,...args),entry=temporary.get(norm(path.dirname(destination)));if(entry){entry.copiedFrom=path.resolve(source);entry.copiedPath=path.resolve(destination);entry.copyReturned=true;entry.copiedSHA=hash(destination);}return r;};
fs.rmSync=function(candidate,...args){const entry=temporary.get(norm(candidate));assert(entry,'Only exact native-registered product temp directory may be removed');assert.equal(norm(path.dirname(candidate)),norm(entry.parent));ordinary(candidate);entry.rmAttempted=true;const r=raw.rmSync(candidate,...args);entry.rmReturned=true;entry.absentAfterRM=!fs.existsSync(candidate);return r;};
fs.openSync=function(file,...args){
  const isBackup=typeof file==='string'&&below(job.directory,file)&&file.endsWith('.sqlite')&&args[0]==='wx';
  if(state.enabled&&isBackup&&driverWriteDepth===0&&state.label.startsWith('foreign-')&&!state.collision){
    ordinary(path.dirname(file));assert(!fs.existsSync(file));const bytes=state.label==='foreign-empty'?Buffer.alloc(0):Buffer.from('Foreign collision: exact existing output must survive.\n');
    driverWrite(file,bytes,{flag:'wx'});state.collision={...captured(file),createdBeforeNativeReservation:true,productOwnership:false};
  }
  const fd=raw.openSync(file,...args);
  if(isBackup){assert(Number.isInteger(fd)&&fd>=0);ordinary(file);reservations.set(norm(file),{path:path.resolve(file),origin:driverWriteDepth>0?'harness-driver':'product-reservation',fd,nativeExclusiveCreateReturned:true,initialSize:fs.statSync(file).size,closeReturned:false});}
  if(state.enabled&&job.mode==='source-close-primary'&&typeof file==='string'&&below(job.directory,file)&&file.endsWith('.sqlite.manifest.json')&&args[0]==='wx'&&state.manifestDescriptor===null){state.manifestDescriptor=fd;state.manifestPath=path.resolve(file);}
  return fd;
};
fs.closeSync=function(fd,...args){const r=raw.closeSync(fd,...args);for(const entry of reservations.values())if(entry.fd===fd&&!entry.closeReturned)entry.closeReturned=true;return r;};
fs.writeFileSync=function(file,...args){if(state.enabled&&job.mode==='source-close-primary'&&file===state.manifestDescriptor&&!state.primary){state.primary=true;const bytes=Buffer.from(args[0],'utf8');raw.writeSync(file,bytes.subarray(0,Math.floor(bytes.length/2)));put(state.label+'-primary-boundary.json',{operation:'owned manifest partial write',driverInjected:true,nativeWriteInterrupted:false,manifest:captured(state.manifestPath)});throw injection('EIO','manifest write');}return raw.writeFileSync(file,...args);};
fs.unlinkSync=function(file,...args){if(state.selectedBackupPath&&norm(file)===norm(state.selectedBackupPath))state.ownedOutputUnlinkAttempted=true;return raw.unlinkSync(file,...args);};
DatabaseSync.prototype.prepare=function(sql,...args){
  if(state.enabled&&job.mode==='schema-primary-probe-close'&&sql==='PRAGMA main.user_version'&&!state.probe)state.probe=this;
  const statement=rawPrepare.call(this,sql,...args);if(sql!=='VACUUM INTO ?')return statement;
  const db=this;state.source=db;
  return {run(...values){
    assert.equal(values.length,1);const candidate=path.resolve(values[0]);assert(below(job.directory,candidate));ordinary(path.dirname(candidate));state.selectedBackupPath=candidate;
    if(!state.enabled||job.mode!=='vacuum-owned-output')return statement.run(...values);
    assert(['partial','empty-after-native-failure'].includes(state.label));assert(!state.primary);
    const reserved=reservations.get(norm(candidate));
    if(job.expectation==='primary-first'){assert(reserved?.nativeExclusiveCreateReturned&&reserved.closeReturned);assert.equal(reserved.origin,'product-reservation');assert.equal(reserved.initialSize,0);}else assert(!reserved,'Legacy fixture must disclose absent product reservation');
    const driverBytes=Buffer.from('Driver modeled partial VACUUM output; not SQLite-created bytes.\n');
    driverWrite(candidate,driverBytes,{flag:reserved?'r+':'wx'});ordinary(candidate);
    const beforeNative=captured(candidate);let nativeError;
    try{statement.run(...values);}catch(error){nativeError=error;}
    assert(nativeError,'Original native VACUUM must reject the nonempty destination');assert.equal(nativeError.code,'ERR_SQLITE_ERROR');
    const afterNative=captured(candidate);
    if(state.label==='empty-after-native-failure')driverWrite(candidate,Buffer.alloc(0),{flag:'w'});
    state.primary=true;state.nativeVacuum={originalNativeStatementCalled:true,nativeError:errorRecord(nativeError),beforeNative,afterNative,returnedArtifact:captured(candidate),driverCreatedResidual:true,nativeCreatedResidualClaimed:false,productReservedBeforeNative:!!reserved,productReservationOrigin:reserved?.origin??null,driverTruncatedAfterNativeFailure:state.label==='empty-after-native-failure',realOSFailureClaimed:false};
    put(state.label+'-primary-boundary.json',state.nativeVacuum);throw injection('EIO','VACUUM modeled output boundary',nativeError);
  }};
};
DatabaseSync.prototype.close=function(...args){const r=rawDBClose.call(this,...args);const source=state.enabled&&this===state.source&&['source-close-primary','source-close-success'].includes(job.mode),probe=state.enabled&&this===state.probe&&job.mode==='schema-primary-probe-close';if((source||probe)&&!state.secondary){assert.equal(this.isOpen,false);state.secondary=true;closeEvents.push({label:state.label,kind:probe?'exact schema probe native close':'exact source native close',nativeReturned:true,isOpenAfter:false});put(state.label+'-secondary-boundary.json',closeEvents.at(-1));throw injection('EACCES',probe?'schema probe close after native close':'source close after native close');}return r;};
syncBuiltinESMExports();
let rawServiceVerify,rawServiceClose,FinanceService,result,originalOperations=[];
try{
  ({FinanceService}=await import(pathToFileURL(path.join(job.appDir,'src/core/service.mjs')).href));
  rawServiceVerify=FinanceService.prototype.verifyAll;rawServiceClose=FinanceService.prototype.close;
  FinanceService.prototype.verifyAll=function(...args){const value=rawServiceVerify.call(this,...args),entry=temporary.get(norm(path.dirname(this.dbPath)));if(state.enabled&&job.mode==='verify-close-primary'&&entry&&entry.copiedPath&&norm(entry.copiedPath)===norm(this.dbPath)&&!state.primary){assert(entry.copyReturned&&value.ok);state.primary=true;state.verification=this;put(state.label+'-primary-boundary.json',{operation:'exact clone financial verification returned valid before injected EIO',verificationPath:this.dbPath,nativeCopyReturned:true,integrityOK:value.ok,cloneSHA:hash(this.dbPath)});throw injection('EIO','verification after actual complete verifier');}return value;};
  FinanceService.prototype.close=function(...args){const r=rawServiceClose.call(this,...args);if(state.enabled&&job.mode==='verify-close-primary'&&this===state.verification&&!state.secondary){assert.equal(this.db.isOpen,false);state.secondary=true;closeEvents.push({label:state.label,kind:'exact verification service native close',nativeReturned:true,isOpenAfter:false});put(state.label+'-secondary-boundary.json',closeEvents.at(-1));throw injection('EACCES','verification close after native close');}return r;};
  const storage=await import(pathToFileURL(path.join(job.appDir,'scripts/storage.mjs')).href);
  let schemaPrimaryBaseline=null;if(job.mode==='schema-primary-probe-close'){state.enabled=false;try{storage.assertExistingSchema(job.probePath,{allowLegacy:true});}catch(error){schemaPrimaryBaseline=errorRecord(error);}assert(schemaPrimaryBaseline&&!schemaPrimaryBaseline.acceptanceInjected&&schemaPrimaryBaseline.code!=='EACCES');put('schema-primary-baseline.json',schemaPrimaryBaseline);}
  function perform(label){state={label,enabled:true,primary:false,secondary:false,source:null,probe:null,verification:null,manifestDescriptor:null,manifestPath:null,selectedBackupPath:null,nativeVacuum:null,collision:null};let output=null,error=null;try{output=storage.createBackupFromPath(job.mode==='schema-primary-probe-close'?job.probePath:job.sourcePath,{directory:job.directory});}catch(e){error=errorRecord(e);}const operation=snapshotValue({label,ok:error===null,output,error,primaryHook:state.primary,secondaryHook:state.secondary,schemaPrimaryBaseline,selectedBackupPath:state.selectedBackupPath,nativeVacuum:state.nativeVacuum,collision:state.collision,artifact:state.selectedBackupPath?captured(state.selectedBackupPath):null,verificationDirectories:[...temporary.values()],successReceiptIssued:error===null});put(label+'-original-operation.json',operation);originalOperations.push(operation);state.enabled=false;return operation;}
  if(job.mode==='vacuum-owned-output'){
    for(const label of ['partial','empty-after-native-failure']){const operation=perform(label);assert(operation.primaryHook);assert.equal(operation.error.code,'EIO');assert(operation.error.cause?.code);assert.equal(operation.ok,false);assert.equal(operation.nativeVacuum.nativeCreatedResidualClaimed,false);assert.equal(operation.artifact.exists,job.expectation==='legacy');if(job.expectation==='primary-first')assert(state.ownedOutputUnlinkAttempted);}
    if(job.expectation==='primary-first')for(const label of ['foreign-empty','foreign-nonempty']){const operation=perform(label);assert.equal(operation.ok,false);assert.equal(operation.error.code,'EEXIST');assert(!operation.primaryHook&&!operation.secondaryHook);assert(operation.collision&&!operation.collision.productOwnership);assert.equal(hash(operation.collision.path),operation.collision.sha256);assert.equal(fs.statSync(operation.collision.path).size,operation.collision.size);}
  }else{
    const operation=perform('initial');
    if(job.mode==='schema-primary-probe-close'){
      assert(operation.secondaryHook&&!operation.primaryHook);assert.equal(operation.ok,false);assert.equal(operation.output,null);assert.equal(state.selectedBackupPath,null);assert(!fs.existsSync(job.targetPath));assert(!fs.existsSync(job.directory));
      if(job.expectation==='legacy')assert.equal(operation.error.code,'EACCES');else{assert.equal(operation.error.code,schemaPrimaryBaseline.code);assert.equal(operation.error.message,schemaPrimaryBaseline.message);assert(operation.error.cleanupErrors.some(error=>error.code==='EACCES'));}
    }else if(job.mode==='source-close-success'){
      assert(operation.secondaryHook&&!operation.primaryHook);
      if(job.expectation==='legacy'){assert.equal(operation.error.code,'EACCES');assert.equal(operation.output,null);assert(fs.existsSync(state.selectedBackupPath));assert(fs.existsSync(state.selectedBackupPath+'.manifest.json'));}
      else{assert.equal(operation.error,null);assert.equal(operation.output.sourceCleanup.ok,false);assert.equal(operation.output.sourceCleanup.warnings.length,1);const warning=operation.output.sourceCleanup.warnings[0];assert.equal(warning.code,'EACCES');assert.equal(typeof warning.message,'string');assert(!warning.message.includes('Harness injected'));assert(!warning.message.includes(job.runRoot));assert.equal(hash(operation.output.backupPath),operation.output.sha256);const manifest=JSON.parse(fs.readFileSync(operation.output.manifestPath,'utf8'));assert.equal(manifest.sha256,operation.output.sha256);}
    }else{
      assert(operation.primaryHook&&operation.secondaryHook);assert.equal(operation.error.code,job.expectation==='legacy'?'EACCES':'EIO');
      if(job.expectation==='primary-first'){assert(operation.error.cleanupErrors.some(e=>e.code==='EACCES'));if(job.mode==='verify-close-primary'){const entry=[...temporary.values()].find(e=>e.copiedPath&&state.verification&&norm(e.copiedPath)===norm(state.verification.dbPath));assert(entry?.rmAttempted&&entry.rmReturned&&entry.absentAfterRM);}}
      else if(job.mode==='verify-close-primary'){const entry=[...temporary.values()].find(e=>e.copiedPath&&state.verification&&norm(e.copiedPath)===norm(state.verification.dbPath));assert(entry&&!entry.rmAttempted&&fs.existsSync(entry.path));}
      if(state.selectedBackupPath)assert(!fs.existsSync(state.selectedBackupPath));if(state.manifestPath)assert(!fs.existsSync(state.manifestPath));
    }
  }
  // Recovery is a distinct fault-disabled operation. It cannot mutate the recorded boundary.
  const fresh=storage.createBackupFromPath(job.sourcePath,{directory:job.directory});
  const recovery=storage.restoreBackup({backupPath:fresh.backupPath,manifestPath:fresh.manifestPath,targetPath:job.freshTargetPath});
  const recoveryTargetSHA=hash(job.freshTargetPath);let recoverySameTargetRetry;
  let retryError=null;try{storage.restoreBackup({backupPath:fresh.backupPath,manifestPath:fresh.manifestPath,targetPath:job.freshTargetPath});}catch(error){retryError=error;}assert(retryError,'Existing target must actually throw a refusal');assert.match(retryError.message,/zaten|izole|exist/i);recoverySameTargetRetry={refused:true,error:errorRecord(retryError),targetByteExact:hash(job.freshTargetPath)===recoveryTargetSHA};assert(recoverySameTargetRetry.targetByteExact);
  let successfulCloseRestore=null;
  if(job.mode==='source-close-success'){const original=originalOperations[0],backup=original.output?.backupPath??original.selectedBackupPath,manifest=original.output?.manifestPath??backup+'.manifest.json';successfulCloseRestore=storage.restoreBackup({backupPath:backup,manifestPath:manifest,targetPath:job.targetPath});}
  for(const baseline of baselines)assert.equal(hash(baseline.path),baseline.sha256,baseline.path);
  for(const operation of originalOperations)assert.deepEqual(JSON.parse(fs.readFileSync(path.join(job.caseDirectory,operation.label+'-original-operation.json'),'utf8')),operation);
  result={ok:true,mode:job.mode,expectation:job.expectation,originalOperations,closeEvents,registeredTemporaryDirectories:[...temporary.values()],reservations:[...reservations.values()],freshRecovery:{backup:fresh,restore:recovery},recoverySameTargetRetry,successfulCloseRestore,allOriginalOperationArtifactsMatchFinalSnapshots:true,sourceBackupManifestAndForeignFilesByteExact:true,syntheticOnly:true,nativeCreatedPartialOutputClaimed:false,OSDiskFullClaimed:false,pageQuotaFULLClaimed:false,physicalPowerLossClaimed:false,forceKillUsed:false};
}catch(error){result={ok:false,mode:job.mode,expectation:job.expectation,error:errorRecord(error),originalOperations,closeEvents,registeredTemporaryDirectories:[...temporary.values()],reservations:[...reservations.values()]};process.exitCode=23;}
finally{for(const [k,v]of Object.entries(raw))fs[k]=v;DatabaseSync.prototype.prepare=rawPrepare;DatabaseSync.prototype.close=rawDBClose;if(FinanceService&&rawServiceVerify)FinanceService.prototype.verifyAll=rawServiceVerify;if(FinanceService&&rawServiceClose)FinanceService.prototype.close=rawServiceClose;syncBuiltinESMExports();}
put('worker-result.json',result);
