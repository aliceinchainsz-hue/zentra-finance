import {mkdtempSync as fixtureMkdtempSync} from './support/fixture-paths.mjs';
import test,{before,after} from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import {spawn} from 'node:child_process';
import {randomUUID} from 'node:crypto';
import {DatabaseSync} from 'node:sqlite';
import {fileURLToPath} from 'node:url';
import {FinanceService} from './support/fixture-service.mjs';
import {createBackupFromPath} from '../scripts/storage.mjs';
import {hash,ordinary,put,snapshot,gate,hardMonitor,errorRecord} from './storage-cleanup-helpers.mjs';

const project=path.resolve(path.dirname(fileURLToPath(import.meta.url)),'..');
const worker=path.join(project,'test/storage-cleanup-worker.mjs');
const modes=['verify-close-primary','source-close-primary','source-close-success','vacuum-owned-output','schema-primary-probe-close'];
let root,sourcePath,baseline,control,storageSHA,sourceGuard,initialResources,hardLimitLatch=null;
const completed=[];
async function startGate(){assert.equal(hardLimitLatch,null,'A prior hard resource limit prevents further fixtures or workers');try{return await gate();}catch(error){if(error.resource?.hardLimitExceeded)hardLimitLatch=error.resource;throw error;}}
before(async()=>{
  
  initialResources=await startGate();ordinary(os.tmpdir());ordinary(project);
  root=fixtureMkdtempSync(path.join(os.tmpdir(),'zentra-cleanup-0123-'));ordinary(root);
  storageSHA=hash(path.join(project,'scripts/storage.mjs'));
  sourcePath=path.join(root,'source.sqlite');const service=new FinanceService(sourcePath);
  try{
    service.seedDemo();const actor=service.authenticate('admin@demo.local','Demo-2026!'),documents=[];
    for(let i=0;i<32;i++)documents.push(service.command(actor,'demo-company','document.post',{kind:i%2?'purchase':'sale',number:'CLEANUP-'+i,partyId:i%2?'demo-supplier':'demo-customer',date:'2026-10-05',dueDate:'2026-11-01',lines:[{description:'Owned cleanup fixture',quantity:'1.500',unitPrice:'20.0000',taxRate:'20.00'}]},'cleanup-document-'+i));
    for(let i=0;i<16;i++)service.command(actor,'demo-company','payment.post',{documentId:documents[i].id,cashAccountId:'demo-bank',date:'2026-10-05',amount:'7.00',number:'CLEANUP-PAY-'+i},'cleanup-payment-'+i);
    assert.equal(service.verifyAll().ok,true);
  }finally{service.close();}
  await startGate();baseline=snapshot(sourcePath);put(path.join(root,'source-before.json'),baseline);
  control=createBackupFromPath(sourcePath,{directory:path.join(root,'control-backups')});
  assert.equal(snapshot(control.backupPath).typedSHA,baseline.typedSHA);put(path.join(root,'control.json'),control);
  sourceGuard=[sourcePath,control.backupPath,control.manifestPath].map(p=>({path:p,sha256:hash(p)}));
  put(path.join(root,'test-scope.json'),{project,root,storageSHA,initialResources,sourceDocuments:32,sourcePayments:16,concurrency:1,syntheticOnly:true,mainSQLiteOpened:false,productFilesWritten:false,nativeInput:false,forceKill:false,fixtureRetained:true,driverInjectedEACCESAndEIO:true,driverCreatedVacuumResidue:true,nativeCreatedVacuumResidueClaimed:false,nativeCloseCompletedBeforeInjectedEACCES:true,realOSDiskFull:false,physicalPowerLoss:false,pageFULLMeasuredHere:false});
});
after(()=>{
  if(!root)return;
  put(path.join(root,'result.json'),{ok:completed.length===5&&completed.every(c=>c.ok)&&hardLimitLatch===null,completedAt:new Date().toISOString(),project,root,storageSHA,cases:completed,expectedGroups:5,hardLimitLatch,evidenceRetained:true,mainSQLiteOpened:false,forceKillUsed:false});
});
for(const mode of modes)test('storage cleanup boundary: '+mode,{concurrency:false},async t=>{
  const resources=await startGate();assert.equal(hash(path.join(project,'scripts/storage.mjs')),storageSHA);
  const caseDirectory=path.join(root,mode);fs.mkdirSync(caseDirectory);ordinary(caseDirectory);
  const foreignFiles=[path.join(caseDirectory,'foreign-target.sqlite'),path.join(caseDirectory,'foreign-manifest.sqlite.manifest.json')];
  for(const p of foreignFiles)fs.writeFileSync(p,'Owned foreign sentinel: preserve exactly.\n',{flag:'wx'});
  const probePath=path.join(caseDirectory,'foreign-schema-probe.sqlite'),probe=new DatabaseSync(probePath);
  try{probe.exec('CREATE TABLE controlled_foreign(value TEXT); INSERT INTO controlled_foreign VALUES (\'Preserve foreign schema bytes\'); PRAGMA user_version=0;');}finally{probe.close();}
  const probeBefore=snapshot(probePath);put(path.join(caseDirectory,'probe-before.json'),probeBefore);
  const foreignGuard=foreignFiles.concat(probePath).map(p=>({path:p,sha256:hash(p)})),nonce=randomUUID(),jobPath=path.join(caseDirectory,'job.json');
  const job={nonce,parentPID:process.pid,runRoot:root,caseDirectory,appDir:project,mode,expectation:'primary-first',sourcePath,backupPath:control.backupPath,manifestPath:control.manifestPath,probePath,directory:path.join(caseDirectory,'backups'),targetPath:path.join(caseDirectory,'target.sqlite'),freshTargetPath:path.join(caseDirectory,'fresh-target.sqlite'),foreignFiles};
  put(jobPath,job);t.diagnostic('ZENTRA_STORAGE_CLEANUP_EVIDENCE '+JSON.stringify({root,caseDirectory,sourceBefore:path.join(root,'source-before.json'),workerResult:path.join(caseDirectory,'worker-result.json'),caseResult:path.join(caseDirectory,'case-result.json'),result:path.join(root,'result.json')}));
  const child=spawn(process.execPath,[worker,jobPath,nonce],{cwd:caseDirectory,windowsHide:true,stdio:['ignore','pipe','pipe']}),stdout=[],stderr=[];
  child.stdout.on('data',b=>stdout.push(b));child.stderr.on('data',b=>stderr.push(b));const monitor=hardMonitor();
  let exit;try{exit=await new Promise((resolve,reject)=>{child.once('error',reject);child.once('close',(code,signal)=>resolve({code,signal}));});}
  finally{
    fs.writeFileSync(path.join(caseDirectory,'stdout.txt'),Buffer.concat(stdout),{flag:'wx'});fs.writeFileSync(path.join(caseDirectory,'stderr.txt'),Buffer.concat(stderr),{flag:'wx'});
    const hardFailure=monitor.failure();if(hardFailure)hardLimitLatch=hardFailure;
    try{monitor.stop();}catch(error){hardLimitLatch=hardFailure??{message:error.message};put(path.join(caseDirectory,'resource-hard-limit-failure.json'),{error:errorRecord(error),hardLimitLatch});throw error;}
  }
  assert.equal(exit.code,0);assert.equal(exit.signal,null);
  const owner=JSON.parse(fs.readFileSync(path.join(caseDirectory,'worker-owner.json'),'utf8'));assert.equal(owner.pid,child.pid);assert.equal(owner.parentPID,process.pid);assert.equal(owner.nonce,nonce);
  const result=JSON.parse(fs.readFileSync(path.join(caseDirectory,'worker-result.json'),'utf8'));assert.equal(result.ok,true);
  const targetSnapshots=[job.targetPath,job.freshTargetPath].filter(p=>fs.existsSync(p)).map(p=>({path:p,...snapshot(p)}));
  for(const s of targetSnapshots)assert.equal(s.typedSHA,baseline.typedSHA);
  const backupPaths=[result.freshRecovery.backup.backupPath];
  if(mode==='source-close-success')backupPaths.push(result.originalOperations[0].output?.backupPath??result.originalOperations[0].selectedBackupPath);
  const backupSnapshots=backupPaths.map(p=>({path:p,...snapshot(p)}));for(const value of backupSnapshots)assert.equal(value.typedSHA,baseline.typedSHA);
  const probeAfter=snapshot(probePath);assert.equal(probeAfter.typedSHA,probeBefore.typedSHA);assert.equal(probeAfter.physicalSHA,probeBefore.physicalSHA);
  const afterSource=snapshot(sourcePath);assert.equal(afterSource.typedSHA,baseline.typedSHA);assert.equal(afterSource.physicalSHA,baseline.physicalSHA);
  for(const f of sourceGuard.concat(foreignGuard))assert.equal(hash(f.path),f.sha256);
  assert.equal(hash(path.join(project,'scripts/storage.mjs')),storageSHA);
  const record={mode,ok:true,resources,exit,ownerNonceAndNaturalExitVerified:true,result,targetSnapshots,backupSnapshots,probeAfter,sourceAfter:afterSource,allTypedFieldsSequencesAndCatalogMatched:true,sourceBackupManifestAndForeignFilesByteExact:true,storageCodeByteExact:true};
  put(path.join(caseDirectory,'case-result.json'),record);completed.push(record);
});
