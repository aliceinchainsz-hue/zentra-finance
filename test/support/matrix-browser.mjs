import assert from 'node:assert/strict';
import { browserArtifactDir } from './browser-artifacts.mjs';
import { mkdir, writeFile, rm, readFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { resolve, join } from 'node:path';
import { tmpdir } from 'node:os';
import { pathToFileURL } from 'node:url';
import { randomUUID, createHash } from 'node:crypto';
import { connect } from 'node:net';
import { mkdtemp } from './fixture-paths.mjs';
import { prepareSingleUserProfile } from './single-user-profile.mjs';
import { portableBrowserObserver } from './portable-browser-observer.mjs';
import { createApp } from '../../src/server.mjs';

// Private task-owned production app/browser. Setup commands build explicitly
// synthetic prerequisites; only the declared subject UI action is acceptance.
export async function runMatrix(scope, work) {
 const runtime=process.env.PLAYWRIGHT_CORE_PATH,executable=process.env.PLAYWRIGHT_EXECUTABLE_PATH;
 const out=browserArtifactDir(process.env.MATRIX_BROWSER_ARTIFACTS, scope);
 if(!runtime||!executable)throw Error('Existing authorized browser paths required.');
 process.umask(0o077);await mkdir(out,{recursive:false,mode:0o700});
 const result={scope,checks:[],errors:[],externalRequests:[]},observer=portableBrowserObserver(),releases=[];
 let app,browser,context,directory,port,stage='start';
 const closedPort=port=>new Promise(done=>{const s=connect({host:'127.0.0.1',port});s.setTimeout(1000);s.once('connect',()=>{s.destroy();done(false);});s.once('error',e=>done(e.code==='ECONNREFUSED'));s.once('timeout',()=>{s.destroy();done(false);});});
 try {
  directory=await mkdtemp(join(tmpdir(),'zentra-'+scope+'-'));const fixture=prepareSingleUserProfile(join(directory,'finance.sqlite'));
  app=createApp({dbPath:join(directory,'finance.sqlite'),singleUser:true});
  await new Promise((done,reject)=>{app.server.once('error',reject);app.server.listen(0,'127.0.0.1',done);});port=app.server.address().port;
  const origin='http://127.0.0.1:'+port,{chromium,expect}=await import(pathToFileURL(resolve(runtime)));
  browser=await chromium.launch({executablePath:resolve(executable),headless:true,chromiumSandbox:false});
  context=await browser.newContext({viewport:{width:1440,height:1000},serviceWorkers:'block'});
  await context.route('**/*',route=>{if(route.request().url().startsWith(origin+'/'))return route.continue();result.externalRequests.push(new URL(route.request().url()).origin);return route.abort('internetdisconnected');});
  const page=await context.newPage();page.setDefaultTimeout(6000);page.on('pageerror',()=>result.errors.push('UNEXPECTED_PAGE_ERROR'));
  const ui=id=>page.getByTestId(id),dialog=page.locator('#detail-dialog'),requests=[];
  page.on('request',request=>requests.push({method:request.method(),path:new URL(request.url()).pathname}));
  const until=(fn,label)=>expect.poll(fn,{message:label,timeout:6000}).toBeTruthy();
  const close=async()=>{if(await dialog.isVisible())await ui('detail-close').click();};
  const loaded=async()=>{await page.locator('#content .loading').waitFor({state:'hidden'});};
  const nav=async name=>{await close();await ui('nav-'+name).click();await loaded();};
  const fill=async(form,values)=>{for(const [name,value]of Object.entries(values)){const e=form.locator('[name="'+name+'"]').first();if(await e.evaluate(n=>n.tagName==='SELECT'))await e.selectOption(String(value));else await e.fill(String(value));}};
  const service=app.service,actor=()=>service.getUser(fixture.userId);
  const company=name=>service.createCompany(actor(),{name:'Synthetic '+name},randomUUID());
  const command=(company,action,input)=>service.command(actor(),company.id,action,input,randomUUID());
  const read=(company,resource,params={})=>service.read(actor(),company.id,resource,params);
  const tables=['tenants','memberships','accounts','schema_migrations','sqlite_sequence','reconciliation_baselines','companies','parties','cash_accounts','products','documents','document_lines','payments','refunds','transfers','stock_movements','stock_lines','orders','order_lines','order_events','order_event_lines','journals','journal_lines','periods','period_close_reviews','proof_objects','reconciliations','reconciliation_events','audit','outbox','idempotency'];
  result.persistedSnapshotTables=[...tables];result.excludedCredentialTables=['users','access_security','access_baselines','access_events','access_receipts'];
  const persisted=()=>Object.fromEntries(tables.map(t=>{const s=service.db.prepare('SELECT * FROM '+t+' ORDER BY rowid');s.setReadBigInts(true);return[t,s.all()];}));
  const fingerprint=()=>createHash('sha256').update(JSON.stringify(persisted(),(_,v)=>typeof v==='bigint'?v.toString():v)).digest('hex');
  async function login(){await page.goto(origin);await ui('login-username').fill(fixture.input.username);await ui('login-password').fill(fixture.input.password);await ui('login-submit').click();await until(()=>ui('nav-account').isVisible(),'synthetic login');await loaded();}
  async function select(company){await close();await ui('company-select').selectOption(company.id);await loaded();}
  async function hold(matches,{method='GET',drop=false,status=method==='GET'?200:201,fault=false}={}) {
   let release;const gate=new Promise(done=>{release=done;releases.push(done);});const record={ready:false,entered:false,phase:'awaiting-subject-request',status:null,outcome:null,body:null,key:null,requestOutcome:null};let request,used=false;
   const failed=r=>{if(r===request)record.requestOutcome='cancelled';},finished=r=>{if(r===request)record.requestOutcome='finished';};page.on('requestfailed',failed);page.on('requestfinished',finished);
   const pattern=url=>url.origin===origin&&matches(url);
   const handler=async route=>{if(route.request().method()!==method||used)return route.continue();used=true;request=route.request();record.entered=true;record.phase='forwarding-real-request';
    try{if(method==='POST'){record.body=request.postDataJSON();record.key=request.headers()['idempotency-key'];}const response=await route.fetch();record.status=response.status();assert.equal(record.status,status,'real subject HTTP status');record.phase='real-response-ready';record.ready=true;await gate;
     try{if(drop)await route.abort('failed');else if(fault)await route.fulfill({status:503,contentType:'application/json',body:'{"error":{"code":"SERVICE_BUSY","message":"Synthetic controlled read failure"}}'});else await route.fulfill({response});record.outcome=drop?'dropped':fault?'injected-503':'fulfilled';record.phase='reply-'+record.outcome;}catch(e){if(!/already handled|cancel|closed|disposed/i.test(e.message))throw e;record.outcome='cancelled';record.phase='reply-cancelled';}
    }catch(error){record.phase='subject-route-failed';record.errorCode=error.code??null;record.ready=true;result.errors.push('HELD_ROUTE_FAILED_AT_'+stage);await route.abort().catch(()=>{});}
   };
   await page.route(pattern,handler);
   return{record,release,ready:()=>until(()=>record.ready,'subject real response ready'),settled:()=>until(()=>Boolean(record.outcome)&&Boolean(record.requestOutcome),'subject response finished or cancelled'),dispose:async()=>{await page.unroute(pattern,handler);page.off('requestfailed',failed);page.off('requestfinished',finished);}};
  }
  await writeFile(join(out,'OWNERS.json'),JSON.stringify({driverPid:process.pid,fixtureDirectory:directory,serverPort:port,observedOwned:observer.snapshot()},null,2)+'\n',{mode:0o600,flag:'wx'});
  const mark=(name,detail={})=>{result.checks.push({name,...detail});console.log(JSON.stringify({check:name}));};
  await work({app,service,actor,company,command,read,fingerprint,persisted,page,ui,dialog,expect,until,close,loaded,nav,fill,login,select,hold,requests,mark,result,setStage:value=>{stage=value;}});
  assert.equal(service.verifyAll().ok,true);assert.deepEqual(result.externalRequests,[]);result.status='PASS';
 } catch(error){result.status='FAILED';result.errors.push({stage,code:error.code??'MATRIX_EXECUTION_FAILED',message:error.code==='ERR_ASSERTION'?'Subject assertion failed':String(error.message).replace(/[a-f0-9]{48}/g,'[REDACTED_SYNTHETIC]')});}
 finally {
  releases.forEach(done=>done());if(context)try{await context.close();}catch{result.errors.push('CONTEXT_CLOSE_FAILED');}if(browser)try{await browser.close();}catch{result.errors.push('BROWSER_CLOSE_FAILED');}if(app)try{await app.close();}catch{result.errors.push('APP_CLOSE_FAILED');}result.serverPortClosed=port?await closedPort(port):null;
  if(directory)try{await rm(directory,{recursive:true,force:false});}catch{result.errors.push('FIXTURE_REMOVE_FAILED');}await new Promise(done=>setTimeout(done,300));result.cleanup={observedOwned:observer.finish(),serverListening:app?.server.listening??false,privateFixtureDeleted:directory?!existsSync(directory):null,processTreeCleanupProven:false};
  if(result.cleanup.observedOwned.live.length||result.cleanup.serverListening||result.serverPortClosed===false||result.cleanup.privateFixtureDeleted===false)result.errors.push('OWNED_CLEANUP_INCOMPLETE');
  result.sourceAppSha256=createHash('sha256').update(await readFile(new URL('../../public/app.mjs',import.meta.url))).digest('hex');await writeFile(join(out,'RESULT.json'),JSON.stringify(result,null,2)+'\n',{flag:'wx',mode:0o600});console.log(JSON.stringify({status:result.status,checks:result.checks.length,errors:result.errors,result:join(out,'RESULT.json')}));process.exitCode=result.errors.length?1:0;
 }
}
