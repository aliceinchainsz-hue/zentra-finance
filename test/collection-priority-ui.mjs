import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';

export const collectionPriorityExpectedHttp = [];

// Financial fixtures use visible controls. Service/SQL access is read-only;
// fixed amounts and source identities provide independent display oracles.
export async function runCollectionPriorityRegressions({ page, origin, service, artifacts, mark, progress }) {
  const collectionPriorityRegressions = [], mainCompany = 'demo-company', emptyCompany = 'demo-company-2';
  let companyId = mainCompany, current, customer, product, primary, dueSale, futureSale, outsideSale, settledSale, reversedSale, creditSale, purchase, inventoryBuy;
  let receipt, paid, tinyReturn, receiptInverse;
  const ui = name => page.locator(`[data-testid="${name}"], #${name}`).first();
  const dialog = page.locator('#detail-dialog');
  const read = (resource, params = {}, company = companyId) => service.read(service.getUser('admin-user'), company, resource, params);
  const counts = () => Object.fromEntries(['documents', 'document_lines', 'payments', 'refunds', 'transfers', 'stock_movements', 'stock_lines',
    'journals', 'journal_lines', 'audit', 'outbox', 'idempotency'].map(table => [table, service.db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get().n]));
  const cents = value => BigInt(value.replace('.', ''));
  const displayCents = value => BigInt(value.trim().replace(/\./g, '').replace(',', '').replace(/[^\d-]/g, ''));
  const displayDate = value => value.slice(8, 10) + '.' + value.slice(5, 7) + '.' + value.slice(0, 4);
  const canonical = value => value === null || typeof value !== 'object' ? JSON.stringify(value) : Array.isArray(value)
    ? '[' + value.map(canonical).join(',') + ']' : '{' + Object.keys(value).sort().map(key => JSON.stringify(key) + ':' + canonical(value[key])).join(',') + '}';
  const defaults = { sort: 'due-first', dueState: 'all', partyId: 'all', minimumRemaining: '0.00', horizonScope: 'plan' };
  async function until(predicate, label, timeout = 10000) {
    const end = Date.now() + timeout;
    while (Date.now() < end) { if (await predicate()) return; await new Promise(resolve => setTimeout(resolve, 30)); }
    throw new Error(`Collection priority UI timed out: ${label}`);
  }
  const frames = () => page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
  async function close() {
    if (await dialog.isVisible()) { await ui('detail-close').click(); await dialog.waitFor({ state: 'hidden' }); }
  }
  async function nav(name) {
    await close(); await ui(`nav-${name}`).click(); await page.locator('#content .loading').waitFor({ state: 'hidden' });
    await until(async () => (await page.locator('#content').innerText()).trim().length > 50, `${name} rendered`);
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
    await until(async () => await ui('company-select').inputValue() === id && await ui('collection-priority-summary').getAttribute('data-company-id') === id, 'priority belongs to selected company');
  }
  async function scope(asOf) {
    await close();
    if (asOf) { await ui('scope-as-of').fill(asOf); await ui('scope-apply').click(); } else await ui('scope-reset').click();
    await page.locator('#content .loading').waitFor({ state: 'hidden' });
    await until(async () => await ui('scope-as-of').inputValue() === (asOf || ''), 'global cutoff applied');
  }
  async function title(number) { await dialog.getByRole('heading', { name: number, exact: true }).waitFor({ state: 'visible' }); }
  async function ordinaryJournal(journalId, sourceId) {
    const journal = read('journal', { id: journalId });
    const rows = await ui('journal-lines').locator('tbody tr').evaluateAll(nodes => nodes.map(node => {
      const cells = [...node.querySelectorAll('td')]; return [cells[0].querySelector('.mono').textContent, cells[2].textContent, cells[3].textContent];
    }));
    assert.ok(rows.length >= 2); assert.equal(rows.reduce((n, row) => n + displayCents(row[1]), 0n), rows.reduce((n, row) => n + displayCents(row[2]), 0n));
    assert.deepEqual(rows.map(row => [row[0].trim(), displayCents(row[1]).toString(), displayCents(row[2]).toString()]),
      journal.lines.map(row => [row.accountCode, cents(row.debit).toString(), cents(row.credit).toString()]));
    assert.equal(journal.sourceId, sourceId); return journal;
  }
  async function invoice(kind, number, amount, dueDate, { partyId = kind === 'sale' ? 'demo-customer' : 'demo-supplier', productId = '', quantity = '1', taxRate = '0', extraLines = [] } = {}) {
    await nav('documents'); await ui('document-form').waitFor({ state: 'visible' });
    await fill(ui('document-form'), { kind, number, partyId, date: '2026-10-01', dueDate });
    await fill(ui('document-form').locator('[data-line]').first(), { productId, description: 'Synthetic visible priority source', quantity, unitPrice: amount, taxRate });
    for (const line of extraLines) {
      await ui('add-document-line').click(); await fill(ui('document-form').locator('[data-line]').last(), { description: 'Synthetic tiny source line', quantity: '1', taxRate: '0', ...line });
    }
    await ui('document-submit').click(); await title(number); const records = read('documents').filter(item => item.number === number); assert.equal(records.length, 1);
    const result = read('document', { id: records[0].id }); await ordinaryJournal(result.journalId, result.id); await close(); return result;
  }
  async function payment(document, amount, number) {
    await nav('payments'); await ui('payment-tab-payments').click(); await ui('payment-form').waitFor({ state: 'visible' });
    await fill(ui('payment-form'), { documentId: document.id, cashAccountId: 'demo-bank', date: '2026-10-02', amount, number });
    await ui('payment-submit').click(); await title(number); const records = read('payments').filter(item => item.number === number); assert.equal(records.length, 1);
    await ordinaryJournal(records[0].journalId, records[0].id); await close(); return records[0];
  }
  async function reverse(kind, source, date, reason) {
    await nav('reports'); await scope(null);
    await nav(kind === 'document' ? 'documents' : 'payments');
    if (kind === 'document') await ui('documents-list-tab').click(); else await ui('payment-tab-payments').click();
    await ui(`source-link-${source.id}`).click(); await title(source.number); await dialog.locator(`[data-action="reverse-confirm"][data-kind="${kind}"]`).click();
    await ui('reverse-form').waitFor({ state: 'visible' }); await fill(ui('reverse-form'), { date, reason }); await ui('reverse-submit').click();
    await until(() => typeof read(kind, { id: source.id }).reversalJournalId === 'string', 'one actual UI reversal');
    const result = read(kind, { id: source.id }), journal = read('journal', { id: result.reversalJournalId });
    assert.equal(result.status, 'reversed'); assert.equal(result.journalId, source.journalId); assert.equal(result.reversalDate, date); assert.equal(result.reversalReason, reason);
    assert.equal(journal.reversalOf, source.journalId); await title(journal.number); await ordinaryJournal(journal.id, source.id); await close(); return result;
  }
  async function stockTab(tab) {
    await nav('stock'); await ui(`stock-tab-${tab}`).click();
    await until(async () => await ui(`stock-tab-${tab}`).getAttribute('aria-selected') === 'true', `stock ${tab} selected`); await page.locator('#content .loading').waitFor({ state: 'hidden' });
  }
  async function movement(number) {
    await title(number); const records = read('stock-movements').filter(item => item.number === number); assert.equal(records.length, 1);
    const result = read('stock-movement', { id: records[0].id }); await close(); return result;
  }
  async function fulfill(kind, document, quantity, number) {
    await stockTab('fulfillment'); await ui('stock-fulfillment-kind').selectOption(kind);
    await until(async () => await ui('stock-fulfillment-form').getAttribute('data-kind') === kind, `${kind} form`);
    await ui('stock-document').selectOption(document.id); const line = document.lines.find(item => item.productId === product.id); assert.ok(line);
    await ui(`stock-quantity-${line.id}`).waitFor({ state: 'visible' }); await fill(ui('stock-fulfillment-form'), { date: '2026-10-02', number });
    await ui(`stock-quantity-${line.id}`).fill(quantity); await ui('stock-fulfillment-submit').click(); return movement(number);
  }
  async function customerReturn(delivery, quantity, number) {
    await stockTab('returns'); await ui('stock-delivery').selectOption(delivery.id); await ui(`stock-return-quantity-${delivery.lines[0].id}`).waitFor({ state: 'visible' });
    await fill(ui('stock-return-form'), { date: '2026-10-03', number, reason: 'Synthetic visible priority commercial source' });
    await ui(`stock-return-quantity-${delivery.lines[0].id}`).fill(quantity); await ui('stock-return-submit').click(); return movement(number);
  }
  async function noRequests(label, work) {
    const before = counts(), requests = [], observe = request => requests.push({ method: request.method(), url: request.url() });
    page.on('request', observe);
    try { const result = await work(); await frames(); assert.deepEqual(requests, [], `${label} uses cached display data without HTTP`); assert.deepEqual(counts(), before, `${label} writes no financial/control rows`); return result; }
    finally { page.off('request', observe); }
  }
  async function forecast(asOf, referenceDate, horizonEnd) {
    await nav('cashflow'); await ui('cashflow-filter').waitFor({ state: 'visible' }); await scope(asOf); await ui('cashflow-filter').waitFor({ state: 'visible' });
    await fill(ui('cashflow-filter'), { referenceDate, horizonEnd }); return applyForecast(asOf, referenceDate, horizonEnd);
  }
  async function applyForecast(asOf, referenceDate, horizonEnd) {
    const responsePromise = page.waitForResponse(response => {
      const url = new URL(response.url()); return response.request().method() === 'GET' && url.pathname === `/api/companies/${companyId}/cash-flow` &&
        url.searchParams.get('asOf') === asOf && url.searchParams.get('referenceDate') === referenceDate && url.searchParams.get('horizonEnd') === horizonEnd;
    }, { timeout: 10000 });
    await ui('cashflow-apply').click(); const response = await responsePromise; assert.equal(response.status(), 200);
    const list = read('settlement-list', { asOf, referenceDate }), flow = read('cash-flow', { asOf, referenceDate, horizonEnd }); assert.equal((await response.json()).snapshotId, flow.snapshotId);
    await until(async () => await ui('collection-priority-summary').getAttribute('data-snapshot') === list.snapshotId &&
      await ui('collection-priority-summary').getAttribute('data-flow-snapshot') === flow.snapshotId && await ui('collection-priority-summary').getAttribute('data-as-of') === asOf &&
      await ui('collection-priority-summary').getAttribute('data-reference-date') === referenceDate && await ui('collection-priority-summary').getAttribute('data-horizon-end') === horizonEnd, 'priority bound to exact verified list and forecast');
    current = { asOf, referenceDate, horizonEnd, list, flow }; return current;
  }
  const row = (document, remaining, dueStatus, overdueDays, withinHorizon = true) => ({ document, remaining, dueStatus, overdueDays, withinHorizon });
  const summary = (eligibleCount, eligibleTotal, planCount, planTotal, outsideCount = 1, outsideTotal = '900.00') => ({
    eligible: [eligibleCount, eligibleTotal], plan: [planCount, planTotal], outside: [outsideCount, outsideTotal],
  });
  async function panel(expectedRows, expectedSummary, visibleTotal) {
    const visible = ui('collection-priority-summary'); await visible.waitFor({ state: 'visible' });
    for (const [key, value] of [['data-company-id', companyId], ['data-as-of', current.asOf], ['data-reference-date', current.referenceDate], ['data-horizon-end', current.horizonEnd],
      ['data-snapshot', current.list.snapshotId], ['data-flow-snapshot', current.flow.snapshotId]]) assert.equal(await visible.getAttribute(key), value);
    for (const [key, [count, total]] of Object.entries({ ...expectedSummary, visible: [expectedRows.length, visibleTotal] })) {
      assert.equal(Number((await ui(`priority-summary-${key}-count`).innerText()).trim()), count); assert.equal(displayCents(await ui(`priority-summary-${key}-total`).innerText()), cents(total));
    }
    assert.deepEqual(await ui('collection-priority-table').locator('tbody tr[data-document-id]').evaluateAll(nodes => nodes.map(node => node.dataset.documentId)), expectedRows.map(item => item.document.id));
    for (const [index, item] of expectedRows.entries()) {
      const visibleRow = ui(`priority-row-${item.document.id}`); assert.equal(await visibleRow.getAttribute('data-position'), String(index + 1));
      assert.equal(await visibleRow.getAttribute('data-due-status'), item.dueStatus); assert.equal(await visibleRow.getAttribute('data-within-horizon'), String(item.withinHorizon));
      assert.equal(displayCents(await ui(`priority-outstanding-${item.document.id}`).innerText()), cents(item.remaining));
      const reason = await ui(`priority-reason-${item.document.id}`).innerText(); assert.ok(reason.includes(displayDate(item.document.dueDate))); assert.ok(reason.includes(displayDate(current.referenceDate)));
      assert.ok(reason.includes(`${item.overdueDays} gün gecikme`)); assert.equal(await ui(`priority-detail-${item.document.id}`).getAttribute('data-snapshot'), current.list.snapshotId);
    }
    return await visible.getAttribute('data-selection');
  }
  async function local(values, expectedRows, expectedSummary, visibleTotal, { reset = false } = {}) {
    await close(); const previous = await ui('collection-priority-summary').getAttribute('data-selection');
    await noRequests(reset ? 'Local priority reset' : 'Local priority filter', async () => {
      if (reset) await ui('priority-reset').click(); else { await fill(ui('collection-priority-filter'), { ...defaults, ...values }); await ui('priority-apply').click(); }
      await until(async () => await ui('collection-priority-summary').getAttribute('data-selection') !== previous, 'new local selection generation');
      await panel(expectedRows, expectedSummary, visibleTotal); assert.equal(await dialog.isVisible(), false);
    });
  }
  async function detail(document, remaining) {
    await close(); await noRequests('Cached priority source detail', async () => {
      await ui(`priority-detail-${document.id}`).click(); await ui('priority-source-detail').waitFor({ state: 'visible' });
      const source = ui('priority-source-detail');
      for (const [key, value] of [['data-document-id', document.id], ['data-company-id', companyId], ['data-as-of', current.asOf], ['data-reference-date', current.referenceDate],
        ['data-horizon-end', current.horizonEnd], ['data-snapshot', current.list.snapshotId], ['data-flow-snapshot', current.flow.snapshotId], ['data-selection', await ui('collection-priority-summary').getAttribute('data-selection')]]) assert.equal(await source.getAttribute(key), value);
      await title(document.number); assert.equal(displayCents(await ui('priority-detail-outstanding').innerText()), cents(remaining));
      assert.equal(await dialog.locator('form,[data-action="settlement-pay"],[data-action="settlement-refund"],[data-action="pay-document"],[data-action="refund-document"],[data-action="reverse-confirm"]').count(), 0, 'priority source is read-only even for admin');
    });
  }
  async function cachedJournal(document, journalId, sourceId) {
    await noRequests('Cached balanced priority journal', async () => {
      await ui(`priority-journal-${journalId}`).click(); await ui('priority-journal-detail').waitFor({ state: 'visible' });
      const modal = ui('priority-journal-detail'), journal = read('journal', { id: journalId, asOf: current.asOf });
      for (const [key, value] of [['data-document-id', document.id], ['data-journal-id', journalId], ['data-source-id', sourceId], ['data-as-of', current.asOf], ['data-snapshot', current.list.snapshotId]]) assert.equal(await modal.getAttribute(key), value);
      const rows = await ui('priority-journal-lines').locator('tbody tr').evaluateAll(nodes => nodes.map(node => {
        const cells = [...node.querySelectorAll('td')]; return [cells[0].querySelector('.mono').textContent, cells[1].textContent, cells[2].textContent, cells[3].textContent];
      }));
      assert.equal(journal.sourceId, sourceId); assert.equal(journal.asOf, current.asOf); assert.ok(rows.length >= 2);
      assert.deepEqual(rows.map(item => [item[0].trim(), item[1].trim(), displayCents(item[2]).toString(), displayCents(item[3]).toString()]),
        journal.lines.map(item => [item.accountCode, item.partyId || item.cashAccountId || '\u2014', cents(item.debit).toString(), cents(item.credit).toString()]));
      const debit = rows.reduce((sum, item) => sum + displayCents(item[2]), 0n), credit = rows.reduce((sum, item) => sum + displayCents(item[3]), 0n);
      assert.ok(debit > 0n); assert.equal(debit, credit); assert.equal(displayCents(await ui('priority-journal-total-debit').innerText()), debit); assert.equal(displayCents(await ui('priority-journal-total-credit').innerText()), credit);
      assert.equal(await dialog.locator('form,[data-action="settlement-pay"],[data-action="settlement-refund"],[data-action="pay-document"],[data-action="refund-document"],[data-action="reverse-confirm"]').count(), 0);
      await ui('priority-back-to-source').click(); await ui('priority-source-detail').waitFor({ state: 'visible' });
    });
  }
  async function omissionRejection() {
    await close(); const before = counts(); let delivered = false, routeError, poisonedSnapshot;
    const pattern = url => url.origin === origin && url.pathname === `/api/companies/${mainCompany}/settlement-list` && url.searchParams.get('asOf') === '2026-10-03' && url.searchParams.get('referenceDate') === '2026-10-03';
    const omission = async route => {
      try {
        const actual = await route.fetch(); assert.equal(actual.status(), 200); const value = await actual.json();
        const known = value.sourceSnapshot.payments.find(item => item.id === receipt.id); assert.equal(known.amount, '400.00'); assert.equal(known.status, 'posted');
        assert.ok(value.sourceSnapshot.ledger.rows.some(item => item.sourceType === 'payment' && item.sourceId === receipt.id));
        const primaryRow = value.rows.find(item => item.documentId === primary.id); assert.equal(primaryRow.paidAmount, '400.00'); assert.equal(primaryRow.outstanding, '800.00'); assert.equal(value.totals.receivables, '2350.00');
        value.sourceSnapshot.payments = value.sourceSnapshot.payments.filter(item => item.id !== receipt.id); primaryRow.sourceRefs = primaryRow.sourceRefs.filter(item => item.sourceId !== receipt.id);
        primaryRow.paidAmount = '0.00'; primaryRow.outstanding = '1200.00'; value.totals.receivables = '2750.00';
        const { snapshotId, generatedAt, ...stable } = value; value.snapshotId = createHash('sha256').update(canonical(stable)).digest('hex'); poisonedSnapshot = value.snapshotId; assert.notEqual(poisonedSnapshot, snapshotId);
        const headers = { ...actual.headers() }; delete headers['content-length']; await route.fulfill({ status: 200, headers, body: JSON.stringify(value) }); delivered = true;
      } catch (error) { routeError = error; }
    };
    await page.route(pattern, omission);
    try {
      await scope('2026-10-03'); await until(() => delivered || routeError, 'coherent known payment omission delivered'); if (routeError) throw routeError;
      await ui('retry-load').waitFor({ state: 'visible' }); assert.equal(await page.locator('#content .screen-error').isVisible(), true);
      assert.ok((await page.locator('#content .screen-error p').innerText()).includes('Nakit akışı verisi doğrulanamadı')); assert.equal(await ui('collection-priority-host').count(), 0);
      assert.equal(await ui('collection-priority-summary').count(), 0, 'a malformed verified source load cannot become an empty success panel'); assert.deepEqual(counts(), before);
    } finally { await page.unroute(pattern, omission); }
    await ui('retry-load').click(); await ui('collection-priority-summary').waitFor({ state: 'visible' });
    const genuine = read('settlement-list', { asOf: '2026-10-03', referenceDate: '2026-10-03' });
    await until(async () => await ui('collection-priority-summary').getAttribute('data-snapshot') === genuine.snapshotId, 'genuine source reload recovers');
    assert.notEqual(genuine.snapshotId, poisonedSnapshot); assert.equal(genuine.rows.find(item => item.documentId === primary.id).outstanding, '800.00'); assert.deepEqual(counts(), before);
    await forecast('2026-10-03', '2026-10-03', '2026-10-04'); return { omittedPaymentId: receipt.id, poisonedSnapshot, recoveredSnapshot: genuine.snapshotId };
  }
  async function closedFence() { await frames(); assert.equal(await dialog.isVisible(), false, 'a closed cached source cannot reopen under a changed display scope'); }
  const step = (label, details) => { collectionPriorityRegressions.push({ label, ...details }); mark(label); };

  progress('priority-ui-real-open-sales-and-local-zero-request-filters'); await login('admin@demo.local');
  await nav('parties'); await fill(ui('party-form'), { code: 'PRIORITY-CUSTOMER', name: 'Synthetic priority second customer', kind: 'customer' }); await ui('party-submit').click();
  await until(async () => (await ui('parties-table').innerText()).includes('PRIORITY-CUSTOMER'), 'second customer created'); customer = read('parties').find(item => item.code === 'PRIORITY-CUSTOMER'); assert.ok(customer);
  await stockTab('products'); await fill(ui('product-form'), { code: 'PRIORITY-TINY', name: 'Synthetic priority tiny source product', unit: 'adet' }); await ui('product-submit').click();
  await until(async () => (await ui('products-table').innerText()).includes('PRIORITY-TINY'), 'tiny product created'); product = read('products').find(item => item.code === 'PRIORITY-TINY'); assert.ok(product);
  inventoryBuy = await invoice('purchase', 'PRIORITY-UI-INVENTORY', '0.01', '2026-10-03', { productId: product.id, quantity: '2' });
  await fulfill('receipt', inventoryBuy, '2', 'PRIORITY-UI-STOCK-RECEIPT');
  primary = await invoice('sale', 'PRIORITY-UI-OVERDUE', '1199.99', '2026-10-02', { extraLines: [{ productId: product.id, unitPrice: '0.01' }] });
  const primaryDelivery = await fulfill('delivery', primary, '1', 'PRIORITY-UI-PRIMARY-DELIVERY'); receipt = await payment(primary, '400.00', 'PRIORITY-UI-RECEIPT');
  dueSale = await invoice('sale', 'PRIORITY-UI-DUE', '600', '2026-10-03', { partyId: customer.id }); await payment(dueSale, '250.00', 'PRIORITY-UI-DUE-RECEIPT');
  futureSale = await invoice('sale', 'PRIORITY-UI-FUTURE', '300', '2026-10-04'); outsideSale = await invoice('sale', 'PRIORITY-UI-OUTSIDE', '900', '2026-10-10', { partyId: customer.id });
  settledSale = await invoice('sale', 'PRIORITY-UI-SETTLED', '120', '2026-10-03'); await payment(settledSale, '120.00', 'PRIORITY-UI-SETTLED-RECEIPT');
  reversedSale = await invoice('sale', 'PRIORITY-UI-REVERSED', '180', '2026-10-01'); await reverse('document', reversedSale, '2026-10-03', 'Synthetic priority source cancellation');
  purchase = await invoice('purchase', 'PRIORITY-UI-PURCHASE', '600', '2026-10-04'); paid = await payment(purchase, '250.00', 'PRIORITY-UI-PURCHASE-PAYMENT');
  creditSale = await invoice('sale', 'PRIORITY-UI-CREDIT', '1', '2026-10-03', { productId: product.id, taxRate: '20' });
  const creditDelivery = await fulfill('delivery', creditSale, '1', 'PRIORITY-UI-CREDIT-DELIVERY'); await payment(creditSale, '1.20', 'PRIORITY-UI-CREDIT-RECEIPT');
  tinyReturn = await customerReturn(primaryDelivery, '0.001', 'PRIORITY-UI-ZERO-RETURN'); assert.equal(tinyReturn.journalId, null); assert.equal(tinyReturn.creditTotal, '0.00'); assert.equal(tinyReturn.cost, '0.00');
  await customerReturn(creditDelivery, '0.5', 'PRIORITY-UI-CREDIT-RETURN'); assert.equal(read('document', { id: creditSale.id }).outstanding, '-0.60');
  assert.equal(primary.total, '1200.00'); assert.equal(read('document', { id: primary.id }).outstanding, '800.00'); assert.equal(service.verifyAll().ok, true);
  await forecast('2026-10-03', '2026-10-03', '2026-10-04');
  const initial = summary(4, '2350.00', 3, '1450.00'), a = row(primary, '800.00', 'overdue', 1), b = row(dueSale, '350.00', 'due', 0), c = row(futureSale, '300.00', 'future', 0), d = row(outsideSale, '900.00', 'future', 0, false);
  await panel([a, b, c], initial, '1450.00');
  for (const excluded of [purchase, inventoryBuy, settledSale, reversedSale, creditSale]) assert.equal(await ui(`priority-row-${excluded.id}`).count(), 0, 'only positive open posted sales enter priority');
  await local({ horizonScope: 'all', sort: 'amount-first' }, [d, a, b, c], initial, '2350.00');
  await local({ horizonScope: 'all', minimumRemaining: '000800.0' }, [a, d], initial, '1700.00');
  assert.equal(await ui('priority-min-outstanding').inputValue(), '000800.0'); assert.ok((await ui('priority-criteria').innerText()).includes('800,00'));
  await local({ horizonScope: 'all', minimumRemaining: '800.01' }, [d], initial, '900.00');
  await local({ horizonScope: 'all', partyId: customer.id }, [b, d], initial, '1250.00');
  await local({ horizonScope: 'all', dueState: 'future' }, [c, d], initial, '1200.00');
  await local({ dueState: 'due' }, [b], initial, '350.00'); await local({ dueState: 'overdue' }, [a], initial, '800.00');
  await local({ horizonScope: 'outside' }, [d], initial, '900.00');
  await local({ horizonScope: 'all', minimumRemaining: '9'.repeat(256) }, [], initial, '0.00'); assert.equal(await ui('priority-error').count(), 0);
  assert.equal((await ui('collection-priority-filter').locator('.form-error').innerText()).trim(), '', 'valid maximum-length BigInt threshold is a successful empty local result');
  await local({}, [a, b, c], initial, '1450.00', { reset: true });
  step('Real open sales retain exact denominators while due, party, inclusive-cent minimum, horizon and stable sort filters remain local with zero HTTP or writes', {
    primaryId: primary.id, dueSaleId: dueSale.id, futureSaleId: futureSale.id, outsideSaleId: outsideSale.id, eligible: '2350.00', plan: '1450.00', outside: '900.00', excludedSources: [purchase.id, inventoryBuy.id, settledSale.id, reversedSale.id, creditSale.id], localExtraRequests: 0,
  });

  progress('priority-ui-cached-readonly-original-inverse-null-journal-and-source-rejection');
  receiptInverse = await reverse('payment', receipt, '2026-10-04', 'Synthetic priority future receipt inverse');
  await forecast('2026-10-04', '2026-10-04', '2026-10-04');
  const now = summary(4, '2750.00', 3, '1850.00'); await panel([row(primary, '1200.00', 'overdue', 2), row(dueSale, '350.00', 'overdue', 1), row(futureSale, '300.00', 'due', 0)], now, '1850.00');
  await detail(primary, '1200.00');
  const original = ui(`priority-source-payment-${receipt.id}`), inverse = ui(`priority-source-inverse-payment-${receipt.id}`), zero = ui(`priority-source-stock-movement-${tinyReturn.id}`);
  assert.equal(await original.getAttribute('data-journal-id'), receipt.journalId); assert.equal(await original.getAttribute('data-inverse'), 'false');
  assert.equal(await inverse.getAttribute('data-journal-id'), receiptInverse.reversalJournalId); assert.equal(await inverse.getAttribute('data-inverse'), 'true');
  assert.equal(displayCents(await original.locator('td').nth(2).innerText()), 40000n); assert.equal(displayCents(await inverse.locator('td').nth(2).innerText()), 40000n);
  assert.equal(await zero.getAttribute('data-journal-id'), ''); assert.equal(displayCents(await zero.locator('td').nth(2).innerText()), 0n);
  assert.equal(await zero.locator('.priority-null-journal').isVisible(), true); assert.equal(await zero.locator('[data-action="priority-journal"]').count(), 0);
  await cachedJournal(primary, primary.journalId, primary.id); await cachedJournal(primary, receipt.journalId, receipt.id); await cachedJournal(primary, receiptInverse.reversalJournalId, receipt.id); await close();
  const omission = await omissionRejection(); await panel([a, b, c], initial, '1450.00');
  step('Admin cached source and balanced journal drill-downs preserve originals, inverses and zero-effect null-journal returns; coherent omitted known payments fail the original load and recover', {
    originalJournalId: receipt.journalId, inverseJournalId: receiptInverse.reversalJournalId, zeroReturnId: tinyReturn.id, zeroReturnJournalId: null, cutoff4Outstanding: '1200.00', cutoff3Outstanding: '800.00', cachedExtraRequests: 0, coherentOmission: omission,
  });

  progress('priority-ui-company-viewer-history-local-generation-and-scope-fences');
  await detail(primary, '800.00'); await close(); await company(emptyCompany); await closedFence();
  assert.equal(read('documents').length, 0); assert.equal(Number((await ui('priority-summary-eligible-count').innerText()).trim()), 0); assert.equal(displayCents(await ui('priority-summary-visible-total').innerText()), 0n);
  assert.equal(await ui(`priority-detail-${primary.id}`).isVisible(), false); await company(mainCompany); await logout(); await login('viewer@demo.local');
  await forecast('2026-10-02', '2026-10-03', '2026-10-04');
  const history = summary(5, '2530.00', 4, '1630.00'), f = row(reversedSale, '180.00', 'overdue', 2);
  await panel([f, a, b, c], history, '1630.00'); await detail(primary, '800.00');
  assert.equal(await ui(`priority-source-payment-${receipt.id}`).isVisible(), true); assert.equal(await ui(`priority-source-inverse-payment-${receipt.id}`).count(), 0);
  assert.equal(await ui(`priority-source-stock-movement-${tinyReturn.id}`).count(), 0, 'future zero-effect return remains outside the historical source cut');
  await cachedJournal(primary, receipt.journalId, receipt.id); await close();
  await local({ horizonScope: 'all', minimumRemaining: '800.00' }, [a, d], history, '1700.00'); await closedFence();
  await local({}, [f, a, b, c], history, '1630.00', { reset: true }); await detail(primary, '800.00'); await close();
  await noRequests('Reference draft invalidates cached priority source', async () => { await ui('cashflow-reference-date').fill('2026-10-04'); await closedFence(); assert.equal(await ui('collection-priority-summary').isVisible(), false); });
  await ui('cashflow-horizon-end').fill('2026-10-06'); await applyForecast('2026-10-02', '2026-10-04', '2026-10-06');
  await panel([row(reversedSale, '180.00', 'overdue', 3), row(primary, '800.00', 'overdue', 2), row(dueSale, '350.00', 'overdue', 1), row(futureSale, '300.00', 'due', 0)], history, '1630.00');
  await detail(primary, '800.00'); await close();
  await noRequests('Horizon draft invalidates cached priority source', async () => { await ui('cashflow-horizon-end').fill('2026-10-10'); await closedFence(); assert.equal(await ui('collection-priority-summary').isVisible(), false); });
  await applyForecast('2026-10-02', '2026-10-04', '2026-10-10');
  await panel([row(reversedSale, '180.00', 'overdue', 3), row(primary, '800.00', 'overdue', 2), row(dueSale, '350.00', 'overdue', 1), row(futureSale, '300.00', 'due', 0), row(outsideSale, '900.00', 'future', 0)], summary(5, '2530.00', 5, '2530.00', 0, '0.00'), '2530.00');
  await detail(primary, '800.00'); await close(); await logout(); await closedFence(); assert.equal(await dialog.innerText(), ''); assert.equal(await ui('collection-priority-host').count(), 0);
  await login('admin@demo.local'); assert.equal(service.verifyAll().ok, true);
  step('Viewer historical sources hide future return and inverse records; local selection, close, company, reference, inclusive horizon and logout boundaries invalidate cached private views', {
    historicalEligible: '2530.00', historicalPlan: '1630.00', historicalPrimary: '800.00', futureInverseDate: '2026-10-04', zeroReturnDate: '2026-10-03', inclusiveHorizonPlan: '2530.00', cachedBoundaryExtraRequests: 0, companyIsolation: true, logoutContentCleared: true,
  });
  return { collectionPriorityRegressions, captureScreenshots: async capture => {
    const filenames = []; await forecast('2026-10-04', '2026-10-04', '2026-10-04');
    await panel([row(primary, '1200.00', 'overdue', 2), row(dueSale, '350.00', 'overdue', 1), row(futureSale, '300.00', 'due', 0)], now, '1850.00');
    await ui('collection-priority-summary').scrollIntoViewIfNeeded(); filenames.push(await capture('collection-priority-open-sales-summary.png'));
    await detail(primary, '1200.00'); filenames.push(await capture('collection-priority-cached-source-chain.png')); await close(); return filenames;
  } };
}
