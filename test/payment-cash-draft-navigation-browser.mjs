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

// Real localhost UI/API/SQLite with disposable synthetic fixtures.
// Navigation is read-only; no real profile, external service or account change.
const runtime = process.env.PLAYWRIGHT_CORE_PATH, executable = process.env.PLAYWRIGHT_EXECUTABLE_PATH;
const out = browserArtifactDir(process.env.FORM_NAVIGATION_ARTIFACTS, 'payment-cash-draft-navigation');
if (!runtime || !executable) throw Error('Configure existing authorized Playwright and Chromium paths.');
process.umask(0o077); await mkdir(out, { recursive: false, mode: 0o700 });
const result = { scope: 'Synthetic Linux Chromium unsaved payment and cash-account navigation, real local SQLite/API', checks: [], errors: [], externalRequests: [], posts: [], portChecks: [] };
const observer = portableBrowserObserver(), releases = []; let app, browser, context, directory, origin, fixture, company, actor;
const closedPort = port => new Promise(done => {
  const socket = connect({ host: '127.0.0.1', port }); socket.setTimeout(1000);
  socket.once('connect', () => { socket.destroy(); done(false); });
  socket.once('error', error => done(error.code === 'ECONNREFUSED'));
  socket.once('timeout', () => { socket.destroy(); done(false); });
});
async function openServer(dbPath) {
  app = createApp({ dbPath, singleUser: true });
  await new Promise((done, reject) => { app.server.once('error', reject); app.server.listen(0, '127.0.0.1', done); });
  origin = 'http://127.0.0.1:' + app.server.address().port;
}
async function closeServer() {
  if (!app) return;
  const port = app.server.address()?.port; await app.close();
  if (port) { const closed = await closedPort(port); result.portChecks.push({ port, closed }); assert.equal(closed, true); }
}
try {
  directory = await mkdtemp(join(tmpdir(), 'zentra-payment-flight-')); const dbPath = join(directory, 'finance.sqlite');
  fixture = prepareSingleUserProfile(dbPath); await openServer(dbPath);
  actor = app.service.getUser(fixture.userId); company = app.service.createCompany(actor, { name: 'Sentetik Tahsilat Akışı' }, randomUUID());
  const otherCompany = app.service.createCompany(actor, { name: 'Sentetik ikinci gezinme firması' }, randomUUID());
  const command = (action, input) => app.service.command(actor, company.id, action, input, randomUUID());
  const party = command('party.create', { code: 'SYNTHETIC-PARTY', name: 'Sentetik müşteri', kind: 'customer' });
  const cash = command('cash-account.create', { name: 'Sentetik banka', kind: 'bank' });
  const invoice = (number, amount) => command('document.post', { kind: 'sale', number, partyId: party.id, date: '2026-10-01', dueDate: '2026-10-31',
    lines: [{ description: 'Sentetik hizmet', quantity: '1', unitPrice: amount, taxRate: '0' }] });
  const a = invoice('SYNTHETIC-SALE-A', '120'), b = invoice('SYNTHETIC-SALE-B', '100');
  const { chromium, expect } = await import(pathToFileURL(resolve(runtime)));
  browser = await chromium.launch({ executablePath: resolve(executable), headless: true, chromiumSandbox: false });
  context = await browser.newContext({ viewport: { width: 1440, height: 1000 }, serviceWorkers: 'block' });
  await context.route('**/*', route => {
    if (route.request().url().startsWith(origin + '/')) return route.continue();
    result.externalRequests.push(new URL(route.request().url()).origin); return route.abort('internetdisconnected');
  });
  const page = await context.newPage(); page.setDefaultTimeout(7000);
  page.on('pageerror', error => result.errors.push(error.message));
  const ui = id => page.getByTestId(id), detail = page.locator('#detail-dialog'), form = ui('payment-form');
  const login = async () => { await page.goto(origin); await ui('login-username').fill(fixture.input.username); await ui('login-password').fill(fixture.input.password); await ui('login-submit').click(); await ui('nav-overview').waitFor(); };
  const fill = async (doc, amount, number) => {
    await ui('payment-document').selectOption(doc.id); await page.locator('#payment-cashAccountId').selectOption(cash.id);
    await page.locator('#payment-date').fill('2026-10-10'); await page.locator('#payment-amount').fill(amount); await page.locator('#payment-number').fill(number);
  };
  const values = () => form.evaluate(node => Object.fromEntries(new FormData(node)));
  const read = (resource, params = {}) => app.service.read(app.service.getUser(fixture.userId), company.id, resource, params);
  await login();const dialogs=[];let discard=false;page.on('dialog',async dialog=>{dialogs.push(dialog.message());await (discard?dialog.accept():dialog.dismiss());});
  const unchanged=financialFingerprint(app.service);const checkpoint=(name)=>{assert.equal(financialFingerprint(app.service),unchanged);result.checks.push({name,navigationFinancialWrites:0});};
  await ui('nav-payments').click();await ui('nav-overview').click();await expect(ui('metric-cashBalance')).toBeVisible();assert.equal(dialogs.length,0);checkpoint('clean-payment-defaults-navigate-without-prompt');
  await ui('nav-payments').click();await fill(a,'60','SYNTHETIC-UNSAVED-PAYMENT');const paymentBefore=await values();
  await ui('nav-overview').click();assert.equal(dialogs.length,1);await expect(form).toBeVisible();assert.deepEqual(await values(),paymentBefore);checkpoint('cancel-menu-retains-all-payment-raw-values');
  const reload=page.locator('[data-action="refresh"]').first();await reload.click();assert.equal(dialogs.length,2);assert.deepEqual(await values(),paymentBefore);checkpoint('cancel-refresh-retains-payment-form');
  await page.locator('[data-action="payment-tab"][data-tab="refunds"]').click();assert.equal(dialogs.length,3);await expect(form).toBeVisible();assert.deepEqual(await values(),paymentBefore);checkpoint('cancel-payment-tab-preserves-form-and-tab');
  const unload=()=>page.evaluate(()=>{const e=new Event('beforeunload',{cancelable:true});window.dispatchEvent(e);return e.defaultPrevented;});assert.equal(await unload(),true);checkpoint('dirty-payment-requests-native-unload-protection');
  await page.locator('[data-action="logout"]').first().click();assert.equal(dialogs.length,4);await expect(form).toBeVisible();assert.deepEqual(await values(),paymentBefore);checkpoint('cancel-explicit-logout-retains-payment');
  discard=true;await ui('nav-overview').click();await expect(ui('metric-cashBalance')).toBeVisible();assert.equal(dialogs.length,5);await ui('nav-payments').click();assert.equal((await values()).number,'');assert.equal(await unload(),false);checkpoint('explicit-discard-opens-clean-payment-without-auto-write');
  await ui('nav-cash').click();await page.locator('#account-name').fill('  Synthetic unsaved bank name  ');await page.locator('#account-kind').selectOption('bank');
  const account=page.locator('form[data-form="cash-account"]'),accountValues=()=>account.evaluate(node=>Object.fromEntries(new FormData(node))),accountBefore=await accountValues();
  discard=false;await ui('nav-overview').click();assert.equal(dialogs.length,6);await expect(account).toBeVisible();assert.deepEqual(await accountValues(),accountBefore);assert.equal(await unload(),true);checkpoint('cancel-cash-account-menu-retains-name-kind');
  await ui('company-select').selectOption(otherCompany.id);assert.equal(dialogs.length,7);assert.equal(await ui('company-select').inputValue(),company.id);await expect(account).toBeVisible();assert.deepEqual(await accountValues(),accountBefore);checkpoint('cancel-company-switch-restores-selection-and-cash-inputs');
  discard=true;await ui('nav-overview').click();await expect(ui('metric-cashBalance')).toBeVisible();await ui('nav-cash').click();assert.equal(await page.locator('#account-name').inputValue(),'');assert.equal(await unload(),false);checkpoint('explicit-cash-account-discard-reopens-clean-without-write');
  assert.equal(read('payments').length,0);
  const promptCount=dialogs.length;discard=false;await page.locator('#account-name').fill('Synthetic committed cash account');await ui('cash-account-submit').click();await expect(ui('cash-accounts-table')).toContainText('Synthetic committed cash account');assert.equal(dialogs.length,promptCount);assert.equal(read('cash-accounts').length,2);result.checks.push({name:'owned-cash-account-save-completes-without-discard-prompt',accounts:2});
  await ui('nav-payments').click();await fill(a,'60','SYNTHETIC-COMMITTED-NAVIGATION');await ui('payment-submit').click();await expect(detail.getByRole('heading',{name:'SYNTHETIC-COMMITTED-NAVIGATION',exact:true})).toBeVisible();assert.equal(dialogs.length,promptCount);assert.equal(read('payments').length,1);assert.equal(read('overview').cashBalance,'60.00');result.checks.push({name:'owned-payment-save-completes-without-discard-prompt',payments:1,cashBalance:'60.00'});
  await ui('detail-close').click();await ui('nav-cash').click();await page.locator('#account-name').fill('Synthetic expired session draft');const beforeExpiry=financialFingerprint(app.service);await page.route('**/api/companies/*/cash-accounts',r=>r.request().method()==='POST'?r.fulfill({status:401,json:{error:{code:'AUTH_REQUIRED',message:'Synthetic expired session'}}}):r.continue());await ui('cash-account-submit').click();await expect(ui('login-submit')).toBeVisible();assert.equal(dialogs.length,promptCount);assert.equal(await unload(),false);assert.equal(financialFingerprint(app.service),beforeExpiry);result.checks.push({name:'401-session-expiry-clears-draft-without-discard-prompt',financialWrites:0});
  assert.deepEqual(result.externalRequests,[]);assert.deepEqual(result.errors,[]);result.status='PASS';

} catch (error) { result.status = 'FAILED'; result.errors.push(String(error.stack ?? error)); }
finally {
  releases.forEach(release => release());
  if (context) try { await context.close(); } catch (error) { result.errors.push(error.message); }
  if (browser) try { await browser.close(); } catch (error) { result.errors.push(error.message); }
  try { await closeServer(); } catch (error) { result.errors.push(error.message); }
  if (directory) try { await rm(directory, { recursive: true, force: false }); } catch (error) { result.errors.push(error.message); }
  await new Promise(done => setTimeout(done, 300));
  result.cleanup = { observedOwned: observer.finish(), serverListening: app?.server.listening ?? false, processTreeCleanupProven: false, privateFixtureDeleted: directory ? await import('node:fs').then(({ existsSync }) => !existsSync(directory)) : null };
  if (result.cleanup.observedOwned.live.length || result.cleanup.serverListening || result.cleanup.privateFixtureDeleted === false) result.errors.push('OWNED_CLEANUP_INCOMPLETE');
  result.sourceAppSha256 = createHash('sha256').update(await readFile(new URL('../public/app.mjs',import.meta.url))).digest('hex');
  await writeFile(join(out, 'RESULT.json'), JSON.stringify(result, null, 2) + '\n', { mode: 0o600, flag: 'wx' });
  console.log(JSON.stringify({ status: result.status, checks: result.checks.length, errors: result.errors.length, result: join(out, 'RESULT.json') }));
  process.exitCode = result.errors.length ? 1 : 0;
}
