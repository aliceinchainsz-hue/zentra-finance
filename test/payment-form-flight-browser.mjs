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

// Real localhost UI/API/SQLite. Held replies always follow an actual server
// commit. Only disposable synthetic fixture data and an existing browser.
const runtime = process.env.PLAYWRIGHT_CORE_PATH, executable = process.env.PLAYWRIGHT_EXECUTABLE_PATH;
const out = browserArtifactDir(process.env.PAYMENT_FLIGHT_BROWSER_ARTIFACTS, 'payment-form-flight-browser');
if (!runtime || !executable) throw Error('Configure existing authorized Playwright and Chromium paths.');
process.umask(0o077); await mkdir(out, { recursive: false, mode: 0o700 });
const result = { scope: 'Synthetic Linux Chromium payment form, real local SQLite commits, lost reply and reopen', checks: [], errors: [], externalRequests: [], posts: [], portChecks: [] };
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
  await login(); await ui('nav-payments').click(); await fill(a, '60', 'SYNTHETIC-THS-A');
  const paymentPath = origin + '/api/companies/' + company.id + '/payments';
  await writeFile(join(out, 'OWNERS.json'), JSON.stringify({ driverPid: process.pid, fixtureDirectory: directory, serverPort: app.server.address().port, observedOwned: observer.snapshot() }, null, 2) + '\n', { mode: 0o600, flag: 'wx' });
  let release, entered; const held = new Promise(done => { release = done; releases.push(done); });
  const fetched = new Promise(done => { entered = done; });
  await page.route(paymentPath, async route => {
    if (route.request().method() !== 'POST') return route.continue();
    try {
    result.posts.push({ key: route.request().headers()['idempotency-key'], body: route.request().postDataJSON() });
    const response = await route.fetch(); assert.equal(response.status(), 201); entered(); await held; await route.fulfill({ response });
    } catch (error) { result.errors.push('Held POST route: ' + error.message); entered(); await route.abort().catch(() => {}); }
  });
  await ui('payment-submit').click(); await fetched; assert.equal(read('payments').length, 1);
  const disabled = await form.locator('input,select').evaluateAll(nodes => nodes.every(node => node.disabled));
  if (!disabled) {
    // Before the fix, perform a real enabled UI source change while the old
    // committed payment reply is held, then observe the old reply overwrite it.
    await fill(b, '25', 'SYNTHETIC-NEW-UNSAVED'); const changed = await values();
    assert.equal(changed.documentId, b.id); assert.equal(changed.amount, '25');
    release(); await expect(detail.getByRole('heading', { name: 'SYNTHETIC-THS-A', exact: true })).toBeVisible();
    const replaced = await values(); assert.equal(replaced.documentId, b.id);
    assert.notEqual(replaced.amount, '25'); assert.notEqual(replaced.number, 'SYNTHETIC-NEW-UNSAVED');
    result.oldBug = { realPostStatus: 201, storedPaymentCount: read('payments').length, userChangedSourceAndAmountWhileBusy: true, newerSourcePreserved: true, newerAmountAndReferenceErasedByOldReply: true, oldPaymentDetailOpened: true };
    throw Error('PAYMENT_FORM_MUTABLE_IN_FLIGHT: old reply erased newer unsaved payment amount and reference');
  }
  assert.equal(await form.getAttribute('aria-busy'), 'true');
  await form.evaluate(node => node.requestSubmit()); assert.equal(result.posts.length, 1);
  release(); await expect(detail.getByRole('heading', { name: 'SYNTHETIC-THS-A', exact: true })).toBeVisible();
  assert.equal(read('document', { id: a.id }).outstanding, '60.00'); assert.equal(read('overview').cashBalance, '60.00');
  result.checks.push({ name: 'held-real-commit-locks-source-and-values', paymentCount: 1, doubleSubmitSuppressed: true });
  await page.unroute(paymentPath); await ui('detail-close').click(); await fill(b, '25', 'SYNTHETIC-THS-B');
  const original = await values(); let dropReply = true, committedFingerprint;
  await page.route(paymentPath, async route => {
    if (route.request().method() !== 'POST') return route.continue();
    try {
    result.posts.push({ key: route.request().headers()['idempotency-key'], body: route.request().postDataJSON() });
    const response = await route.fetch(); assert.equal(response.status(), 201);
    if (dropReply) { dropReply = false; committedFingerprint = financialFingerprint(app.service); return route.abort('failed'); }
    await route.fulfill({ response });
    } catch (error) { result.errors.push('Lost-reply POST route: ' + error.message); await route.abort().catch(() => {}); }
  });
  await ui('payment-submit').click(); await expect(form.getByTestId('form-error')).toContainText('AMBIGUOUS_RESPONSE');
  assert.deepEqual(await values(), original); assert.equal(await form.getAttribute('aria-busy'), null);
  assert.equal(await form.locator('input,select').evaluateAll(nodes => nodes.every(node => !node.disabled)), true);
  assert.equal(read('payments').length, 2); assert.equal(financialFingerprint(app.service), committedFingerprint);
  await ui('payment-submit').click(); await expect(detail.getByRole('heading', { name: 'SYNTHETIC-THS-B', exact: true })).toBeVisible();
  assert.deepEqual(result.posts[2], result.posts[1]); assert.equal(read('payments').length, 2);
  assert.equal(financialFingerprint(app.service), committedFingerprint);
  assert.equal(read('document', { id: b.id }).outstanding, '75.00'); assert.equal(read('overview').cashBalance, '85.00');
  result.checks.push({ name: 'lost-real-commit-reply-retries-identical-body-key-once', paymentCount: 2, cashBalance: '85.00', remaining: ['60.00', '75.00'], fingerprintUnchangedByRetry: true });
  await page.unroute(paymentPath); await ui('detail-close').click(); await ui('nav-overview').click();
  await expect(ui('metric-cashBalance')).toContainText('85,00'); await expect(ui('metric-receivables')).toContainText('135,00');
  await page.reload(); await expect(ui('metric-cashBalance')).toContainText('85,00');
  assert.equal(financialFingerprint(app.service), committedFingerprint);
  result.checks.push({ name: 'refresh-shows-persisted-account-and-open-source-totals', readOnlyFinancialRows: true });
  await closeServer(); await openServer(dbPath); await login();
  await expect(ui('metric-cashBalance')).toContainText('85,00'); await expect(ui('metric-receivables')).toContainText('135,00');
  assert.equal(financialFingerprint(app.service), committedFingerprint); assert.equal(read('payments').length, 2);
  result.checks.push({ name: 'server-reopen-preserves-original-financial-rows', financialFingerprintUnchanged: true });
  // Navigation remains available during a financial POST. Its late validated
  // reply must not reopen the old payment or erase a draft on the newer page.
  await ui('nav-payments').click(); await fill(a, '15', 'SYNTHETIC-THS-NAV');
  let releaseNav, enteredNav; const heldNav = new Promise(done => { releaseNav = done; releases.push(done); });
  const fetchedNav = new Promise(done => { enteredNav = done; });
  const navPaymentPath = origin + '/api/companies/' + company.id + '/payments';
  await page.route(navPaymentPath, async route => {
    if (route.request().method() !== 'POST') return route.continue();
    try {
      result.posts.push({ key: route.request().headers()['idempotency-key'], body: route.request().postDataJSON() });
      const response = await route.fetch(); assert.equal(response.status(), 201); enteredNav(); await heldNav; await route.fulfill({ response });
    } catch (error) { result.errors.push('Navigation POST route: ' + error.message); enteredNav(); await route.abort().catch(() => {}); }
  });
  await ui('payment-submit').click(); await fetchedNav; const navigationFingerprint = financialFingerprint(app.service);
  await ui('nav-cash').click(); await page.locator('#account-name').fill('Sentetik yeni kaydedilmemiş kasa');
  const completion = page.waitForResponse(response => response.url() === navPaymentPath && response.request().method() === 'POST');
  releaseNav(); await completion; await page.evaluate(() => new Promise(done => setTimeout(done, 100)));
  assert.equal(await page.locator('#account-name').inputValue(), 'Sentetik yeni kaydedilmemiş kasa'); assert.equal(await detail.evaluate(node => node.open), false);
  assert.equal(financialFingerprint(app.service), navigationFingerprint); assert.equal(read('payments').length, 3);
  assert.equal(read('overview').cashBalance, '100.00'); assert.equal(read('document', { id: a.id }).outstanding, '45.00');
  result.checks.push({ name: 'navigation-keeps-newer-account-draft-after-old-payment-reply', paymentCount: 3, cashBalance: '100.00', readOnlyNavigation: true });
  await page.unroute(navPaymentPath);
  assert.deepEqual(result.externalRequests, []); result.status = 'PAYMENT_FLIGHT_BROWSER_PASS';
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
  await writeFile(join(out, 'RESULT.json'), JSON.stringify(result, null, 2) + '\n', { mode: 0o600, flag: 'wx' });
  console.log(JSON.stringify({ status: result.status, oldBug: Boolean(result.oldBug), checks: result.checks.length, errors: result.errors.length, result: join(out, 'RESULT.json') }));
  process.exitCode = result.errors.length ? 1 : 0;
}
