import { readFileSync, writeFileSync, mkdirSync, lstatSync } from 'node:fs';
import { resolve } from 'node:path';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { gate, monitor } from '../../tools/resource-guard.mjs';
import { spawnOwnedVerificationChild, cancelOwnedVerificationChild } from '../../tools/owned-verification-child.mjs';

// This explicit long-observation coordinator does not alter generic 120s checks.
// Only its captured child handle grants cancellation; never another job/PID.
const phase=process.argv[2]; if(!['pilot','observation'].includes(phase))throw Error('SOAK_PHASE_REQUIRED');
const out=resolve(process.env.SOAK_RUNNER_ARTIFACTS),repo=process.cwd();
if(!process.env.SOAK_RUNNER_ARTIFACTS)throw Error('PRIVATE_ARTIFACTS_REQUIRED');
process.umask(0o077);mkdirSync(out,{mode:0o700});
const hash=b=>createHash('sha256').update(b).digest('hex');
const git=(...a)=>execFileSync('git',a,{cwd:repo,encoding:'utf8'}).trim();
const pins=()=>Object.fromEntries(git('ls-files','--cached','--others','--exclude-standard').split('\n').filter(Boolean).filter(p=>!lstatSync(resolve(repo,p)).isSymbolicLink()).map(p=>[p,hash(readFileSync(resolve(repo,p)))]));
const before=pins(),stdout=[],stderr=[];let handle,guard,resources,error,cancel,deadline,exit,outEOF=false,errEOF=false;
const fail=e=>{error??=e;if(handle&&!cancel)cancel=cancelOwnedVerificationChild(handle,{graceMs:10000,closeTimeoutMs:5000});};
try {
    resources=await gate();
    handle=spawnOwnedVerificationChild({name:'isolated-hour-'+phase,exe:process.execPath,args:['test/isolated-hour-browser.mjs',phase]},{cwd:repo,env:{...process.env,NO_COLOR:'1'}});
    handle.child.stdout.on('data',b=>{stdout.push(b);process.stdout.write(b);});handle.child.stderr.on('data',b=>stderr.push(b));
    handle.child.stdout.once('end',()=>outEOF=true);handle.child.stderr.once('end',()=>errEOF=true);handle.child.once('error',fail);
    guard=monitor({onFailure:fail});deadline=setTimeout(()=>fail(Object.assign(Error('Explicit observation coordinator deadline exceeded'),{code:'SOAK_COORDINATOR_TIMEOUT'})),phase==='pilot'?120000:3720000);
    exit=await handle.close;guard.stop();if(guard.failure())fail(guard.failure());if(cancel)await cancel;
    if(exit.code!==0||exit.signal!==null||exit.errorCode)error??=Object.assign(Error('Soak child failed'),{code:'SOAK_CHILD_FAILED'});
} catch(e){fail(e);if(cancel){await cancel;exit=(await cancel).exit;}}
finally {clearTimeout(deadline);guard?.stop();}
const after=pins(),result={phase,at:new Date().toISOString(),repo,head:git('rev-parse','HEAD'),before,after,sourceUnchanged:JSON.stringify(before)===JSON.stringify(after),resources,identity:handle?.identity,exit,
    error:error?{code:error.code,message:error.message}:null,cancellation:cancel?await cancel:null,outEOF,errEOF,stdout:{bytes:Buffer.concat(stdout).length,sha256:hash(Buffer.concat(stdout))},stderr:{bytes:Buffer.concat(stderr).length,sha256:hash(Buffer.concat(stderr))},generalProcessTreeCleanupProven:false};
writeFileSync(resolve(out,'stdout.log'),Buffer.concat(stdout),{mode:0o600,flag:'wx'});writeFileSync(resolve(out,'stderr.log'),Buffer.concat(stderr),{mode:0o600,flag:'wx'});writeFileSync(resolve(out,'RESULT.json'),JSON.stringify(result,null,2)+'\n',{mode:0o600,flag:'wx'});
console.log(JSON.stringify({phase,exit,error:result.error,outEOF,errEOF,sourceUnchanged:result.sourceUnchanged}));process.exitCode=!error&&exit?.code===0&&outEOF&&errEOF&&result.sourceUnchanged?0:1;
