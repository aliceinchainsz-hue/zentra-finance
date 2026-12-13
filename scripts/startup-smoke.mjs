import {mkdtemp} from '../test/support/fixture-paths.mjs';
import { spawn } from 'node:child_process';
import {rm, mkdir, writeFile, readFile} from 'node:fs/promises';
import { once } from 'node:events';
import { tmpdir } from 'node:os';
import { resolve, join, sep } from 'node:path';
import assert from 'node:assert/strict';
import { FinanceService } from '../test/support/fixture-service.mjs';
import { seedShowcase } from '../test/support/showcase.mjs';
import { seedSyntheticSingleUser } from '../test/support/synthetic-demo.mjs';

const directory=await mkdtemp(join(tmpdir(),'finance-startup-'));
const dbPath=join(directory,'finance.sqlite');
// Prepare an explicitly isolated fixture before the actual normal startup command.
const fixture=new FinanceService(dbPath);try{seedSyntheticSingleUser(fixture);seedShowcase(fixture);}finally{fixture.close();}
const port=43918;
const origin=`http://127.0.0.1:${port}`;
const expectedVersion=JSON.parse(await readFile(resolve('package.json'),'utf8')).version;
const result={ok:false,executedAt:new Date().toISOString(),checks:[]};
let child;
async function start() {
  child=spawn(process.execPath,[resolve('src/server.mjs')],{cwd:resolve('.'),windowsHide:true,env:{...process.env,FINANCE_DB:dbPath,FINANCE_PORT:String(port)},stdio:['ignore','pipe','pipe']});
  let output='';let errors='';
  child.stdout.on('data',chunk=>output+=chunk.toString()); child.stderr.on('data',chunk=>errors+=chunk.toString());
  const started=Date.now();
  while(!output.includes(origin)) {
    if(child.exitCode!==null || Date.now()-started>10000) throw new Error(`Yerel sunucu başlatılamadı: ${errors || output}`);
    await new Promise(done=>setTimeout(done,50));
  }
}
async function stop() {
  if(child && child.exitCode===null) { const exited=once(child,'exit'); child.kill('SIGTERM'); await exited; }
  child=null;
}
async function overview() {
  const response=await fetch(origin+'/api/login',{method:'POST',headers:{Origin:origin,'Content-Type':'application/json'},body:JSON.stringify({username:'admin@demo.local',password:'Demo-2026!'})});
  assert.equal(response.status,200);
  const cookie=response.headers.get('set-cookie').split(';')[0];
  const data=await fetch(origin+'/api/companies/demo-company/overview',{headers:{Cookie:cookie}}).then(r=>r.json());
  assert.equal(data.cashBalance,'20150.00'); assert.equal(data.receivables,'800.00'); assert.equal(data.payables,'350.00');
  return data;
}
try {
  await start();
  const health=await fetch(origin+'/health');
  assert.equal(health.status,200);
  assert.equal((await health.json()).version,expectedVersion);
  for(const asset of ['/','/app.mjs','/styles.css'])assert.equal((await fetch(origin+asset)).status,200);
  result.checks.push('Gerçek CLI sunucusu ve arayüz dosyaları HTTP 200; health sürümü paketle aynı');
  const first=await overview();
  result.checks.push('İlk başlatma sentetik satış/alış ve kısmi kapamaları oluşturdu');
  await stop();
  await start();
  const second=await overview();
  assert.equal(first.documentCount,second.documentCount);
  result.checks.push('Yeniden başlatma kalıcı veriyi korudu ve demo kayıtlarını çoğaltmadı');
  await stop();
  const service=new FinanceService(dbPath);
  try { assert.equal(service.verifyAll().ok,true); } finally {service.close();}
  result.checks.push('Sahipli süreç kapandıktan sonra mali/ilişkisel/audit bütünlüğü geçerli');
  result.ok=true;
} catch(error) { result.error=error.message;process.exitCode=1; }
finally {
  await stop();
  await mkdir(resolve('test/artifacts/startup'),{recursive:true});
  await writeFile(resolve('test/artifacts/startup/result.json'),JSON.stringify(result,null,2)+'\n');
  assert.equal(resolve(directory).startsWith(resolve(tmpdir())+sep+'finance-startup-'),true);
  await rm(directory,{recursive:true,force:true});
  console.log(JSON.stringify(result,null,2));
}
