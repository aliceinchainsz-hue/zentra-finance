import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';

export const cashflowExpectedHttp = [{
  method: 'POST', path: /^\/api\/companies\/demo-company\/payments$/,
  status: 409, code: 'PAYMENT_SOURCE_CHANGED',
  label: 'Visible source-bound payment rejects a snapshot superseded by another actual UI payment',
}];

// Financial setup and mutations use visible controls. Service and SQL reads
// provide independent source identity, literal amount and atomicity oracles.
export async function runCashflowRegressions({ page, origin, service, artifacts, mark, progress }) {
  const cashflowRegressions = [], mainCompany = 'demo-company', creditCompany = 'demo-company-2';
  let companyId = mainCompany;
  const ui = name => page.locator(`[data-testid="${name}"], #${name}`).first();
  const dialog = page.locator('#detail-dialog');
  const actor = () => service.getUser('admin-user');
  const read = (resource, params = {}, company = companyId) => service.read(actor(), company, resource, params);
  const counts = () => Object.fromEntries(['documents', 'document_lines', 'payments', 'refunds', 'transfers', 'stock_movements',
    'stock_lines', 'journals', 'journal_lines', 'audit', 'outbox', 'idempotency'].map(table =>
    [table, service.db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get().n]));
  const money = value => String(value).replace('.', ',').replace(/\B(?=(\d{3})+(?!\d))/g, '.');
  const displayCents = value => BigInt(value.trim().replace(/\./g, '').replace(',', '').replace(/[^\d-]/g, ''));
  const canonical = value => value === null || typeof value !== 'object' ? JSON.stringify(value) : Array.isArray(value)
    ? '[' + value.map(canonical).join(',') + ']' : '{' + Object.keys(value).sort().map(key => JSON.stringify(key) + ':' + canonical(value[key])).join(',') + '}';
  const requests = [];
  const observe = request => {
    if (request.method() === 'POST' && new URL(request.url()).pathname.startsWith('/api/companies/'))
      requests.push({ path: new URL(request.url()).pathname, key: request.headers()['idempotency-key'], body: request.postDataJSON(), raw: request.postData() });
  };
  page.on('request', observe);
  async function until(predicate, label, timeout = 10000) {
    const end = Date.now() + timeout;
    while (Date.now() < end) { if (await predicate()) return; await new Promise(resolve => setTimeout(resolve, 30)); }
    throw new Error(`Cashflow UI timed out: ${label}`);
  }
  async function close() {
    if (await dialog.isVisible()) { await ui('detail-close').click(); await dialog.waitFor({ state: 'hidden' }); }
  }
  async function nav(name) {
    await close(); await ui(`nav-${name}`).click(); await page.locator('#content .loading').waitFor({ state: 'hidden' });
    await until(async () => (await page.locator('#content').innerText()).trim().length > 50, `${name} content`);
  }
  async function fill(form, values) {
    for (const [name, value] of Object.entries(values)) {
      const field = form.locator(`[name="${name}"]`).first();
      if (await field.evaluate(element => element.tagName === 'SELECT')) await field.selectOption(value); else await field.fill(value);
    }
  }
  async function login(username) {
    await ui('login-form').waitFor({ state: 'visible' });
    await until(async () => await ui('login-submit').isEnabled() && await ui('login-username').isEnabled() && await ui('login-password').isEnabled(), 'editable login');
    await ui('login-username').fill(username); await ui('login-password').fill('Demo-2026!'); await ui('login-submit').click();
    await ui('overview').waitFor({ state: 'visible' }); companyId = await ui('company-select').inputValue(); assert.equal(companyId, mainCompany);
  }
  async function logout() {
    await close(); await page.locator('[data-action="logout"]').filter({ visible: true }).first().click();
    await ui('login-form').waitFor({ state: 'visible' }); await until(() => ui('login-submit').isEnabled(), 'logout settled');
  }
  async function company(id) {
    await close(); await ui('company-select').selectOption(id); companyId = id;
    await page.locator('#content .loading').waitFor({ state: 'hidden' });
    await until(async () => await ui('company-select').inputValue() === id && (await page.locator('#content').innerText()).trim().length > 50, 'new company rendered');
  }
  async function scope(asOf) {
    await close();
    if (asOf) { await ui('scope-as-of').fill(asOf); await ui('scope-apply').click(); } else await ui('scope-reset').click();
    await page.locator('#content .loading').waitFor({ state: 'hidden' });
    await until(async () => await ui('scope-as-of').inputValue() === (asOf || ''), 'exact global financial cutoff');
  }
  async function title(number, selectedPage = page) {
    await selectedPage.locator('#detail-dialog').getByRole('heading', { name: number, exact: true }).waitFor({ state: 'visible' });
  }
  async function journalOracle(source) {
    const journal = read('journal', { id: source.journalId });
    const rows = await ui('journal-lines').locator('tbody tr').evaluateAll(nodes => nodes.map(node => {
      const cells = [...node.querySelectorAll('td')]; return [cells[0].querySelector('.mono').textContent, cells[2].textContent, cells[3].textContent];
    }));
    assert.ok(rows.length >= 2); assert.equal(rows.reduce((n, row) => n + displayCents(row[1]), 0n), rows.reduce((n, row) => n + displayCents(row[2]), 0n));
    assert.deepEqual(rows.map(row => [row[0].trim(), displayCents(row[1]).toString(), displayCents(row[2]).toString()]),
      journal.lines.map(row => [row.accountCode, BigInt(row.debit.replace('.', '')).toString(), BigInt(row.credit.replace('.', '')).toString()]));
    assert.equal(journal.sourceId, source.id);
  }
  async function invoice(kind, number, price, dueDate, { partyId = kind === 'sale' ? 'demo-customer' : 'demo-supplier', productId = '', taxRate = '20', selectedPage = page } = {}) {
    const locator = name => selectedPage.locator(`[data-testid="${name}"], #${name}`).first(), modal = selectedPage.locator('#detail-dialog');
    if (await modal.isVisible()) await locator('detail-close').click();
    await locator('nav-documents').click(); await locator('document-form').waitFor({ state: 'visible' });
    await fill(locator('document-form'), { kind, number, partyId, date: '2026-10-01', dueDate });
    await fill(locator('document-form').locator('[data-line]').first(), { productId, description: 'Synthetic visible cashflow source', quantity: '1', unitPrice: price, taxRate });
    await locator('document-submit').click(); await title(number, selectedPage);
    const sources = read('documents').filter(item => item.number === number); assert.equal(sources.length, 1);
    const actual = read('document', { id: sources[0].id }); await locator('detail-close').click(); await modal.waitFor({ state: 'hidden' }); return actual;
  }
  async function payment(document, amount, number, { cashAccountId = 'demo-bank', date = '2026-10-02', selectedPage = page } = {}) {
    const locator = name => selectedPage.locator(`[data-testid="${name}"], #${name}`).first(), modal = selectedPage.locator('#detail-dialog');
    if (await modal.isVisible()) await locator('detail-close').click();
    await locator('nav-payments').click(); await locator('payment-tab-payments').click(); await locator('payment-form').waitFor({ state: 'visible' });
    await fill(locator('payment-form'), { documentId: document.id, cashAccountId, date, amount, number }); await locator('payment-submit').click(); await title(number, selectedPage);
    const sources = read('payments').filter(item => item.number === number); assert.equal(sources.length, 1);
    if (selectedPage === page) await journalOracle(sources[0]);
    await locator('detail-close').click(); await modal.waitFor({ state: 'hidden' }); return sources[0];
  }
  async function tracking() {
    await nav('payments'); await ui('payment-tab-tracking').click();
    await until(async () => await ui('payment-tab-tracking').getAttribute('aria-selected') === 'true', 'tracking tab selected');
    await page.locator('#content .loading').waitFor({ state: 'hidden' }); await ui('settlement-filter').waitFor({ state: 'visible' });
  }
  async function rejectKnownPaymentOmission(paymentSource) {
    const before = counts(); let poisonedSnapshot, delivered = false, routeError;
    const pattern = url => url.origin === origin && url.pathname === `/api/companies/${mainCompany}/settlement-list` &&
      url.searchParams.get('asOf') === '2026-10-03' && url.searchParams.get('referenceDate') === '2026-10-03';
    const omission = async route => {
      try {
        const actual = await route.fetch(); assert.equal(actual.status(), 200); const value = await actual.json();
        assert.equal(value.sourceSnapshot.payments.find(item => item.id === paymentSource.id).amount, '400.00');
        assert.ok(value.sourceSnapshot.ledger.rows.some(item => item.sourceId === paymentSource.id && item.sourceType === 'payment'));
        value.sourceSnapshot.payments = value.sourceSnapshot.payments.filter(item => item.id !== paymentSource.id);
        const row = value.rows.find(item => item.documentId === sale.id); assert.equal(row.paidAmount, '400.00');
        row.paidAmount = '0.00'; row.outstanding = '1200.00'; row.sourceRefs = row.sourceRefs.filter(item => item.sourceId !== paymentSource.id);
        value.totals.receivables = '1200.00';
        const { snapshotId, generatedAt, ...stable } = value;
        value.snapshotId = createHash('sha256').update(canonical(stable)).digest('hex'); poisonedSnapshot = value.snapshotId; assert.notEqual(poisonedSnapshot, snapshotId);
        const headers = { ...actual.headers() }; delete headers['content-length'];
        await route.fulfill({ status: 200, headers, body: JSON.stringify(value) }); delivered = true;
      } catch (error) { routeError = error; }
    };
    await page.route(pattern, omission);
    try {
      await ui('payment-tab-tracking').click(); await until(() => delivered || routeError, 'coherent omitted payment report delivered'); if (routeError) throw routeError;
      await ui('retry-load').waitFor({ state: 'visible' }); assert.equal(await page.locator('#content .screen-error').isVisible(), true);
      assert.equal(await ui('settlement-filter').count(), 0); assert.equal(await ui('settlement-payment-form').count(), 0);
      assert.deepEqual(counts(), before, 'rejected forged read cannot create a financial or control source');
    } finally { await page.unroute(pattern, omission); }
    await ui('retry-load').click(); await ui('settlement-filter').waitFor({ state: 'visible' });
    const actual = read('settlement-list', { asOf: '2026-10-03', referenceDate: '2026-10-03' });
    await until(async () => await ui('settlement-filter').getAttribute('data-snapshot') === actual.snapshotId, 'genuine report recovers after coherent omission rejection');
    assert.notEqual(actual.snapshotId, poisonedSnapshot); assert.equal(actual.rows.find(row => row.documentId === sale.id).outstanding, '800.00');
    assert.deepEqual(counts(), before); return { omittedPaymentId: paymentSource.id, poisonedSnapshot, recoveredSnapshot: actual.snapshotId };
  }
  async function forecast(asOf, referenceDate, horizonEnd, expected) {
    const before = counts();
    await nav('cashflow'); await ui('cashflow-filter').waitFor({ state: 'visible' }); await scope(asOf);
    await fill(ui('cashflow-filter'), { referenceDate, horizonEnd });
    const responsePromise = page.waitForResponse(response => {
      const url = new URL(response.url());
      return response.request().method() === 'GET' && url.pathname === `/api/companies/${companyId}/cash-flow` &&
        url.searchParams.get('asOf') === asOf && url.searchParams.get('referenceDate') === referenceDate && url.searchParams.get('horizonEnd') === horizonEnd;
    }, { timeout: 10000 });
    await ui('cashflow-apply').click(); const response = await responsePromise; assert.equal(response.status(), 200);
    const received = await response.json(), report = read('cash-flow', { asOf, referenceDate, horizonEnd });
    assert.equal(received.snapshotId, report.snapshotId);
    await until(async () => await ui('cashflow-as-of').inputValue() === asOf && await ui('cashflow-reference-date').inputValue() === referenceDate &&
      await ui('cashflow-horizon-end').inputValue() === horizonEnd && await ui('cashflow-summary').getAttribute('data-snapshot') === report.snapshotId &&
      (await ui('cashflow-closing').innerText()).includes(money(expected.closingBalance)), 'exact rendered forecast snapshot and visible literal closing');
    for (const [name, value] of Object.entries(expected)) assert.equal(report[name], value, `literal forecast ${name}`);
    for (const [field, name] of [['opening', 'openingBalance'], ['inflow', 'forecastInflow'], ['outflow', 'forecastOutflow'], ['closing', 'closingBalance'],
      ['overdue-inflow', 'overdueInflow'], ['overdue-outflow', 'overdueOutflow'], ['outside-inflow', 'outsideHorizonInflow'], ['outside-outflow', 'outsideHorizonOutflow']])
      if (Object.hasOwn(expected, name)) assert.ok((await ui(`cashflow-${field}`).innerText()).includes(money(expected[name])), `visible ${name}`);
    assert.deepEqual(counts(), before, 'forecast reads have no source effects'); return report;
  }
  async function bucket(date, values) {
    const row = ui(`cashflow-bucket-${date}`); await row.waitFor({ state: 'visible' });
    const cells = await row.locator('td').allTextContents();
    assert.deepEqual(cells.slice(1, 5).map(displayCents), values.map(value => BigInt(value.replace('.', ''))), 'visible bucket inflow/outflow/net/cumulative use literal exact cents');
  }
  async function bound(document, amount, number) {
    await tracking(); await ui(`settlement-pay-${document.id}`).click(); await ui('settlement-payment-form').waitFor({ state: 'visible' });
    const form = ui('settlement-payment-form'); assert.equal(await form.getAttribute('data-document-id'), document.id);
    assert.equal(await ui('settlement-payment-cash-account').inputValue(), ''); assert.equal(await ui('settlement-payment-number').inputValue(), '');
    const preview = read('settlement-preview', { documentId: document.id }); assert.equal(await form.getAttribute('data-snapshot'), preview.snapshotId);
    await fill(form, { cashAccountId: 'demo-bank', date: '2026-10-03', amount, number }); return { form, preview };
  }
  async function boundReceipt(number) {
    await title(number); const records = read('payments').filter(item => item.number === number); assert.equal(records.length, 1);
    await journalOracle(records[0]); await close(); return records[0];
  }
  async function auxiliaryPayment(document) {
    const context = await page.context().browser().newContext({ viewport: { width: 1440, height: 1000 } }), auxiliary = await context.newPage();
    const diagnostics = { console: [], pageErrors: [], http: [], csp: [] };
    auxiliary.on('console', message => { if (['warning', 'error'].includes(message.type())) diagnostics.console.push({ type: message.type(), text: message.text() }); });
    auxiliary.on('pageerror', error => diagnostics.pageErrors.push(String(error)));
    auxiliary.on('response', response => { if (response.status() >= 400) diagnostics.http.push({ status: response.status(), path: new URL(response.url()).pathname }); });
    await auxiliary.addInitScript(() => { globalThis.__cashflowCsp = []; document.addEventListener('securitypolicyviolation', event => globalThis.__cashflowCsp.push({ directive: event.effectiveDirective, blocked: event.blockedURI })); });
    try {
      await auxiliary.goto(origin, { waitUntil: 'domcontentloaded' }); const locator = name => auxiliary.locator(`[data-testid="${name}"], #${name}`).first();
      await locator('login-form').waitFor({ state: 'visible' }); await locator('login-username').fill('accountant@demo.local'); await locator('login-password').fill('Demo-2026!');
      await locator('login-submit').click(); await locator('overview').waitFor({ state: 'visible' });
      const posted = await payment(document, '10.00', 'FLOW-UI-CONCURRENT', { date: '2026-10-03', selectedPage: auxiliary });
      assert.equal(service.db.prepare('SELECT created_by FROM payments WHERE id=?').get(posted.id).created_by, 'accountant-user');
      diagnostics.csp = await auxiliary.evaluate(() => globalThis.__cashflowCsp);
      assert.deepEqual(diagnostics.pageErrors, []); assert.deepEqual(diagnostics.csp, []); assert.deepEqual(diagnostics.http, [{ status: 401, path: '/api/session' }]);
      assert.deepEqual(diagnostics.console.filter(item => !(/401/.test(item.text) && /resource/i.test(item.text))), [], 'auxiliary UI has no unrelated warning');
      return { posted, diagnostics };
    } finally { await context.close(); }
  }
  async function stockTab(tab) {
    await nav('stock'); await ui(`stock-tab-${tab}`).click();
    await until(async () => await ui(`stock-tab-${tab}`).getAttribute('aria-selected') === 'true', `stock ${tab} selected`); await page.locator('#content .loading').waitFor({ state: 'hidden' });
  }
  async function movement(number) {
    await title(number); const records = read('stock-movements').filter(item => item.number === number); assert.equal(records.length, 1);
    const actual = read('stock-movement', { id: records[0].id }); await close(); return actual;
  }
  async function fulfill(kind, document, number) {
    await stockTab('fulfillment'); await ui('stock-fulfillment-kind').selectOption(kind);
    await until(async () => await ui('stock-fulfillment-form').getAttribute('data-kind') === kind, `${kind} form`);
    await ui('stock-document').selectOption(document.id); await ui(`stock-quantity-${document.lines[0].id}`).waitFor({ state: 'visible' });
    await fill(ui('stock-fulfillment-form'), { date: '2026-10-02', number }); await ui(`stock-quantity-${document.lines[0].id}`).fill('1');
    await ui('stock-fulfillment-submit').click(); return movement(number);
  }
  async function lateSource(document, boundary, { paymentMode = false, clearContent = false } = {}) {
    await tracking(); let release, held = false, handled = false, routeError, fulfillError, trackedRequest, outcome = null;
    if (!paymentMode) { await ui(`settlement-detail-${document.id}`).click(); await ui('settlement-detail').waitFor({ state: 'visible' }); }
    const boundaryName = paymentMode ? 'company' : 'logout', phase = `cashflow-${boundaryName}-${document.id}`;
    const expected = page.__cashflowExpectedCancellations ||= new Map();
    const finished = request => { if (request === trackedRequest) outcome = { lateOutcome: 'completed' }; };
    const failed = request => { if (request === trackedRequest) outcome = { lateOutcome: 'aborted', errorText: request.failure()?.errorText || '' }; };
    page.on('requestfinished', finished); page.on('requestfailed', failed);
    const gate = new Promise(resolve => { release = resolve; });
    const pattern = url => url.origin === origin && (paymentMode
      ? url.pathname === `/api/companies/${mainCompany}/settlement-preview` && url.searchParams.size === 1 && url.searchParams.get('documentId') === document.id
      : url.pathname === `/api/companies/${mainCompany}/journals/${receipt.journalId}` && url.searchParams.size === 1 && /^\d{4}-\d{2}-\d{2}$/.test(url.searchParams.get('asOf') || ''));
    const delayed = async route => {
      trackedRequest = route.request();
      try {
        const actual = await route.fetch(); assert.equal(actual.status(), 200); held = true; await gate;
        try { await route.fulfill({ response: actual }); } catch (error) { fulfillError = error; }
      } catch (error) { routeError = error; }
      finally { handled = true; }
    };
    await page.route(pattern, delayed);
    try {
      await ui(paymentMode ? `settlement-pay-${document.id}` : `settlement-journal-${receipt.journalId}`).click();
      await until(() => held || routeError, 'authorized settlement source held'); if (routeError) throw routeError;
      assert.equal(outcome, null, 'original browser request is still held before the boundary');
      const expectation = { label: `Held authorized cashflow ${paymentMode ? 'preview' : 'journal'} at ${boundaryName} boundary`,
        boundary: boundaryName, url: trackedRequest.url(), phase, committedFetchStatus: 200 };
      expected.set(trackedRequest, expectation);
      await page.evaluate(value => { globalThis.__cashflowBoundaryPhase = value; }, phase);
      await boundary(); release(); await until(() => handled && outcome || routeError, 'exact old settlement request completed or cancelled'); if (routeError) throw routeError;
      if (outcome.lateOutcome === 'aborted') {
        assert.match(outcome.errorText, /^(?:net::ERR_ABORTED|NS_BINDING_ABORTED|cancelled|Load cancelled|Load request cancelled|The resource load was cancelled)$/i, 'only a known explicit browser cancellation is accepted');
        const actualAbort = await page.evaluate(({ phase, url }) => (globalThis.__cashflowAbortCalls || []).some(call =>
          call.phase === phase && call.url === url && call.wasAborted === false && call.isAborted === true),
          { phase, url: trackedRequest.url() });
        assert.equal(actualAbort, true, 'the exact URL was cancelled by an actual AbortController call in this boundary phase');
      } else if (fulfillError) throw fulfillError;
      await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
      assert.equal(await dialog.isVisible(), false, 'old source cannot reopen after the boundary');
      if (clearContent) assert.equal(await dialog.innerText(), '', 'logged-out source content stays cleared');
      Object.assign(expectation, { consumed: true, lateOutcome: outcome.lateOutcome });
      return { phase, boundary: boundaryName, url: trackedRequest.url(), authorizedFetchStatus: 200, ...outcome };
    } finally {
      release(); await page.unroute(pattern, delayed); page.off('requestfinished', finished); page.off('requestfailed', failed);
      await page.evaluate(() => { globalThis.__cashflowBoundaryPhase = null; });
    }
  }
  const step = (label, details) => { cashflowRegressions.push({ label, ...details }); mark(label); };
  let sale, buy, receipt, paid, refreshed, retried;
  try {
    progress('cashflow-ui-literal-due-and-history'); await login('admin@demo.local');
    sale = await invoice('sale', 'FLOW-UI-SALE', '1000', '2026-10-03'); buy = await invoice('purchase', 'FLOW-UI-BUY', '500', '2026-10-04');
    receipt = await payment(sale, '400.00', 'FLOW-UI-RECEIPT'); paid = await payment(buy, '250.00', 'FLOW-UI-PAYMENT');
    await tracking(); await scope('2026-10-03');
    const omission = await rejectKnownPaymentOmission(receipt);
    const initial = read('settlement-list', { asOf: '2026-10-03', referenceDate: '2026-10-03' });
    assert.deepEqual(initial.totals, { receivables: '800.00', payables: '350.00', customerCredits: '0.00', supplierCredits: '0.00' });
    for (const [document, amount, dueStatus] of [[sale, '800.00', 'due'], [buy, '350.00', 'future']]) {
      await ui(`settlement-row-${document.id}`).waitFor({ state: 'visible' }); assert.equal(await ui(`settlement-row-${document.id}`).getAttribute('data-due-status'), dueStatus);
      assert.equal(await ui(`settlement-row-${document.id}`).getAttribute('data-settlement-status'), 'open');
      assert.ok((await ui(`settlement-outstanding-${document.id}`).innerText()).includes(money(amount)));
    }
    assert.equal(await ui(`settlement-pay-${sale.id}`).count(), 0, 'global historical cutoff offers reads only');
    await ui(`settlement-detail-${sale.id}`).click(); await ui('settlement-detail').waitFor({ state: 'visible' });
    assert.equal(await ui('settlement-detail').getAttribute('data-document-id'), sale.id);
    await ui(`settlement-journal-${receipt.journalId}`).click(); await ui('cashflow-source-detail').waitFor({ state: 'visible' }); await journalOracle(receipt); await close();
    const due = await forecast('2026-10-03', '2026-10-03', '2026-10-03', { openingBalance: '20150.00', forecastInflow: '800.00', forecastOutflow: '0.00', closingBalance: '20950.00', overdueInflow: '0.00', overdueOutflow: '0.00', outsideHorizonInflow: '0.00', outsideHorizonOutflow: '350.00' });
    assert.deepEqual(due.buckets, [{ date: '2026-10-03', inflow: '800.00', outflow: '0.00', net: '800.00', cumulativeBalance: '20950.00', documentIds: [sale.id] }]);
    await bucket('2026-10-03', ['800.00', '0.00', '800.00', '20950.00']);
    const overdue = await forecast('2026-10-03', '2026-10-04', '2026-10-04', { openingBalance: '20150.00', forecastInflow: '800.00', forecastOutflow: '350.00', closingBalance: '20600.00', overdueInflow: '800.00', overdueOutflow: '0.00', outsideHorizonInflow: '0.00', outsideHorizonOutflow: '0.00' });
    assert.equal(overdue.buckets.length, 1); assert.deepEqual(overdue.buckets[0].documentIds.slice().sort(), [sale.id, buy.id].sort());
    await bucket('2026-10-04', ['800.00', '350.00', '450.00', '20600.00']);
    const history = await forecast('2026-10-01', '2026-10-01', '2026-10-04', { openingBalance: '20000.00', forecastInflow: '1200.00', forecastOutflow: '600.00', closingBalance: '20600.00' });
    assert.equal(history.scheduledRows.length, 2); await scope(null);
    step('Visible source-linked partial settlement, inclusive due boundary and historical cash planning reject a coherently omitted real payment', { sale: sale.id, purchase: buy.id, receipt: receipt.id, payment: paid.id, receivables: '800.00', payables: '350.00', bank: '20150.00', sameDayClosing: '20950.00', nextDayClosing: '20600.00', historicalOpening: '20000.00', coherentOmission: omission });

    progress('cashflow-ui-source-bound-stale-and-refresh');
    const currentPreview = await bound(sale, '20.00', 'FLOW-UI-CURRENT-DRILL'), beforeCurrentDrill = counts();
    assert.equal(currentPreview.preview.asOf, null); assert.equal(await ui(`settlement-journal-${receipt.journalId}`).getAttribute('data-as-of'), '');
    const currentJournalResponse = page.waitForResponse(response => response.request().method() === 'GET' &&
      new URL(response.url()).pathname === `/api/companies/${mainCompany}/journals/${receipt.journalId}` && new URL(response.url()).search === '', { timeout: 10000 });
    await ui(`settlement-journal-${receipt.journalId}`).click(); const currentJournal = await currentJournalResponse;
    assert.equal(currentJournal.status(), 200); assert.equal((await currentJournal.json()).asOf, null);
    await ui('cashflow-source-detail').waitFor({ state: 'visible' }); await journalOracle(receipt); assert.deepEqual(counts(), beforeCurrentDrill); await close();
    const pending = await bound(sale, '20.00', 'FLOW-UI-STALE-BOUND'), auxiliary = await auxiliaryPayment(sale), beforeStale = counts();
    await ui('settlement-payment-submit').click(); await until(async () => (await pending.form.locator('.form-error').innerText()).includes('PAYMENT_SOURCE_CHANGED'), 'visible stale source-bound payment');
    assert.deepEqual(counts(), beforeStale); assert.equal(read('document', { id: sale.id }).outstanding, '790.00');
    assert.equal(await ui('settlement-payment-refresh').isVisible(), true); await ui('settlement-payment-refresh').click();
    await until(async () => await ui('settlement-payment-form').getAttribute('data-snapshot') !== pending.preview.snapshotId, 'explicitly refreshed payment snapshot');
    assert.equal(await ui('settlement-payment-cash-account').inputValue(), ''); assert.equal(await ui('settlement-payment-number').inputValue(), ''); assert.equal(await ui('settlement-payment-amount').inputValue(), '790.00');
    await fill(ui('settlement-payment-form'), { cashAccountId: 'demo-bank', date: '2026-10-03', amount: '20.00', number: 'FLOW-UI-REFRESHED' });
    await ui('settlement-payment-submit').click(); refreshed = await boundReceipt('FLOW-UI-REFRESHED'); assert.equal(read('document', { id: sale.id }).outstanding, '770.00');
    step('A current preview resolves its actual journal; another real UI payment requires explicit refresh before one corrected source-bound payment', { currentPreviewJournalId: receipt.journalId, currentPreviewAsOf: null, concurrentPaymentId: auxiliary.posted.id, rejectedEffects: 0, refreshedPaymentId: refreshed.id, outstanding: '770.00', auxiliaryDiagnostics: auxiliary.diagnostics });

    progress('cashflow-ui-bound-ambiguous-exact-retry');
    const ambiguous = await bound(sale, '30.00', 'FLOW-UI-AMBIGUOUS'), beforeRetry = counts(), captured = []; let intercepted = false, routeError;
    const pattern = `${origin}/api/companies/${mainCompany}/payments`;
    const malformed = async route => {
      if (route.request().method() !== 'POST' || route.request().postDataJSON().number !== 'FLOW-UI-AMBIGUOUS' || intercepted) return route.continue();
      try {
        intercepted = true; captured.push({ key: (await route.request().allHeaders())['idempotency-key'], raw: route.request().postData() });
        const actual = await route.fetch(); assert.equal(actual.status(), 201); const headers = { ...actual.headers() }; delete headers['content-length'];
        await route.fulfill({ status: 201, headers, body: '{"committed":' });
      } catch (error) { routeError = error; }
    };
    await page.route(pattern, malformed);
    try {
      await ui('settlement-payment-submit').click(); await until(async () => routeError || (await ambiguous.form.locator('.form-error').innerText()).includes('AMBIGUOUS_RESPONSE'), 'visible ambiguous source-bound receipt'); if (routeError) throw routeError;
      assert.equal(await ui('settlement-payment-submit').isEnabled(), true); assert.equal(await ambiguous.form.getAttribute('data-snapshot'), ambiguous.preview.snapshotId);
      const committed = read('payments').filter(item => item.number === 'FLOW-UI-AMBIGUOUS'); assert.equal(committed.length, 1);
      assert.equal(counts().payments, beforeRetry.payments + 1); assert.equal(counts().journals, beforeRetry.journals + 1);
      assert.equal(counts().journal_lines, beforeRetry.journal_lines + 2); assert.equal(counts().audit, beforeRetry.audit + 1); assert.equal(counts().outbox, beforeRetry.outbox + 1); assert.equal(counts().idempotency, beforeRetry.idempotency + 1);
      const afterCommit = counts(); await ui('settlement-payment-submit').click(); retried = await boundReceipt('FLOW-UI-AMBIGUOUS'); assert.equal(retried.id, committed[0].id); assert.deepEqual(counts(), afterCommit);
      const sent = requests.filter(item => item.path === `/api/companies/${mainCompany}/payments` && item.body.number === 'FLOW-UI-AMBIGUOUS');
      assert.equal(sent.length, 2); assert.equal(sent[0].key, captured[0].key); assert.equal(sent[1].key, captured[0].key); assert.equal(sent[0].raw, captured[0].raw); assert.equal(sent[1].raw, captured[0].raw);
      assert.equal(sent[0].body.expectedSnapshot, ambiguous.preview.snapshotId); assert.equal(read('document', { id: sale.id }).outstanding, '740.00');
    } finally { await page.unroute(pattern, malformed); }
    step('A malformed committed bound-payment response preserves the exact source snapshot, body and key for one-effect retry', { paymentId: retried.id, retryKey: captured[0].key, actualRequests: 2, paymentEffects: 1, journalEffects: 1, auditEffects: 1, outstanding: '740.00' });

    progress('cashflow-ui-unscheduled-commercial-credits'); await company(creditCompany); await nav('overview');
    const parties = {};
    for (const kind of ['customer', 'supplier']) {
      await nav('parties'); await fill(ui('party-form'), { code: `FLOW-CREDIT-${kind}`, name: `Synthetic flow credit ${kind}`, kind }); await ui('party-submit').click();
      await until(async () => (await ui('parties-table').innerText()).includes(`FLOW-CREDIT-${kind}`), `${kind} created`); parties[kind] = read('parties').find(item => item.code === `FLOW-CREDIT-${kind}`);
    }
    await nav('cash'); await fill(ui('cash-account-form'), { name: 'Synthetic flow credit bank', kind: 'bank' }); await ui('cash-account-submit').click();
    await until(async () => (await ui('cash-accounts-table').innerText()).includes('Synthetic flow credit bank'), 'credit bank created'); const bank = read('cash-accounts').find(item => item.name === 'Synthetic flow credit bank');
    await stockTab('products'); await fill(ui('product-form'), { code: 'FLOW-CREDIT', name: 'Synthetic flow credit product', unit: 'adet' }); await ui('product-submit').click();
    await until(async () => (await ui('products-table').innerText()).includes('FLOW-CREDIT'), 'credit product created'); const product = read('products').find(item => item.code === 'FLOW-CREDIT');
    const creditBuy = await invoice('purchase', 'FLOW-UI-CREDIT-BUY', '10', '2026-10-03', { partyId: parties.supplier.id, productId: product.id });
    await payment(creditBuy, '12.00', 'FLOW-UI-CREDIT-PAID', { cashAccountId: bank.id }); const stockReceipt = await fulfill('receipt', creditBuy, 'FLOW-UI-CREDIT-RECEIPT');
    const creditSale = await invoice('sale', 'FLOW-UI-CREDIT-SALE', '20', '2026-10-03', { partyId: parties.customer.id, productId: product.id });
    await payment(creditSale, '24.00', 'FLOW-UI-CREDIT-COLLECTED', { cashAccountId: bank.id }); const delivery = await fulfill('delivery', creditSale, 'FLOW-UI-CREDIT-DELIVERY');
    await stockTab('returns'); await ui('stock-delivery').selectOption(delivery.id); await ui(`stock-return-quantity-${delivery.lines[0].id}`).waitFor({ state: 'visible' });
    await fill(ui('stock-return-form'), { date: '2026-10-03', number: 'FLOW-UI-CREDIT-CUSTOMER', reason: 'Synthetic visible customer credit' }); await ui(`stock-return-quantity-${delivery.lines[0].id}`).fill('0.5');
    await ui('stock-return-submit').click(); const customerReturn = await movement('FLOW-UI-CREDIT-CUSTOMER');
    await stockTab('supplier-returns'); await ui('stock-receipt').selectOption(stockReceipt.id); await ui(`stock-supplier-return-quantity-${stockReceipt.lines[0].id}`).waitFor({ state: 'visible' });
    await fill(ui('stock-supplier-return-form'), { date: '2026-10-04', number: 'FLOW-UI-CREDIT-SUPPLIER', reason: 'Synthetic visible supplier credit' }); await ui(`stock-supplier-return-quantity-${stockReceipt.lines[0].id}`).fill('0.5');
    await ui('stock-supplier-return-submit').click(); const supplierReturn = await movement('FLOW-UI-CREDIT-SUPPLIER');
    const credits = await forecast('2026-10-04', '2026-10-04', '2026-10-31', { openingBalance: '12.00', forecastInflow: '0.00', forecastOutflow: '0.00', closingBalance: '12.00' });
    assert.equal(credits.scheduledRows.length, 0); assert.equal(credits.unscheduledCredits.length, 2);
    const creditList = read('settlement-list', { asOf: '2026-10-04', referenceDate: '2026-10-04' });
    assert.deepEqual(creditList.totals, { receivables: '0.00', payables: '0.00', customerCredits: '12.00', supplierCredits: '6.00' });
    assert.ok((await ui('cashflow-needs-refund').innerText()).includes(creditSale.number)); assert.ok((await ui('cashflow-needs-refund').innerText()).includes(creditBuy.number));
    await tracking(); for (const [document, amount] of [[creditSale, '-12.00'], [creditBuy, '-6.00']]) {
      assert.equal(await ui(`settlement-row-${document.id}`).getAttribute('data-settlement-status'), 'credit'); assert.equal(await ui(`settlement-row-${document.id}`).getAttribute('data-due-status'), 'none');
      assert.ok((await ui(`settlement-outstanding-${document.id}`).innerText()).includes(money(amount))); assert.equal(await ui(`settlement-pay-${document.id}`).count(), 0);
    }
    await scope(null); await company(mainCompany);
    step('Actual customer and supplier returns create separate unscheduled credits with no silently dated or netted cash forecast', { companyId: creditCompany, customerReturnId: customerReturn.id, supplierReturnId: supplierReturn.id, customerCredit: '12.00', supplierCredit: '6.00', scheduledRows: 0, bank: '12.00' });

    progress('cashflow-ui-role-history-company-session-boundaries');
    const companyLateOutcome = await lateSource(sale, () => company(creditCompany), { paymentMode: true }); assert.equal(await ui('company-select').inputValue(), creditCompany); await company(mainCompany);
    await logout(); await login('viewer@demo.local'); await tracking(); assert.equal(await ui(`settlement-pay-${sale.id}`).count(), 0);
    await scope('2026-10-01'); assert.ok((await ui(`settlement-outstanding-${sale.id}`).innerText()).includes(money('1200.00'))); assert.equal(await ui('settlement-payment-form').count(), 0);
    await scope(null); const logoutLateOutcome = await lateSource(sale, logout, { clearContent: true }); assert.equal(await ui('login-form').isVisible(), true); await login('admin@demo.local');
    assert.equal(service.verifyAll().ok, true); assert.equal(read('overview').cashBalance, '20210.00'); assert.equal(read('overview').receivables, '740.00'); assert.equal(read('overview').payables, '350.00');
    step('Viewer and dated settlement views permit source reads only; completed or explicitly cancelled old sources cannot reopen company or logged-out dialogs', { companyLateOutcome, logoutLateOutcome, historicalReceivables: '1200.00', currentReceivables: '740.00', currentBank: '20210.00' });
    return { cashflowRegressions, captureScreenshots: async capture => {
      const filenames = []; await forecast('2026-10-03', '2026-10-04', '2026-10-04', { openingBalance: '20210.00', forecastInflow: '740.00', forecastOutflow: '350.00', closingBalance: '20600.00' });
      filenames.push(await capture('cashflow-due-boundary-and-source-plan.png')); await tracking(); await ui(`settlement-detail-${sale.id}`).click(); await ui('settlement-detail').waitFor({ state: 'visible' });
      filenames.push(await capture('cashflow-partial-settlement-source-chain.png')); await close(); await scope(null); return filenames;
    } };
  } finally { page.off('request', observe); }
}
