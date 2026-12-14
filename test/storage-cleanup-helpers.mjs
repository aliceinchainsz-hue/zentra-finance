import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import {execFileSync} from 'node:child_process';
import {createHash} from 'node:crypto';
import {DatabaseSync} from 'node:sqlite';
export const sha=b=>createHash('sha256').update(b).digest('hex');
export const hash=p=>sha(fs.readFileSync(p));
export const norm=p=>path.resolve(p).toLowerCase();
export const below=(root,p)=>{const r=path.relative(path.resolve(root),path.resolve(p));return r!==''&&!r.startsWith('..')&&!path.isAbsolute(r);};
export const put=(p,value)=>fs.writeFileSync(p,JSON.stringify(value,null,2)+'\n',{flag:'wx',encoding:'utf8'});
export function ordinary(p){
  p=path.resolve(p);assert(!fs.lstatSync(p).isSymbolicLink());assert.equal(norm(fs.realpathSync(p)),norm(p));
  if(process.platform==='win32'){
    const script="$ErrorActionPreference='Stop';$v='"+p.replaceAll("'","''")+"';while($v){$i=Get-Item -LiteralPath $v -Force;if(($i.Attributes -band [IO.FileAttributes]::ReparsePoint) -ne 0){throw 'Reparse boundary forbidden'};$n=[IO.Path]::GetDirectoryName($v);if($n -eq $v){break};$v=$n}";
    execFileSync('powershell.exe',['-NoProfile','-NonInteractive','-EncodedCommand',Buffer.from(script,'utf16le').toString('base64')],{windowsHide:true,timeout:15000,stdio:'pipe'});
  }
  return p;
}
const typed=v=>v===null?{type:'null'}:typeof v==='bigint'?{type:'integer',value:String(v)}:typeof v==='number'?{type:'number',value:String(v)}:typeof v==='string'?{type:'text',value:v}:v instanceof Uint8Array?{type:'blob',base64:Buffer.from(v).toString('base64')}:(()=>{throw Error('Unsupported SQL value');})();
const canonical=v=>v===null||typeof v!=='object'?JSON.stringify(v):Array.isArray(v)?'['+v.map(canonical).join(',')+']':'{'+Object.keys(v).sort().map(k=>JSON.stringify(k)+':'+canonical(v[k])).join(',')+'}';
const quote=v=>'"'+v.replaceAll('"','""')+'"';
export function snapshot(file){
  const db=new DatabaseSync(file,{readOnly:true});
  try{
    const rows=sql=>{const q=db.prepare(sql);q.setReadBigInts(true);return q.all().map(r=>Object.fromEntries(Object.entries(r).map(([k,v])=>[k,typed(v)])));};
    const catalog=rows('SELECT type,name,tbl_name,sql FROM sqlite_schema ORDER BY type,name,tbl_name');
    const names=db.prepare("SELECT name FROM sqlite_schema WHERE type='table' AND (name NOT LIKE 'sqlite_%' OR name='sqlite_sequence') ORDER BY name").all().map(r=>r.name);
    const tables=names.map(name=>({name,columns:rows('PRAGMA table_xinfo('+quote(name)+')'),rows:rows('SELECT * FROM '+quote(name)).map(canonical).sort().map(s=>JSON.parse(s))}));
    const value={userVersion:Number(db.prepare('PRAGMA user_version').get().user_version),catalog,tables};
    return {physicalSHA:hash(file),typedSHA:sha(canonical(value)),value};
  }finally{db.close();}
}
export function errorRecord(e){return {name:e.name,message:e.message,code:e.code??null,sqliteCode:e.errcode??null,sqliteMessage:e.errstr??null,acceptanceInjected:e.acceptanceInjected===true,cause:e.cause?errorRecord(e.cause):null,cleanupErrors:(e.cleanupErrors??[]).map(errorRecord)};}
// The CPU budget protects a developer's own machine while these boundary workers run.
// A GitHub-hosted runner is a disposable VM whose few vCPUs are saturated by the test's
// own worker and PowerShell path checks, so whole-machine CPU there measures the test
// itself, not foreign load. On hosted runners the CPU figures are still recorded, but only
// the free-RAM limit is enforced.
export const cpuBudgetEnforced=!(process.env.GITHUB_ACTIONS==='true'&&process.env.RUNNER_ENVIRONMENT==='github-hosted');
const cpu=()=>os.cpus().reduce((a,c)=>({idle:a.idle+c.times.idle,total:a.total+Object.values(c.times).reduce((s,v)=>s+v,0)}),{idle:0,total:0});
export async function gate(){const a=cpu();await new Promise(r=>setTimeout(r,300));const b=cpu(),total=b.total-a.total,p=total?(1-(b.idle-a.idle)/total)*100:100,free=os.freemem(),resource={at:new Date().toISOString(),freeRAMBytes:free,cpuPercent:p,startCPUStrictBelow:50,hardCPUPercent:75,minimumFreeRAMBytes:4294967296,cpuBudgetEnforced,hardLimitExceeded:free<4294967296||(cpuBudgetEnforced&&p>=75)};if(free<4294967296||(cpuBudgetEnforced&&p>=50))throw Object.assign(new Error('Resource start gate failed'),{code:'RESOURCE_START_GATE',resource});return resource;}
export function hardMonitor(){let previous=cpu(),failure=null;const timer=setInterval(()=>{const now=cpu(),d=now.total-previous.total,p=d?(1-(now.idle-previous.idle)/d)*100:100;previous=now;if(os.freemem()<4294967296||(cpuBudgetEnforced&&p>=75))failure={at:new Date().toISOString(),freeRAMBytes:os.freemem(),cpuPercent:p};},300);return {stop(){clearInterval(timer);assert.equal(failure,null,'Resource hard limit crossed; no further case may start');},failure:()=>failure};}
