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
const out = browserArtifactDir(process.env.ENTRY_NAVIGATION_ARTIFACTS, 'entry-form-navigation');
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
  const baseline=process.env.FINANCE_ENTRY_BASELINE==='true',dialogs=[];let discard=false;
  page.on('dialog',async dialog=>{dialogs.push(dialog.message());await (discard?dialog.accept():dialog.dismiss());});
  const unchanged=financialFingerprint(app.service);
  const values=form=>form.locator('input,select,textarea').evaluateAll(nodes=>nodes.filter(node=>node.name).map(node=>[node.name,node.value]));
  const cases=[
    {type:'party',page:'parties',form:'party-form',input:{code:'SYNTHETIC-UNSAVED-PARTY',name:'  Yeni Türkçe cari  ',kind:'customer'}},
    {type:'product',page:'stock',form:'product-form',input:{code:'SYNTHETIC-UNSAVED-PRODUCT',name:'  Yeni ürün  ',unit:'adet'}},
    {type:'transfer',page:'cash',form:'transfer-form',input:{fromCashAccountId:cashA.id,toCashAccountId:cashB.id,date:'2026-10-10',amount:'10',reference:'SYNTHETIC-UNSAVED-TRANSFER'}},
    {type:'order',page:'orders',form:'order-form',input:{kind:'purchase',number:'SYNTHETIC-UNSAVED-ORDER',partyId:supplier.id,date:'2026-10-10',expectedDate:'2026-10-31'}},
  ];
  for(const item of cases){
    await nav(item.page);if(item.type==='order')await ui('orders-entry-tab').click();const form=ui(item.form);await form.waitFor();await fill(form,item.input);
    if(item.type==='order'){await fill(form.locator('[data-order-line]').first(),{productId:product.id,description:'  İki satırlı ham taslak  ',quantity:'1.250',unitPrice:'5.0000',taxRate:'0'});await ui('add-order-line').click();}
    const before=await values(form),prompts=dialogs.length;await ui('nav-overview').click();
    if(baseline){await expect(ui('metric-cashBalance')).toBeVisible();assert.equal(dialogs.length,prompts);await nav(item.page);if(item.type==='order')await ui('orders-entry-tab').click();assert.notDeepEqual(await values(ui(item.form)),before);result.oldBugs.push({type:item.type,unsavedNavigationLoss:true,discardPrompt:false});}
    else {
      await expect(form).toBeVisible();assert.equal(dialogs.length,prompts+1);assert.deepEqual(await values(form),before);result.checks.push({name:item.type+'-cancel-menu-retains-raw-controls-and-row-order',financialFingerprintUnchanged:true});
      await page.locator('[data-action="refresh"]').first().click();assert.equal(dialogs.length,prompts+2);assert.deepEqual(await values(form),before);result.checks.push({name:item.type+'-cancel-refresh-keeps-form'});
      if(item.type==='order'){await ui('orders-list-tab').click();assert.equal(dialogs.length,prompts+3);assert.deepEqual(await values(form),before);result.checks.push({name:'order-tab-cancel-preserves-two-rows'});}
      if(item.type==='product'){await page.locator('[data-action="stock-tab"][data-tab="ledger"]').click();assert.equal(dialogs.length,prompts+3);assert.deepEqual(await values(form),before);result.checks.push({name:'product-stock-tab-cancel-preserves-inputs'});}
      discard=true;await ui('nav-overview').click();await expect(ui('metric-cashBalance')).toBeVisible();discard=false;
    }
    assert.equal(financialFingerprint(app.service),unchanged);
  }
  if(baseline){assert.equal(result.oldBugs.length,4);result.status='ENTRY_NAVIGATION_LOSSES_REPRODUCED';}
  else {
    await nav('cash');const account=ui('cash-account-form'),transfer=ui('transfer-form');await fill(account,{name:'  Simultaneous kasa taslağı  ',kind:'bank'});await fill(transfer,{fromCashAccountId:cashA.id,toCashAccountId:cashB.id,date:'2026-10-10',amount:'10',reference:'SYNTHETIC-SIMULTANEOUS-TRANSFER'});
    const accountBefore=await values(account),transferBefore=await values(transfer),prompts=dialogs.length;await ui('nav-overview').click();assert.equal(dialogs.length,prompts+1);assert.deepEqual(await values(account),accountBefore);assert.deepEqual(await values(transfer),transferBefore);assert.equal(financialFingerprint(app.service),unchanged);result.checks.push({name:'simultaneous-cash-and-transfer-drafts-both-survive-cancel'});
    await ui('transfer-submit').click();await expect(transfer.getByTestId('form-error')).toHaveText('');await page.waitForFunction(()=>document.querySelector('[data-form="transfer"]')?.getAttribute('aria-busy')!== 'true');
    assert.equal(read('transfers').length,1);assert.equal(dialogs.length,prompts+2);assert.deepEqual(await values(account),accountBefore);await expect(page.locator('#toast')).toContainText('kaydedildi');assert.equal(await transfer.locator('[name="amount"]').inputValue(),'');assert.equal(await transfer.locator('[name="reference"]').inputValue(),'');result.checks.push({name:'owned-transfer-success-keeps-other-draft-and-resets-only-saved-form',transferCount:1});
    await fill(transfer,{reference:'SYNTHETIC-NEW-TRANSFER-AFTER-SAVE'});discard=true;await ui('nav-overview').click();discard=false;await nav('cash');assert.equal(await ui('cash-account-form').locator('[name="name"]').inputValue(),'');assert.equal(await ui('transfer-form').locator('[name="reference"]').inputValue(),'');result.checks.push({name:'explicit-discard-reopens-two-clean-cash-forms'});
    await nav('orders');await ui('orders-entry-tab').click();const order=ui('order-form');await fill(order,{kind:'purchase',number:'SYNTHETIC-HELD-ORDER-TAB',partyId:supplier.id,date:'2026-10-10',expectedDate:'2026-10-31'});await fill(order.locator('[data-order-line]').first(),{productId:product.id,description:'Synthetic pending line',quantity:'1',unitPrice:'5',taxRate:'0'});
    let release,entered;const held=new Promise(done=>{release=done;releases.push(done);}),fetched=new Promise(done=>{entered=done;});const orderPath=origin+'/api/companies/'+company.id+'/orders';
    await page.route(orderPath,async route=>{if(route.request().method()!=='POST')return route.continue();const response=await route.fetch();assert.equal(response.status(),201);entered();await held;await route.fulfill({response});});
    await ui('order-submit').click();await fetched;const committed=financialFingerprint(app.service),orderPrompts=dialogs.length;await ui('orders-list-tab').click();await ui('orders-entry-tab').click();await fill(ui('order-form'),{number:'SYNTHETIC-NEW-AFTER-ORDER-TAB'});const resumed=page.waitForResponse(response=>response.url()===orderPath && response.request().method()==='POST' && response.status()===201);release();await (await resumed).finished();await page.evaluate(()=>new Promise(done=>setTimeout(done,150)));await expect(ui('order-form')).toBeVisible();assert.equal(await ui('order-form').locator('[name="number"]').inputValue(),'SYNTHETIC-NEW-AFTER-ORDER-TAB');assert.equal(dialogs.length,orderPrompts);assert.equal(read('orders').length,1);assert.equal(financialFingerprint(app.service),committed);result.checks.push({name:'late-owned-order-reply-after-tab-replacement-cannot-erase-new-draft',orders:1,financialFingerprintUnchangedByReply:true});
    assert.deepEqual(result.errors,[]);result.status='PASS';
  }
  assert.deepEqual(result.externalRequests,[]);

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
