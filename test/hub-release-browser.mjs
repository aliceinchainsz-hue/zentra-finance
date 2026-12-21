// Clean-source Windows Chromium release probe. All accounts, results and
// filesystem operations are scoped to a disposable synthetic SQLite profile.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
const host=resolve(process.env.HUB_RELEASE_SOURCE||fileURLToPath(new URL('..',import.meta.url)));
const out=process.env.HUB_RELEASE_ARTIFACTS, executable=process.env.PLAYWRIGHT_EXECUTABLE_PATH;
const baseline=process.env.HUB_RELEASE_MODE==='baseline';
const runtime=process.env.PLAYWRIGHT_CORE_PATH;
if(!out||!executable||!runtime)throw Error('Configure output and Playwright paths.');
const local=module=>import(pathToFileURL(join(host,module)).href);
const {prepareSingleUserProfile}=await local('test/support/single-user-profile.mjs');
const {mkdtemp}=await local('test/support/fixture-paths.mjs');
const {createApp}=await local('src/server.mjs');
const {chromium}=await import(pathToFileURL(runtime).href);
const dir=await mkdtemp(join(tmpdir(),'finance-release-visual-'));
const started=new Date(), checks=[], unexpected=[], external=[];
let app,browser, context, origin, frameCount=0;
await mkdir(out,{recursive:true});
function readCli(script,args=[],env={}){
  const result=spawnSync(process.execPath,[join(host,'scripts',script),...args],{cwd:host,env:{...process.env,...env},encoding:'utf8',windowsHide:true,timeout:60000});
  if(result.status!==0)throw Error(script+' exited '+result.status+' '+result.stderr);
  return JSON.parse(result.stdout);
}
async function start(dbPath){
  app=createApp({dbPath,singleUser:true});
  await new Promise((done,fail)=>{app.server.once('error',fail);app.server.listen(0,'127.0.0.1',done);});
  origin='http://127.0.0.1:'+app.server.address().port;
  context=await browser.newContext({viewport:{width:1440,height:900},deviceScaleFactor:1,locale:'tr-TR',serviceWorkers:'block'});
  await context.route('**/*',route=>{if(route.request().url().startsWith(origin+'/'))return route.continue();external.push(new URL(route.request().url()).origin);return route.abort();});
  const page=await context.newPage();
  page.on('pageerror',error=>unexpected.push(error.message));
  page.on('response',resp=>{const url=new URL(resp.url());if(resp.status()>=400&&!(resp.status()===401&&url.pathname==='/api/session'))unexpected.push(resp.status()+' '+url.pathname);});
  await page.goto(origin);
  return page;
}
async function login(page,fixture){
  await page.getByTestId('login-username').fill(fixture.input.username);
  await page.getByTestId('login-password').fill(fixture.input.password);
  await page.getByTestId('login-submit').click();
  await page.getByTestId('nav-overview').waitFor();
  await page.locator('#content .loading').waitFor({state:'hidden'});
}
async function saveMotion(frames){
  assert.ok(frames.length>=4,'Browser screencast returned too few frames');
  frameCount=frames.length;
  const scratch=await browser.newPage();
  await scratch.setContent('<canvas></canvas>');
  const encoded=await scratch.evaluate(async frames=>{
    const canvas=document.querySelector('canvas');
    const first=new Image(); first.src='data:image/jpeg;base64,'+frames[0].data;await first.decode();
    canvas.width=first.naturalWidth;canvas.height=first.naturalHeight;
    const ctx=canvas.getContext('2d');
    const stream=canvas.captureStream(30),record=new MediaRecorder(stream,{mimeType:'video/webm;codecs=vp8',videoBitsPerSecond:2600000});
    const chunks=[],ended=new Promise(resolve=>{record.ondataavailable=event=>{if(event.data.size)chunks.push(event.data);}; record.onstop=resolve;});
    ctx.drawImage(first,0,0);record.start();
    for(let i=0;i<frames.length;i++){
      const img=new Image();img.src='data:image/jpeg;base64,'+frames[i].data;await img.decode();
      ctx.drawImage(img,0,0);
      const elapsed=i+1<frames.length?(frames[i+1].time-frames[i].time)*1000:135;
      await new Promise(resolve=>setTimeout(resolve,Math.min(140,Math.max(23,elapsed||33))));
    }
    record.stop();await ended;stream.getTracks().forEach(track=>track.stop());
    const file=new FileReader();
    return new Promise((resolve,reject)=>{file.onload=()=>resolve(file.result.split(',')[1]);file.onerror=reject;file.readAsDataURL(new Blob(chunks,{type:'video/webm'}));});
  },frames);
  await scratch.close();
  const data=Buffer.from(encoded,'base64');
  assert.ok(data.length>5000 && data.subarray(0,4).equals(Buffer.from([0x1a,0x45,0xdf,0xa3])), 'Valid WebM container');
  await writeFile(join(out,'finance-selector-motion.webm'),data);
}
try{
  browser=await chromium.launch({executablePath:executable,headless:true});
  const source=join(dir,'finance.sqlite'), fixture=prepareSingleUserProfile(source);
  const page=await start(source);
  const actor=app.service.getUser(fixture.userId);
  const company=app.service.createCompany(actor,{name:'Sentetik Görsel İnceleme'},randomUUID());
  const command=(name,input)=>app.service.command(actor,company.id,name,input,randomUUID());
  const customer=command('party.create',{code:'DEMO-CUSTOMER',name:'Sentetik Müşteri',kind:'customer'});
  const supplier=command('party.create',{code:'DEMO-SUPPLIER',name:'Sentetik Tedarikçi',kind:'supplier'});
  const cash=command('cash-account.create',{name:'Sentetik Kasa',kind:'cash'});
  const sale=command('document.post',{kind:'sale',number:'SENTETIK-SATIS-001',partyId:customer.id,date:'2026-10-01',dueDate:'2026-10-31',lines:[{description:'Sentetik hizmet satırı',quantity:'1',unitPrice:'3125',taxRate:'20'}]});
  command('document.post',{kind:'purchase',number:'SENTETIK-ALIS-001',partyId:supplier.id,date:'2026-10-01',dueDate:'2026-10-31',lines:[{description:'Sentetik alım satırı',quantity:'1',unitPrice:'450',taxRate:'20'}]});
  command('payment.post',{documentId:sale.id,cashAccountId:cash.id,date:'2026-10-02',amount:'1500',number:'SENTETIK-TAHSILAT-001'});
  await page.getByTestId('login-form').waitFor();
  await page.screenshot({path:join(out,'finance-login-1440x900.png'),animations:'disabled'});
  await login(page,fixture);
  assert.equal(await page.evaluate(()=>innerWidth===1440&&innerHeight===900&&devicePixelRatio===1),true);
  await page.getByText('SENTETIK-SATIS-001',{exact:true}).first().waitFor();
  await page.screenshot({path:join(out,'finance-overview-1440x900.png'),animations:'disabled'});
  const cdp=baseline?null:await context.newCDPSession(page);
  const frames=[];
  if(cdp){
    cdp.on('Page.screencastFrame',({data,metadata,sessionId})=>{if(frames.length<85)frames.push({data,time:metadata.timestamp});void cdp.send('Page.screencastFrameAck',{sessionId}).catch(()=>{});});
    await cdp.send('Page.startScreencast',{format:'jpeg',quality:82,maxWidth:1440,maxHeight:900,everyNthFrame:1});
    await page.waitForTimeout(120);
  }
  await page.getByTestId('nav-parties').click();
  await page.getByText('Sentetik Müşteri',{exact:true}).waitFor();
  if(cdp){await page.waitForTimeout(490);await cdp.send('Page.stopScreencast');await cdp.detach();await saveMotion(frames);}
  await page.screenshot({path:join(out,'finance-table-1440x900.png'),animations:'disabled'});
  checks.push('Authenticated login, same-size overview and populated table captured at 1440x900 and DPR1.');
  const post=page.waitForResponse(resp=>resp.request().method()==='POST'&&new URL(resp.url()).pathname.endsWith('/parties'));
  await page.getByTestId('party-form').locator('[name=code]').fill('SYN-RESTORE-BROWSER');
  await page.getByTestId('party-form').locator('[name=name]').fill('Sentetik tarayıcı geri yükleme kaydı');
  await page.getByTestId('party-submit').click();
  assert.equal((await post).status(),201,'Authenticated POST was accepted.');
  await page.getByText('Sentetik tarayıcı geri yükleme kaydı',{exact:true}).waitFor();
  assert.equal(app.service.verifyAll().ok,true);
  await page.setViewportSize({width:390,height:844});await page.emulateMedia({reducedMotion:'reduce'});
  await page.getByTestId('nav-overview').click();await page.getByText('SENTETIK-SATIS-001',{exact:true}).first().waitFor();
  assert.ok(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth));
  await page.screenshot({path:join(out,'finance-overview-390x844.png'),animations:'disabled'});
  checks.push('Existing form posted a real synthetic row; mobile captures match 390x844 and have no page overflow.');
  await context.close();context=undefined;await app.close();app=undefined;
  const archive=readCli('backup.mjs',[],{FINANCE_DB:source});
  assert.ok(archive.backupPath&&archive.manifestPath&&archive.sha256);
  const restored=join(dir,'restored-fresh.sqlite');
  const restoreReceipt=readCli('restore.mjs',[archive.backupPath,archive.manifestPath,restored]);
  assert.ok(restoreReceipt);
  const restoredPage=await start(restored);
  await login(restoredPage,fixture);
  await restoredPage.getByTestId('nav-parties').click();
  await restoredPage.getByText('Sentetik tarayıcı geri yükleme kaydı',{exact:true}).waitFor();
  assert.equal(app.service.verifyAll().ok,true);
  checks.push('Public backup and restore CLI ran on disposable files. The original account authenticated against the new restored DB and the authored row survived.');
  assert.deepEqual(unexpected,[]);assert.deepEqual(external,[]);
  if(!baseline)checks.push('Actual Chromium screencast frames encoded as WebM; not a reconstructed animation.');
} finally {
  await context?.close();await browser?.close();await app?.close();
  await rm(dir,{recursive:true,force:true});
  const result={baseline,scope:'synthetic-only',startedAt:started.toISOString(),finishedAt:new Date().toISOString(),checks,frameCount,unexpected,external};
  await writeFile(join(out,'RESULT.json'),JSON.stringify(result,null,2)+'\n');
  console.log(JSON.stringify(result));
}
