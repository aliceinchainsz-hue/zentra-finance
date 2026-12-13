import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, writeFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { assertStockCsv } from './stock-csv-helpers.mjs';
import { parseCsvBytes, csvObjects, sha256Bytes } from './csv-helpers.mjs';
import { journalIsBalanced } from './stock-helpers.mjs';

// Every source creation, reservation, fulfillment, payment, return, refund and
// reversal below is submitted through real visible controls. Service access is
// read-only and verifies persisted outcomes after the actual UI action.
export async function runOrdersRegressions({ page, service, artifacts, mark, progress, ui, nav, fill, until, close }) {
  const originalCompany = await ui('company-select').inputValue(), admin = service.getUser('admin-user'), dialog = page.locator('#detail-dialog');
  const regressions = [], files = [], requests = [], unexpectedDownloads = [];
  const downloadDirectory = await mkdtemp(path.join(os.tmpdir(), 'finance-orders-download-')), runId = randomUUID();
  const outputDirectory = path.join(artifacts, 'orders-downloads', runId); await mkdir(outputDirectory, { recursive: true });
  let companyId, product, bank, customer, supplier, expectedDownload = false;
  const read = (resource, params = {}) => service.read(admin, companyId, resource, params);
  const money = value => value.replace('.', ','), title = number => dialog.getByRole('heading', { name: number, exact: true }).waitFor({ state: 'visible' });
  const recordDownload = download => { if (!expectedDownload) unexpectedDownloads.push(download.suggestedFilename()); }; page.on('download', recordDownload);
  const order = source => read('order', { id: source.id });
  const sourceCounts = () => Object.fromEntries(['orders', 'order_events', 'documents', 'stock_movements', 'payments', 'refunds', 'journals', 'audit', 'outbox', 'idempotency']
    .map(table => [table, service.db.prepare(`SELECT COUNT(*) AS count FROM ${table}`).get().count.toString()]));
  async function visibleError(form, code) { await until(async () => (await form.locator('.form-error').innerText()).includes(code), `visible orders ${code}`); }
  async function stockTab(tab) {
    await close(); await nav('stock'); await ui(`stock-tab-${tab}`).click();
    await until(async () => await ui(`stock-tab-${tab}`).getAttribute('aria-selected') === 'true', `orders stock ${tab} loaded`);
    await page.locator('#content .loading').waitFor({ state: 'hidden' });
  }
  async function ordersPage() {
    await close(); await nav('orders'); await ui('order-availability-table').waitFor({ state: 'visible' });
    await page.locator('#content .loading').waitFor({ state: 'hidden' });
    if (await ui('orders-list-tab').getAttribute('aria-selected') !== 'true') await ui('orders-list-tab').click();
    await page.locator('#content .loading').waitFor({ state: 'hidden' });
  }
  async function createParty(code, kind) {
    await nav('parties'); await fill(ui('party-form'), { code, name: `Orders UI ${kind}`, kind }); await ui('party-submit').click();
    await until(async () => (await ui('parties-table').innerText()).includes(code), `orders party ${code}`);
    const actual = read('parties').find(value => value.code === code); assert.ok(actual); return actual;
  }
  async function createProduct(code, name) {
    await stockTab('products'); await fill(ui('product-form'), { code, name, unit: 'adet' }); await ui('product-submit').click();
    await until(async () => (await ui('products-table').innerText()).includes(code), `orders product ${code}`);
    const actual = read('products').find(value => value.code === code); assert.ok(actual); return actual;
  }
  async function createOrder(kind, number, quantity, price, tax = '20', item = product, date = '2026-10-01') {
    await close(); await nav('orders'); await ui('orders-entry-tab').click(); await ui('order-form').waitFor({ state: 'visible' });
    await fill(ui('order-form'), { kind, number, partyId: kind === 'sale' ? customer.id : supplier.id, date, expectedDate: '2026-10-31' });
    await fill(ui('order-form').locator('[data-order-line]').first(), { productId: item.id, description: `Synthetic ${number}`, quantity, unitPrice: price, taxRate: tax });
    await ui('order-submit').click(); await title(number); const matches = read('orders').filter(value => value.number === number); assert.equal(matches.length, 1);
    const actual = order(matches[0]); assert.equal(await ui('order-planned-total').innerText(), money(actual.plannedTotal) + ' TRY');
    assert.equal(await ui('order-fulfilled-total').innerText(), '0,00 TRY'); await close(); return actual;
  }
  async function openOrder(source) { await ordersPage(); await ui(`order-detail-${source.id}`).click(); await title(source.number); }
  async function openEvent(sourceOrder, event) {
    await openOrder(sourceOrder); await ui('order-events-table').locator(`[data-testid="order-event-detail-${event.id}"]`).first().click();
    await ui('order-event-detail').waitFor({ state: 'visible' }); await until(async () => await ui('order-event-detail').getAttribute('data-id') === event.id, 'exact order event dialog');
  }
  async function actionForm(source, kind, quantity, date, number) {
    await openOrder(source); await ui(`order-${kind}`).click(); const form = ui('order-action-form'); await form.waitFor({ state: 'visible' });
    assert.equal(await form.getAttribute('data-kind'), kind); assert.equal(await form.getAttribute('data-id'), source.id);
    await fill(form, { date, ...(kind === 'fulfill' ? { documentNumber: number + '-INV', stockNumber: number + '-STOCK', dueDate: '2026-10-31' } : { reason: 'Synthetic UI ' + kind }) });
    if (kind !== 'cancel') await ui(`order-quantity-${source.lines[0].id}`).fill(quantity);
    return form;
  }
  async function action(source, kind, quantity, date, number) {
    const beforeIds = new Set(order(source).events.map(event => event.id)); await actionForm(source, kind, quantity, date, number); await ui('order-action-submit').click();
    if (kind === 'fulfill') await ui('order-event-detail').waitFor({ state: 'visible' }); else await ui('order-detail').waitFor({ state: 'visible' });
    const added = order(source).events.filter(event => !beforeIds.has(event.id)); assert.equal(added.length, 1); assert.equal(added[0].kind, kind);
    const actual = read('order-event', { id: added[0].id });
    if (kind === 'fulfill') assert.equal(await ui('order-event-detail').getAttribute('data-id'), actual.id);
    else assert.equal(await ui('order-detail').getAttribute('data-id'), source.id);
    await close(); return actual;
  }
  async function assertAvailability(item, physical, reserved, available) {
    await ordersPage(); assert.equal(await ui(`availability-physical-${item.id}`).innerText(), money(physical));
    assert.equal(await ui(`availability-reserved-${item.id}`).innerText(), money(reserved)); assert.equal(await ui(`availability-available-${item.id}`).innerText(), money(available));
    const asOf = await ui('scope-as-of').inputValue() || null, report = read('order-availability', asOf ? { asOf } : {});
    assert.equal(report.asOf, asOf); const row = report.rows.find(value => value.productId === item.id);
    assert.deepEqual([row.quantity, row.reservedQuantity, row.availableQuantity], [physical, reserved, available]);
  }
  async function visibleJournal(journalId) {
    const journal = read('journal', { id: journalId }); journalIsBalanced(journal);
    await dialog.locator(`[data-testid="journal-link-${journalId}"]`).first().click(); await title(journal.number);
    const rendered = await dialog.locator('[data-testid="journal-lines"] tbody tr').evaluateAll(elements => elements.map(row => {
      const cells = row.querySelectorAll('td'); return [cells[0].querySelector('.mono').textContent.trim(), cells[2].textContent.trim(), cells[3].textContent.trim()];
    }));
    assert.deepEqual(rendered.map(([code, debit, credit]) => [code, debit.replaceAll('.', '').replace(',', '.'), credit.replaceAll('.', '').replace(',', '.')]),
      journal.lines.map(line => [line.accountCode, line.debit, line.credit])); await close(); return journal;
  }
  async function sourceChain(sourceOrder, event, net, tax, total, cost) {
    const detail = read('order-event', { id: event.id }), invoice = read('document', { id: detail.documentId }), stock = read('stock-movement', { id: detail.stockMovementId });
    assert.deepEqual([invoice.net, invoice.tax, invoice.total, stock.cost], [net, tax, total, cost]);
    assert.equal(detail.lines[0].documentLineId, invoice.lines[0].id); assert.equal(detail.lines[0].stockLineId, stock.lines[0].id);
    await openEvent(sourceOrder, event); await dialog.locator(`[data-testid="source-link-${invoice.id}"]`).first().click(); await title(invoice.number);
    assert.equal(await ui('document-detail-total').innerText(), money(total) + ' TRY'); await close();
    await openEvent(sourceOrder, event); await dialog.locator(`[data-action="stock-source"][data-id="${stock.id}"]`).first().click(); await title(stock.number);
    assert.equal(await ui('stock-detail-cost').innerText(), money(cost)); await close();
    await openEvent(sourceOrder, event); await visibleJournal(invoice.journalId);
    if (stock.journalId) { await openEvent(sourceOrder, event); await visibleJournal(stock.journalId); }
    return { invoice, stock, detail };
  }
  async function invoice(number, quantity, date) {
    await close(); await nav('documents'); await ui('document-form').waitFor({ state: 'visible' });
    await fill(ui('document-form'), { kind: 'sale', number, partyId: customer.id, date, dueDate: '2026-10-31' });
    await fill(ui('document-form').locator('[data-line]').first(), { productId: product.id, description: 'Synthetic reserved-stock standalone delivery', quantity, unitPrice: '10', taxRate: '20' });
    await ui('document-submit').click(); await title(number); const matches = read('documents').filter(value => value.number === number); assert.equal(matches.length, 1);
    const actual = read('document', { id: matches[0].id }); await close(); return actual;
  }
  async function payment(document, number, date, amount) {
    await close(); await nav('payments'); await ui('payment-tab-payments').click();
    await fill(ui('payment-form'), { documentId: document.id, cashAccountId: bank.id, number, date, amount }); await ui('payment-submit').click(); await title(number); await close();
    const matches = read('payments').filter(value => value.number === number); assert.equal(matches.length, 1); return matches[0];
  }
  async function reverseOrdinary(kind, source, date) {
    await close(); await nav(kind === 'payment' ? 'payments' : 'documents');
    if (kind === 'payment') {
      await ui('payment-tab-payments').click(); await ui('payments-table').waitFor({ state: 'visible' });
    } else {
      await ui('documents-list-tab').click(); await ui('documents-table').waitFor({ state: 'visible' });
    }
    await ui(`source-link-${source.id}`).first().click(); await title(source.number);
    await dialog.locator(`[data-action="reverse-confirm"][data-kind="${kind}"][data-id="${source.id}"]`).click();
    const form = dialog.locator('[data-form="reverse"]'); await form.waitFor({ state: 'visible' });
    await fill(form, { date, reason: 'Synthetic UI dependency reversal' }); await form.locator('[type="submit"]').click();
    await until(() => read(kind === 'payment' ? 'payments' : 'documents').find(value => value.id === source.id)?.status === 'reversed', `orders ${kind} inverse committed`);
    const detail = read(kind, { id: source.id }); await title(read('journal', { id: detail.reversalJournalId }).number); await close(); return detail;
  }
  async function reverseEvent(sourceOrder, event, date, error) {
    await openEvent(sourceOrder, event); await ui(`order-event-reverse-${event.id}`).click(); const form = ui('order-event-reverse-form');
    await form.waitFor({ state: 'visible' }); await fill(form, { date, reason: 'Synthetic UI combined fulfillment reversal' }); await ui('order-event-reverse-submit').click();
    if (error) { await visibleError(form, error); await close(); return null; }
    await ui('order-event-detail').waitFor({ state: 'visible' }); const original = read('order-event', { id: event.id }); assert.equal(original.status, 'reversed');
    const reversed = read('order-event', { id: original.reversalEventId }); assert.equal(await ui('order-event-detail').getAttribute('data-id'), reversed.id);
    assert.equal(reversed.reversalOf, event.id); const before = read('document', { id: event.documentId }), stock = read('stock-movement', { id: event.stockMovementId });
    assert.equal(before.status, 'reversed'); assert.equal(stock.status, 'reversed');
    const financial = read('journal', { id: before.journalId }), inverse = read('journal', { id: before.reversalJournalId });
    const vector = line => [line.accountCode, line.partyId, line.cashAccountId, line.debit, line.credit];
    assert.equal(inverse.reversalOf, financial.id); assert.deepEqual(inverse.lines.map(vector), financial.lines.map(line => vector({ ...line, debit: line.credit, credit: line.debit })));
    await visibleJournal(before.reversalJournalId); await openEvent(sourceOrder, reversed);
    if (reversed.stockJournalId) await visibleJournal(reversed.stockJournalId); else await close(); return reversed;
  }
  async function scope(asOf) {
    await close(); if (asOf) { await ui('scope-as-of').fill(asOf); await ui('scope-apply').click(); }
    else if (await ui('scope-as-of').inputValue()) await ui('scope-reset').click();
    await until(async () => await ui('scope-as-of').inputValue() === (asOf ?? ''), 'orders date scope applied'); await page.locator('#content .loading').waitFor({ state: 'hidden' });
  }
  async function stockReport(asOf) {
    await stockTab('ledger'); await ui('stock-ledger-product').selectOption(product.id); await ui('stock-ledger-submit').click();
    await ui('stock-ledger-quantity').waitFor({ state: 'visible' }); await scope(asOf); await until(() => ui('csv-download').isEnabled(), 'orders stock CSV ready');
    const report = read('stock-ledger', { productId: product.id, ...(asOf ? { asOf } : {}) });
    assert.equal(await ui('stock-ledger-quantity').innerText(), money(report.quantity)); assert.equal(await ui('stock-ledger-value').innerText(), money(report.value)); return report;
  }
  async function cashReport() {
    await close(); await nav('reports'); await ui('report-cash').click(); await page.locator('#reportId').selectOption(bank.id);
    await page.locator('[data-form="report-filter"] [type="submit"]').click(); await until(() => ui('csv-download').isEnabled(), 'orders cash CSV ready');
    return read('cash-ledger', { cashAccountId: bank.id });
  }
  async function nativeDownload(resource, report, label) {
    expectedDownload = true; let download;
    try { const event = page.waitForEvent('download', { timeout: 10000 }); await ui('csv-download').click(); download = await event; }
    finally { expectedDownload = false; }
    assert.equal(download.suggestedFilename(), `${resource}_${companyId}_${report.asOf ?? 'all'}.csv`);
    const artifactName = `${files.length}-${label}.csv`, temporary = path.join(downloadDirectory, artifactName); await download.saveAs(temporary); assert.equal(await download.failure(), null);
    const bytes = await readFile(temporary); let parsed;
    if (resource === 'stock-ledger') parsed = assertStockCsv(bytes, report);
    else {
      const rows = csvObjects(parseCsvBytes(bytes)), metadata = rows[0], raw = value => value.replace(/^\t/, '').replace(',', '.');
      assert.equal(metadata['CSV Profili'], 'FA-CSV-1'); assert.equal(metadata['Rapor'], 'cash-ledger');
      assert.equal(metadata['Şirket Kimliği'], companyId); assert.equal(metadata['Kasa/Banka Kimliği'], bank.id);
      assert.equal(metadata['Finans Tarihi Kesiti'], report.asOf ?? 'all'); assert.equal(metadata['Rapor Anlık Görüntüsü'], report.snapshotId); assert.equal(raw(metadata['Son Bakiye']), report.balance);
      assert.deepEqual(rows.slice(1).map(row => [row['Kaynak Kimliği'], row['Fiş Kimliği'], raw(row['Hareket Borç']), raw(row['Hareket Alacak']), raw(row['Hareket Sonrası Bakiye'])]),
        report.rows.map(row => [row.sourceId, row.journalId, row.debit, row.credit, row.balance])); parsed = { rows, sha256: sha256Bytes(bytes) };
    }
    await writeFile(path.join(outputDirectory, artifactName), bytes, { flag: 'wx' });
    const evidence = { resource, label, companyId, asOf: report.asOf, snapshotId: report.snapshotId, sha256: parsed.sha256,
      byteLength: bytes.length, recordCount: parsed.rows.length, artifact: `orders-downloads/${runId}/${artifactName}`, filename: download.suggestedFilename() };
    files.push(evidence); await until(() => ui('csv-download').isEnabled(), 'orders native download completed'); return evidence;
  }
  async function login(username) {
    await page.locator('[data-action="logout"]').filter({ visible: true }).first().click(); await ui('login-form').waitFor({ state: 'visible' });
    await until(() => ui('login-form').locator('[name="username"]').isEnabled(), 'orders login controls unlocked after actual logout');
    await fill(ui('login-form'), { username, password: 'Demo-2026!' }); await ui('login-submit').click(); await ui('overview').waitFor({ state: 'visible' });
  }
  try {
    progress('ui-orders-source-and-reservation');
    await close(); await nav('audit'); await fill(ui('company-form'), { name: 'UI Orders isolated company' }); await ui('company-submit').click();
    await ui('overview').waitFor({ state: 'visible' }); companyId = await ui('company-select').inputValue(); assert.notEqual(companyId, originalCompany);
    customer = await createParty('ORD-UI-C', 'customer'); supplier = await createParty('ORD-UI-S', 'supplier');
    await nav('cash'); await fill(ui('cash-account-form'), { name: 'Orders UI bank', kind: 'bank' }); await ui('cash-account-submit').click();
    await until(async () => (await ui('cash-accounts-table').innerText()).includes('Orders UI bank'), 'orders bank created'); bank = read('cash-accounts').find(value => value.name === 'Orders UI bank');
    product = await createProduct('ORD-UI-MAIN', 'Orders UI İstanbul synthetic stock');
    const before = sourceCounts(); const purchase = await createOrder('purchase', 'UI-ORD-PURCHASE', '4', '5');
    for (const key of ['documents', 'stock_movements', 'journals', 'payments', 'refunds']) assert.equal(sourceCounts()[key], before[key]);
    const purchaseA = await action(purchase, 'fulfill', '2', '2026-10-02', 'UI-ORD-PURCHASE-A');
    await sourceChain(purchase, purchaseA, '10.00', '2.00', '12.00', '10.00'); assert.equal(order(purchase).status, 'partial');
    const purchaseB = await action(purchase, 'fulfill', '2', '2026-10-03', 'UI-ORD-PURCHASE-B');
    await sourceChain(purchase, purchaseB, '10.00', '2.00', '12.00', '10.00'); assert.equal(order(purchase).status, 'fulfilled');
    const sale = await createOrder('sale', 'UI-ORD-SALE', '3', '10'); const financial = sourceCounts();
    await action(sale, 'reserve', '2', '2026-10-04'); await assertAvailability(product, '4.000', '2.000', '2.000');
    await action(sale, 'release', '0.500', '2026-10-04'); await assertAvailability(product, '4.000', '1.500', '2.500');
    for (const key of ['documents', 'stock_movements', 'journals', 'payments', 'refunds']) assert.equal(sourceCounts()[key], financial[key]);
    assert.equal(read('overview').cashBalance, '0.00');
    regressions.push({ scenario: 'order-source-partial-purchase-and-manual-reservation', companyId, productId: product.id,
      purchaseOrderId: purchase.id, purchaseEventIds: [purchaseA.id, purchaseB.id], saleOrderId: sale.id, plannedPurchaseTotal: '24.00', plannedSaleTotal: '36.00',
      physical: '4.000', reserved: '1.500', available: '2.500', noFinancialReservationEffect: true });
    mark('Real sale/purchase orders preserve snapshot terms; partial purchase invoices and receipts are atomic and manual reserve/release expose physical, reserved and available quantities without financial effects');

    progress('ui-orders-protected-out-and-ambiguous-fulfillment');
    const standalone = await invoice('UI-ORD-STANDALONE', '3', '2026-10-04');
    await stockTab('fulfillment'); await ui('stock-fulfillment-kind').selectOption('delivery');
    await until(async () => await ui('stock-fulfillment-form').getAttribute('data-kind') === 'delivery', 'orders standalone delivery form');
    await ui('stock-document').selectOption(standalone.id); await ui(`stock-quantity-${standalone.lines[0].id}`).waitFor({ state: 'visible' });
    await fill(ui('stock-fulfillment-form'), { date: '2026-10-05', number: 'UI-ORD-RESERVED-OUT' }); await ui(`stock-quantity-${standalone.lines[0].id}`).fill('3');
    const beforeOut = sourceCounts(); await ui('stock-fulfillment-submit').click(); await visibleError(ui('stock-fulfillment-form'), 'INSUFFICIENT_AVAILABLE_STOCK'); assert.deepEqual(sourceCounts(), beforeOut);
    await reverseOrdinary('document', standalone, '2026-10-05');
    const pattern = `**/api/companies/${companyId}/orders/${sale.id}/fulfill`; let corrupt = true;
    const ambiguous = async route => {
      const request = route.request(); if (request.method() !== 'POST') { await route.continue(); return; }
      requests.push({ key: request.headers()['idempotency-key'], body: request.postData() }); const response = await route.fetch();
      assert.equal(response.status(), 201); const actual = await response.json();
      if (corrupt) { corrupt = false; await route.fulfill({ response, body: JSON.stringify({ ...actual, lines: actual.lines.map(line => ({ ...line, quantityDelta: '999.000' })) }) }); }
      else await route.fulfill({ response, body: JSON.stringify(actual) });
    };
    let fulfilled;
    await page.route(pattern, ambiguous);
    try {
      const form = await actionForm(sale, 'fulfill', '1', '2026-10-05', 'UI-ORD-SALE-A'); await ui('order-action-submit').click(); await visibleError(form, 'AMBIGUOUS_RESPONSE');
      const sourceInvoices = read('documents').filter(value => value.number === 'UI-ORD-SALE-A-INV'); assert.equal(sourceInvoices.length, 1);
      const committedEvents = order(sale).events.filter(value => value.documentId === sourceInvoices[0].id); assert.equal(committedEvents.length, 1);
      const committed = sourceCounts();
      // A real reload removes the stale pre-commit order DTO and reopens the
      // current order with its already-consumed reservation. The immutable
      // event prefix must still accept the original cached receipt and key.
      await page.reload(); await ui('overview').waitFor({ state: 'visible' });
      await ui('company-select').selectOption(companyId); await nav('overview'); await ui('overview').waitFor({ state: 'visible' });
      assert.equal(order(sale).lines[0].reservedQuantity, '0.500');
      await actionForm(sale, 'fulfill', '1', '2026-10-05', 'UI-ORD-SALE-A');
      await ui('order-action-submit').click(); await ui('order-event-detail').waitFor({ state: 'visible' });
      fulfilled = read('order-event', { id: committedEvents[0].id }); assert.equal(await ui('order-event-detail').getAttribute('data-id'), fulfilled.id);
      assert.deepEqual(sourceCounts(), committed); assert.equal(requests.length, 2); assert.ok(requests[0].key); assert.equal(requests[1].key, requests[0].key); assert.equal(requests[1].body, requests[0].body);
      assert.equal(read('audit').filter(value => value.entityId === fulfilled.id).length, 1); assert.equal(read('documents').filter(value => value.id === fulfilled.documentId).length, 1);
      assert.equal(read('stock-movements').filter(value => value.id === fulfilled.stockMovementId).length, 1); await close();
    } finally { await page.unroute(pattern, ambiguous); }
    const first = await sourceChain(sale, fulfilled, '10.00', '2.00', '12.00', '5.00');
    assert.equal(fulfilled.lines[0].reservationDelta, '-1.000'); await assertAvailability(product, '3.000', '0.500', '2.500');
    regressions.push({ scenario: 'protected-standalone-out-and-ambiguous-atomic-fulfillment', companyId, orderId: sale.id, eventId: fulfilled.id,
      documentId: fulfilled.documentId, stockMovementId: fulfilled.stockMovementId, documentJournalId: first.invoice.journalId, stockJournalId: first.stock.journalId,
      rejected: 'INSUFFICIENT_AVAILABLE_STOCK', requests, committedEventCount: 1, committedInvoiceCount: 1, committedStockCount: 1, committedEventAuditCount: 1 });
    regressions.at(-1).actualPageReloadBeforeExactRetry = true;
    regressions.at(-1).postCommitReservedQuantity = '0.500';
    mark('Reserved stock blocks a real standalone delivery; a malformed committed fulfillment response survives real page reload and exact-key/body retry, preserving one event/invoice/stock chain and visible balanced journal drilldowns');

    progress('ui-orders-cash-return-refund-native-reports');
    const paid = await payment(first.invoice, 'UI-ORD-CUSTOMER-PAID', '2026-10-06', '12');
    await stockTab('returns'); await ui('stock-delivery').selectOption(first.stock.id); await ui(`stock-return-quantity-${first.stock.lines[0].id}`).waitFor({ state: 'visible' });
    await fill(ui('stock-return-form'), { date: '2026-10-07', number: 'UI-ORD-CUSTOMER-RETURN', reason: 'Synthetic UI commercial return on a fulfilled order' });
    await ui(`stock-return-quantity-${first.stock.lines[0].id}`).fill('0.500'); await ui('stock-return-submit').click(); await title('UI-ORD-CUSTOMER-RETURN'); await close();
    const returned = read('stock-movements').find(value => value.number === 'UI-ORD-CUSTOMER-RETURN'); assert.equal(returned.creditTotal, '6.00');
    await close(); await nav('payments'); await ui('payment-tab-refunds').click(); await ui('refund-document').selectOption(first.invoice.id);
    await page.locator('#content .loading').waitFor({ state: 'hidden' }); await until(async () => await ui('refund-document').inputValue() === first.invoice.id, 'orders refund source document selected');
    await ui('refund-return').selectOption(returned.id); await page.locator('#content .loading').waitFor({ state: 'hidden' });
    await until(async () => await ui('refund-return').inputValue() === returned.id && await ui('refund-submit').isEnabled(), 'orders explicit refund source ready');
    await fill(ui('refund-form'), { cashAccountId: bank.id, amount: '6', date: '2026-10-08', number: 'UI-ORD-CUSTOMER-REFUND', reason: 'Synthetic order-linked cash refund' });
    await ui('refund-submit').click(); await title('UI-ORD-CUSTOMER-REFUND'); const refunded = read('refunds').find(value => value.number === 'UI-ORD-CUSTOMER-REFUND'); assert.ok(refunded);
    assert.equal(refunded.sourceJournalId, first.invoice.journalId); assert.equal(refunded.sourceReturnJournalId, returned.journalId); await close();
    assert.equal(order(sale).lines[0].fulfilledQuantity, '1.000'); assert.equal(order(sale).lines[0].remainingQuantity, '2.000');
    assert.equal(order(sale).lines[0].reservedQuantity, '0.500'); await assertAvailability(product, '3.500', '0.500', '3.000');
    const beforeReports = sourceCounts(); const all = await stockReport(null); assert.deepEqual([all.quantity, all.value], ['3.500', '17.50']);
    assert.ok([purchaseA.stockMovementId, purchaseB.stockMovementId, fulfilled.stockMovementId].every(id => all.rows.some(row => row.sourceId === id)));
    await nativeDownload('stock-ledger', all, 'order-fulfillment-current'); const historical = await stockReport('2026-10-04');
    assert.deepEqual([historical.quantity, historical.value], ['4.000', '20.00']); assert.equal(historical.rows.some(row => row.sourceId === fulfilled.stockMovementId), false);
    await nativeDownload('stock-ledger', historical, 'order-before-delivery'); await scope(null); const cash = await cashReport(); assert.equal(cash.balance, '6.00');
    assert.ok(cash.rows.some(row => row.sourceId === paid.id && row.journalId === paid.journalId)); assert.ok(cash.rows.some(row => row.sourceId === refunded.id && row.journalId === refunded.journalId));
    await nativeDownload('cash-ledger', cash, 'order-payment-refund-cash'); assert.deepEqual(sourceCounts(), beforeReports); assert.deepEqual(unexpectedDownloads, []);
    regressions.push({ scenario: 'order-linked-existing-payment-return-refund-and-three-native-files', companyId, productId: product.id, orderId: sale.id,
      eventId: fulfilled.id, paymentId: paid.id, customerReturnId: returned.id, refundId: refunded.id, sourceDocumentId: first.invoice.id,
      stockQuantity: '3.500', stockValue: '17.50', reservedQuantity: '0.500', availableQuantity: '3.000', cashBalance: '6.00', files, readonlyCountsUnchanged: true });
    mark('Existing real payment, customer return and source-bound cash refund retain the order invoice chain; three native finance/stock files preserve exact current and historical amounts while commercial returns leave order quantity fulfilled');

    progress('ui-orders-independent-partial-invoice-rounding');
    const tinyProduct = await createProduct('ORD-UI-TINY', 'Orders UI exact penny stock');
    const tinyPurchase = await createOrder('purchase', 'UI-ORD-TINY-PURCHASE', '0.003', '3.3333', '0', tinyProduct, '2026-10-09');
    await action(tinyPurchase, 'fulfill', '0.003', '2026-10-09', 'UI-ORD-TINY-SUPPLY');
    const tinySale = await createOrder('sale', 'UI-ORD-TINY-SALE', '0.003', '5.0000', '0', tinyProduct, '2026-10-09');
    assert.equal(tinySale.plannedTotal, '0.02'); await action(tinySale, 'reserve', '0.003', '2026-10-09'); const pennyEvents = [];
    for (const suffix of ['A', 'B', 'C']) {
      const event = await action(tinySale, 'fulfill', '0.001', '2026-10-10', 'UI-ORD-PENNY-' + suffix); pennyEvents.push(event.id);
      assert.equal(read('document', { id: event.documentId }).total, '0.01');
    }
    const completed = order(tinySale); assert.deepEqual([completed.status, completed.fulfilledNet, completed.fulfilledTax, completed.fulfilledTotal, completed.roundingDifference], ['fulfilled', '0.03', '0.00', '0.03', '0.01']);
    await openOrder(tinySale); assert.equal(await ui('order-planned-total').innerText(), '0,02 TRY'); assert.equal(await ui('order-fulfilled-total').innerText(), '0,03 TRY');
    assert.equal(await ui('order-rounding-difference').innerText(), '0,01 TRY'); assert.equal(await ui('order-fulfill').count(), 0); await close();
    await assertAvailability(tinyProduct, '0.000', '0.000', '0.000');
    regressions.push({ scenario: 'independent-partial-invoice-penny-difference', companyId, productId: tinyProduct.id, orderId: tinySale.id,
      eventIds: pennyEvents, plannedNet: '0.02', actualNet: '0.03', roundingDifference: '0.01', finalPhysical: '0.000', finalReserved: '0.000' });
    mark('Three real .001×5.0000 partial invoices visibly show planned .02, actual .03 and the explicit .01 rounding difference with exact source quantity exhaustion');

    progress('ui-orders-atomic-reversal-cancel-dependencies');
    const beforeActiveRefund = sourceCounts(); await reverseEvent(sale, fulfilled, '2026-10-11', 'ACTIVE_REFUNDS'); assert.deepEqual(sourceCounts(), beforeActiveRefund);
    const temporary = await createOrder('sale', 'UI-ORD-TECHNICAL-INVERSE', '2', '10', '20', product, '2026-10-11');
    const technicalA = await action(temporary, 'fulfill', '1', '2026-10-11', 'UI-ORD-TECHNICAL-A');
    const technicalB = await action(temporary, 'fulfill', '1', '2026-10-12', 'UI-ORD-TECHNICAL-B');
    const beforeLatest = sourceCounts(); await reverseEvent(temporary, technicalA, '2026-10-13', 'ORDER_FULFILLMENT_NOT_LATEST'); assert.deepEqual(sourceCounts(), beforeLatest);
    const technicalInvoice = read('document', { id: technicalB.documentId }); const technicalPayment = await payment(technicalInvoice, 'UI-ORD-TECHNICAL-PAID', '2026-10-13', '12');
    const beforePaid = sourceCounts(); await reverseEvent(temporary, technicalB, '2026-10-14', 'ACTIVE_PAYMENTS'); assert.deepEqual(sourceCounts(), beforePaid);
    assert.equal(read('stock-movement', { id: technicalB.stockMovementId }).status, 'posted');
    await reverseOrdinary('payment', technicalPayment, '2026-10-14'); const reversedB = await reverseEvent(temporary, technicalB, '2026-10-14');
    assert.equal(order(temporary).status, 'partial'); assert.equal(order(temporary).lines[0].reservedQuantity, '0.000');
    await action(temporary, 'cancel', undefined, '2026-10-15'); const reversedA = await reverseEvent(temporary, technicalA, '2026-10-16');
    assert.equal(order(temporary).status, 'canceled'); assert.deepEqual([order(temporary).lines[0].fulfilledQuantity, order(temporary).lines[0].reservedQuantity, order(temporary).lines[0].canceledQuantity], ['0.000', '0.000', '2.000']);
    await action(sale, 'cancel', undefined, '2026-10-17'); assert.equal(order(sale).status, 'canceled');
    assert.deepEqual([order(sale).lines[0].fulfilledQuantity, order(sale).lines[0].reservedQuantity, order(sale).lines[0].canceledQuantity], ['1.000', '0.000', '2.000']);
    await assertAvailability(product, '3.500', '0.000', '3.500'); assert.equal(read('overview').cashBalance, '6.00'); assert.equal(service.verifyAll().ok, true);
    regressions.push({ scenario: 'order-atomic-inverse-active-source-latest-payment-and-cancel', companyId, orderId: temporary.id,
      errors: ['ACTIVE_REFUNDS', 'ORDER_FULFILLMENT_NOT_LATEST', 'ACTIVE_PAYMENTS'], originalEventIds: [technicalA.id, technicalB.id], reversalEventIds: [reversedB.id, reversedA.id],
      noAutoReservation: true, canceledOrderStayedCanceledAfterInverse: true, primaryOrderId: sale.id, primaryCanceledQuantity: '2.000', finalCash: '6.00', finalPhysical: '3.500', finalReserved: '0.000' });
    mark('Real combined inverses preserve active-refund/latest/payment dependencies and roll back partial failure; clearing dependencies creates balanced stock/invoice inverses while cancel stays closed and never auto-reserves');

    progress('ui-orders-history-and-viewer-boundaries');
    await ordersPage(); await scope('2026-10-04'); await openOrder(sale);
    const old = read('order', { id: sale.id, asOf: '2026-10-04' }); assert.equal(old.status, 'open'); assert.equal(old.currentStatus, 'canceled'); assert.equal(old.canceledDate, null);
    assert.equal(old.events.some(value => value.kind === 'fulfill' || value.kind === 'cancel'), false); assert.equal(await ui('order-reserve').count(), 0); assert.equal(await ui('order-fulfill').count(), 0);
    assert.equal(await ui('order-cancel').count(), 0); assert.equal(await ui('order-line-reserved-' + sale.lines[0].id).innerText(), '1,500'); await close();
    await assertAvailability(product, '4.000', '1.500', '2.500'); await scope(null); await login('viewer@demo.local');
    const viewerCompanyId = await ui('company-select').inputValue(); assert.equal(await ui('company-select').locator(`option[value="${companyId}"]`).count(), 0);
    await nav('orders'); await page.locator('#content .loading').waitFor({ state: 'hidden' }); assert.equal(await ui('order-form').count(), 0); assert.equal(await ui('orders-entry-tab').count(), 0);
    const viewerOrders = service.read(service.getUser('viewer-user'), viewerCompanyId, 'orders');
    if (viewerOrders.length) assert.equal(await ui('orders-table').locator('tbody tr').count(), viewerOrders.length);
    else await page.getByRole('heading', { name: 'Henüz sipariş yok', exact: true }).waitFor({ state: 'visible' });
    await login('admin@demo.local');
    regressions.push({ scenario: 'order-history-and-viewer-readonly-company-boundaries', companyId, orderId: sale.id, asOf: '2026-10-04',
      historicalStatus: 'open', currentStatus: 'canceled', historicalCanceledMetadataHidden: true, historicalFutureEventsHidden: true,
      historicalReserved: '1.500', viewerControlsAbsent: true, viewerCompanyId, viewerOrderCount: viewerOrders.length, privateOrdersCompanyAbsentFromViewerOptions: true });
    mark('Real historical order views hide future fulfillment/cancel metadata and all write controls; viewer sees only authorized company sources without silent membership grants');
    async function captureScreenshots(capture) {
      const previousCompany = await ui('company-select').inputValue(), previousScope = await ui('scope-as-of').inputValue(), screenshots = [];
      try {
        await close(); await page.setViewportSize({ width: 1440, height: 1000 }); await ui('company-select').selectOption(companyId); await nav('overview'); await ui('overview').waitFor({ state: 'visible' });
        await ordersPage(); await scope('2026-10-05'); await openOrder(sale); assert.equal(await ui('order-planned-total').innerText(), '36,00 TRY');
        assert.equal(await ui('order-fulfilled-total').innerText(), '12,00 TRY'); assert.equal(await ui('order-line-reserved-' + sale.lines[0].id).innerText(), '0,500');
        assert.equal(await ui('order-fulfill').count(), 0); await capture('acceptance-order-source.png'); screenshots.push('acceptance-order-source.png');
        await close(); await ordersPage(); await scope('2026-10-04'); await assertAvailability(product, '4.000', '1.500', '2.500');
        await capture('acceptance-order-availability.png'); screenshots.push('acceptance-order-availability.png');
      } finally { await close(); await ui('company-select').selectOption(previousCompany); await nav('overview'); await ui('overview').waitFor({ state: 'visible' }); await scope(previousScope || null); }
      return screenshots;
    }
    return { regressions, captureScreenshots };
  } finally {
    page.off('download', recordDownload); await close();
    if (await ui('company-select').count()) { await ui('company-select').selectOption(originalCompany); await nav('overview'); await ui('overview').waitFor({ state: 'visible' }); if (await ui('scope-as-of').inputValue()) await ui('scope-reset').click(); }
    assert.equal(path.dirname(path.resolve(downloadDirectory)), path.resolve(os.tmpdir())); assert.ok(path.basename(downloadDirectory).startsWith('finance-orders-download-'));
    await rm(downloadDirectory, { recursive: true, force: true });
  }
}
