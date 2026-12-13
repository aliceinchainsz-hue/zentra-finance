import {mkdtemp} from './support/fixture-paths.mjs';
import {seedShowcase} from './support/showcase.mjs';
import {seedSyntheticSingleUser} from './support/synthetic-demo.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import {mkdir,readFile,writeFile,copyFile,access} from 'node:fs/promises';
import {constants} from 'node:fs';
import {fileURLToPath,pathToFileURL} from 'node:url';
import {spawn} from 'node:child_process';
import {createHash} from 'node:crypto';
import {startLocal} from './support/fixture-server.mjs';
import {FinanceService} from './support/fixture-service.mjs';
import {supportedRuntime} from '../scripts/launch.mjs';
import {allTablesFingerprint} from '../scripts/scale-acceptance.mjs';

const project=fileURLToPath(new URL('..',import.meta.url)),launchFile=path.join(project,'scripts/launch.mjs');
const company='demo-company',password='Demo-2026!',hash=bytes=>createHash('sha256').update(bytes).digest('hex');
const cents=value=>{assert.match(value,/^-?\d+\.\d{2}$/);return BigInt(value.replace('.',''));};
const normalize=value=>Array.isArray(value)?value.map(normalize):value&&typeof value==='object'?Object.fromEntries(Object.entries(value).filter(([key])=>key!=='generatedAt').map(([key,item])=>[key,normalize(item)])):value;
async function absent(file){await assert.rejects(access(file),error=>error.code==='ENOENT');}
async function bounded(promise,ms,name){let timer;try{return await Promise.race([promise,new Promise((_,reject)=>{timer=setTimeout(()=>reject(new Error('Owned test deadline: '+name)),ms);})]);}finally{clearTimeout(timer);}}
async function stopServer(server){if(server.listening){server.closeAllConnections();await bounded(new Promise((resolve,reject)=>server.close(error=>error?reject(error):resolve())),5000,'owned HTTP server close');}}
async function listen(server,port=0){await new Promise((resolve,reject)=>{server.once('error',reject);server.listen(port,'127.0.0.1',resolve);});return server.address().port;}
async function unusedPort(){const server=http.createServer();try{return await listen(server);}finally{await stopServer(server);}}

async function fixture(t){
  const directory=await mkdtemp(path.join(os.tmpdir(),'zentra-launcher-')),records=[],cleanups=[];
  assert.equal(path.dirname(path.resolve(directory)),path.resolve(os.tmpdir()));
  t.diagnostic('Retained owned launcher evidence: '+directory);
  t.after(async()=>{for(const cleanup of cleanups.toReversed())await cleanup();await writeFile(path.join(directory,'evidence.json'),JSON.stringify({at:new Date().toISOString(),directory,retained:true,syntheticOnly:true,OSInputUsed:false,personalProcessesChanged:false,records},null,2)+'\n',{flag:'wx'});});
  return {directory,records,cleanups,save:async(name,value)=>writeFile(path.join(directory,name),JSON.stringify(value,null,2)+'\n',{flag:'wx'})};
}

