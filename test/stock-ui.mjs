import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, writeFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { assertStockCsv } from './stock-csv-helpers.mjs';
import { exactCents, journalIsBalanced } from './stock-helpers.mjs';

// All stock setup and mutations use visible controls. Direct service calls below
// only read persisted state after those actions; they never post acceptance data.
export async function runStockRegressions({ page, service, artifacts, mark, progress,
  ui, nav, fill, selectNamed, until, close }) {
  const originalCompany = await ui('company-select').inputValue();
  const admin = service.getUser('admin-user');
  const dialog = page.locator('#detail-dialog');
  const regressions = [];
  const nativeFiles = [];
  const downloadDirectory = await mkdtemp(path.join(os.tmpdir(), 'finance-stock-download-'));
  const runId = randomUUID();
  const outputDirectory = path.join(artifacts, 'stock-downloads', runId);
  await mkdir(outputDirectory, { recursive: true });
  let companyId;
  const read = (resource, params = {}) => service.read(admin, companyId, resource, params);
  const title = number => dialog.getByRole('heading', { name: number, exact: true }).waitFor({ state: 'visible' });
  const actualRequests = [];
  let expectDownload = false;
  const unexpectedDownloads = [];
  const recordDownload = download => { if (!expectDownload) unexpectedDownloads.push(download.suggestedFilename()); };
  page.on('download', recordDownload);
  async function stockTab(tab) {
    await close(); await nav('stock'); await ui(`stock-tab-${tab}`).click();
    await until(async () => await ui(`stock-tab-${tab}`).getAttribute('aria-selected') === 'true', `stock ${tab} tab loaded`);
    await page.locator('#content .loading').waitFor({ state: 'hidden' });
  }
  async function movementByNumber(number) {
    await title(number);
    const matches = read('stock-movements').filter(source => source.number === number);
    assert.equal(matches.length, 1);
    return read('stock-movement', { id: matches[0].id });
  }
  async function visibleError(form, code) {
    await until(async () => (await form.locator('.form-error').innerText()).includes(code), `visible stock ${code}`);
  }
  async function createParty(code, name, kind) {
    await nav('parties'); await fill(ui('party-form'), { code, name, kind }); await ui('party-submit').click();
    await until(async () => (await ui('parties-table').innerText()).includes(code), `stock party ${code}`);
    return read('parties').find(party => party.code === code);
  }
  async function invoice(kind, number, partyId, quantity, unitPrice, taxRate, date) {
    await close(); await nav('documents'); await ui('document-form').waitFor({ state: 'visible' });
    await fill(ui('document-form'), { kind, number, partyId, date, dueDate: '2026-10-31' });
    await fill(ui('document-form').locator('[data-line]').first(), { productId: product.id,
      description: `Synthetic ${number}`, quantity, unitPrice, taxRate });
    await ui('document-submit').click(); await title(number);
    const matches = read('documents').filter(source => source.number === number); assert.equal(matches.length, 1);
    const detail = read('document', { id: matches[0].id });
    assert.equal(detail.lines[0].productId, product.id); await close(); return detail;
  }
  async function fulfill(kind, document, quantity, number, date) {
    await stockTab('fulfillment');
    await ui('stock-fulfillment-kind').selectOption(kind);
    await until(async () => await ui('stock-fulfillment-form').getAttribute('data-kind') === kind, `stock ${kind} form loaded`);
    await ui('stock-document').selectOption(document.id);
    const quantityInput = ui(`stock-quantity-${document.lines[0].id}`);
    await quantityInput.waitFor({ state: 'visible' });
    await fill(ui('stock-fulfillment-form'), { number, date }); await quantityInput.fill(quantity);
    await ui('stock-fulfillment-submit').click(); const movement = await movementByNumber(number);
    assert.equal(movement.kind, kind); assert.equal(movement.sourceJournalId, document.journalId);
    await close(); return movement;
  }
  async function returnForm(delivery, quantity, number, date) {
    await stockTab('returns'); await ui('stock-delivery').selectOption(delivery.id);
    const quantityInput = ui(`stock-return-quantity-${delivery.lines[0].id}`);
    await quantityInput.waitFor({ state: 'visible' });
    const form = ui('stock-return-form'); await fill(form, { number, date, reason: 'UI stock customer return' });
    await quantityInput.fill(quantity); return form;
  }
  async function visibleJournal(movement, expected) {
    await stockTab('products'); await ui(`stock-source-link-${movement.id}`).click(); await title(movement.number);
    assert.equal(await ui('stock-detail-cost').innerText(), movement.cost.replace('.', ','));
    await dialog.locator(`[data-testid="journal-link-${movement.journalId}"]`).click();
    const journal = read('journal', { id: movement.journalId }); await title(journal.number);
    const rows = await dialog.locator('[data-testid="journal-lines"] tbody tr').evaluateAll(elements => elements.map(row => ({
      accountCode: row.querySelector('td .mono').textContent.trim(),
      debit: row.querySelectorAll('td')[2].textContent.trim(), credit: row.querySelectorAll('td')[3].textContent.trim(),
    })));
    const rendered = Object.fromEntries(rows.map(row => [row.accountCode, [row.debit.replaceAll('.', '').replace(',', '.'), row.credit.replaceAll('.', '').replace(',', '.')]]));
    assert.deepEqual(rendered, expected, 'Rendered stock journal has the physical/cost/commercial account effects');
    assert.equal(journalIsBalanced(journal), rows.reduce((sum, row) => sum + exactCents(row.debit.replaceAll('.', '').replace(',', '.')), 0n));
    await close();
  }
  async function showLedger(asOf) {
    await stockTab('ledger'); await ui('stock-ledger-product').selectOption(product.id); await ui('stock-ledger-submit').click();
    await ui('stock-ledger-quantity').waitFor({ state: 'visible' });
    if (asOf) { await ui('scope-as-of').fill(asOf); await ui('scope-apply').click(); }
    else if (await ui('scope-as-of').inputValue()) await ui('scope-reset').click();
    await until(async () => await ui('scope-as-of').inputValue() === (asOf ?? ''), 'stock cutoff is applied');
    await page.locator('#content .loading').waitFor({ state: 'hidden' });
    await until(() => ui('csv-download').isEnabled(), 'stock report CSV becomes ready');
    const report = read('stock-ledger', { productId: product.id, ...(asOf ? { asOf } : {}) });
    assert.equal(await ui('stock-ledger-quantity').innerText(), report.quantity.replace('.', ','));
    assert.equal(await ui('stock-ledger-value').innerText(), report.value.replace('.', ','));
    return report;
  }
  async function download(report, label) {
    expectDownload = true; let file;
    try { const event = page.waitForEvent('download', { timeout: 10000 }); await ui('csv-download').click(); file = await event; }
    finally { expectDownload = false; }
    assert.equal(file.suggestedFilename(), `stock-ledger_${companyId}_${report.asOf ?? 'all'}.csv`);
    const target = path.join(downloadDirectory, `${nativeFiles.length}-${label}.csv`); await file.saveAs(target);
    assert.equal(await file.failure(), null); const bytes = await readFile(target);
    const parsed = assertStockCsv(bytes, report);
    assert.equal(parsed.rows[0]['Ürün Adı'], '\t' + product.name, 'The actual risky Unicode product name is preserved with its declared TAB guard');
    const artifactName = `${nativeFiles.length}-${label}.csv`; await writeFile(path.join(outputDirectory, artifactName), bytes, { flag: 'wx' });
    const evidence = { label, companyId, productId: product.id, asOf: report.asOf, quantity: report.quantity,
      value: report.value, unitCost: report.unitCost, snapshotId: report.snapshotId, sha256: parsed.sha256,
      byteLength: bytes.length, recordCount: parsed.rows.length, filename: file.suggestedFilename(), artifact: `stock-downloads/${runId}/${artifactName}` };
    nativeFiles.push(evidence); await until(() => ui('csv-download').isEnabled(), 'stock native download completed'); return evidence;
  }
  async function reverseMovement(movement, expectedError) {
    await stockTab('products'); await ui(`stock-source-link-${movement.id}`).click(); await title(movement.number);
    await dialog.locator('[data-action="stock-reverse-confirm"]').click(); const form = ui('stock-reverse-form');
    await fill(form, { date: '2026-10-08', reason: `UI reversal ${movement.number}` }); await ui('stock-reverse-submit').click();
    if (expectedError) { await visibleError(form, expectedError); await close(); return; }
    await until(() => read('stock-movement', { id: movement.id }).status === 'reversed', 'stock reversal committed');
    const result = read('stock-movement', { id: movement.id });
    await until(async () => (await dialog.innerText()).includes(result.reversalMovementId), 'actual reversal stock source opened');
    assert.equal(result.status, 'reversed'); assert.ok(result.reversalMovementId);
    const reversal = read('stock-movement', { id: result.reversalMovementId });
    assert.equal(reversal.reversalOf, movement.id);
    assert.equal(reversal.lines[0].quantityDelta, (movement.lines[0].quantityDelta.startsWith('-') ? movement.lines[0].quantityDelta.slice(1) : '-' + movement.lines[0].quantityDelta));
    if (result.reversalJournalId) assert.equal(read('journal', { id: result.reversalJournalId }).reversalOf, movement.journalId);
    await close(); return result;
  }

  let product;
  try {
    progress('ui-stock-isolated-company-and-costing');
    await close(); await nav('audit'); await fill(ui('company-form'), { name: 'UI Stock isolated company' }); await ui('company-submit').click();
    await ui('overview').waitFor({ state: 'visible' }); companyId = await ui('company-select').inputValue();
    assert.notEqual(companyId, originalCompany); assert.equal(read('overview').cashBalance, '0.00');
    const customer = await createParty('STOCK-UI-C', 'Stock UI customer', 'customer');
    const supplier = await createParty('STOCK-UI-S', 'Stock UI supplier', 'supplier');
    await nav('cash'); await fill(ui('cash-account-form'), { name: 'Stock UI bank', kind: 'bank' }); await ui('cash-account-submit').click();
    await until(async () => (await ui('cash-accounts-table').innerText()).includes('Stock UI bank'), 'stock synthetic bank');
    const bank = read('cash-accounts').find(account => account.name === 'Stock UI bank');
    await stockTab('products'); await fill(ui('product-form'), { code: 'STOCK-UI', name: '=Stock "İstanbul"; 🙂', unit: 'adet' }); await ui('product-submit').click();
    await until(async () => (await ui('products-table').innerText()).includes('STOCK-UI'), 'stock product UI creation');
    product = read('products').find(item => item.code === 'STOCK-UI'); assert.ok(product?.id);
    const purchaseA = await invoice('purchase', 'UI-STOCK-BUY-A', supplier.id, '3', '0.3333', '0', '2026-10-01');
    const receiptA1 = await fulfill('receipt', purchaseA, '1', 'UI-STOCK-RECEIPT-A1', '2026-10-01');
    const receiptA2 = await fulfill('receipt', purchaseA, '2', 'UI-STOCK-RECEIPT-A2', '2026-10-02');
    const purchaseB = await invoice('purchase', 'UI-STOCK-BUY-B', supplier.id, '2', '0.5555', '0', '2026-10-03');
    const receiptB = await fulfill('receipt', purchaseB, '2', 'UI-STOCK-RECEIPT-B', '2026-10-03');
    assert.deepEqual([receiptA1.cost, receiptA2.cost, receiptB.cost], ['0.33', '0.67', '1.11']);
    const sale = await invoice('sale', 'UI-STOCK-SALE', customer.id, '5', '10', '20', '2026-10-03');
    const delivery = await fulfill('delivery', sale, '1.001', 'UI-STOCK-DELIVERY', '2026-10-04');
    assert.equal(delivery.cost, '0.42');
    const current = read('stock-ledger', { productId: product.id }); assert.equal(current.quantity, '3.999'); assert.equal(current.value, '1.69');
    await visibleJournal(receiptB, { '153': ['1.11', '0.00'], '159': ['0.00', '1.11'] });
    await visibleJournal(delivery, { '621': ['0.42', '0.00'], '153': ['0.00', '0.42'] });
    regressions.push({ scenario: 'stock-partial-receipts-and-weighted-delivery', companyId, productId: product.id,
      receipts: [receiptA1, receiptA2, receiptB].map(value => ({ id: value.id, quantity: value.lines[0].quantity, cost: value.cost, journalId: value.journalId })),
      deliveryId: delivery.id, deliveryCost: '0.42', quantity: '3.999', value: '1.69', physicalAndCostJournalsVisible: true });
    mark('Isolated company stock UI posts partial receipts and an exact weighted-average delivery with visible 153/159/621 journals');

    progress('ui-stock-commercial-return-retry');
    await nav('payments'); await fill(ui('payment-form'), { documentId: sale.id, cashAccountId: bank.id,
      date: '2026-10-04', amount: '60', number: 'UI-STOCK-FULL-RECEIPT' }); await ui('payment-submit').click(); await title('UI-STOCK-FULL-RECEIPT'); await close();
    const pattern = '**/api/companies/*/stock-returns';
    const routeHandler = async route => {
      if (route.request().method() !== 'POST' || route.request().postDataJSON().number !== 'UI-STOCK-RETURN-A') { await route.continue(); return; }
      const headers = await route.request().allHeaders(); actualRequests.push({ key: headers['idempotency-key'], body: route.request().postData() });
      if (actualRequests.length === 1) { const actual = await route.fetch(); assert.equal(actual.status(), 201);
        const responseHeaders = actual.headers(); delete responseHeaders['content-length']; await route.fulfill({ status: 201, headers: responseHeaders, body: '{bad-stock-return-json' }); }
      else await route.continue();
    };
    await page.route(pattern, routeHandler);
    let returnA;
    try {
      const form = await returnForm(delivery, '0.500', 'UI-STOCK-RETURN-A', '2026-10-05');
      await ui('stock-return-submit').click(); await visibleError(form, 'AMBIGUOUS_RESPONSE');
      returnA = read('stock-movements').find(source => source.number === 'UI-STOCK-RETURN-A'); assert.ok(returnA);
      await ui('stock-return-submit').click(); returnA = await movementByNumber('UI-STOCK-RETURN-A'); await close();
      assert.equal(actualRequests.length, 2); assert.ok(actualRequests[0].key);
      assert.equal(actualRequests[1].key, actualRequests[0].key); assert.equal(actualRequests[1].body, actualRequests[0].body);
    } finally { await page.unroute(pattern, routeHandler); }
    await returnForm(delivery, '0.501', 'UI-STOCK-RETURN-B', '2026-10-06'); await ui('stock-return-submit').click();
    const returnB = await movementByNumber('UI-STOCK-RETURN-B');
    assert.equal(await ui('stock-detail-credit').innerText(), '6,01'); await close();
    assert.deepEqual([returnA.cost, returnB.cost, returnA.creditTotal, returnB.creditTotal], ['0.21', '0.21', '6.00', '6.01']);
    const creditDocument = read('document', { id: sale.id }); assert.equal(creditDocument.outstanding, '-12.01'); assert.equal(creditDocument.customerCredit, '12.01');
    assert.equal(read('overview').cashBalance, '60.00');
    await nav('documents'); await ui('documents-list-tab').click(); await ui(`source-link-${sale.id}`).click(); await title(sale.number);
    assert.equal(await ui('document-customer-credit').innerText(), '12,01 TRY');
    assert.equal(await dialog.locator('[data-action="pay-document"]').count(), 0, 'A customer credit cannot offer another collection');
    await close();
    assert.equal(read('stock-movements').filter(source => source.number === 'UI-STOCK-RETURN-A').length, 1);
    assert.equal(read('audit').filter(event => event.entityId === returnA.id).length, 1);
    await visibleJournal(returnB, { '153': ['0.21', '0.00'], '621': ['0.00', '0.21'], '600': ['5.01', '0.00'], '391': ['1.00', '0.00'], '120': ['0.00', '6.01'] });
    regressions.push({ scenario: 'stock-return-credit-and-ambiguous-retry', requests: actualRequests, deliveryId: delivery.id,
      returns: [returnA, returnB].map(value => ({ id: value.id, cost: value.cost, netCredit: value.netCredit, taxCredit: value.taxCredit, creditTotal: value.creditTotal, journalId: value.journalId })),
      customerCredit: '12.01', cashBalance: '60.00', replayedSourceCount: 1, replayedAuditCount: 1 });
    mark('Real stock returns restore original cost and VAT/net credit; a malformed success retries its actual key once without a duplicate or cash refund');

    progress('ui-stock-native-csv');
    const beforeExport = { journals: read('journals').length, audit: read('audit').length, cash: read('overview').cashBalance };
    for (const [asOf, label, quantity, value] of [[null, 'stock-all', '5.000', '2.11'], ['2026-10-04', 'stock-historical', '3.999', '1.69'], ['1900-01-01', 'stock-empty', '0.000', '0.00']]) {
      const report = await showLedger(asOf); assert.equal(report.quantity, quantity); assert.equal(report.value, value); await download(report, label);
    }
    await showLedger(null);
    assert.deepEqual({ journals: read('journals').length, audit: read('audit').length, cash: read('overview').cashBalance }, beforeExport);
    assert.deepEqual(unexpectedDownloads, []);
    regressions.push({ scenario: 'native-stock-csv-current-historical-empty', companyId, productId: product.id, files: nativeFiles,
      independentWireParsing: true, readonlyCountsUnchanged: true });
    mark('Three native stock CSV downloads match exact current, historical and empty product snapshots with cost/credit/source references');

    progress('ui-stock-reversal-history-and-role');
    await reverseMovement(delivery, 'STOCK_DEPENDENCY');
    await reverseMovement(receiptA1, 'STOCK_NOT_LATEST');
    for (const movement of [returnB, returnA, delivery, receiptB, receiptA2, receiptA1]) await reverseMovement(movement);
    const reversed = await showLedger(null); assert.equal(reversed.quantity, '0.000'); assert.equal(reversed.value, '0.00');
    const historical = await showLedger('2026-10-06'); assert.equal(historical.quantity, '5.000'); assert.equal(historical.value, '2.11');
    assert.equal(await ui('product-form').count(), 0); assert.equal(await ui('stock-fulfillment-form').count(), 0);
    await ui(`stock-source-link-${returnB.id}`).click(); await title(returnB.number);
    assert.equal(await dialog.locator('[data-action="stock-reverse-confirm"]').count(), 0, 'Historical stock sources do not expose mutations');
    assert.equal(read('stock-movement', { id: returnB.id, asOf: '2026-10-06' }).status, 'posted'); await close();
    await ui('scope-reset').click();
    assert.equal(read('document', { id: sale.id }).outstanding, '0.00'); assert.equal(read('overview').cashBalance, '60.00');
    assert.equal(service.verifyAll().ok, true);
    await page.locator('[data-action="logout"]').filter({ visible: true }).first().click(); await ui('login-form').waitFor({ state: 'visible' });
    await fill(ui('login-form'), { username: 'viewer@demo.local', password: 'Demo-2026!' }); await ui('login-submit').click(); await ui('overview').waitFor({ state: 'visible' });
    await nav('stock');
    for (const name of ['product-form', 'stock-fulfillment-form', 'stock-return-form']) assert.equal(await ui(name).count(), 0);
    await page.locator('[data-action="logout"]').filter({ visible: true }).first().click(); await ui('login-form').waitFor({ state: 'visible' });
    await fill(ui('login-form'), { username: 'admin@demo.local', password: 'Demo-2026!' }); await ui('login-submit').click(); await ui('overview').waitFor({ state: 'visible' });
    regressions.push({ scenario: 'stock-reversal-dependencies-history-and-viewer', companyId, productId: product.id,
      dependencyErrors: ['STOCK_DEPENDENCY', 'STOCK_NOT_LATEST'], reversalOrder: [returnB, returnA, delivery, receiptB, receiptA2, receiptA1].map(value => value.id),
      currentQuantity: '0.000', currentValue: '0.00', historicalQuantity: '5.000', historicalValue: '2.11', cashUnchanged: '60.00', viewerControlsAbsent: true });
    mark('Stock reversals honor return/latest dependencies, preserve historical quantities and leave viewer/date scopes without mutation controls');
    async function captureScreenshots(capture) {
      const filenames = [];
      const previousCompany = await ui('company-select').inputValue();
      try {
        await close(); await page.setViewportSize({ width: 1440, height: 1000 });
        await ui('company-select').selectOption(companyId);
        await page.locator('#content .loading').waitFor({ state: 'hidden' });
        const report = await showLedger('2026-10-06');
        assert.equal(report.quantity, '5.000'); assert.equal(report.value, '2.11');
        await capture('acceptance-stock-ledger.png'); filenames.push('acceptance-stock-ledger.png');
        await ui(`stock-source-link-${returnB.id}`).click(); await title(returnB.number);
        assert.equal(await ui('stock-detail-credit').innerText(), '6,01');
        assert.equal(await dialog.locator('[data-action="stock-reverse-confirm"]').count(), 0);
        await capture('acceptance-stock-return.png'); filenames.push('acceptance-stock-return.png');
      } finally {
        await close(); await ui('company-select').selectOption(previousCompany);
        await nav('overview'); if (await ui('scope-as-of').inputValue()) await ui('scope-reset').click();
      }
      return filenames;
    }
    return { regressions, captureScreenshots };
  } finally {
    page.off('download', recordDownload);
    await close();
    if (await ui('company-select').count()) {
      await ui('company-select').selectOption(originalCompany); await ui('overview').waitFor({ state: 'visible' });
      if (await ui('scope-as-of').inputValue()) await ui('scope-reset').click();
    }
    assert.equal(path.dirname(path.resolve(downloadDirectory)), path.resolve(os.tmpdir()));
    assert.ok(path.basename(downloadDirectory).startsWith('finance-stock-download-'));
    await rm(downloadDirectory, { recursive: true, force: true });
  }
}
