import assert from 'node:assert/strict';
import { browserArtifactDir } from './support/browser-artifacts.mjs';
import { mkdir, readFile, writeFile, rm } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { pathToFileURL } from 'node:url';
import { randomUUID, createHash } from 'node:crypto';
import { connect } from 'node:net';
import { mkdtemp } from './support/fixture-paths.mjs';
import { prepareSingleUserProfile } from './support/single-user-profile.mjs';
import { createApp } from '../src/server.mjs';
import { financialFingerprint } from './cashflow-helpers.mjs';
import { portableBrowserObserver } from './support/portable-browser-observer.mjs';

// Real local UI/API/SQLite, with a disposable synthetic profile. Delayed or
// dropped write replies follow real server commits; no fake success receipts.
const runtime = process.env.PLAYWRIGHT_CORE_PATH, executable = process.env.PLAYWRIGHT_EXECUTABLE_PATH;
const out = browserArtifactDir(process.env.MODAL_WRITE_ARTIFACTS, 'modal-write-ownership');
if (!runtime || !executable) throw Error('Configure existing authorized Playwright and Chromium paths.');
process.umask(0o077); await mkdir(out, { recursive: false, mode: 0o700 });
const result = { scope: 'Synthetic localhost entry-form navigation, real local SQLite/API; listing-free behavior checks', checks: [], oldBugs: [], errors: [], externalRequests: [], posts: [] };
const observer = portableBrowserObserver(), releases = []; let app, browser, context, directory, origin, fixture, company;
const closedPort = port => new Promise(done => {
  const socket = connect({ host: '127.0.0.1', port }); socket.setTimeout(1000);
  socket.once('connect', () => { socket.destroy(); done(false); }); socket.once('error', error => done(error.code === 'ECONNREFUSED'));
  socket.once('timeout', () => { socket.destroy(); done(false); });
});
try {
  directory = await mkdtemp(join(tmpdir(), 'zentra-daily-write-flight-')); const dbPath = join(directory, 'finance.sqlite');
  fixture = prepareSingleUserProfile(dbPath); app = createApp({ dbPath, singleUser: true });
  const actor = app.service.getUser(fixture.userId); company = app.service.createCompany(actor, { name: 'Sentetik Günlük Form İncelemesi' }, randomUUID());
  const command = (action, input) => app.service.command(app.service.getUser(fixture.userId), company.id, action, input, randomUUID());
  const customer = command('party.create', { code: 'C-SETUP', name: 'Sentetik müşteri', kind: 'customer' });
  const supplier = command('party.create', { code: 'S-SETUP', name: 'Sentetik tedarikçi', kind: 'supplier' });
  const cashA = command('cash-account.create', { name: 'Sentetik banka A', kind: 'bank' }), cashB = command('cash-account.create', { name: 'Sentetik kasa B', kind: 'cash' });
  const product = command('product.create', { code: 'P-SETUP', name: 'Sentetik ürün', unit: 'adet' });
  const sale = command('document.post', { kind: 'sale', number: 'SYNTHETIC-FUND', partyId: customer.id, date: '2026-10-01', dueDate: '2026-10-31', lines: [{ description: 'Sentetik başlangıç kaynağı', quantity: '1', unitPrice: '100', taxRate: '0' }] });
  const fundPayment=command('payment.post', { documentId: sale.id, cashAccountId: cashA.id, date: '2026-10-01', amount: '100', number: 'SYNTHETIC-FUND-PAID' });
  const openSale=command('document.post',{kind:'sale',number:'SYNTHETIC-OPEN-MODAL',partyId:customer.id,date:'2026-10-01',dueDate:'2026-10-31',lines:[{description:'Synthetic modal source',quantity:'1',unitPrice:'10',taxRate:'0'}]});
  const reconPreview=app.service.read(app.service.getUser(fixture.userId),company.id,'reconciliation-preview',{kind:'cash',targetId:cashA.id,asOf:'2026-10-10'});
  const recon=command('reconciliation.create',{kind:'cash',targetId:cashA.id,asOf:'2026-10-10',declaredBalance:reconPreview.balance,expectedSnapshot:reconPreview.sourceDigest,reason:'Synthetic modal navigation record'});
  const reverseSources=[];for(let i=0;i<3;i++){const doc=command('document.post',{kind:'sale',number:'SYNTHETIC-LATE-REVERSE-'+i,partyId:customer.id,date:'2026-10-01',dueDate:'2026-10-31',lines:[{description:'Synthetic late reverse source',quantity:'1',unitPrice:'10',taxRate:'0'}]});reverseSources.push(command('payment.post',{documentId:doc.id,cashAccountId:cashA.id,date:'2026-10-01',amount:'10',number:'SYNTHETIC-LATE-REVERSE-PAID-'+i}));}
  await new Promise((done, reject) => { app.server.once('error', reject); app.server.listen(0, '127.0.0.1', done); }); origin = 'http://127.0.0.1:' + app.server.address().port;
  const { chromium, expect } = await import(pathToFileURL(resolve(runtime)));
  browser = await chromium.launch({ executablePath: resolve(executable), headless: true, chromiumSandbox: false });
  context = await browser.newContext({ viewport: { width: 1440, height: 1000 }, serviceWorkers: 'block' });
  await context.route('**/*', route => { if (route.request().url().startsWith(origin + '/')) return route.continue(); result.externalRequests.push(new URL(route.request().url()).origin); return route.abort('internetdisconnected'); });
  const page = await context.newPage(); page.setDefaultTimeout(7000); page.on('pageerror', error => result.errors.push(error.message));
  const ui = id => page.getByTestId(id), detail = page.locator('#detail-dialog');
  const read = (resource, params = {}) => app.service.read(app.service.getUser(fixture.userId), company.id, resource, params);
  const fill = async (form, values) => { for (const [name, value] of Object.entries(values)) { const field = form.locator('[name="' + name + '"]').first(); if (await field.evaluate(node => node.tagName === 'SELECT')) await field.selectOption(value); else await field.fill(value); } };
  const close = async () => { if (await detail.isVisible()) await ui('detail-close').click(); };
  const nav = async name => { await close(); await ui('nav-' + name).click(); await page.locator('#content .loading').waitFor({ state: 'hidden' }); };
  await page.goto(origin); await ui('login-username').fill(fixture.input.username); await ui('login-password').fill(fixture.input.password); await ui('login-submit').click(); await ui('nav-overview').waitFor();
  await writeFile(join(out, 'OWNERS.json'), JSON.stringify({ driverPid: process.pid, fixtureDirectory: directory, serverPort: app.server.address().port, observedOwned: observer.snapshot() }, null, 2) + '\n', { mode: 0o600, flag: 'wx' });
  const dialogs=[];let discard=false;page.on('dialog',async d=>{dialogs.push(d.message());await(discard?d.accept():d.dismiss());});const values=form=>form.locator('input,select,textarea').evaluateAll(nodes=>nodes.map(n=>[n.name,n.value]));let reconDay=11;
  const cases=[{type:'reverse',resource:'payments',source:fundPayment.id},{type:'settlement-payment',resource:'payments',source:openSale.id},{type:'reconciliation-confirm',resource:'reconciliations'}];
  async function prepare(c,{late=0}={}){
    discard=true;await close();discard=false;
    if(c.type==='reverse'){await nav('payments');c.source=late?reverseSources[late-1].id:fundPayment.id;await page.locator('[data-action="source"][data-id="'+c.source+'"]').first().click();await page.locator('[data-action="reverse-confirm"][data-id="'+c.source+'"]').click();c.path=origin+'/api/companies/'+company.id+'/payments/'+c.source+'/reverse';}
    if(c.type==='settlement-payment'){await nav('cashflow');await ui('settlement-pay-'+openSale.id).click();c.path=origin+'/api/companies/'+company.id+'/payments';}
    if(c.type==='reconciliation-confirm'){const asOf='2026-10-'+String(reconDay++),preview=read('reconciliation-preview',{kind:'cash',targetId:cashA.id,asOf});c.source=command('reconciliation.create',{kind:'cash',targetId:cashA.id,asOf,declaredBalance:preview.balance,expectedSnapshot:preview.sourceDigest,reason:'Synthetic fresh modal '+asOf}).id;await nav('reconciliations');await ui('reconciliation-detail-'+c.source).click();await ui('reconciliation-confirm').click();c.path=origin+'/api/companies/'+company.id+'/reconciliations/'+c.source+'/confirm';}
    const form=page.locator('[data-form="'+c.type+'"]');await form.waitFor();await fill(form,c.type==='settlement-payment'?{cashAccountId:cashA.id,date:'2026-10-10',amount:'1',number:'SYNTHETIC-'+randomUUID()}:{reason:'Synthetic modal write '+randomUUID(),...(c.type==='reverse'?{date:'2026-10-10'}:{})});return form;
  }
  async function hold(c,drop){let release,entered;const held=new Promise(done=>{release=done;releases.push(done);}),fetched=new Promise(done=>{entered=done;});const path=c.path;const handler=async route=>{if(route.request().method()!=='POST')return route.continue();try{result.posts.push({type:c.type,key:route.request().headers()['idempotency-key'],body:route.request().postDataJSON()});const response=await route.fetch();assert.equal(response.status(),201);entered();await held;if(drop)await route.abort('failed');else await route.fulfill({response});}catch(e){result.errors.push('transport:'+e.message);entered();await route.abort().catch(()=>{});}};await page.route(path,handler);return{release,fetched,path,dispose:()=>page.unroute(path,handler)};}
  for(const c of cases){
    const form=await prepare(c),raw=await values(form),lost=await hold(c,true),before=result.posts.length;await form.locator('button[type="submit"]').click();await lost.fetched;assert.ok(await form.locator('input,select,textarea,button').evaluateAll(nodes=>nodes.every(n=>n.disabled)));await form.evaluate(n=>n.requestSubmit());assert.equal(result.posts.length,before+1);result.checks.push({name:c.type+'-real201-fields-locked-second-submit-suppressed'});
    const committed=financialFingerprint(app.service),first=result.posts.at(-1);lost.release();await expect(form.getByTestId('form-error')).toContainText('AMBIGUOUS_RESPONSE');assert.deepEqual(await values(form),raw);await lost.dispose();result.checks.push({name:c.type+'-lost-real-reply-retains-fields-no-automatic-post'});
    const retry=await hold(c,false);await form.locator('button[type="submit"]').click();await retry.fetched;assert.deepEqual(result.posts.at(-1),first);retry.release();await expect(form).not.toBeVisible();await expect(detail).toBeVisible();assert.equal(financialFingerprint(app.service),committed);await retry.dispose();result.checks.push({name:c.type+'-explicit-identical-key-body-replay-no-new-business-row'});
    for(const [index,drop] of [false,true].entries()){
      const old=await prepare(c,{late:index+1}),pending=await hold(c,drop);await old.locator('button[type="submit"]').click();await pending.fetched;
      await ui('detail-close').click();await expect(detail).not.toBeVisible();const preserved=financialFingerprint(app.service),posts=result.posts.length;
      // Reopen an actual fresh modal; all original source rows remain committed.
      if(c.type==='reverse'){const fresh=reverseSources[2].id;await page.locator('[data-action="source"][data-id="'+fresh+'"]').first().click();await page.locator('[data-action="reverse-confirm"][data-id="'+fresh+'"]').click();}
      if(c.type==='settlement-payment')await ui('settlement-pay-'+openSale.id).click();
      if(c.type==='reconciliation-confirm'){await ui('reconciliation-detail-'+c.source).click();await ui('reconciliation-void').click();}
      const current=detail.locator('form');await current.waitFor();await fill(current,c.type==='settlement-payment'?{number:'SYNTHETIC newer modal'}:{reason:'SYNTHETIC newer modal'});const newer=await values(current),toast=await page.locator('#toast').textContent();
      const done=drop?page.waitForEvent('requestfailed',{predicate:req=>req.url()===pending.path&&req.method()==='POST'}):page.waitForResponse(r=>r.url()===pending.path&&r.request().method()==='POST'&&r.status()===201);pending.release();const response=await done;if(!drop)await response.finished();await page.evaluate(()=>new Promise(done=>setTimeout(done,150)));await expect(current).toBeVisible();assert.deepEqual(await values(current),newer);assert.equal(await page.locator('#toast').textContent(),toast);assert.equal(result.posts.length,posts);assert.equal(financialFingerprint(app.service),preserved);await pending.dispose();result.checks.push({name:c.type+'-close-pending-reopen-late-'+(drop?'lost-reply':'real201')+'-keeps-current-modal'});
    }
  }
  discard=true;await close();await nav('overview');discard=false;const asOf='2026-10-20',preview=read('reconciliation-preview',{kind:'cash',targetId:cashA.id,asOf}),record=command('reconciliation.create',{kind:'cash',targetId:cashA.id,asOf,declaredBalance:preview.balance,expectedSnapshot:preview.sourceDigest,reason:'Synthetic owned save with other draft'});
  await nav('reconciliations');const main=ui('reconciliation-create-form');await fill(main,{declaredBalance:'0',reason:'SYNTHETIC other retained page draft'});const raw=await values(main),prompts=dialogs.length;await ui('reconciliation-detail-'+record.id).click();await ui('reconciliation-confirm').click();await fill(ui('reconciliation-confirm-form'),{reason:'Synthetic owned confirmation'});await ui('reconciliation-confirm-submit').click();await page.waitForFunction(()=>document.querySelector('[data-form="reconciliation-confirm"]')?.getAttribute('aria-busy')!=='true');await expect(detail).not.toBeVisible();assert.equal(read('reconciliation',{id:record.id}).status,'confirmed');assert.equal(dialogs.length,prompts+1);assert.deepEqual(await values(main),raw);await expect(page.locator('#toast')).toContainText('İşlem kaydedildi. Diğer formdaki bilgileri koruduğunuz için görünüm yenilenmedi');result.checks.push({name:'owned-modal-confirmation-with-blocked-refresh-keeps-page-draft-and-reports-saved-state'});
  assert.deepEqual(result.errors,[]);assert.deepEqual(result.externalRequests,[]);result.status='PASS';

} catch (error) { result.status = 'FAILED'; result.errors.push(String(error.stack ?? error)); }
finally {
  releases.forEach(release => release());
  if (context) try { await context.close(); } catch (error) { result.errors.push(error.message); }
  if (browser) try { await browser.close(); } catch (error) { result.errors.push(error.message); }
  const port = app?.server.address()?.port;
  if (app) try { await app.close(); } catch (error) { result.errors.push(error.message); }
  result.serverPortClosed = port ? await closedPort(port) : null;
  if (directory) try { await rm(directory, { recursive: true, force: false }); } catch (error) { result.errors.push(error.message); }
  await new Promise(done => setTimeout(done, 300));
  result.cleanup = { observedOwned: observer.finish(), serverListening: app?.server.listening ?? false, processTreeCleanupProven: false, privateFixtureDeleted: directory ? await import('node:fs').then(({ existsSync }) => !existsSync(directory)) : null };
  if (result.cleanup.observedOwned.live.length || result.cleanup.serverListening || result.serverPortClosed === false || result.cleanup.privateFixtureDeleted === false) result.errors.push('OWNED_CLEANUP_INCOMPLETE');
  result.sourceAppSha256 = createHash('sha256').update(await readFile(new URL('../public/app.mjs', import.meta.url))).digest('hex');
  await writeFile(join(out, 'RESULT.json'), JSON.stringify(result, null, 2) + '\n', { mode: 0o600, flag: 'wx' });
  console.log(JSON.stringify({ status: result.status, oldBugs: result.oldBugs.length, checks: result.checks.length, errors: result.errors.length, result: join(out, 'RESULT.json') }));
  process.exitCode = result.errors.length ? 1 : 0;
}