function ownedChild(t,f,executable,args,{cwd=f.directory,env={}}={}){
  const child=spawn(executable,args,{cwd,env:{...process.env,...env},windowsHide:true,stdio:['pipe','pipe','pipe']});
  const record={executable,args,cwd,pid:child.pid,windowsHide:true,priority:'inherited-unchanged',stdout:'',stderr:'',closed:false};f.records.push(record);
  
  child.stdout.on('data',chunk=>{record.stdout+=chunk.toString();if(record.stdout.length>1024*1024)child.kill();});
  child.stderr.on('data',chunk=>{record.stderr+=chunk.toString();if(record.stderr.length>1024*1024)child.kill();});
  const ended=new Promise((resolve,reject)=>{child.once('error',reject);child.once('exit',(code,signal)=>{Object.assign(record,{exitCode:code,signal,closed:true});resolve(record);});});ended.catch(()=>{});
  child.stdin.on('error',error=>{if(error.code!=='EPIPE')record.stdinError=error.message;});child.stdin.end('\r\n');
  const stop=async()=>{if(child.exitCode===null&&child.signalCode===null&&Number.isInteger(child.pid)){record.stopMethod='owned-child-SIGTERM';child.kill('SIGTERM');await bounded(ended,5000,'owned child close');}else await ended;};
  f.cleanups.push(stop);return {child,record,ended,stop};
}
async function completedChild(t,f,executable,args,options){const handle=ownedChild(t,f,executable,args,options);try{return await bounded(handle.ended,15000,'finite owned launcher command');}catch(error){await handle.stop();throw error;}}
async function cliReady(t,f,dbPath,stage){
  const port=await unusedPort();assert(port>=1024&&port!==4326);
  const caller=path.join(f.directory,'unrelated caller');await mkdir(caller,{recursive:true});
  const handle=ownedChild(t,f,process.execPath,[launchFile],{cwd:caller,env:{FINANCE_DB:dbPath,FINANCE_PORT:String(port)}}),origin='http://127.0.0.1:'+port;
  handle.record.stage=stage;const deadline=Date.now()+15000;
  while(!handle.record.stdout.includes(origin)||!handle.record.stdout.includes(path.resolve(dbPath))){
    assert.equal(handle.record.closed,false,'Owned launcher exited before readiness');
    if(Date.now()>deadline)throw new Error('Owned launcher readiness deadline');
    await new Promise(resolve=>setTimeout(resolve,40));
  }
  assert(handle.record.stdout.includes(path.resolve(dbPath)),'Launcher must report its explicit synthetic profile');
  return {...handle,origin,port};
}
async function financialHTTP(origin){
  const healthResponse=await fetch(origin+'/health',{signal:AbortSignal.timeout(10000)});assert.equal(healthResponse.status,200);const health=await healthResponse.json();
  assert.equal(health.product,'Zentra Finance');assert.equal(health.version,JSON.parse(await readFile(path.join(project,'package.json'),'utf8')).version);
  const login=await fetch(origin+'/api/login',{method:'POST',headers:{'Content-Type':'application/json',Origin:origin},body:JSON.stringify({username:'admin@demo.local',password}),signal:AbortSignal.timeout(10000)});assert.equal(login.status,200);
  const cookie=login.headers.get('set-cookie').split(';')[0],response=await fetch(origin+'/api/companies/'+company+'/overview',{headers:{Cookie:cookie},signal:AbortSignal.timeout(10000)});assert.equal(response.status,200);
  const overview=await response.json();
  for(const [name,value]of Object.entries({cashBalance:2015000n,receivables:80000n,payables:35000n,netSales:100000n,expenses:50000n,trialBalanceDifference:0n}))assert.equal(cents(overview[name]),value,'Independent showcase literal cents '+name);
  return {health,overview:normalize(overview),actualHTTPStatuses:[healthResponse.status,login.status,response.status]};
}
function reports(service){const actor=service.getUser('admin-user');return Object.fromEntries(['overview','trial-balance','documents','payments','journals','audit','parties','cash-accounts','reconciliations'].map(resource=>[resource,normalize(service.read(actor,company,resource))]));}

test('supported runtime gate enforces the declared Node 24 minimum and major boundary',()=>{
  const cases=[['24.14.99',false],['24.15.0',true],['24.15.9',true],['24.99.0',true],['23.99.99',false],['25.0.0',false],['24.15',false],['v24.15.0',false],['24.15.0-rc.1',false],['24.15.0-',false],['024.15.0',false],['24.015.0',false],['invalid',false],['',false]];
  for(const [version,expected]of cases)assert.equal(supportedRuntime(version),expected,version);
  assert.equal(supportedRuntime(process.versions.node),true,'The real test executable is supported');
});

