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

// Actual browser history/document reload and SQLite reopen, never a fake POST
// success. Only locally owned synthetic fixture records and existing runtimes.
const runtime = process.env.PLAYWRIGHT_CORE_PATH, executable = process.env.PLAYWRIGHT_EXECUTABLE_PATH;
const out = browserArtifactDir(process.env.DAILY_LIFECYCLE_BROWSER_ARTIFACTS, 'daily-write-lifecycle-browser');
if (!runtime || !executable) throw Error('Configure existing authorized Playwright and Chromium paths.');
process.umask(0o077); await mkdir(out, { recursive: false, mode: 0o700 });
const result = { scope: 'Synthetic Linux Chromium F5, Back/Forward and source reopen', checks: [], errors: [], externalRequests: [], posts: [], portChecks: [], cancelledOldRoutes: [] };
const observer = portableBrowserObserver(), releases = []; let app, browser, context, directory, origin, fixture, company;
const portClosed = port => new Promise(done => { const socket = connect({ host: '127.0.0.1', port }); socket.setTimeout(1000);
  socket.once('connect', () => { socket.destroy(); done(false); }); socket.once('error', error => done(error.code === 'ECONNREFUSED')); socket.once('timeout', () => { socket.destroy(); done(false); }); });
async function openServer(dbPath) { app = createApp({ dbPath, singleUser: true }); await new Promise((done, reject) => { app.server.once('error', reject); app.server.listen(0, '127.0.0.1', done); }); origin = 'http://127.0.0.1:' + app.server.address().port; }
async function closeServer() { if (!app) return; const port = app.server.address()?.port; await app.close(); if (port) { const closed = await portClosed(port); result.portChecks.push({ port, closed }); assert.equal(closed, true); } }
try {
  directory = await mkdtemp(join(tmpdir(), 'zentra-daily-lifecycle-')); const dbPath = join(directory, 'finance.sqlite'); fixture = prepareSingleUserProfile(dbPath); await openServer(dbPath);
  const command = (action, input) => app.service.command(app.service.getUser(fixture.userId), company.id, action, input, randomUUID());
  company = app.service.createCompany(app.service.getUser(fixture.userId), { name: 'Sentetik Geri ve Yeniden Açma' }, randomUUID());
  const customer = command('party.create', { code: 'C-LIFE', name: 'Sentetik müşteri', kind: 'customer' }), supplier = command('party.create', { code: 'S-LIFE', name: 'Sentetik tedarikçi', kind: 'supplier' });
  const a = command('cash-account.create', { name: 'Sentetik banka A', kind: 'bank' }), b = command('cash-account.create', { name: 'Sentetik kasa B', kind: 'cash' });
  const product = command('product.create', { code: 'P-LIFE', name: 'Sentetik ürün', unit: 'adet' });
  const source = command('document.post', { kind: 'sale', number: 'SYNTHETIC-LIFE-FUND', partyId: customer.id, date: '2026-10-01', dueDate: '2026-10-31', lines: [{ description: 'Sentetik kaynak', quantity: '1', unitPrice: '100', taxRate: '0' }] });
  command('payment.post', { documentId: source.id, cashAccountId: a.id, date: '2026-10-01', amount: '100', number: 'SYNTHETIC-LIFE-PAID' });
  const read = (resource, params = {}) => app.service.read(app.service.getUser(fixture.userId), company.id, resource, params);
  const fingerprint = () => {
    // Persisted business rows, rather than the order report's fresh generatedAt.
    const tables = ['orders', 'order_lines', 'order_events', 'order_event_lines', 'parties', 'cash_accounts', 'products'];
    const rows = Object.fromEntries(tables.map(table => { const statement = app.service.db.prepare('SELECT * FROM ' + table + ' ORDER BY rowid'); statement.setReadBigInts(true); return [table, statement.all()]; }));
    return createHash('sha256').update(JSON.stringify({ financial: financialFingerprint(app.service), rows }, (_, value) => typeof value === 'bigint' ? value.toString() : value)).digest('hex');
  };
  const { chromium, expect } = await import(pathToFileURL(resolve(runtime))); browser = await chromium.launch({ executablePath: resolve(executable), headless: true, chromiumSandbox: false });
  context = await browser.newContext({ viewport: { width: 1440, height: 1000 }, serviceWorkers: 'block' });
  await context.route('**/*', route => { if (route.request().url().startsWith(origin + '/')) return route.continue(); result.externalRequests.push(new URL(route.request().url()).origin); return route.abort('internetdisconnected'); });
  const page = await context.newPage(); page.setDefaultTimeout(7000); page.on('pageerror', error => result.errors.push(error.message));
  const ui = id => page.getByTestId(id), detail = page.locator('#detail-dialog');
  const fill = async (form, values) => { for (const [name, value] of Object.entries(values)) { const node = form.locator('[name="' + name + '"]').first(); if (await node.evaluate(element => element.tagName === 'SELECT')) await node.selectOption(value); else await node.fill(value); } };
  const nav = async name => { if (await detail.isVisible()) await ui('detail-close').click(); await ui('nav-' + name).click(); await page.locator('#content .loading').waitFor({ state: 'hidden' }); };
  const ready = async () => { await ui('nav-overview').waitFor(); await page.locator('#content .loading').waitFor({ state: 'hidden' }); };
  await page.goto(origin + '/index.html'); await ui('login-username').fill(fixture.input.username); await ui('login-password').fill(fixture.input.password); await ui('login-submit').click(); await ready();
  await writeFile(join(out, 'OWNERS.json'), JSON.stringify({ driverPid: process.pid, fixtureDirectory: directory, serverPort: app.server.address().port, observedOwned: observer.snapshot() }, null, 2) + '\n', { mode: 0o600, flag: 'wx' });
  async function transport(resource, drop) {
    const path = origin + '/api/companies/' + company.id + '/' + resource; let release, entered;
    const held = new Promise(done => { release = done; releases.push(done); }), fetched = new Promise(done => { entered = done; });
    const handler = async route => {
      if (route.request().method() !== 'POST') return route.continue();
      try {
        result.posts.push({ resource, key: route.request().headers()['idempotency-key'], body: route.request().postDataJSON() });
        const response = await route.fetch(); assert.equal(response.status(), 201); entered(); await held;
        if (drop) await route.abort('failed').catch(error => result.cancelledOldRoutes.push({ resource, message: error.message })); else await route.fulfill({ response });
      } catch (error) { result.errors.push('Lifecycle transport: ' + error.message); entered(); await route.abort().catch(() => {}); }
    };
    await page.route(path, handler); return { fetched, release, dispose: () => page.unroute(path, handler) };
  }
  const transferValues = { fromCashAccountId: a.id, toCashAccountId: b.id, date: '2026-10-10', amount: '50', reference: 'SYNTHETIC-LIFE-TRANSFER' };
  await nav('cash'); await fill(ui('transfer-form'), transferValues);
  const lostTransfer = await transport('transfers', true); await ui('transfer-submit').click(); await lostTransfer.fetched; assert.equal(read('transfers').length, 1);
  const afterTransfer = fingerprint(), firstTransfer = result.posts.at(-1); await page.reload(); await ready(); lostTransfer.release(); await lostTransfer.dispose();
  assert.equal(result.posts.filter(post => post.resource === 'transfers').length, 1, 'F5 must not automatically POST'); assert.equal(fingerprint(), afterTransfer);
  await nav('cash'); await fill(ui('transfer-form'), transferValues); const transferRetry = await transport('transfers', false);
  await ui('transfer-submit').click(); await transferRetry.fetched; assert.deepEqual(result.posts.at(-1), firstTransfer); transferRetry.release(); await expect(detail).toBeVisible(); await transferRetry.dispose();
  assert.equal(read('transfers').length, 1); assert.equal(fingerprint(), afterTransfer);
  assert.equal(read('cash-accounts').find(account => account.id === a.id).balance, '50.00'); assert.equal(read('cash-accounts').find(account => account.id === b.id).balance, '50.00');
  result.checks.push({ name: 'F5-after-real-transfer-commit-explicit-identical-key-retry', transferCount: 1, automaticPost: false, exactBalances: ['50.00', '50.00'], domainFingerprintUnchangedByRetry: true });
  await nav('overview'); await page.goto(origin + '/'); await ready();
  const orderValues = { kind: 'purchase', number: 'SYNTHETIC-LIFE-ORDER', partyId: supplier.id, date: '2026-10-10', expectedDate: '2026-10-31' };
  const orderLine = { productId: product.id, description: 'Sentetik korunan sipariş satırı', quantity: '2', unitPrice: '5', taxRate: '0' };
  const fillOrder = async () => { await nav('orders'); await ui('orders-entry-tab').click(); await ui('order-form').waitFor(); await fill(ui('order-form'), orderValues); await fill(ui('order-form').locator('[data-order-line]').first(), orderLine); };
  await fillOrder(); const lostOrder = await transport('orders', true); await ui('order-submit').click(); await lostOrder.fetched; assert.equal(read('orders').length, 1);
  const firstOrder = result.posts.at(-1), afterOrder = fingerprint();
  await page.goBack(); await ready(); assert.equal(new URL(page.url()).pathname, '/index.html');
  await page.goForward(); await ready(); assert.equal(new URL(page.url()).pathname, '/'); lostOrder.release(); await lostOrder.dispose();
  assert.equal(result.posts.filter(post => post.resource === 'orders').length, 1, 'Back/Forward must not automatically POST'); assert.equal(fingerprint(), afterOrder);
  await fillOrder(); const orderRetry = await transport('orders', false); await ui('order-submit').click(); await orderRetry.fetched; assert.deepEqual(result.posts.at(-1), firstOrder); orderRetry.release();
  await expect(detail.getByRole('heading', { name: orderValues.number, exact: true })).toBeVisible(); await orderRetry.dispose(); assert.equal(read('orders').length, 1); assert.equal(fingerprint(), afterOrder);
  result.checks.push({ name: 'native-Back-Forward-after-real-order-commit-explicit-identical-key-retry', orderCount: 1, automaticPost: false, domainFingerprintUnchangedByRetry: true });
  const stableOrder = () => { const { generatedAt, ...saved } = read('order', { id: read('orders')[0].id }); return saved; };
  const finalRows = { transfers: read('transfers'), order: stableOrder(), accounts: read('cash-accounts') }, finalFingerprint = fingerprint();
  await closeServer(); await openServer(dbPath); await page.goto(origin);
  await ui('login-username').fill(fixture.input.username); await ui('login-password').fill(fixture.input.password); await ui('login-submit').click(); await ready();
  assert.equal(fingerprint(), finalFingerprint); assert.deepEqual({ transfers: read('transfers'), order: stableOrder(), accounts: read('cash-accounts') }, finalRows);
  await nav('cash'); await expect(ui('cash-accounts-table')).toContainText('50,00'); await nav('orders'); await ui('orders-list-tab').click(); await expect(ui('orders-table')).toContainText(orderValues.number);
  result.checks.push({ name: 'server-and-SQLite-reopen-preserves-records-and-visible-totals', domainFingerprintUnchanged: true });
  assert.deepEqual(result.externalRequests, []); result.status = 'DAILY_LIFECYCLE_BROWSER_PASS';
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
  result.sourceAppSha256 = createHash('sha256').update(await readFile(new URL('../public/app.mjs', import.meta.url))).digest('hex');
  await writeFile(join(out, 'RESULT.json'), JSON.stringify(result, null, 2) + '\n', { mode: 0o600, flag: 'wx' }); console.log(JSON.stringify({ status: result.status, checks: result.checks.length, errors: result.errors.length, result: join(out, 'RESULT.json') })); process.exitCode = result.errors.length ? 1 : 0;
}
