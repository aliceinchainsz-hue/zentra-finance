import assert from 'node:assert/strict';

export const cashComparisonExpectedHttp = [];

// Every financial mutation below uses visible controls. Native service and SQL
// reads supply source identity and literal, independent financial oracles.
export async function runCashComparisonRegressions({ page, origin, service, artifacts, mark, progress }) {
  const cashComparisonRegressions = [], mainCompany = 'demo-company', emptyCompany = 'demo-company-2';
  const nativeResources = ['documents', 'payments', 'stock-movements', 'refunds', 'parties', 'cash-accounts', 'transfers', 'journals', 'trial-balance'];
  let companyId = mainCompany, sale, purchase, receipt, paid, transfer, receiptInverse, cancelled;
  const ui = name => page.locator(`[data-testid="${name}"], #${name}`).first();
  const dialog = page.locator('#detail-dialog');
  const actor = () => service.getUser('admin-user');
  const read = (resource, params = {}, company = companyId) => service.read(actor(), company, resource, params);
  const counts = () => Object.fromEntries(['documents', 'document_lines', 'payments', 'refunds', 'transfers', 'stock_movements',
    'stock_lines', 'journals', 'journal_lines', 'audit', 'outbox', 'idempotency'].map(table =>
    [table, service.db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get().n]));
  const cents = value => BigInt(value.replace('.', ''));
  const displayCents = value => BigInt(value.trim().replace(/\./g, '').replace(',', '').replace(/[^\d-]/g, ''));
  const totals = ({ opening = '20000.00', toIn = '0.00', toOut = '0.00', toNet = '0.00', horizonIn = '1200.00', horizonOut = '600.00', horizonNet = '600.00',
    actualIn = '400.00', actualOut = '250.00', actualNet = '150.00', toClose = '20000.00', horizonClose = '20600.00', actualClose = '20150.00', difference = '150.00', neutral = 0 } = {}) => ({
    openingBalance: opening, plannedToDateInflow: toIn, plannedToDateOutflow: toOut, plannedToDateNet: toNet,
    plannedHorizonInflow: horizonIn, plannedHorizonOutflow: horizonOut, plannedHorizonNet: horizonNet,
    actualInflow: actualIn, actualOutflow: actualOut, actualNet, matchedInflow: actualIn, matchedOutflow: actualOut, matchedNet: actualNet,
    outsideInflow: '0.00', outsideOutflow: '0.00', outsideNet: '0.00', plannedToDateClosingBalance: toClose,
    plannedHorizonClosingBalance: horizonClose, actualClosingBalance: actualClose, closingDifference: difference, neutralEventCount: neutral,
  });
  const partialTotals = totals();
  const cancelledTotals = totals({ toIn: '1200.00', toNet: '1200.00', actualOut: '650.00', actualNet: '-250.00', toClose: '21200.00', actualClose: '19750.00', difference: '-1450.00', neutral: 1 });
  const inverseOnlyTotals = totals({ opening: '20150.00', toIn: '800.00', toNet: '800.00', horizonIn: '800.00', horizonOut: '350.00', horizonNet: '450.00',
    actualIn: '0.00', actualOut: '400.00', actualNet: '-400.00', toClose: '20950.00', actualClose: '19750.00', difference: '-1200.00' });
  async function until(predicate, label, timeout = 10000) {
    const end = Date.now() + timeout;
    while (Date.now() < end) { if (await predicate()) return; await new Promise(resolve => setTimeout(resolve, 30)); }
    throw new Error(`Cash comparison UI timed out: ${label}`);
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
    await until(async () => await ui('scope-as-of').inputValue() === (asOf || ''), 'exact global cutoff');
  }
  async function title(number) { await dialog.getByRole('heading', { name: number, exact: true }).waitFor({ state: 'visible' }); }
  async function journalOracle(journalId, sourceId, asOf = null) {
    const journal = read('journal', { id: journalId, ...(asOf ? { asOf } : {}) });
    const rows = await ui('journal-lines').locator('tbody tr').evaluateAll(nodes => nodes.map(node => {
      const cells = [...node.querySelectorAll('td')]; return [cells[0].querySelector('.mono').textContent, cells[2].textContent, cells[3].textContent];
    }));
    assert.ok(rows.length >= 2); assert.equal(rows.reduce((n, row) => n + displayCents(row[1]), 0n), rows.reduce((n, row) => n + displayCents(row[2]), 0n));
    assert.deepEqual(rows.map(row => [row[0].trim(), displayCents(row[1]).toString(), displayCents(row[2]).toString()]),
      journal.lines.map(row => [row.accountCode, cents(row.debit).toString(), cents(row.credit).toString()]));
    assert.equal(journal.id, journalId); assert.equal(journal.sourceId, sourceId); return journal;
  }
  async function invoice(kind, number, price, dueDate) {
    await nav('documents'); await ui('document-form').waitFor({ state: 'visible' });
    await fill(ui('document-form'), { kind, number, partyId: kind === 'sale' ? 'demo-customer' : 'demo-supplier', date: '2026-10-01', dueDate });
    await fill(ui('document-form').locator('[data-line]').first(), { productId: '', description: 'Synthetic visible comparison source', quantity: '1', unitPrice: price, taxRate: '20' });
    await ui('document-submit').click(); await title(number);
    const sources = read('documents').filter(item => item.number === number); assert.equal(sources.length, 1);
    const source = read('document', { id: sources[0].id }); await journalOracle(source.journalId, source.id); await close(); return source;
  }
  async function payment(document, amount, number) {
    await nav('payments'); await ui('payment-tab-payments').click(); await ui('payment-form').waitFor({ state: 'visible' });
    await fill(ui('payment-form'), { documentId: document.id, cashAccountId: 'demo-bank', date: '2026-10-02', amount, number });
    await ui('payment-submit').click(); await title(number);
    const sources = read('payments').filter(item => item.number === number); assert.equal(sources.length, 1);
    await journalOracle(sources[0].journalId, sources[0].id); await close(); return sources[0];
  }
  async function neutralTransfer() {
    await nav('cash'); await ui('transfer-form').waitFor({ state: 'visible' });
    await fill(ui('transfer-form'), { fromCashAccountId: 'demo-bank', toCashAccountId: 'demo-cash', date: '2026-10-02', amount: '1.00', reference: 'COMPARE-UI-NEUTRAL' });
    await ui('transfer-submit').click();
    await until(() => read('transfers').some(item => item.reference === 'COMPARE-UI-NEUTRAL'), 'one committed UI transfer');
    const sources = read('transfers').filter(item => item.reference === 'COMPARE-UI-NEUTRAL'); assert.equal(sources.length, 1);
    const journal = read('journal', { id: sources[0].journalId }); await title(journal.number); await journalOracle(journal.id, sources[0].id);
    assert.deepEqual(journal.lines.map(row => [row.cashAccountId, row.accountCode, row.debit, row.credit]).sort(),
      [['demo-bank', '102', '0.00', '1.00'], ['demo-cash', '100', '1.00', '0.00']]); await close(); return sources[0];
  }
  async function reverse(kind, source, reason) {
    await nav(kind === 'document' ? 'documents' : 'payments');
    if (kind === 'document') await ui('documents-list-tab').click(); else await ui('payment-tab-payments').click();
    await ui(`source-link-${source.id}`).click(); await title(source.number);
    await dialog.locator(`[data-action="reverse-confirm"][data-kind="${kind}"]`).click(); await ui('reverse-form').waitFor({ state: 'visible' });
    await fill(ui('reverse-form'), { date: '2026-10-03', reason }); await ui('reverse-submit').click();
    await until(() => typeof read(kind, { id: source.id }).reversalJournalId === 'string', 'one committed source reversal');
    const result = read(kind, { id: source.id }), journal = read('journal', { id: result.reversalJournalId });
    assert.equal(result.status, 'reversed'); assert.equal(result.journalId, source.journalId); assert.equal(result.reversalDate, '2026-10-03');
    assert.equal(result.reversalReason, reason); assert.equal(journal.reversalOf, source.journalId);
    await title(journal.number); await journalOracle(journal.id, source.id); await close(); return result;
  }
  async function comparisonPage() {
    await nav('cashflow'); await ui('cashflow-filter').waitFor({ state: 'visible' }); await ui('cash-comparison-filter').waitFor({ state: 'visible' });
  }
  const path = params => `/api/companies/${companyId}/cash-comparison?` + new URLSearchParams(params);
  const exactQuery = (url, params) => url.searchParams.size === Object.keys(params).length && Object.entries(params).every(([key, value]) => url.searchParams.getAll(key).length === 1 && url.searchParams.get(key) === value);
  async function compare(params, expected) {
    await close(); await ui('cash-comparison-filter').waitFor({ state: 'visible' }); await fill(ui('cash-comparison-filter'), params);
    const before = counts(), calls = [], relevantPrefix = `/api/companies/${companyId}/`;
    const observe = request => {
      const url = new URL(request.url());
      if (request.method() === 'GET' && url.origin === origin && url.pathname.startsWith(relevantPrefix)) calls.push(url.pathname + url.search);
    };
    page.on('request', observe);
    const responsePromise = page.waitForResponse(response => {
      const url = new URL(response.url());
      return response.request().method() === 'GET' && url.origin === origin && url.pathname === relevantPrefix + 'cash-comparison' && exactQuery(url, params);
    }, { timeout: 10000 });
    let received, report;
    try {
      await ui('cash-comparison-apply').click(); const response = await responsePromise; assert.equal(response.status(), 200);
      received = await response.json(); report = read('cash-comparison', params); assert.equal(received.snapshotId, report.snapshotId);
      await until(async () => await ui('cash-comparison-summary').isVisible() && await ui('cash-comparison-summary').getAttribute('data-snapshot') === report.snapshotId &&
        await ui('cash-comparison-summary').getAttribute('data-as-of') === params.asOf && await ui('cash-comparison-summary').getAttribute('data-actual-as-of') === params.actualAsOf &&
        await ui('cash-comparison-summary').getAttribute('data-horizon-end') === params.horizonEnd, 'exact rendered comparison snapshot and all three dates');
      assert.equal(report.ruleVersion, 'CASH-COMPARISON-SOURCE-v1'); assert.equal(report.plan.asOf, params.asOf); assert.equal(report.actual.asOf, params.actualAsOf);
      assert.equal(report.plan.referenceDate, report.windowStart); assert.equal(await ui('cash-comparison-window-start').getAttribute('data-date'), report.windowStart);
      assert.deepEqual(report.totals, expected, 'all comparison totals use fixed literal source arithmetic');
      for (const [key, value] of Object.entries(expected)) {
        const text = await ui(`comparison-total-${key}`).innerText();
        if (key === 'neutralEventCount') assert.equal(Number(text.trim()), value); else assert.equal(displayCents(text), cents(value), `visible ${key}`);
      }
      const expectedCalls = [path(params)];
      for (const cutoff of [params.asOf, params.actualAsOf]) for (const resource of nativeResources)
        expectedCalls.push(relevantPrefix + resource + (resource === 'parties' ? '' : '?asOf=' + cutoff));
      assert.deepEqual(calls.slice().sort(), expectedCalls.sort(), 'one comparison plus exactly nine native requests at each cutoff; no per-source requests');
      assert.equal(calls[0], path(params), 'bounded comparison candidate is fetched before source witnesses');
      assert.deepEqual(counts(), before, 'read-only comparison and native witnesses have no financial or control effects');
    } finally { page.off('request', observe); }
    return report;
  }
  async function eventOracle(report, source, type, direction, amount, category = 'planned-document') {
    const event = report.events.find(item => item.sourceId === source.id && item.sourceType === type); assert.ok(event, `source ${source.id} ${type}`);
    const journalId = type.endsWith('-reversal') ? source.reversalJournalId : source.journalId;
    assert.equal(event.journalId, journalId); assert.equal(event.direction, direction); assert.equal(event.amount, amount); assert.equal(event.category, category);
    const row = ui(`comparison-event-${journalId}`); await row.waitFor({ state: 'visible' });
    for (const [key, value] of [['data-source-id', source.id], ['data-category', category], ['data-date', event.date], ['data-direction', direction]]) assert.equal(await row.getAttribute(key), value);
    assert.equal(displayCents(await ui(`comparison-event-amount-${journalId}`).innerText()), cents(amount));
    assert.equal(displayCents(await ui(`comparison-event-net-${journalId}`).innerText()), cents(event.cashNet)); return event;
  }
  async function documentOracle(report, document, baselineAmount, actualAmount) {
    const row = report.documents.find(item => item.documentId === document.id); assert.ok(row);
    assert.equal(row.baseline.outstanding, baselineAmount); assert.equal(row.actual.outstanding, actualAmount);
    await ui(`comparison-document-row-${document.id}`).waitFor({ state: 'visible' });
    assert.equal(await ui(`comparison-document-row-${document.id}`).getAttribute('data-category'), row.category);
    assert.equal(displayCents(await ui(`comparison-document-baseline-${document.id}`).innerText()), cents(baselineAmount));
    assert.equal(displayCents(await ui(`comparison-document-actual-${document.id}`).innerText()), cents(actualAmount));
    assert.equal((await ui(`comparison-document-baseline-${document.id}`).locator('..').locator('.cell-secondary').innerText()).trim(), row.baseline.settlementStatus);
    assert.equal((await ui(`comparison-document-actual-${document.id}`).locator('..').locator('.cell-secondary').innerText()).trim(), row.actual.settlementStatus); return row;
  }
  async function documentSource(document, cutoff, selection, expectedAmount, expectedStatus) {
    const before = counts(), responsePromise = page.waitForResponse(response => {
      const url = new URL(response.url()); return response.request().method() === 'GET' && url.pathname === `/api/companies/${companyId}/documents/${document.id}` && exactQuery(url, { asOf: cutoff });
    }, { timeout: 10000 });
    await ui(`comparison-document-${document.id}-${selection}`).click(); const response = await responsePromise; assert.equal(response.status(), 200);
    const source = await response.json(); assert.equal(source.id, document.id); assert.equal(source.asOf, cutoff); assert.equal(source.outstanding, expectedAmount); assert.equal(source.status, expectedStatus);
    const modal = ui('cash-comparison-source-detail'); await modal.waitFor({ state: 'visible' });
    assert.equal(await modal.getAttribute('data-as-of'), cutoff); assert.equal(await modal.getAttribute('data-source-id'), document.id);
    assert.equal(await modal.getAttribute('data-journal-id'), document.journalId);
    assert.ok((await modal.innerText()).includes(document.number)); await journalOracle(document.journalId, document.id, cutoff);
    assert.equal(await dialog.locator('[data-action="reverse-confirm"],[data-action="pay-document"],form').count(), 0, 'comparison source drill-down is always read-only');
    assert.deepEqual(counts(), before); return source;
  }
  async function journalSource(event, cutoff) {
    const before = counts(), responsePromise = page.waitForResponse(response => {
      const url = new URL(response.url()); return response.request().method() === 'GET' && url.pathname === `/api/companies/${companyId}/journals/${event.journalId}` && exactQuery(url, { asOf: cutoff });
    }, { timeout: 10000 });
    await ui(`comparison-journal-${event.journalId}`).click(); const response = await responsePromise; assert.equal(response.status(), 200);
    const source = await response.json(); assert.equal(source.id, event.journalId); assert.equal(source.sourceId, event.sourceId); assert.equal(source.asOf, cutoff);
    const modal = ui('cash-comparison-source-detail'); await modal.waitFor({ state: 'visible' });
    assert.equal(await modal.getAttribute('data-as-of'), cutoff); assert.equal(await modal.getAttribute('data-journal-id'), event.journalId); assert.equal(await modal.getAttribute('data-source-id'), event.sourceId);
    assert.ok((await modal.innerText()).includes(source.number)); await journalOracle(event.journalId, event.sourceId, cutoff);
    assert.equal(await dialog.locator('[data-action="reverse-confirm"],[data-action="pay-document"],form').count(), 0); assert.deepEqual(counts(), before); return source;
  }
  async function lateRead({ boundaryName, params, event, boundary, clearContent = false }) {
    await close(); let release, held = false, handled = false, routeError, fulfillError, trackedRequest, outcome = null;
    const phase = `comparison-${boundaryName}-${event?.journalId || params.asOf + '-' + params.actualAsOf}`;
    const expected = page.__cashflowExpectedCancellations ||= new Map(), previousSnapshot = await ui('cash-comparison-summary').getAttribute('data-snapshot');
    const finished = request => { if (request === trackedRequest) outcome = { lateOutcome: 'completed' }; };
    const failed = request => { if (request === trackedRequest) outcome = { lateOutcome: 'aborted', errorText: request.failure()?.errorText || '' }; };
    page.on('requestfinished', finished); page.on('requestfailed', failed);
    const gate = new Promise(resolve => { release = resolve; });
    const pattern = url => url.origin === origin && (event
      ? url.pathname === `/api/companies/${mainCompany}/journals/${event.journalId}` && exactQuery(url, { asOf: params.actualAsOf })
      : url.pathname === `/api/companies/${mainCompany}/cash-comparison` && exactQuery(url, params));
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
      if (event) await ui(`comparison-journal-${event.journalId}`).click(); else { await fill(ui('cash-comparison-filter'), params); await ui('cash-comparison-apply').click(); }
      await until(() => held || routeError, 'authorized comparison read held'); if (routeError) throw routeError;
      assert.equal(outcome, null, 'the original browser request is still held before the boundary');
      const expectation = { label: `Held authorized comparison ${event ? 'journal' : 'report'} at ${boundaryName} boundary`, boundary: boundaryName,
        url: trackedRequest.url(), phase, committedFetchStatus: 200 };
      expected.set(trackedRequest, expectation); await page.evaluate(value => { globalThis.__cashflowBoundaryPhase = value; }, phase);
      await boundary(); release(); await until(() => handled && outcome || routeError, 'exact old comparison request completed or explicitly aborted'); if (routeError) throw routeError;
      if (outcome.lateOutcome === 'aborted') {
        assert.match(outcome.errorText, /^(?:net::ERR_ABORTED|NS_BINDING_ABORTED|cancelled|Load cancelled|Load request cancelled|The resource load was cancelled)$/i);
        assert.equal(await page.evaluate(({ phase, url }) => (globalThis.__cashflowAbortCalls || []).some(call =>
          call.phase === phase && call.url === url && call.wasAborted === false && call.isAborted === true), { phase, url: trackedRequest.url() }), true,
        'the exact held URL was cancelled by an actual AbortController call in this boundary phase');
      } else if (fulfillError) throw fulfillError;
      await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
      assert.equal(await dialog.isVisible(), false, 'old comparison source cannot reopen after the boundary');
      if (clearContent) { assert.equal(await dialog.innerText(), ''); assert.equal(await ui('cash-comparison-host').count(), 0); }
      else {
        assert.equal(await ui(`comparison-document-${sale.id}-baseline`).isVisible(), false, 'the old company document cannot be painted in the new company');
        if (await ui('cash-comparison-summary').isVisible()) assert.notEqual(await ui('cash-comparison-summary').getAttribute('data-snapshot'), previousSnapshot);
      }
      Object.assign(expectation, { consumed: true, lateOutcome: outcome.lateOutcome });
      return { phase, boundary: boundaryName, url: trackedRequest.url(), authorizedFetchStatus: 200, ...outcome };
    } finally {
      release(); await page.unroute(pattern, delayed); page.off('requestfinished', finished); page.off('requestfailed', failed);
      await page.evaluate(() => { globalThis.__cashflowBoundaryPhase = null; });
    }
  }
  const step = (label, details) => { cashComparisonRegressions.push({ label, ...details }); mark(label); };
  const partialParams = { asOf: '2026-10-01', actualAsOf: '2026-10-02', horizonEnd: '2026-10-04' };
  const cancelledParams = { ...partialParams, actualAsOf: '2026-10-03' }, inverseOnlyParams = { ...cancelledParams, asOf: '2026-10-02' };
  progress('comparison-ui-visible-partial-cash-and-dated-plan'); await login('admin@demo.local');
  sale = await invoice('sale', 'COMPARE-UI-SALE', '1000', '2026-10-03'); purchase = await invoice('purchase', 'COMPARE-UI-BUY', '500', '2026-10-04');
  assert.equal(sale.total, '1200.00'); assert.equal(purchase.total, '600.00');
  receipt = await payment(sale, '400.00', 'COMPARE-UI-RECEIPT'); paid = await payment(purchase, '250.00', 'COMPARE-UI-PAYMENT');
  await comparisonPage(); const partial = await compare(partialParams, partialTotals);
  assert.equal(partial.events.length, 2); const receiptEvent = await eventOracle(partial, receipt, 'payment', 'inflow', '400.00');
  await eventOracle(partial, paid, 'payment', 'outflow', '250.00');
  await documentOracle(partial, sale, '1200.00', '800.00'); await documentOracle(partial, purchase, '600.00', '350.00');
  assert.deepEqual(partial.buckets.map(row => row.date), ['2026-10-02', '2026-10-03', '2026-10-04']);
  assert.deepEqual(partial.buckets.map(row => [row.date, row.observed, row.plannedInflow, row.plannedOutflow, row.actualInflow, row.actualOutflow]),
    [['2026-10-02', true, '0.00', '0.00', '400.00', '250.00'], ['2026-10-03', false, '1200.00', '0.00', null, null], ['2026-10-04', false, '0.00', '600.00', null, null]]);
  const visibleBuckets = [['0.00', '0.00', '20000.00'], ['1200.00', '0.00', '21200.00'], ['0.00', '600.00', '20600.00']];
  for (const [index, row] of partial.buckets.entries()) {
    const visible = ui(`comparison-bucket-${row.date}`), cells = visible.locator('td');
    assert.equal(await visible.getAttribute('data-observed'), String(row.observed)); assert.equal(await cells.count(), 8);
    for (const [cell, literal] of [[1, visibleBuckets[index][0]], [2, visibleBuckets[index][1]], [6, visibleBuckets[index][2]]]) assert.equal(displayCents(await cells.nth(cell).innerText()), cents(literal));
    if (row.observed) for (const [cell, literal] of [[3, '400.00'], [4, '250.00'], [5, '150.00'], [7, '20150.00']]) assert.equal(displayCents(await cells.nth(cell).innerText()), cents(literal));
    else {
      for (const key of ['actualInflow', 'actualOutflow', 'actualNet', 'variance', 'actualClosingBalance', 'closingDifference']) assert.equal(row[key], null);
      for (const cell of [3, 4, 5, 7]) {
        assert.equal(await cells.nth(cell).locator('.comparison-unobserved').count(), 1, 'future actual and variance cells carry the unobserved label');
        assert.ok((await cells.nth(cell).innerText()).trim().length > 0); assert.doesNotMatch(await cells.nth(cell).innerText(), /[0-9]/, 'future cash is not presented as zero');
      }
    }
  }
  await documentSource(sale, '2026-10-01', 'baseline', '1200.00', 'posted'); await close();
  await documentSource(sale, '2026-10-02', 'actual', '800.00', 'posted'); await close(); await journalSource(receiptEvent, '2026-10-02'); await close();
  step('Visible partial receipts and payments compare only the observed dates; future planned days and source drill-down retain their own cutoffs', {
    saleId: sale.id, purchaseId: purchase.id, receiptId: receipt.id, paymentId: paid.id, opening: '20000.00', actualInflow: '400.00', actualOutflow: '250.00',
    actualNet: '150.00', plannedToDateNet: '0.00', plannedHorizonNet: '600.00', closingDifference: '150.00', nativeRequestsPerApply: 18, snapshotId: partial.snapshotId,
  });

  progress('comparison-ui-neutral-transfer-inverse-and-noncash-cancel'); transfer = await neutralTransfer();
  receiptInverse = await reverse('payment', receipt, 'Synthetic visible comparison receipt inverse');
  cancelled = await reverse('document', sale, 'Synthetic visible comparison noncash invoice cancellation');
  await comparisonPage(); const reversed = await compare(cancelledParams, cancelledTotals); assert.equal(reversed.events.length, 4);
  await eventOracle(reversed, receipt, 'payment', 'inflow', '400.00'); await eventOracle(reversed, paid, 'payment', 'outflow', '250.00');
  const inverse = await eventOracle(reversed, receiptInverse, 'payment-reversal', 'outflow', '400.00');
  assert.equal(inverse.reversalOf, receipt.journalId); assert.equal(inverse.date, '2026-10-03');
  const neutral = await eventOracle(reversed, transfer, 'transfer', 'neutral', '0.00', 'other-cash'); assert.equal(neutral.documentId, null); assert.equal(neutral.cashNet, '0.00');
  assert.deepEqual(neutral.cashAccountIds, ['demo-bank', 'demo-cash']); assert.equal(neutral.cashRows.length, 2);
  assert.deepEqual(neutral.cashRows.map(row => [row.cashAccountId, row.accountCode, row.debit, row.credit]).sort(),
    [['demo-bank', '102', '0.00', '1.00'], ['demo-cash', '100', '1.00', '0.00']]);
  const cancelledRow = await documentOracle(reversed, sale, '1200.00', '0.00');
  assert.equal(cancelledRow.actual.status, 'reversed'); assert.equal(cancelledRow.plannedAmount, '1200.00'); assert.equal(cancelledRow.plannedDate, '2026-10-03');
  assert.equal(cancelledRow.statusChanged, true); assert.equal(cancelledRow.nonCashChanged, true); assert.equal(cancelledRow.commercialCreditChange, '0.00');
  assert.equal(await ui(`comparison-document-row-${sale.id}`).getAttribute('data-non-cash-changed'), 'true');
  assert.equal(await ui(`comparison-document-row-${sale.id}`).locator('.comparison-flag').isVisible(), true, 'noncash cancellation is visible separately from cash events');
  assert.equal(reversed.events.some(row => row.sourceId === sale.id), false, 'document cancellation has no cash event');
  assert.deepEqual(cancelledRow.eventIds.slice().sort(), [receipt.journalId, receiptInverse.reversalJournalId].sort());
  const inverseOnly = await compare(inverseOnlyParams, inverseOnlyTotals); assert.equal(inverseOnly.events.length, 1);
  await eventOracle(inverseOnly, receiptInverse, 'payment-reversal', 'outflow', '400.00'); assert.equal(inverseOnly.events.some(row => row.journalId === receipt.journalId), false);
  await documentOracle(inverseOnly, sale, '800.00', '0.00'); await documentOracle(inverseOnly, purchase, '350.00', '350.00');
  assert.deepEqual(read('cash-accounts').map(row => [row.id, row.balance]).sort(), [['demo-bank', '19749.00'], ['demo-cash', '1.00']]);
  assert.equal(service.verifyAll().ok, true);
  step('A real two-leg transfer is neutral, dated receipt inverses remain cash events, and noncash cancellation preserves the historical plan', {
    transferId: transfer.id, transferCashLegs: 2, neutralGrossCash: '0.00', originalJournalId: receipt.journalId, inverseJournalId: receiptInverse.reversalJournalId,
    noncashCancellationJournalId: cancelled.reversalJournalId, baselinePlannedSale: '1200.00', actualNet: '-250.00', closing: '19750.00', difference: '-1450.00',
    inverseOnlyOutflow: '400.00', inverseOnlyDifference: '-1200.00', snapshotId: reversed.snapshotId, inverseOnlySnapshotId: inverseOnly.snapshotId,
  });

  progress('comparison-ui-viewer-history-and-late-company-session-boundaries');
  const companyLateOutcome = await lateRead({ boundaryName: 'company', params: inverseOnlyParams, boundary: () => company(emptyCompany) });
  assert.equal(await ui('company-select').inputValue(), emptyCompany); assert.equal(read('documents').length, 0);
  await company(mainCompany); await logout(); await login('viewer@demo.local'); await comparisonPage(); await scope('2026-10-02');
  await ui('cash-comparison-filter').waitFor({ state: 'visible' }); assert.equal(await ui('cash-comparison-actual-as-of').getAttribute('max'), '2026-10-02');
  const historical = await compare(partialParams, totals({ neutral: 1 })); assert.equal(historical.events.length, 3);
  assert.equal(historical.events.some(row => row.journalId === receiptInverse.reversalJournalId || row.journalId === cancelled.reversalJournalId), false);
  await documentSource(sale, '2026-10-01', 'baseline', '1200.00', 'posted'); await close();
  const historicalSource = await documentSource(sale, '2026-10-02', 'actual', '800.00', 'posted'); assert.equal(historicalSource.reversalJournalId, null); await close();
  assert.equal(await ui('document-form').count(), 0); assert.equal(await ui('settlement-payment-form').count(), 0);
  assert.equal(await page.locator('#content [data-action="reverse-confirm"], #content [data-action="pay-document"]').count(), 0);
  const historicalReceipt = historical.events.find(row => row.journalId === receipt.journalId);
  const logoutLateOutcome = await lateRead({ boundaryName: 'logout', params: partialParams, event: historicalReceipt, boundary: logout, clearContent: true });
  assert.equal(await ui('login-form').isVisible(), true); await login('admin@demo.local'); assert.equal(service.verifyAll().ok, true);
  assert.equal(read('overview').cashBalance, '19750.00'); assert.equal(read('overview').receivables, '0.00'); assert.equal(read('overview').payables, '350.00');
  step('Viewer historical comparison and source reads hide later inverses; late authorized responses cannot repaint another company or a logged-out dialog', {
    historicalSaleOutstanding: '800.00', historicalActualNet: '150.00', historicalClosing: '20150.00', currentCash: '19750.00', companyLateOutcome, logoutLateOutcome,
  });
  return { cashComparisonRegressions, captureScreenshots: async capture => {
    const filenames = []; await comparisonPage(); await compare(cancelledParams, cancelledTotals);
    await ui('cash-comparison-summary').scrollIntoViewIfNeeded(); filenames.push(await capture('cash-comparison-observed-summary.png'));
    await documentSource(sale, '2026-10-01', 'baseline', '1200.00', 'posted');
    filenames.push(await capture('cash-comparison-baseline-source-chain.png')); await close(); return filenames;
  } };
}