test('actual current Node executes unsupported reported-version simulations without opening any DB',async t=>{
  const f=await fixture(t);
  for(const reportedVersion of ['23.9.0','24.14.99','25.0.0']){
    const profile=path.join(f.directory,reportedVersion,'not-created','daily.sqlite');
    const code=`import {launch} from ${JSON.stringify(pathToFileURL(launchFile).href)}; await launch({version:${JSON.stringify(reportedVersion)}});`;
    const result=await completedChild(t,f,process.execPath,['--input-type=module','-e',code],{env:{FINANCE_DB:profile,FINANCE_PORT:'1023'}});
    assert.equal(result.exitCode,78);assert.match(result.stderr,/Node\.js 24\.15\.0/);assert(result.stderr.includes(reportedVersion));await absent(path.dirname(profile));
    result.reportedVersionSimulation=true;result.actualExecutableVersion=process.versions.node;result.realOldNodeInstalledClaimed=false;result.databaseUntouched=true;
  }
});

test('invalid ports are rejected before creating any profile directory or database',async t=>{
  const f=await fixture(t),ports=[0,1023,65536,12.5,NaN,'4326'];
  for(const [index,port]of ports.entries()){
    const dbPath=path.join(f.directory,'invalid-'+index,'daily.sqlite'),messages=[];
    const result=await startLocal({dbPath,port,output:message=>messages.push(message),errorOutput:message=>messages.push(message)});
    assert.deepEqual(result,{ok:false,exitCode:64,code:'INVALID_PORT'});assert.equal(messages.length,1);assert.match(messages[0],/Veri dosyası açılmadı/);await absent(path.dirname(dbPath));f.records.push({case:'invalid-port',port:String(port),result,messages,databaseUntouched:true});
  }
});

test('owned busy HTTP port refuses fresh and existing daily profiles before any DB work and keeps its owner serving',async t=>{
  const f=await fixture(t),owner=http.createServer((_,response)=>{response.writeHead(200,{'Content-Type':'text/plain'});response.end('synthetic-owned-port-still-alive');});t.after(()=>stopServer(owner));
  const port=await listen(owner);assert(port!==4326);const origin='http://127.0.0.1:'+port;
  assert.equal(await (await fetch(origin,{signal:AbortSignal.timeout(5000)})).text(),'synthetic-owned-port-still-alive');
  const newProfile=path.join(f.directory,'never-created-new-profile','daily.sqlite'),existingProfile=path.join(f.directory,'existing-profile','daily.sqlite');await mkdir(path.dirname(existingProfile));let service=new FinanceService(existingProfile);
  service.seedDemo();const before=allTablesFingerprint(service);service.close();service=null;const originalBytes=await readFile(existingProfile),originalSHA=hash(originalBytes);
  for(const dbPath of [newProfile,existingProfile]){
    const messages=[],result=await startLocal({dbPath,port,output:message=>messages.push(message),errorOutput:message=>messages.push(message)});
    assert.deepEqual(result,{ok:false,exitCode:73,code:'PORT_IN_USE'});assert.equal(messages.length,1);assert.match(messages[0],/veri dosyası açılmadı/i);assert.match(messages[0],/Mevcut süreç kapatılmadı/);
    assert.equal(owner.listening,true);assert.equal(await (await fetch(origin,{signal:AbortSignal.timeout(5000)})).text(),'synthetic-owned-port-still-alive');f.records.push({case:'owned-port-conflict',port,dbPath,result,messages,existingOwnerStillServing:true});
  }
  await absent(path.dirname(newProfile));assert.deepEqual(await readFile(existingProfile),originalBytes);assert.equal(hash(await readFile(existingProfile)),originalSHA);
  service=new FinanceService(existingProfile);try{assert.deepEqual(allTablesFingerprint(service),before);assert.equal(service.verifyAll().ok,true);}finally{service.close();}
  await f.save('blocked-existing-profile.json',{sourceSHA:originalSHA,allTableFingerprint:before,newProfileParentAbsent:true});
});

