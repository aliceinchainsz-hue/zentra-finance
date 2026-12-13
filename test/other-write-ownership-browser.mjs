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
const out = browserArtifactDir(process.env.OTHER_WRITE_ARTIFACTS, 'other-write-ownership');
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
  command('payment.post', { documentId: sale.id, cashAccountId: cashA.id, date: '2026-10-01', amount: '100', number: 'SYNTHETIC-FUND-PAID' });
  const purchase=command('document.post',{kind:'purchase',number:'SYNTHETIC-WRITE-BUY',partyId:supplier.id,date:'2026-10-01',dueDate:'2026-10-31',lines:[{productId:product.id,description:'Synthetic purchased product',quantity:'20',unitPrice:'5',taxRate:'0'}]});
  const receipt=command('stock.receipt.post',{documentId:purchase.id,number:'SYNTHETIC-WRITE-RECEIPT',date:'2026-10-01',lines:[{documentLineId:purchase.lines[0].id,quantity:'10'}]});
  const productSale=command('document.post',{kind:'sale',number:'SYNTHETIC-WRITE-SALE',partyId:customer.id,date:'2026-10-02',dueDate:'2026-10-31',lines:[{productId:product.id,description:'Synthetic sold product',quantity:'5',unitPrice:'10',taxRate:'0'}]});
  command('payment.post',{documentId:productSale.id,cashAccountId:cashA.id,date:'2026-10-02',amount:'50',number:'SYNTHETIC-WRITE-SALE-PAID'});
  const delivery=command('stock.delivery.post',{documentId:productSale.id,number:'SYNTHETIC-WRITE-DELIVERY',date:'2026-10-03',lines:[{documentLineId:productSale.lines[0].id,quantity:'4'}]});
  const returned=command('stock.return.post',{deliveryId:delivery.id,number:'SYNTHETIC-WRITE-RETURN',date:'2026-10-04',reason:'Synthetic starting return',lines:[{deliveryLineId:delivery.lines[0].id,quantity:'1'}]});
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
  const dialogs=[];let discard=false;page.on('dialog',async d=>{dialogs.push(d.message());await(discard?d.accept():d.dismiss());});
  const values=form=>form.locator('input,select,textarea').evaluateAll(nodes=>nodes.map(n=>[n.name,n.value]));
  const cases=[{type:'stock-fulfillment',page:'stock',tab:'fulfillment',target:'stock-document',id:purchase.id,resource:'stock-receipts',read:'stock-movements'},{type:'stock-return',page:'stock',tab:'returns',target:'stock-delivery',id:delivery.id,resource:'stock-returns',read:'stock-movements'},{type:'stock-supplier-return',page:'stock',tab:'supplier-returns',target:'stock-receipt',id:receipt.id,resource:'supplier-returns',read:'stock-movements'},{type:'refund',page:'payments',resource:'refunds',read:'refunds'},{type:'reconciliation-create',page:'reconciliations',resource:'reconciliations',read:'reconciliations'}];
  let reconciliationDay=10;
  async function prepare(c){
    discard=true;await nav(c.page);discard=false;
    if(c.page==='stock'){await page.locator('[data-action="stock-tab"][data-tab="'+c.tab+'"]').click();await ui(c.target).selectOption(c.id);await page.locator('#content .loading').waitFor({state:'hidden'});}
    if(c.type==='refund'){await ui('payment-tab-refunds').click();await ui('refund-document').selectOption(productSale.id);await page.locator('#content .loading').waitFor({state:'hidden'});await ui('refund-return').selectOption(returned.id);await page.locator('#content .loading').waitFor({state:'hidden'});}
    if(c.type==='reconciliation-create'){await ui('reconciliation-kind').selectOption('cash');await page.locator('#content .loading').waitFor({state:'hidden'});await ui('reconciliation-target').selectOption(cashA.id);await ui('reconciliation-as-of').fill('2026-10-'+String(reconciliationDay++));await ui('reconciliation-preview-submit').click();await page.locator('#content .loading').waitFor({state:'hidden'});}
    const form=ui(c.type+'-form');await form.waitFor();
    const input=c.type==='reconciliation-create'?{declaredBalance:read('cash-accounts').find(a=>a.id===cashA.id).balance,reason:'Synthetic write '+randomUUID()}:c.type==='refund'?{cashAccountId:cashA.id,date:'2026-10-10',amount:'1',number:'SYNTHETIC-'+randomUUID(),reason:'Synthetic write refund'}:{date:'2026-10-10',number:'SYNTHETIC-'+randomUUID(),...(c.type==='stock-fulfillment'?{}:{reason:'Synthetic write return'})};
    await fill(form,input);if(c.page==='stock')await fill(form.locator('[data-stock-line]').first(),{quantity:'1'});return form;
  }
  async function hold(c,drop){let release,entered;const held=new Promise(done=>{release=done;releases.push(done);}),fetched=new Promise(done=>{entered=done;});const path=origin+'/api/companies/'+company.id+'/'+c.resource;
    const handler=async route=>{if(route.request().method()!=='POST')return route.continue();try{result.posts.push({type:c.type,key:route.request().headers()['idempotency-key'],body:route.request().postDataJSON()});const response=await route.fetch();assert.equal(response.status(),201);entered();await held;if(drop)await route.abort('failed');else await route.fulfill({response});}catch(e){result.errors.push('transport:'+e.message);entered();await route.abort().catch(()=>{});}};await page.route(path,handler);return{release,fetched,path,dispose:()=>page.unroute(path,handler)};}
  for(const c of cases){
    const form=await prepare(c),raw=await values(form),before=read(c.read).length,lost=await hold(c,true),priorPosts=result.posts.length;
    await ui(c.type+'-submit').click();await lost.fetched;assert.equal(read(c.read).length,before+1);assert.ok(await form.locator('input,select,textarea,button').evaluateAll(nodes=>nodes.every(n=>n.disabled)));await form.evaluate(n=>n.requestSubmit());assert.equal(result.posts.length,priorPosts+1);result.checks.push({name:c.type+'-real201-locks-fields-and-second-submit'});
    const committed=financialFingerprint(app.service),first=result.posts.at(-1);lost.release();await expect(form.getByTestId('form-error')).toContainText('AMBIGUOUS_RESPONSE');assert.deepEqual(await values(form),raw);await lost.dispose();result.checks.push({name:c.type+'-lost-real-commit-retains-raw-values-no-auto-retry'});
    const retry=await hold(c,false);await ui(c.type+'-submit').click();await retry.fetched;assert.deepEqual(result.posts.at(-1),first);retry.release();await expect(detail).toBeVisible();assert.equal(read(c.read).length,before+1);assert.equal(financialFingerprint(app.service),committed);await retry.dispose();result.checks.push({name:c.type+'-explicit-identical-key-body-replay-single-record'});
    for(const drop of [false,true]){
      await prepare(c);const beforeLate=read(c.read).length,pending=await hold(c,drop);await ui(c.type+'-submit').click();await pending.fetched;assert.equal(read(c.read).length,beforeLate+1);await nav('cash');await fill(ui('cash-account-form'),{name:'SYNTHETIC newer '+c.type+' '+drop});const newer=await values(ui('cash-account-form')),saved=financialFingerprint(app.service),toast=await page.locator('#toast').textContent();
      const done=drop?page.waitForEvent('requestfailed',{predicate:req=>req.url()===pending.path&&req.method()==='POST'}):page.waitForResponse(r=>r.url()===pending.path&&r.request().method()==='POST'&&r.status()===201);pending.release();const response=await done;if(!drop)await response.finished();await page.evaluate(()=>new Promise(done=>setTimeout(done,150)));assert.deepEqual(await values(ui('cash-account-form')),newer);assert.equal(await page.locator('#toast').textContent(),toast);assert.equal(read(c.read).length,beforeLate+1);assert.equal(financialFingerprint(app.service),saved);await pending.dispose();result.checks.push({name:c.type+'-late-'+(drop?'lost-reply':'real201')+'-keeps-new-page-draft-single-record'});
    }
  }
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
