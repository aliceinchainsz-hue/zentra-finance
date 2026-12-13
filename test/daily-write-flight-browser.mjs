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
const out = browserArtifactDir(process.env.DAILY_WRITE_BROWSER_ARTIFACTS, 'daily-write-flight-browser');
if (!runtime || !executable) throw Error('Configure existing authorized Playwright and Chromium paths.');
process.umask(0o077); await mkdir(out, { recursive: false, mode: 0o700 });
const result = { scope: 'Synthetic Linux daily form ownership, real local records', checks: [], oldBugs: [], errors: [], externalRequests: [], posts: [] };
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
  const page = await context.newPage();
  // This regression intentionally leaves earlier drafts between fixture cases.
  // Record and explicitly accept the new discard choice; command assertions stay unchanged.
  result.discardChoices=[];page.on('dialog',async dialog=>{result.discardChoices.push(dialog.message());await dialog.accept();});
  page.setDefaultTimeout(7000); page.on('pageerror', error => result.errors.push(error.message));
  const ui = id => page.getByTestId(id), detail = page.locator('#detail-dialog');
  const read = (resource, params = {}) => app.service.read(app.service.getUser(fixture.userId), company.id, resource, params);
  const fill = async (form, values) => { for (const [name, value] of Object.entries(values)) { const field = form.locator('[name="' + name + '"]').first(); if (await field.evaluate(node => node.tagName === 'SELECT')) await field.selectOption(value); else await field.fill(value); } };
  const close = async () => { if (await detail.isVisible()) await ui('detail-close').click(); };
  const nav = async name => { await close(); await ui('nav-' + name).click(); await page.locator('#content .loading').waitFor({ state: 'hidden' }); };
  await page.goto(origin); await ui('login-username').fill(fixture.input.username); await ui('login-password').fill(fixture.input.password); await ui('login-submit').click(); await ui('nav-overview').waitFor();
  await writeFile(join(out, 'OWNERS.json'), JSON.stringify({ driverPid: process.pid, fixtureDirectory: directory, serverPort: app.server.address().port, observedOwned: observer.snapshot() }, null, 2) + '\n', { mode: 0o600, flag: 'wx' });
  const prefix = origin + '/api/companies/' + company.id;
  async function hold(path, { drop = false } = {}) {
    let release, entered; const held = new Promise(done => { release = done; releases.push(done); }), fetched = new Promise(done => { entered = done; });
    const record = { path, status: null, receipt: null };
    const handler = async route => {
      if (route.request().method() !== 'POST') return route.continue();
      try {
        result.posts.push({ path: new URL(path).pathname, key: route.request().headers()['idempotency-key'], body: route.request().postDataJSON() });
        const response = await route.fetch(); record.status = response.status(); assert.equal(response.status(), 201);
        record.receipt = await response.json(); entered(); await held;
        if (drop) await route.abort('failed'); else await route.fulfill({ response });
      } catch (error) { result.errors.push('Held POST: ' + error.message); entered(); await route.abort().catch(() => {}); }
    };
    await page.route(path, handler); return { fetched, release, record, dispose: () => page.unroute(path, handler) };
  }
  const cases = [
    { type: 'party', page: 'parties', resource: 'parties', form: 'party-form', submit: 'party-submit', field: 'name',
      input: { code: 'C-FLIGHT', name: 'Sentetik özgün cari', kind: 'customer' }, table: 'parties-table', original: 'C-FLIGHT' },
    { type: 'cash-account', page: 'cash', resource: 'cash-accounts', form: 'cash-account-form', submit: 'cash-account-submit', field: 'name',
      input: { name: 'Sentetik özgün hesap', kind: 'bank' }, table: 'cash-accounts-table', original: 'Sentetik özgün hesap' },
    { type: 'product', page: 'stock', resource: 'products', form: 'product-form', submit: 'product-submit', field: 'name',
      input: { code: 'P-FLIGHT', name: 'Sentetik özgün ürün', unit: 'adet' }, table: 'products-table', original: 'P-FLIGHT' },
    { type: 'transfer', page: 'cash', resource: 'transfers', form: 'transfer-form', submit: 'transfer-submit', field: 'reference',
      input: { fromCashAccountId: cashA.id, toCashAccountId: cashB.id, date: '2026-10-10', amount: '10', reference: 'SYNTHETIC-TRANSFER-FLIGHT' } },
    { type: 'order', page: 'orders', resource: 'orders', form: 'order-form', submit: 'order-submit', field: 'number',
      input: { kind: 'purchase', number: 'SYNTHETIC-ORDER-FLIGHT', partyId: supplier.id, date: '2026-10-10', expectedDate: '2026-10-31' } },
  ];
  for (const item of cases) {
    await nav(item.page); if (item.type === 'order') await ui('orders-entry-tab').click();
    const form = ui(item.form); await form.waitFor(); await fill(form, item.input);
    if (item.type === 'order') await fill(form.locator('[data-order-line]').first(), { productId: product.id, description: 'Sentetik sipariş satırı', quantity: '2', unitPrice: '5', taxRate: '0' });
    const beforeCount = read(item.resource).length, pending = await hold(prefix + '/' + item.resource);
    await ui(item.submit).click(); await pending.fetched; assert.equal(read(item.resource).length, beforeCount + 1);
    const locked = await form.locator('input,select,textarea,button').evaluateAll(nodes => nodes.every(node => node.disabled));
    const newer = 'Sentetik yeni kaydedilmemiş ' + item.type;
    if (!locked) { await form.locator('[name="' + item.field + '"]').first().fill(newer); if (item.type === 'order') await ui('add-order-line').click(); }
    const priorPosts = result.posts.length; await form.evaluate(node => node.requestSubmit()); assert.equal(result.posts.length, priorPosts);
    pending.release();
    if (item.table) await expect(ui(item.table)).toContainText(item.original);
    else if (item.type === 'order') await expect(detail.getByRole('heading', { name: item.input.number, exact: true })).toBeVisible();
    else { const journal = read('journal', { id: pending.record.receipt.journalId }); await expect(detail.getByRole('heading', { name: journal.number, exact: true })).toBeVisible(); }
    if (!locked) {
      const fields = form.locator('[name="' + item.field + '"]'); const erased = !await form.isVisible() || await fields.first().inputValue() !== newer;
      assert.equal(erased, true); result.oldBugs.push({ type: item.type, realCommitStatus: pending.record.status, newerDraftErased: true, originalSourceCountDelta: 1 });
    } else result.checks.push({ name: item.type + '-real-commit-freezes-fields-and-row-actions', originalSourceCountDelta: 1, doubleSubmitSuppressed: true });
    await pending.dispose(); await close();
  }
  async function reconciliationPreview(asOf = '2026-10-10') {
    await nav('reconciliations'); await ui('reconciliation-kind').selectOption('cash');
    await page.locator('#content .loading').waitFor({ state: 'hidden' });
    await ui('reconciliation-target').selectOption(cashA.id); await ui('reconciliation-as-of').fill(asOf);
    await ui('reconciliation-preview-submit').click(); await expect(ui('reconciliation-create-form')).toHaveAttribute('data-as-of', asOf);
  }
  for (const failed of [false, true]) {
    await reconciliationPreview(failed ? '2026-10-11' : '2026-10-10'); const form = ui('reconciliation-create-form'), balance = read('cash-accounts').find(account => account.id === cashA.id).balance;
    await fill(form, { declaredBalance: balance, reason: 'Sentetik bekleyen karşılaştırma ' + failed });
    const before = read('reconciliations').length, pending = await hold(prefix + '/reconciliations', { drop: failed });
    await ui('reconciliation-create-submit').click(); await pending.fetched; assert.equal(read('reconciliations').length, before + 1);
    const newerDate = failed ? '2026-10-12' : '2026-10-11';
    await ui('reconciliation-as-of').fill(newerDate); const newerMessage = await form.getByTestId('form-error').textContent();
    assert.equal(await ui('reconciliation-create-submit').isDisabled(), true);
    const fingerprint = financialFingerprint(app.service); pending.release(); await page.evaluate(() => new Promise(done => setTimeout(done, 150)));
    // A fetch/renderer task after the actual intercepted outcome observes UI effects.
    await page.waitForFunction(() => !document.querySelector('[data-form="reconciliation-create"]')?.hasAttribute('aria-busy'));
    const preserved = await ui('reconciliation-as-of').inputValue() === newerDate && !await detail.evaluate(node => node.open)
      && await form.getByTestId('form-error').textContent() === newerMessage && await ui('reconciliation-create-submit').isDisabled();
    assert.equal(financialFingerprint(app.service), fingerprint);
    if (!preserved) result.oldBugs.push({ type: 'reconciliation-create', delayedOutcome: failed ? 'lost-real-commit-reply' : 'real-201', newerExternalSelectionOrGuidanceOverwritten: true, financialFingerprintUnchangedAfterReply: true });
    else result.checks.push({ name: 'reconciliation-newer-selection-preserved-after-' + (failed ? 'lost-reply' : 'success'), requiresExplicitFreshComparison: true, financialFingerprintUnchanged: true });
    await pending.dispose(); await close();
  }
  if (result.oldBugs.length) throw Error('DAILY_WRITE_BUGS_REPRODUCED:' + result.oldBugs.length);
  // Exercise an actual lost transfer receipt and identical key/body replay.
  await nav('cash'); const transfer = ui('transfer-form'); await fill(transfer, { fromCashAccountId: cashA.id, toCashAccountId: cashB.id, date: '2026-10-10', amount: '20', reference: 'SYNTHETIC-TRANSFER-RETRY' });
  const originalValues = await transfer.evaluate(node => Object.fromEntries(new FormData(node))), before = read('transfers').length;
  const lost = await hold(prefix + '/transfers', { drop: true }); await ui('transfer-submit').click(); await lost.fetched; const committed = financialFingerprint(app.service); lost.release();
  await expect(transfer.getByTestId('form-error')).toContainText('AMBIGUOUS_RESPONSE'); assert.deepEqual(await transfer.evaluate(node => Object.fromEntries(new FormData(node))), originalValues);
  const firstPost = result.posts.at(-1); await lost.dispose(); const retry = await hold(prefix + '/transfers'); await ui('transfer-submit').click(); await retry.fetched; assert.deepEqual(result.posts.at(-1), firstPost); retry.release();
  await expect(detail).toBeVisible(); assert.equal(read('transfers').length, before + 1); assert.equal(financialFingerprint(app.service), committed); await retry.dispose();
  assert.equal(read('cash-accounts').find(account => account.id === cashA.id).balance, '70.00'); assert.equal(read('cash-accounts').find(account => account.id === cashB.id).balance, '30.00');
  result.checks.push({ name: 'lost-transfer-reply-identical-key-body-single-record', exactBalances: ['70.00', '30.00'], financialFingerprintUnchangedByRetry: true });
  await nav('parties'); const party = ui('party-form'); await fill(party, { code: 'C-NAV', name: 'Sentetik eski bekleyen cari', kind: 'customer' });
  const pendingNav = await hold(prefix + '/parties'); await ui('party-submit').click(); await pendingNav.fetched;
  await nav('cash'); await page.locator('#account-name').fill('Sentetik yeni korunacak taslak'); const navFingerprint = financialFingerprint(app.service);
  pendingNav.release(); await page.evaluate(() => new Promise(done => setTimeout(done, 150)));
  assert.equal(await page.locator('#account-name').inputValue(), 'Sentetik yeni korunacak taslak'); assert.equal(financialFingerprint(app.service), navFingerprint);
  result.checks.push({ name: 'late-party-reply-keeps-new-page-cash-draft', financialFingerprintUnchangedAfterNavigation: true }); await pendingNav.dispose();
  assert.deepEqual(result.externalRequests, []); result.status = 'DAILY_WRITE_BROWSER_PASS';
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