test('normal CLI preserves an explicitly prepared synthetic profile and reports across restarts',async t=>{
  const f=await fixture(t),dbPath=path.join(f.directory,'existing profile','finance.sqlite');
  await mkdir(path.dirname(dbPath));
  let preparedBefore;const prepared=new FinanceService(dbPath);try{seedSyntheticSingleUser(prepared);seedShowcase(prepared);preparedBefore=allTablesFingerprint(prepared);}finally{prepared.close();}
  let child=await cliReady(t,f,dbPath,'first explicit existing profile');
  const firstHTTP=await financialHTTP(child.origin);await child.stop();assert.equal(child.record.closed,true);
  let service=new FinanceService(dbPath),initial,reportsBefore;
  try{
    assert.equal(service.verifyAll().ok,true);initial=allTablesFingerprint(service);assert.deepEqual(initial,preparedBefore);reportsBefore=reports(service);
    assert.equal(reportsBefore.documents.length,2);assert.equal(reportsBefore.payments.length,2);assert.equal(reportsBefore.journals.length,5);assert.equal(cents(reportsBefore['trial-balance'].totalDebit),2245000n);assert.equal(cents(reportsBefore['trial-balance'].totalCredit),2245000n);
  }finally{service.close();}
  child=await cliReady(t,f,dbPath,'restart');const nextHTTP=await financialHTTP(child.origin);assert.deepEqual(nextHTTP,firstHTTP);await child.stop();assert.equal(child.record.closed,true);
  service=new FinanceService(dbPath);try{assert.deepEqual(allTablesFingerprint(service),initial);assert.deepEqual(reports(service),reportsBefore);assert.equal(service.verifyAll().ok,true);}finally{service.close();}
  await f.save('first-and-restart-reports.json',{firstHTTP,nextHTTP,initialFingerprint:initial,reportsBefore,allTablesAfterEqual:true,startupCreatedAccounts:0,preservedExistingProfile:true,syntheticOnly:true,ownedProcessStopUsed:'SIGTERM to owned Node child; subsequent SQLite recovery verified',gracefulOSSignalDeliveryClaimed:false});
});

test('empty normal profile refuses startup, releases its port and accepts an explicitly prepared later profile',async t=>{
  const f=await fixture(t),dbPath=path.join(f.directory,'requires setup','finance.sqlite'),port=await unusedPort();
  assert(port>=1024&&port!==4326);
  const messages=[],result=await startLocal({dbPath,port,output:message=>messages.push(message),errorOutput:message=>messages.push(message)});
  assert.deepEqual(result,{ok:false,exitCode:77,code:'FIRST_SETUP_REQUIRED',firstSetupRequired:true,firstSetupImplemented:false});
  assert.equal(messages.length,1);assert.equal(typeof messages[0],'string');assert.equal(messages[0].length>0,true);
  const empty=new FinanceService(dbPath);try{
    for(const table of ['tenants','users','companies','documents','payments','journals'])assert.equal(empty._get('SELECT count(*) AS count FROM '+table).count,0n,table);
  }finally{empty.close();}
  const portProbe=http.createServer();try{assert.equal(await listen(portProbe,port),port);}finally{await stopServer(portProbe);}
  let preparedBefore;const prepared=new FinanceService(dbPath);try{seedSyntheticSingleUser(prepared);seedShowcase(prepared);preparedBefore=allTablesFingerprint(prepared);}finally{prepared.close();}
  const recovered=await startLocal({dbPath,port,output:()=>{},errorOutput:()=>{}});assert.equal(recovered.ok,true);
  try{await financialHTTP('http://127.0.0.1:'+port);}finally{await recovered.app.close();}
  const verification=new FinanceService(dbPath);try{assert.equal(verification.verifyAll().ok,true);}finally{verification.close();}
  await f.save('first-setup-refusal.json',{result,reservedPortReleased:true,emptyProfileAccounts:0,explicitFixturePreparedOnlyByTest:true,normalRetryOK:true});
});

