/** Clean-check wrapper, independent of original acceptance machinery. ROOT/CI execution only. */
import assert from 'node:assert/strict';import fs from 'node:fs';import path from 'node:path';import os from 'node:os';
import {fileURLToPath} from 'node:url';
import {gate} from './resource-guard.mjs';
import {createVerificationRunner} from './verification-runner.mjs';
const project=path.resolve(path.dirname(fileURLToPath(import.meta.url)),'..');
assert.equal(process.platform,'win32','Full suite includes real Windows CMD assertions');
assert(/^24\.(?:1[5-9]|[2-9]\d|\d{3,})\.\d+$/.test(process.versions.node),'Stable Node >=24.15.0 <25 required');
os.setPriority(0,os.constants.priority.PRIORITY_BELOW_NORMAL);
const initial=await gate(),root=fs.mkdtempSync(path.join(os.tmpdir(),'zentra-windows-check-'));
const write=(name,value)=>fs.writeFileSync(path.join(root,name),JSON.stringify(value,null,2)+'\n',{flag:'wx'});
const env={...process.env};for(const key of Object.keys(env))if(['FINANCE_DB','FINANCE_PORT','NODE_OPTIONS','NODE_AUTH_TOKEN'].includes(key)||key.startsWith('PLAYWRIGHT_'))delete env[key];
let hardLimit=null;const steps=[],runner=createVerificationRunner();let failedStep=null;
try{
  const commands=[{name:'npm-ci',exe:process.env.ComSpec??'cmd.exe',args:['/d','/s','/c','npm.cmd ci --ignore-scripts --offline --no-audit --no-fund']},{name:'check',exe:process.env.ComSpec??'cmd.exe',args:['/d','/s','/c','npm.cmd run check']},{name:'test',exe:process.env.ComSpec??'cmd.exe',args:['/d','/s','/c','npm.cmd test']}];
  for(const command of commands){
    assert.equal(hardLimit,null,'A prior hard limit prohibits all subsequent commands');const resources=await gate();
    const out=[],err=[];let step;
    try{step=await runner.run(command,{cwd:project,env,onSpawn:handle=>{if(Number.isInteger(handle.identity.pid))os.setPriority(handle.identity.pid,os.constants.priority.PRIORITY_BELOW_NORMAL);},onStdout:b=>{out.push(b);process.stdout.write(b);},onStderr:b=>{err.push(b);process.stderr.write(b);}});}
    catch(error){hardLimit=error.code==='RESOURCE_HARD_LIMIT'?error.resource:null;failedStep=error.receipt??{name:command.name,resources};throw error;}
    finally{fs.writeFileSync(path.join(root,command.name+'-stdout.txt'),Buffer.concat(out),{flag:'wx'});fs.writeFileSync(path.join(root,command.name+'-stderr.txt'),Buffer.concat(err),{flag:'wx'});}
    steps.push({...step,naturalExit:step.cancellation===null});write(command.name+'.json',steps.at(-1));
  }
  write('result.json',{ok:true,completedAt:new Date().toISOString(),version:JSON.parse(fs.readFileSync(path.join(project,'package.json'),'utf8')).version,node:process.versions.node,platform:process.platform,initial,steps,hardLimit,cleanFullSuiteCommandsCompleted:true,wrapperForcedKillUsed:false,mainDatabaseSelectedByWrapper:false,cloudAcceptanceClaimed:false,linuxAcceptanceClaimed:false,evidenceDirectory:root});
  console.log(JSON.stringify({ok:true,evidenceDirectory:root,commands:steps.length}));
}catch(error){write('failure.json',{ok:false,message:error.message,code:error.code??null,resource:error.resource??null,hardLimit,steps,failedStep,node:process.versions.node,platform:process.platform,wrapperForcedKillUsed:!!failedStep?.cancellation?.forceSignalAttempts,directChildCleanupProven:failedStep?.directChildCleanupProven??null,processTreeCleanupProven:false});throw error;}
