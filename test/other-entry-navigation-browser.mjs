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
const out = browserArtifactDir(process.env.OTHER_ENTRY_ARTIFACTS, 'entry-form-navigation');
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
  const dialogs=[];let discard=false;page.on('dialog',async d=>{dialogs.push(d.message());await(discard?d.accept():d.dismiss());});const fingerprint=financialFingerprint(app.service);
  const values=form=>form.locator('input,select,textarea').evaluateAll(nodes=>nodes.map(n=>[n.name,n.value]));
  const cases=[{type:'stock-fulfillment',page:'stock',tab:'fulfillment',input:{number:'SYNTHETIC UNSAVED FULFILLMENT'}},{type:'stock-return',page:'stock',tab:'returns',input:{number:'SYNTHETIC UNSAVED RETURN',reason:'Synthetic unsaved return reason'}},{type:'stock-supplier-return',page:'stock',tab:'supplier-returns',input:{number:'SYNTHETIC UNSAVED SUPPLIER RETURN',reason:'Synthetic unsaved supplier reason'}},{type:'refund',page:'payments',tab:'refunds',input:{number:'SYNTHETIC UNSAVED REFUND',amount:'1',reason:'Synthetic unsaved refund reason'}},{type:'reconciliation-create',page:'reconciliations',input:{declaredBalance:'0',reason:'Synthetic unsaved reconciliation reason'}}];
  for(const c of cases){
    await nav(c.page);if(c.page==='stock')await page.locator('[data-action="stock-tab"][data-tab="'+c.tab+'"]').click();if(c.page==='payments')await ui('payment-tab-refunds').click();const form=ui(c.type+'-form');await form.waitFor();await fill(form,c.input);const before=await values(form),prompts=dialogs.length;
    await ui('nav-overview').click();assert.equal(dialogs.length,prompts+1);assert.deepEqual(await values(form),before);result.checks.push({name:c.type+'-decline-menu-retains-raw-draft'});
    await page.locator('[data-action="refresh"]').first().click();assert.equal(dialogs.length,prompts+2);assert.deepEqual(await values(form),before);result.checks.push({name:c.type+'-decline-refresh-retains-raw-draft'});
    if(c.page==='stock'){await page.locator('[data-action="stock-tab"][data-tab="products"]').click();assert.equal(dialogs.length,prompts+3);assert.deepEqual(await values(form),before);result.checks.push({name:c.type+'-decline-stock-tab-retains-raw-draft'});}
    else if(c.page==='payments'){await ui('payment-tab-payments').click();assert.equal(dialogs.length,prompts+3);assert.deepEqual(await values(form),before);result.checks.push({name:'refund-decline-payment-tab-retains-raw-draft'});}
    else{await ui('reconciliation-preview-submit').click();assert.equal(dialogs.length,prompts+3);assert.deepEqual(await values(form),before);result.checks.push({name:'reconciliation-decline-new-comparison-retains-declaration'});}
    if(c.type==='stock-fulfillment'){await ui('stock-fulfillment-kind').selectOption('delivery');assert.deepEqual(await values(form),before);result.checks.push({name:'stock-kind-cancel-rolls-back-selected-source-and-draft'});}
    if(c.type==='reconciliation-create'){await ui('reconciliation-kind').selectOption('cash');await expect(ui('reconciliation-kind')).toHaveValue('party');assert.deepEqual(await values(form),before);result.checks.push({name:'reconciliation-kind-cancel-retains-target-and-declaration'});}
    discard=true;await ui('nav-overview').click();discard=false;await expect(ui('metric-cashBalance')).toBeVisible();assert.equal(financialFingerprint(app.service),fingerprint);result.checks.push({name:c.type+'-explicit-discard-leaves-without-financial-write'});
  }
  result.status='PASS';assert.deepEqual(result.externalRequests,[]);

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