test('real Windows desktop CMD missing project cannot execute scripts in an owned caller working directory',async t=>{
  if(process.platform!=='win32'){t.skip('Windows-only: executes the shipped Windows CMD launcher');return;}
  const f=await fixture(t),layout=path.join(f.directory,'missing Desktop layout'),caller=path.join(f.directory,'owned caller with spaces');
  await mkdir(layout);await mkdir(path.join(caller,'src'),{recursive:true});await mkdir(path.join(caller,'scripts'));
  const marker=path.join(f.directory,'caller-code-was-executed.json'),sentinel=`import {writeFileSync} from 'node:fs'; writeFileSync(${JSON.stringify(marker)},JSON.stringify({unrelatedCallerExecuted:true}),{flag:'wx'});\n`;
  await writeFile(path.join(caller,'src/server.mjs'),sentinel,{flag:'wx'});await writeFile(path.join(caller,'scripts/launch.mjs'),sentinel,{flag:'wx'});
  const launcher=path.join(layout,'Baslat.cmd');await copyFile(path.join(project,'scripts/desktop-launch.cmd'),launcher,constants.COPYFILE_EXCL);
  const result=await completedChild(t,f,process.env.ComSpec||path.join(process.env.SystemRoot,'System32/cmd.exe'),['/d','/c',launcher],{cwd:caller,env:{FINANCE_DB:path.join(f.directory,'unintended.sqlite'),FINANCE_PORT:'1023'}});
  assert.equal(result.exitCode,72);assert.match(result.stdout,/Zentra Finance: uygulama klasoru veya baslatma dosyasi bulunamadi/);await absent(marker);await absent(path.join(layout,'Veri'));await absent(path.join(f.directory,'unintended.sqlite'));
  result.callerSentinelNotExecuted=true;result.missingProjectExitCode=72;
});

test('real Windows launchers with an empty child PATH report missing Node as exit78 before any profile creation',async t=>{
  if(process.platform!=='win32'){t.skip('Windows-only: executes the shipped Windows CMD launchers');return;}
  const f=await fixture(t),layout=path.join(f.directory,'owned Desktop Node missing'),application=path.join(layout,'Uygulama/zentra-finance-0123');
  await mkdir(path.join(application,'scripts'),{recursive:true});await copyFile(launchFile,path.join(application,'scripts/launch.mjs'),constants.COPYFILE_EXCL);await copyFile(path.join(project,'start-local.cmd'),path.join(application,'start-local.cmd'),constants.COPYFILE_EXCL);
  const launcher=path.join(layout,'Baslat.cmd');await copyFile(path.join(project,'scripts/desktop-launch.cmd'),launcher,constants.COPYFILE_EXCL);
  const emptyPathEnv={...process.env,FINANCE_DB:path.join(layout,'Veri/zentra.sqlite'),FINANCE_PORT:'1023'};for(const key of Object.keys(emptyPathEnv))if(key.toLowerCase()==='path')delete emptyPathEnv[key];emptyPathEnv.Path='';
  // ownedChild overlays supplied values on process.env; remove every inherited
  // spelling by explicitly overriding it to empty as well (Windows is case-insensitive).
  for(const key of Object.keys(process.env))if(key.toLowerCase()==='path')emptyPathEnv[key]='';
  for(const entry of [launcher,path.join(application,'start-local.cmd')]){
    const result=await completedChild(t,f,process.env.ComSpec||path.join(process.env.SystemRoot,'System32/cmd.exe'),['/d','/c',entry],{cwd:layout,env:emptyPathEnv});
    assert.equal(result.exitCode,78);assert.match(result.stdout,/Zentra Finance: Node\.js bulunamadi/);assert.match(result.stdout,/Veri dosyasi acilmadi/);await absent(path.join(layout,'Veri'));await absent(path.join(application,'data'));result.realMissingNodeViaEmptyChildPATH=true;result.installedRuntimeChanged=false;
  }
});
