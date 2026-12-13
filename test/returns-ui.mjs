import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, writeFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { assertStockCsv } from './stock-csv-helpers.mjs';
import { parseCsvBytes, csvObjects, sha256Bytes } from './csv-helpers.mjs';
import { journalIsBalanced } from './stock-helpers.mjs';

// All setup, return/refund writes and exports use real visible controls. Service
// calls are read-only persistence/report oracles following the UI-originated action.
export async function runReturnsRegressions({ page, service, artifacts, mark, progress,
  ui, nav, fill, until, close }) {
  const originalCompany = await ui('company-select').inputValue();
  const admin = service.getUser('admin-user');
  const dialog = page.locator('#detail-dialog');
  const regressions = [], files = [], requests = [], unexpectedDownloads = [];
  const downloadDirectory = await mkdtemp(path.join(os.tmpdir(), 'finance-returns-download-'));
  const runId = randomUUID();
  const outputDirectory = path.join(artifacts, 'returns-downloads', runId);
  await mkdir(outputDirectory, { recursive: true });
  let companyId, product, bank, emptyCash;
  let expectedDownload = false;
  const recordDownload = download => { if (!expectedDownload) unexpectedDownloads.push(download.suggestedFilename()); };
  page.on('download', recordDownload);
  const read = (resource, params = {}) => service.read(admin, companyId, resource, params);
  const title = number => dialog.getByRole('heading', { name: number, exact: true }).waitFor({ state: 'visible' });
  const money = value => value.replace('.', ',');
  async function visibleError(form, code) {
    await until(async () => (await form.locator('.form-error').innerText()).includes(code), `visible returns ${code}`);
  }
  async function stockTab(tab) {
    await close(); await nav('stock'); await ui(`stock-tab-${tab}`).click();
    await until(async () => await ui(`stock-tab-${tab}`).getAttribute('aria-selected') === 'true', `returns stock ${tab} loaded`);
    await page.locator('#content .loading').waitFor({ state: 'hidden' });
  }
  async function refundsTab() {
    await close(); await nav('payments'); await ui('payment-tab-refunds').click();
    await until(async () => await ui('payment-tab-refunds').getAttribute('aria-selected') === 'true', 'refund tab selected');
    await page.locator('#content .loading').waitFor({ state: 'hidden' });
    // The actual table helper renders a visible empty state instead of a table
    // before the first refund and in an authorized viewer's empty company.
    await page.getByRole('heading', { name: 'Kaynak bağlı kasa iadeleri', exact: true }).waitFor({ state: 'visible' });
  }
  async function party(code, kind) {
    await nav('parties'); await fill(ui('party-form'), { code, name: `Returns UI ${kind}`, kind });
    await ui('party-submit').click();
    await until(async () => (await ui('parties-table').innerText()).includes(code), `returns party ${code}`);
    const actual = read('parties').find(value => value.code === code); assert.ok(actual); return actual;
  }
  async function invoice(kind, number, partyId, quantity, unitPrice, taxRate, date, stocked = true) {
    await close(); await nav('documents'); await ui('document-form').waitFor({ state: 'visible' });
    await fill(ui('document-form'), { kind, number, partyId, date, dueDate: '2026-10-31' });
    await fill(ui('document-form').locator('[data-line]').first(), { productId: stocked ? product.id : '',
      description: `Synthetic ${number}`, quantity, unitPrice, taxRate });
    await ui('document-submit').click(); await title(number);
    const matches = read('documents').filter(value => value.number === number); assert.equal(matches.length, 1);
    const actual = read('document', { id: matches[0].id }); await close(); return actual;
  }
  async function payment(document, amount, date, number) {
    await close(); await nav('payments'); await ui('payment-tab-payments').click();
    await fill(ui('payment-form'), { documentId: document.id, cashAccountId: bank.id, amount, date, number });
    await ui('payment-submit').click(); await title(number); await close();
    const matches = read('payments').filter(value => value.number === number); assert.equal(matches.length, 1); return matches[0];
  }
  async function movement(number) {
    await title(number);
    const matches = read('stock-movements').filter(value => value.number === number); assert.equal(matches.length, 1);
    return read('stock-movement', { id: matches[0].id });
  }
  async function fulfill(kind, document, quantity, date, number) {
    await stockTab('fulfillment'); await ui('stock-fulfillment-kind').selectOption(kind);
    await until(async () => await ui('stock-fulfillment-form').getAttribute('data-kind') === kind, `returns ${kind} form loaded`);
    await ui('stock-document').selectOption(document.id);
    await ui(`stock-quantity-${document.lines[0].id}`).waitFor({ state: 'visible' });
    await fill(ui('stock-fulfillment-form'), { date, number }); await ui(`stock-quantity-${document.lines[0].id}`).fill(quantity);
    await ui('stock-fulfillment-submit').click(); const actual = await movement(number); await close(); return actual;
  }
  async function supplierReturn(receipt, quantity, date, number) {
    await stockTab('supplier-returns'); await ui('stock-receipt').selectOption(receipt.id);
    await ui(`stock-supplier-return-quantity-${receipt.lines[0].id}`).waitFor({ state: 'visible' });
    await fill(ui('stock-supplier-return-form'), { date, number, reason: 'UI supplier return' });
    await ui(`stock-supplier-return-quantity-${receipt.lines[0].id}`).fill(quantity);
    await ui('stock-supplier-return-submit').click(); const actual = await movement(number);
    assert.equal(actual.kind, 'supplier-return');
    assert.equal(await ui('stock-original-receipt-cost').innerText(), money(actual.originalReceiptCost) + ' TRY');
    assert.equal(await ui('stock-valuation-variance').innerText(), money(actual.valuationVariance) + ' TRY');
    assert.equal(await ui('stock-allocation-residual').innerText(), money(actual.allocationResidual) + ' TRY');
    await close(); return actual;
  }
  async function customerReturn(delivery, quantity, date, number) {
    await stockTab('returns'); await ui('stock-delivery').selectOption(delivery.id);
    await ui(`stock-return-quantity-${delivery.lines[0].id}`).waitFor({ state: 'visible' });
    await fill(ui('stock-return-form'), { date, number, reason: 'UI customer return after cash refund' });
    await ui(`stock-return-quantity-${delivery.lines[0].id}`).fill(quantity);
    await ui('stock-return-submit').click(); const actual = await movement(number); await close(); return actual;
  }
  async function refundForm(document, source, amount, date, number, cashAccountId = bank.id) {
    await refundsTab(); await ui('refund-document').selectOption(document.id);
    await page.locator('#content .loading').waitFor({ state: 'hidden' });
    await until(async () => await ui('refund-document').inputValue() === document.id && await ui('refund-return').inputValue() === '', 'refund document selected without implicit source');
    await ui('refund-return').selectOption(source.id);
    await page.locator('#content .loading').waitFor({ state: 'hidden' });
    await until(async () => await ui('refund-return').inputValue() === source.id && await ui('refund-submit').isEnabled(), 'explicit refund source loaded');
    assert.equal(await ui('refund-amount').inputValue(), '');
    assert.equal(await ui('refund-cash-account').inputValue(), '', 'A refund never silently picks a cash account');
    const form = ui('refund-form'); await fill(form, { cashAccountId, amount, date, number, reason: 'UI source-bound synthetic cash refund' });
    return form;
  }
  async function postedRefund(number) {
    await title(number); const matches = read('refunds').filter(value => value.number === number); assert.equal(matches.length, 1);
    const actual = read('refund', { id: matches[0].id });
    assert.equal(await ui('refund-detail-amount').innerText(), money(actual.amount));
    assert.equal(await dialog.locator(`[data-testid="journal-link-${actual.journalId}"]`).count(), 1);
    assert.equal(await dialog.locator(`[data-testid="journal-link-${actual.sourceReturnJournalId}"]`).count(), 1);
    assert.equal(await dialog.locator(`[data-testid="journal-link-${actual.sourceJournalId}"]`).count(), 1);
    await close(); return actual;
  }
  async function postRefund(document, source, amount, date, number) {
    await refundForm(document, source, amount, date, number); await ui('refund-submit').click(); return postedRefund(number);
  }
  async function openStock(source) {
    await stockTab('products'); await ui(`stock-source-link-${source.id}`).click(); await title(source.number);
  }
  async function journalVisible(source, expected) {
    await openStock(source); await dialog.locator(`[data-testid="journal-link-${source.journalId}"]`).click();
    const actual = read('journal', { id: source.journalId }); await title(actual.number);
    const rows = await dialog.locator('[data-testid="journal-lines"] tbody tr').evaluateAll(elements => elements.map(row => {
      const cells = row.querySelectorAll('td'); return [cells[0].querySelector('.mono').textContent.trim(),
        cells[2].textContent.trim(), cells[3].textContent.trim()];
    }));
    const parsed = Object.fromEntries(rows.map(([code, debit, credit]) => [code,
      [debit.replaceAll('.', '').replace(',', '.'), credit.replaceAll('.', '').replace(',', '.')]]));
    assert.deepEqual(parsed, expected); await close();
  }
  async function scope(asOf) {
    if (asOf) { await ui('scope-as-of').fill(asOf); await ui('scope-apply').click(); }
    else if (await ui('scope-as-of').inputValue()) await ui('scope-reset').click();
    await until(async () => await ui('scope-as-of').inputValue() === (asOf ?? ''), 'returns date scope applied');
    await page.locator('#content .loading').waitFor({ state: 'hidden' });
  }
  async function stockReport(asOf) {
    await stockTab('ledger'); await ui('stock-ledger-product').selectOption(product.id); await ui('stock-ledger-submit').click();
    await ui('stock-ledger-quantity').waitFor({ state: 'visible' }); await scope(asOf);
    await until(() => ui('csv-download').isEnabled(), 'returns stock CSV ready');
    const report = read('stock-ledger', { productId: product.id, ...(asOf ? { asOf } : {}) });
    assert.equal(await ui('stock-ledger-quantity').innerText(), money(report.quantity));
    assert.equal(await ui('stock-ledger-value').innerText(), money(report.value)); return report;
  }
  async function cashReport(asOf) {
    await close(); await nav('reports'); await ui('report-cash').click();
    await page.locator('#reportId').selectOption(bank.id); await page.locator('[data-form="report-filter"] [type="submit"]').click();
    await until(() => ui('csv-download').isEnabled(), 'returns cash report ready'); await scope(asOf);
    await until(() => ui('csv-download').isEnabled(), 'returns scoped cash report ready');
    return read('cash-ledger', { cashAccountId: bank.id, ...(asOf ? { asOf } : {}) });
  }
  async function nativeDownload(resource, report, label) {
    expectedDownload = true; let file;
    try { const event = page.waitForEvent('download', { timeout: 10000 }); await ui('csv-download').click(); file = await event; }
    finally { expectedDownload = false; }
    assert.equal(file.suggestedFilename(), `${resource}_${companyId}_${report.asOf ?? 'all'}.csv`);
    const temporary = path.join(downloadDirectory, `${files.length}-${label}.csv`); await file.saveAs(temporary);
    assert.equal(await file.failure(), null); const bytes = await readFile(temporary);
    let parsed;
    if (resource === 'stock-ledger') parsed = assertStockCsv(bytes, report);
    else {
      const records = parseCsvBytes(bytes), rows = csvObjects(records), metadata = rows[0];
      assert.equal(metadata['CSV Profili'], 'FA-CSV-1'); assert.equal(metadata['Rapor'], 'cash-ledger');
      assert.equal(metadata['Şirket Kimliği'], companyId); assert.equal(metadata['Kasa/Banka Kimliği'], bank.id);
      assert.equal(metadata['Finans Tarihi Kesiti'], report.asOf ?? 'all'); assert.equal(metadata['Rapor Anlık Görüntüsü'], report.snapshotId);
      const raw = value => value.replace(/^\t/, '').replace(',', '.');
      assert.equal(raw(metadata['Son Bakiye']), report.balance);
      assert.deepEqual(rows.slice(1).map(row => [row['Kaynak Kimliği'], row['Fiş Kimliği'], raw(row['Hareket Borç']), raw(row['Hareket Alacak']), raw(row['Hareket Sonrası Bakiye'])]),
        report.rows.map(row => [row.sourceId, row.journalId, row.debit, row.credit, row.balance]));
      parsed = { rows, sha256: sha256Bytes(bytes) };
    }
    const artifactName = `${files.length}-${label}.csv`; await writeFile(path.join(outputDirectory, artifactName), bytes, { flag: 'wx' });
    const evidence = { resource, label, companyId, asOf: report.asOf, snapshotId: report.snapshotId,
      sha256: parsed.sha256, byteLength: bytes.length, recordCount: parsed.rows.length,
      artifact: `returns-downloads/${runId}/${artifactName}`, filename: file.suggestedFilename() };
    files.push(evidence); await until(() => ui('csv-download').isEnabled(), 'returns native download completed'); return evidence;
  }
  async function reverse(refund, expectedError) {
    await refundsTab(); await ui(`source-link-${refund.id}`).click(); await title(refund.number);
    await ui('refund-reverse-confirm').click(); await fill(ui('refund-reverse-form'), { date: '2026-10-09', reason: 'UI ordered refund reversal' });
    await ui('refund-reverse-submit').click();
    if (expectedError) { await visibleError(ui('refund-reverse-form'), expectedError); await close(); return; }
    await until(() => read('refunds').find(value => value.id === refund.id)?.status === 'reversed', 'refund reversal committed');
    const actual = read('refund', { id: refund.id });
    const reversalLink = dialog.locator(`[data-testid="journal-link-${actual.reversalJournalId}"]`);
    await reversalLink.waitFor({ state: 'visible' });
    assert.equal(actual.status, 'reversed');
    const inverse = read('journal', { id: actual.reversalJournalId });
    const original = read('journal', { id: refund.journalId });
    assert.equal(inverse.reversalOf, refund.journalId); assert.equal(inverse.sourceId, refund.id); assert.equal(inverse.sourceType, 'refund-reversal');
    const vector = line => [line.accountCode, line.partyId, line.cashAccountId, line.debit, line.credit];
    assert.deepEqual(inverse.lines.map(vector), original.lines.map(line => vector({ ...line, debit: line.credit, credit: line.debit })),
      'The actual refund reversal journal preserves dimensions and inverts every financial line');
    assert.equal(journalIsBalanced(inverse), journalIsBalanced(original));
    await reversalLink.click(); await title(inverse.number);
    const rendered = await dialog.locator('[data-testid="journal-lines"] tbody tr').evaluateAll(elements => elements.map(row => {
      const cells = row.querySelectorAll('td'); return [cells[0].querySelector('.mono').textContent.trim(),
        cells[2].textContent.trim(), cells[3].textContent.trim()];
    }));
    assert.deepEqual(rendered.map(([code, debit, credit]) => [code, debit.replaceAll('.', '').replace(',', '.'), credit.replaceAll('.', '').replace(',', '.')]),
      inverse.lines.map(line => [line.accountCode, line.debit, line.credit]), 'Visible reversal fiş numbers drill down to the balanced inverse cash/customer/supplier rows');
    await close();
  }
  try {
    progress('ui-supplier-return-three-bases');
    await close(); await nav('audit'); await fill(ui('company-form'), { name: 'UI Returns isolated company' }); await ui('company-submit').click();
    await ui('overview').waitFor({ state: 'visible' }); companyId = await ui('company-select').inputValue(); assert.notEqual(companyId, originalCompany);
    const customer = await party('RET-UI-C', 'customer'); const supplier = await party('RET-UI-S', 'supplier');
    await nav('cash'); await fill(ui('cash-account-form'), { name: 'Returns UI bank', kind: 'bank' }); await ui('cash-account-submit').click();
    await until(async () => (await ui('cash-accounts-table').innerText()).includes('Returns UI bank'), 'returns bank creation');
    bank = read('cash-accounts').find(value => value.name === 'Returns UI bank');
    await fill(ui('cash-account-form'), { name: 'Returns UI empty cash', kind: 'cash' }); await ui('cash-account-submit').click();
    await until(async () => (await ui('cash-accounts-table').innerText()).includes('Returns UI empty cash'), 'returns empty cash creation');
    emptyCash = read('cash-accounts').find(value => value.name === 'Returns UI empty cash');
    await stockTab('products'); await fill(ui('product-form'), { code: 'RET-UI', name: 'Returns UI İstanbul 🙂', unit: 'adet' }); await ui('product-submit').click();
    await until(async () => (await ui('products-table').innerText()).includes('RET-UI'), 'returns product creation');
    product = read('products').find(value => value.code === 'RET-UI');
    const funding = await invoice('sale', 'UI-RET-FUND', customer.id, '1', '100', '0', '2026-10-01', false);
    await payment(funding, '100', '2026-10-01', 'UI-RET-FUND-RECEIPT');
    const purchaseA = await invoice('purchase', 'UI-RET-BUY-A', supplier.id, '2', '5', '20', '2026-10-01');
    const purchaseB = await invoice('purchase', 'UI-RET-BUY-B', supplier.id, '2', '7', '20', '2026-10-01');
    await payment(purchaseA, '12', '2026-10-02', 'UI-RET-PAY-A');
    const receiptA = await fulfill('receipt', purchaseA, '2', '2026-10-02', 'UI-RET-RECEIPT-A');
    await fulfill('receipt', purchaseB, '2', '2026-10-02', 'UI-RET-RECEIPT-B');
    const supplierA = await supplierReturn(receiptA, '1', '2026-10-03', 'UI-RET-SUPPLIER-A');
    assert.deepEqual([supplierA.cost, supplierA.originalReceiptCost, supplierA.netCredit, supplierA.taxCredit, supplierA.valuationVariance, supplierA.allocationResidual],
      ['6.00', '5.00', '5.00', '1.00', '1.00', '0.00']);
    assert.equal(read('document', { id: purchaseA.id }).supplierCredit, '6.00'); assert.equal(read('overview').cashBalance, '88.00');
    await journalVisible(supplierA, { '320': ['6.00', '0.00'], '191': ['0.00', '1.00'], '153': ['0.00', '6.00'], '689': ['1.00', '0.00'] });
    regressions.push({ scenario: 'supplier-current-original-commercial-bases', companyId, productId: product.id, returnId: supplierA.id,
      currentCost: '6.00', originalReceiptCost: '5.00', netCredit: '5.00', taxCredit: '1.00', valuationVariance: '1.00', allocationResidual: '0.00', cashBeforeRefund: '88.00' });
    mark('Real supplier return displays and journals current cost M, original receipt C, commercial net/VAT and the separate 689/159 differences');

    progress('ui-refund-ambiguous-key-and-additional-return');
    const pattern = `**/api/companies/${companyId}/refunds`;
    const ambiguous = async route => {
      const request = route.request();
      if (request.method() !== 'POST' || request.postDataJSON().number !== 'UI-RET-REFUND-A1') { await route.continue(); return; }
      const headers = await request.allHeaders(); requests.push({ key: headers['idempotency-key'], body: request.postData() });
      if (requests.length === 1) {
        const actual = await route.fetch(); assert.equal(actual.status(), 201);
        const responseHeaders = actual.headers(); delete responseHeaders['content-length'];
        await route.fulfill({ status: 201, headers: responseHeaders, body: '{invalid-refund-json' });
      } else await route.continue();
    };
    await page.route(pattern, ambiguous);
    let refundA1;
    try {
      const form = await refundForm(purchaseA, supplierA, '2', '2026-10-04', 'UI-RET-REFUND-A1');
      await ui('refund-submit').click(); await visibleError(form, 'AMBIGUOUS_RESPONSE');
      const committed = read('refunds').filter(value => value.number === 'UI-RET-REFUND-A1'); assert.equal(committed.length, 1);
      await ui('refund-submit').click(); refundA1 = await postedRefund('UI-RET-REFUND-A1');
      assert.equal(refundA1.id, committed[0].id); assert.equal(requests.length, 2); assert.ok(requests[0].key);
      assert.equal(requests[1].key, requests[0].key); assert.equal(requests[1].body, requests[0].body);
      assert.equal(read('audit').filter(value => value.entityId === refundA1.id).length, 1);
      assert.equal(read('journals').filter(value => value.sourceId === refundA1.id).length, 1);
    } finally { await page.unroute(pattern, ambiguous); }
    const supplierB = await supplierReturn(receiptA, '0.500', '2026-10-05', 'UI-RET-SUPPLIER-B');
    assert.deepEqual([supplierB.cost, supplierB.originalReceiptCost, supplierB.creditTotal, supplierB.valuationVariance], ['3.00', '2.50', '3.00', '0.50']);
    assert.equal(read('document', { id: purchaseA.id }).supplierCredit, '7.00', 'Additional return is allowed after an active partial cash refund');
    const overflowForm = await refundForm(purchaseA, supplierA, '5', '2026-10-05', 'UI-RET-SOURCE-OVERFLOW');
    const beforeOverflow = { count: read('refunds').length, cash: read('overview').cashBalance };
    await ui('refund-submit').click(); await visibleError(overflowForm, 'REFUND_EXCEEDS_SOURCE');
    assert.deepEqual({ count: read('refunds').length, cash: read('overview').cashBalance }, beforeOverflow);
    const refundA2 = await postRefund(purchaseA, supplierA, '4', '2026-10-05', 'UI-RET-REFUND-A2');
    const refundB = await postRefund(purchaseA, supplierB, '3', '2026-10-05', 'UI-RET-REFUND-B');
    assert.equal(read('document', { id: purchaseA.id }).supplierCredit, '0.00'); assert.equal(read('overview').cashBalance, '97.00');
    regressions.push({ scenario: 'ambiguous-source-bound-refund-and-more-return', requests, refundIds: [refundA1.id, refundA2.id, refundB.id],
      replayedSourceCount: 1, replayedJournalCount: 1, replayedAuditCount: 1, additionalReturnId: supplierB.id,
      sourceBudgetRejected: 'REFUND_EXCEEDS_SOURCE', supplierRefundedAmount: '9.00', supplierCredit: '0.00', cash: '97.00' });
    mark('Malformed real refund success retries its exact key once; additional return after a partial refund remains valid while source caps prevent duplicate credit');

    progress('ui-customer-cash-caps-and-native-return-reports');
    const sale = await invoice('sale', 'UI-RET-SALE', customer.id, '1', '10', '20', '2026-10-06');
    await payment(sale, '12', '2026-10-06', 'UI-RET-SALE-RECEIPT');
    const delivery = await fulfill('delivery', sale, '1', '2026-10-06', 'UI-RET-DELIVERY');
    const customerA = await customerReturn(delivery, '0.500', '2026-10-07', 'UI-RET-CUSTOMER-A');
    assert.equal(customerA.creditTotal, '6.00'); assert.equal(read('overview').cashBalance, '109.00');
    const emptyForm = await refundForm(sale, customerA, '6', '2026-10-07', 'UI-RET-EMPTY-CASH', emptyCash.id);
    const beforeEmpty = read('refunds').length; await ui('refund-submit').click(); await visibleError(emptyForm, 'INSUFFICIENT_CASH');
    assert.equal(read('refunds').length, beforeEmpty); assert.equal(read('overview').cashBalance, '109.00');
    const customerRefundA = await postRefund(sale, customerA, '6', '2026-10-07', 'UI-RET-CUSTOMER-RF-A');
    const customerB = await customerReturn(delivery, '0.500', '2026-10-08', 'UI-RET-CUSTOMER-B');
    const beforeSourceInspection = { refunds: read('refunds').length, cash: read('overview').cashBalance };
    await openStock(customerA); assert.equal(await ui('refund-return-target').count(), 0, 'A exhausted source has no refund CTA even when another return has credit'); await close();
    await openStock(customerB); assert.equal(await ui('refund-return-target').count(), 1); await close();
    assert.deepEqual({ refunds: read('refunds').length, cash: read('overview').cashBalance }, beforeSourceInspection);
    const customerRefundB = await postRefund(sale, customerB, '6', '2026-10-08', 'UI-RET-CUSTOMER-RF-B');
    assert.equal(read('document', { id: sale.id }).customerCredit, '0.00'); assert.equal(read('overview').cashBalance, '97.00');
    const beforeExport = { journals: read('journals').length, audit: read('audit').length, refunds: read('refunds').length, cash: read('overview').cashBalance };
    const stockAll = await stockReport(null); assert.equal(stockAll.quantity, '2.500'); assert.equal(stockAll.value, '15.00');
    await nativeDownload('stock-ledger', stockAll, 'supplier-customer-current');
    const stockHistory = await stockReport('2026-10-03'); assert.equal(stockHistory.quantity, '3.000'); assert.equal(stockHistory.value, '18.00');
    await nativeDownload('stock-ledger', stockHistory, 'supplier-history');
    await scope(null);
    const cashAll = await cashReport(null); assert.equal(cashAll.balance, '97.00'); await nativeDownload('cash-ledger', cashAll, 'refund-cash-current');
    assert.ok([refundA1, refundA2, refundB, customerRefundA, customerRefundB].every(value => cashAll.rows.some(row => row.sourceId === value.id && row.journalId === value.journalId)));
    const cashHistory = await cashReport('2026-10-04'); assert.equal(cashHistory.balance, '90.00'); await nativeDownload('cash-ledger', cashHistory, 'refund-cash-history');
    assert.equal(cashHistory.rows.filter(row => row.sourceId === refundA1.id).length, 1);
    assert.equal(cashHistory.rows.filter(row => row.sourceId === refundA2.id).length, 0);
    await scope(null); assert.deepEqual({ journals: read('journals').length, audit: read('audit').length, refunds: read('refunds').length, cash: read('overview').cashBalance }, beforeExport);
    assert.deepEqual(unexpectedDownloads, []);
    regressions.push({ scenario: 'customer-cash-cap-and-native-return-refund-reports', companyId, productId: product.id,
      customerRefundIds: [customerRefundA.id, customerRefundB.id], unavailableSourceCTAAbsent: true, cashCapRejected: 'INSUFFICIENT_CASH',
      stockQuantity: '2.500', stockValue: '15.00', cashBalance: '97.00', files, readonlyCountsUnchanged: true });
    mark('Real customer refunds require cash and exact source credit; four native FA2 stock/FA1 cash files retain current and historical amounts, differences and source journals');

    progress('ui-refund-reversal-dependencies-history-role');
    await openStock(supplierA); await dialog.locator('[data-action="stock-reverse-confirm"]').click();
    await fill(ui('stock-reverse-form'), { date: '2026-10-09', reason: 'Blocked while cash refunds active' });
    await ui('stock-reverse-submit').click(); await visibleError(ui('stock-reverse-form'), 'ACTIVE_REFUNDS'); await close();
    await reverse(refundA1, 'REFUND_NOT_LATEST');
    for (const value of [customerRefundB, customerRefundA, refundB, refundA2, refundA1]) await reverse(value);
    assert.equal(read('overview').cashBalance, '100.00');
    assert.equal(read('document', { id: purchaseA.id }).supplierCredit, '9.00');
    assert.equal(read('document', { id: sale.id }).customerCredit, '12.00');
    await nav('overview'); await scope('2026-10-08'); await refundsTab(); await ui(`source-link-${customerRefundB.id}`).click(); await title(customerRefundB.number);
    assert.equal(await ui('refund-reverse-confirm').count(), 0);
    const old = read('refund', { id: customerRefundB.id, asOf: '2026-10-08' });
    assert.equal(old.status, 'posted'); assert.equal(old.currentStatus, 'reversed'); assert.equal(old.reversalDate, null); assert.equal(old.reversalJournalId, null);
    assert.equal(await ui('refund-form').count(), 0, 'Historical refund view exposes no write form'); await close(); await nav('overview'); await scope(null);
    assert.equal(service.verifyAll().ok, true);
    await page.locator('[data-action="logout"]').filter({ visible: true }).first().click(); await ui('login-form').waitFor({ state: 'visible' });
    await fill(ui('login-form'), { username: 'viewer@demo.local', password: 'Demo-2026!' }); await ui('login-submit').click(); await ui('overview').waitFor({ state: 'visible' });
    await refundsTab(); assert.equal(await ui('refund-form').count(), 0);
    const viewerCompanyId = await ui('company-select').inputValue();
    const viewer = service.getUser('viewer-user');
    const viewerRefunds = service.read(viewer, viewerCompanyId, 'refunds');
    assert.equal(await ui('company-select').locator(`option[value="${companyId}"]`).count(), 0, 'Viewer is not silently granted access to the admin-created returns company');
    if (viewerRefunds.length) assert.equal(await ui('refunds-table').locator('tbody tr').count(), viewerRefunds.length);
    else await page.getByRole('heading', { name: 'Henüz kasa iadesi yok', exact: true }).waitFor({ state: 'visible' });
    await stockTab('supplier-returns'); assert.equal(await ui('stock-supplier-return-form').count(), 0);
    await page.locator('[data-action="logout"]').filter({ visible: true }).first().click(); await ui('login-form').waitFor({ state: 'visible' });
    await fill(ui('login-form'), { username: 'admin@demo.local', password: 'Demo-2026!' }); await ui('login-submit').click(); await ui('overview').waitFor({ state: 'visible' });
    regressions.push({ scenario: 'refund-latest-and-active-source-dependencies-history-role', companyId,
      errors: ['ACTIVE_REFUNDS', 'REFUND_NOT_LATEST'], reversalOrder: [customerRefundB, customerRefundA, refundB, refundA2, refundA1].map(value => value.id),
      historicalStatus: 'posted', currentStatus: 'reversed', historicalReversalMetadataHidden: true, viewerControlsAbsent: true,
      viewerCompanyId, viewerRefundCount: viewerRefunds.length, privateReturnsCompanyAbsentFromViewerOptions: true,
      finalCash: '100.00', finalSupplierCredit: '9.00', finalCustomerCredit: '12.00' });
    mark('Real cash-refund reversals honor latest invoice/account and active-source dependencies, historical metadata boundaries and viewer restrictions');
    async function captureScreenshots(capture) {
      const previousCompany = await ui('company-select').inputValue();
      const previousScope = await ui('scope-as-of').inputValue();
      const screenshots = [];
      try {
        await close(); await page.setViewportSize({ width: 1440, height: 1000 });
        await ui('company-select').selectOption(companyId); await nav('overview'); await ui('overview').waitFor({ state: 'visible' });
        await scope('2026-10-08'); await openStock(supplierA);
        assert.equal(await ui('stock-detail-cost').innerText(), '6,00');
        assert.equal(await ui('stock-original-receipt-cost').innerText(), '5,00 TRY');
        assert.equal(await ui('stock-valuation-variance').innerText(), '1,00 TRY');
        assert.equal(await ui('stock-allocation-residual').innerText(), '0,00 TRY');
        assert.equal(await ui('stock-detail-credit').innerText(), '6,00');
        assert.equal(await dialog.locator('[data-action="stock-reverse-confirm"]').count(), 0);
        await capture('acceptance-supplier-return.png'); screenshots.push('acceptance-supplier-return.png');
        await close(); await refundsTab(); await ui(`source-link-${customerRefundB.id}`).click(); await title(customerRefundB.number);
        assert.equal(await ui('refund-detail-amount').innerText(), '6,00');
        assert.equal(await ui('refund-reverse-confirm').count(), 0);
        assert.equal(await dialog.locator(`[data-testid="journal-link-${customerRefundB.sourceReturnJournalId}"]`).count(), 1);
        await capture('acceptance-customer-refund.png'); screenshots.push('acceptance-customer-refund.png');
      } finally {
        await close(); await ui('company-select').selectOption(previousCompany); await nav('overview'); await ui('overview').waitFor({ state: 'visible' });
        await scope(previousScope || null);
      }
      return screenshots;
    }
    return { regressions, captureScreenshots };
  } finally {
    page.off('download', recordDownload); await close();
    if (await ui('company-select').count()) {
      await ui('company-select').selectOption(originalCompany); await nav('overview'); await ui('overview').waitFor({ state: 'visible' });
      if (await ui('scope-as-of').inputValue()) await ui('scope-reset').click();
    }
    assert.equal(path.dirname(path.resolve(downloadDirectory)), path.resolve(os.tmpdir()));
    assert.ok(path.basename(downloadDirectory).startsWith('finance-returns-download-'));
    await rm(downloadDirectory, { recursive: true, force: true });
  }
}
