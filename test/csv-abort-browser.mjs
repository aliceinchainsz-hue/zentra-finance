import assert from 'node:assert/strict';
import { browserArtifactDir } from './support/browser-artifacts.mjs';
import {mkdir,readFile,writeFile,readdir,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join,resolve,dirname} from 'node:path';
import {pathToFileURL} from 'node:url';
import {randomUUID} from 'node:crypto';
import {mkdtemp} from './support/fixture-paths.mjs';
import {prepareSingleUserProfile} from './support/single-user-profile.mjs';
import {createApp} from '../src/server.mjs';
import {checkResources} from '../scripts/resources.mjs';
import {financialFingerprint} from './cashflow-helpers.mjs';
import {parseCsvBytes,csvObjects,sha256Bytes} from './csv-helpers.mjs';

// Real source HTTP and native Chromium downloads. The only held operation is
// delivery of an already-computed native WebCrypto digest to the CSV reader.
const runtime=process.env.PLAYWRIGHT_CORE_PATH,executable=process.env.PLAYWRIGHT_EXECUTABLE_PATH;
if(!runtime||!executable)throw new Error('Configure existing authorized Playwright and Chromium paths.');
const artifacts=browserArtifactDir(process.env.CSV_ABORT_BROWSER_ARTIFACTS, 'csv-abort-browser');
let directory,app,browser,context,page,result,stage='setup';
const checks=[],problems=[],trace=[],downloads=[],transport=[];
let expectDownload=false;
try {
  const resources=await checkResources();assert.equal(resources.allowed,true,'Existing resource start gate');
  await mkdir(artifacts,{recursive:true});
  directory=await mkdtemp(join(tmpdir(),'zentra-csv-abort-browser-'));
  const f=prepareSingleUserProfile(join(directory,'finance.sqlite'));
  app=createApp({dbPath:join(directory,'finance.sqlite'),singleUser:true});
  const actor=app.service.getUser(f.userId),company=app.service.createCompany(actor,{name:'Sentetik CSV İptal Şirketi'},randomUUID());
  const party=app.service.command(actor,company.id,'party.create',{code:'CSV-ABORT',name:'Sentetik CSV Cari',kind:'customer'},randomUUID());
  app.service.command(actor,company.id,'document.post',{kind:'sale',number:'CSV-ABORT-SALE',partyId:party.id,date:'2026-10-01',dueDate:'2026-10-31',lines:[{description:'Sentetik CSV Türkçe 🙂',quantity:'1',unitPrice:'1000',taxRate:'20'}]},randomUUID());
  app.server.prependListener('request',(req,res)=>{
    if(!new URL(req.url,'http://fixture.invalid').pathname.endsWith('/trial-balance/export.csv'))return;
    const entry={ordinal:transport.length+1,method:req.method,finish:0,close:0};transport.push(entry);
    res.once('finish',()=>entry.finish++);res.once('close',()=>entry.close++);
  });
  await new Promise((done,reject)=>{app.server.once('error',reject);app.server.listen(0,'127.0.0.1',done);});
  const origin='http://127.0.0.1:'+app.server.address().port;
  const playwright=await import(pathToFileURL(resolve(runtime)).href);
  browser=await playwright.chromium.launch({executablePath:resolve(executable),headless:true,chromiumSandbox:false,ignoreDefaultArgs:['--enable-unsafe-swiftshader','--unsafely-disable-devtools-self-xss-warnings']});
  context=await browser.newContext({viewport:{width:1440,height:1000},locale:'tr-TR',acceptDownloads:true});
  await context.addInitScript(()=>{
    const probe=globalThis.__csvAbortProbe={armed:false,held:false,settled:false,csvObjectUrls:0,digestCalls:[]};
    const note=(kind,details={})=>console.debug('CSV_ABORT_BOUNDARY '+JSON.stringify({kind,view:location.search,...details}));
    document.addEventListener('click',event=>{
      const button=event.target.closest?.('button[data-action]');
      if(button?.dataset.action.startsWith('csv-'))note('actual-click',{action:button.dataset.action,detail:event.detail,trusted:event.isTrusted});
    },true);
    const signals=new WeakMap(),originalFetch=globalThis.fetch,originalAbort=AbortController.prototype.abort;
    globalThis.fetch=function(input,options){
      const url=new URL(typeof input==='string'?input:input.url,location.href);
      if(url.pathname.endsWith('/export.csv')&&options?.signal)signals.set(options.signal,url.pathname);
      return originalFetch.apply(this,arguments);
    };
    AbortController.prototype.abort=function(){
      const path=signals.get(this.signal);if(path)note('actual-csv-abort',{path});
      return originalAbort.apply(this,arguments);
    };
    const originalDigest=crypto.subtle.digest.bind(crypto.subtle);
    crypto.subtle.digest=async function(algorithm,data){
      const view=ArrayBuffer.isView(data)?new Uint8Array(data.buffer,data.byteOffset,data.byteLength):new Uint8Array(data);
      const call={bytes:view.byteLength,prefix:[...view.slice(0,3)],nativeCompleted:false};probe.digestCalls.push(call);
      const native=await originalDigest(algorithm,data);
      call.nativeCompleted=true;
      if(probe.armed&&view[0]===0xef&&view[1]===0xbb&&view[2]===0xbf){
        probe.armed=false;probe.held=true;probe.bytes=data.byteLength;
        probe.done=new Promise(done=>probe.complete=done);
        note('native-digest-held',{bytes:data.byteLength});
        await new Promise(done=>probe.release=done);
        probe.settled=true;probe.complete();note('native-digest-released');
      }
      return native;
    };
    const originalUrl=URL.createObjectURL;
    URL.createObjectURL=function(blob){
      if(blob?.type.startsWith('text/csv')){probe.csvObjectUrls++;note('csv-object-url');}
      return originalUrl.apply(this,arguments);
    };
  });
  page=await context.newPage();page.setDefaultTimeout(10000);
  page.on('pageerror',error=>problems.push({kind:'pageerror',message:error.message}));
  page.on('request',req=>{if(!req.url().startsWith(origin+'/')&&!req.url().startsWith('blob:'+origin+'/'))problems.push({kind:'external-request',origin:new URL(req.url()).origin});});
  page.on('console',message=>{const text=message.text();if(text.startsWith('CSV_ABORT_BOUNDARY '))trace.push(JSON.parse(text.slice(19)));});
  page.on('download',file=>downloads.push({filename:file.suggestedFilename(),expected:expectDownload}));
  const ui=id=>page.getByTestId(id);
  async function reports(){await ui('nav-reports').click();await ui('csv-download').waitFor();await page.waitForFunction(()=>!document.querySelector('[data-testid="csv-download"]').disabled);}
  await page.goto(origin+'/?csv-view=first');await ui('login-form').waitFor();
  await ui('login-username').fill(f.input.username);await ui('login-password').fill(f.input.password);await ui('login-submit').click();await ui('nav-overview').waitFor();await reports();
  const baseline=financialFingerprint(app.service),report=app.service.read(actor,company.id,'trial-balance');
  const filesDirectory=join(directory,'downloads');await mkdir(filesDirectory);
  const earlier=Buffer.from('Önceden kaydedilmiş sentetik dosya '+randomUUID(),'utf8'),earlierPath=join(filesDirectory,'earlier.csv');await writeFile(earlierPath,earlier,{flag:'wx',mode:0o600});
  const earlierHash=sha256Bytes(earlier);
  const fileState=async()=>({names:(await readdir(filesDirectory)).sort(),earlierSha:sha256Bytes(await readFile(earlierPath))});
  const unchanged=async()=>{assert.equal(financialFingerprint(app.service),baseline);assert.equal((await fileState()).earlierSha,earlierHash);};
  async function arm(){await page.evaluate(()=>{const p=globalThis.__csvAbortProbe;p.armed=true;p.held=false;p.settled=false;});}
  async function held(){await page.waitForFunction(()=>globalThis.__csvAbortProbe.held);assert.equal(await ui('csv-controls').getAttribute('aria-busy'),'true');}
  async function release(){await page.evaluate(async()=>{const p=globalThis.__csvAbortProbe;p.release();await p.done;await new Promise(done=>setTimeout(done,0));});}
  for(const [index,width] of [1440,390].entries()){
    stage='held-double-click-'+width;await page.setViewportSize({width,height:1000});await arm();
    const before=await ui('csv-download').boundingBox();await ui('csv-download').dblclick();
    assert.equal(await ui('csv-controls').getAttribute('aria-busy'),'true','double-click on CSV download must not activate the newly shown cancel control');
    await held();assert.deepEqual(await ui('csv-download').boundingBox(),before,'showing cancel preserves the download hit target');
    assert.equal(transport.length,index+1,'double-click creates one real authorized CSV GET');assert.equal(transport[index].finish,1,'OS hand-off may complete before browser file publication');
    await ui('csv-cancel').click();assert.ok((await ui('csv-status').innerText()).includes('iptal edildi'));await release();
    assert.equal(await ui('csv-download').isEnabled(),true);assert.equal(await ui('csv-controls').getAttribute('aria-busy'),'false');
    assert.equal(downloads.length,0);assert.equal(await page.evaluate(()=>globalThis.__csvAbortProbe.csvObjectUrls),0);assert.deepEqual((await fileState()).names,['earlier.csv']);await unchanged();
    assert.equal(trace.filter(t=>t.kind==='actual-csv-abort').length,index+1);
    checks.push(`At ${width}px actual double-click keeps the same hit target and one GET; cancel after native digest/HTTP finish creates no Blob/download/file and preserves prior file and financial rows`);
  }

  stage='native-retry';expectDownload=true;
  const downloadPromise=page.waitForEvent('download'),replyPromise=page.waitForResponse(r=>new URL(r.url()).pathname.endsWith('/trial-balance/export.csv'));
  await ui('csv-download').click();const [file,reply]=await Promise.all([downloadPromise,replyPromise]);expectDownload=false;
  assert.equal(reply.status(),200);assert.equal(transport.length,3);assert.equal(file.suggestedFilename(),`trial-balance_${company.id}_all.csv`);
  const savedPath=join(filesDirectory,'retry.csv');await file.saveAs(savedPath);assert.equal(await file.failure(),null);
  const bytes=await readFile(savedPath),rows=csvObjects(parseCsvBytes(bytes)),headers=reply.headers();
  assert.equal(bytes.length,Number(headers['x-csv-bytes']));assert.equal(sha256Bytes(bytes),headers['x-csv-sha256']);
  assert.equal(rows[0]['Rapor Anlık Görüntüsü'],report.snapshotId);assert.equal(rows[0]['Şirket Kimliği'],company.id);assert.equal(rows[0]['Rapor'],'trial-balance');
  assert.equal(rows[0]['Genel Borç'],report.totalDebit.replace('.',','));assert.equal(rows[0]['Genel Alacak'],report.totalCredit.replace('.',','));assert.equal(rows[0]['Mizan Farkı'],'0,00');
  assert.deepEqual((await fileState()).names,['earlier.csv','retry.csv']);assert.deepEqual(downloads.map(d=>d.expected),[true]);await unchanged();
  await writeFile(join(artifacts,'verified-retry.csv'),bytes,{flag:'wx',mode:0o600});
  checks.push('Fresh retry performs one new real GET and one native download/saveAs; independent parser, byte length, SHA256, snapshot and financial totals agree');

  stage='browser-back';await page.goto(origin+'/?csv-view=second');await ui('nav-overview').waitFor();await reports();
  await arm();await ui('csv-download').click();await held();assert.equal(transport.length,4);
  await page.goBack({waitUntil:'domcontentloaded'});assert.equal(new URL(page.url()).search,'?csv-view=first');await ui('nav-overview').waitFor();
  assert.equal(trace.filter(t=>t.kind==='actual-csv-abort'&&t.view==='?csv-view=second').length,1,'real browser Back executes the application beforeunload abort');
  await page.goForward({waitUntil:'domcontentloaded'});await ui('nav-overview').waitFor();
  if(await page.evaluate(()=>globalThis.__csvAbortProbe.held&&!globalThis.__csvAbortProbe.settled))await release();
  assert.equal(transport.length,4);assert.equal(downloads.length,1);assert.deepEqual((await fileState()).names,['earlier.csv','retry.csv']);await unchanged();
  assert.equal(problems.length,0);assert.equal(app.service.verifyAll().ok,true);
  checks.push('Actual browser Back aborts the old CSV owner; Forward or released cached verification cannot publish a late file or change financial/prior saved bytes');
  result={status:'PASS_LINUX_SOURCE_CSV_ABORT_CONTRACT',at:new Date().toISOString(),checks,problems,trace,transport,downloads,resources,financialFingerprintBefore:baseline,financialFingerprintAfter:financialFingerprint(app.service),earlierFileSha256:earlierHash,savedFile:{bytes:bytes.length,sha256:sha256Bytes(bytes),nativeSaveAs:true,parserRows:rows.length},browserVersion:browser.version(),platform:process.platform,browserSandbox:false,syntheticOnly:true,realWindowsAcceptance:false,noHttpResponseFabrication:true,productionChange:'CSV action CSS reserves two stable columns; backend, validation and file publication unchanged'};
} catch(error){
  const boundary=await page?.evaluate(()=>({probe:globalThis.__csvAbortProbe?{armed:globalThis.__csvAbortProbe.armed,held:globalThis.__csvAbortProbe.held,settled:globalThis.__csvAbortProbe.settled,digestCalls:globalThis.__csvAbortProbe.digestCalls,csvObjectUrls:globalThis.__csvAbortProbe.csvObjectUrls}:null,
    busy:document.querySelector('[data-testid="csv-controls"]')?.getAttribute('aria-busy'),status:document.querySelector('[data-testid="csv-status"]')?.textContent,error:document.querySelector('[data-testid="csv-error"]')?.textContent})).catch(()=>undefined);
  result={status:'FAIL',at:new Date().toISOString(),stage,boundary,checks,problems,trace,transport,downloads,error:{name:error.name,message:error.message},syntheticOnly:true};process.exitCode=1;
}
finally {
  try {if(context)await context.close();if(browser)await browser.close();if(app)await app.close();if(directory){assert.equal(dirname(directory),resolve(tmpdir()));assert.ok(directory.split(/[\\/]/).at(-1).startsWith('zentra-csv-abort-browser-'));await rm(directory,{recursive:true,force:true});}}
  catch(error){result={...result,status:'FAIL_CLEANUP',cleanupError:error.message};process.exitCode=1;}
  if(result){await mkdir(artifacts,{recursive:true});await writeFile(join(artifacts,'RESULT.json'),JSON.stringify(result,null,2)+'\n',{flag:'wx',mode:0o600});console.log(JSON.stringify({status:result.status,checks:checks.length,problems:problems.length}));}
}
