import test from 'node:test';
import assert from 'node:assert/strict';
import { renderStockCsv } from '../src/core/stock-csv.mjs';
import { readStockCsvResponse } from '../public/stock-csv-download.mjs';
import { stockHttpFixture, COMPANY } from './stock-helpers.mjs';
import { STOCK_HEADERS, assertStockCsv } from './stock-csv-helpers.mjs';
import { sha256Bytes } from './csv-helpers.mjs';

const scope = { companyId: COMPANY, companyName: 'Sentetik şirket', currency: 'TRY', asOf: null,
  generatedAt: '2026-10-03T00:00:00.000Z', ruleVersion: 'TRY-LINE-HALF-UP-v1', costRuleVersion: 'STOCK-MWA-HALF-UP-v1',
  scope: 'All posted financial dates', snapshotId: 'a'.repeat(64), productId: 'csv-product', productCode: 'CSV-STOCK',
  name: 'Türkçe "stok"; İstanbul 🙂', unit: 'adet' };
function row(index, kind, before, delta, after, beforeValue, deltaValue, afterValue, extra = {}) {
  return { id: `stock-line-${index}`, lineNo: 1, productId: scope.productId, productCode: scope.productCode,
    productName: scope.name, unit: scope.unit, date: '2026-10-03', kind, sourceType: 'stock-movement',
    movementId: `stock-movement-${index}`, sourceId: `stock-movement-${index}`, number: `CSV-${index}`,
    documentId: 'csv-invoice', documentLineId: 'csv-invoice-line', deliveryId: null, deliveryLineId: null,
    journalId: `stock-journal-${index}`, sourceJournalId: 'original-invoice-journal', reversalMovementId: null,
    quantityBefore: before, quantityDelta: delta, quantityAfter: after, quantityBalance: after,
    valueBefore: beforeValue, valueDelta: deltaValue, valueAfter: afterValue, valueBalance: afterValue,
    netCredit: '0.00', taxCredit: '0.00', receiptId: null, receiptLineId: null,
    originalReceiptCost: '0.00', valuationVariance: '0.00', allocationResidual: '0.00', ...extra };
}
function report() {
  return { ...scope, quantity: '2.000', value: '10.00', unitCost: '5.0000', rows: [
    row(1, 'receipt', '0.000', '2.000', '2.000', '0.00', '10.00', '10.00'),
    row(2, 'delivery', '2.000', '-1.000', '1.000', '10.00', '-5.00', '5.00'),
    row(3, 'customer-return', '1.000', '1.000', '2.000', '5.00', '5.00', '10.00', {
      deliveryId: 'stock-movement-2', deliveryLineId: 'stock-line-2', netCredit: '10.00', taxCredit: '2.00',
    }),
  ] };
}
function encode(records) { return Buffer.from('\uFEFF' + records.map(record => record.map(cell => `"${cell.replaceAll('"', '""')}"`).join(';')).join('\r\n') + '\r\n', 'utf8'); }
function headers(bytes, snapshot = scope.snapshotId, extras = {}) {
  return { 'Content-Type': 'text/csv; charset=utf-8', 'Content-Disposition': `attachment; filename="stock-ledger_${COMPANY}_all.csv"`,
    'Content-Length': String(bytes.length), 'X-CSV-Bytes': String(bytes.length), 'X-CSV-SHA256': sha256Bytes(bytes),
    'X-CSV-Profile': 'FA-STOCK-CSV-2', 'X-CSV-Report': 'stock-ledger', 'X-CSV-Company': COMPANY,
    'X-CSV-As-Of': 'all', 'X-CSV-Dimension': scope.productId, 'X-CSV-Snapshot': snapshot, ...extras };
}
const context = { companyId: COMPANY, report: 'stock-ledger', asOf: null, snapshotId: scope.snapshotId,
  dimensionId: scope.productId, productCode: scope.productCode, productName: scope.name, unit: scope.unit, costRuleVersion: scope.costRuleVersion };
const invalid = error => error.code === 'CSV_INVALID_RESPONSE';

test('stock CSV separates scope from movements and preserves precision, Unicode, physical returns and zero-cost journal references', () => {
  const source = report();
  const rendered = renderStockCsv(source);
  const bytes = Buffer.concat(rendered.chunks);
  assert.equal(rendered.byteLength, bytes.length); assert.equal(rendered.sha256, sha256Bytes(bytes));
  const parsed = assertStockCsv(bytes, source);
  assert.equal(parsed.rows[0]['Ürün Adı'], source.name);
  assert.equal(parsed.rows[3]['Hareket Türü'], 'customer-return');
  assert.equal(parsed.rows[3]['İade Vergi Kredisi'], '2,00');
  const empty = { ...source, quantity: '0.000', value: '0.00', unitCost: '0.0000', rows: [], asOf: '1900-01-01' };
  assert.equal(assertStockCsv(Buffer.concat(renderStockCsv(empty).chunks), empty).rows.length, 1);
  const risky = { ...empty, name: '=SUM(1;2) "İstanbul"\n🙂' };
  const riskRows = assertStockCsv(Buffer.concat(renderStockCsv(risky).chunks), risky).rows;
  assert.equal(riskRows[0]['Ürün Adı'], '\t' + risky.name, 'The declared TAB guard preserves quoted/newline Unicode literally');
  const largeRow = row(1, 'receipt', '0.000', '9007199254740.993', '9007199254740.993', '0.00', '900719925.47', '900719925.47');
  const large = { ...source, quantity: '9007199254740.993', value: '900719925.47', unitCost: '0.0001', rows: [largeRow] };
  const largeRows = assertStockCsv(Buffer.concat(renderStockCsv(large).chunks), large).rows;
  assert.equal(largeRows[0]['Son Stok Miktarı'], '\t9007199254740,993');
  assert.equal(largeRows[1]['Miktar Değişimi'], '\t9007199254740,993');
  const zero = { ...source, quantity: '0.001', value: '0.00', unitCost: '0.0000', rows: [
    row(1, 'receipt', '0.000', '0.001', '0.001', '0.00', '0.00', '0.00', { journalId: null }),
  ] };
  assert.equal(assertStockCsv(Buffer.concat(renderStockCsv(zero).chunks), zero).rows[1]['Mali Fiş Kimliği'], '');
  for (const tampered of [
    { ...source, value: '9.99' },
    { ...source, rows: [{ ...source.rows[0], valueAfter: '9.99' }, ...source.rows.slice(1)] },
    { ...source, rows: [{ ...source.rows[0], journalId: null }, ...source.rows.slice(1)] },
    { ...source, rows: [{ ...source.rows[0], productId: 'foreign-product' }, ...source.rows.slice(1)] },
    { ...source, rows: [{ ...source.rows[0], quantityDelta: 2 }, ...source.rows.slice(1)] },
    { ...source, name: 'Broken\u0000name' },
  ]) assert.throws(() => renderStockCsv(tampered), error => error.code === 'CSV_INVALID_INPUT' && error.status === 400);
  assert.throws(() => renderStockCsv(source, { maxRecords: 3 }), error => error.code === 'CSV_EXPORT_TOO_LARGE' && error.status === 413);
  assert.throws(() => renderStockCsv(source, { maxBytes: bytes.length - 1 }), error => error.code === 'CSV_EXPORT_TOO_LARGE' && error.status === 413);
});

test('stock browser CSV validation rejects wrong scope, coherent corrupt records, truncated bodies and aborts without confirming a download', async () => {
  // Assemble the accepted wire bytes independently of the application formatter.
  const common = ['KAPSAM', 'FA-STOCK-CSV-2', 'TAB_PREFIX_FOR_RISKY_TEXT', 'DECIMAL_COMMA_LARGE_EXACT_TEXT_TAB',
    'stock-ledger', COMPANY, scope.companyName, 'TRY', 'all', scope.scope, scope.generatedAt, scope.ruleVersion, scope.snapshotId];
  const dimension = [scope.productId, scope.productCode, scope.name, scope.unit, scope.costRuleVersion, 'TASLAK'];
  const records = [STOCK_HEADERS, [...common, ...dimension, ...Array(17).fill(''), '1,000', '5,00', '5,0000', '', '', '', '', ''],
    ['HAREKET', ...common.slice(1), ...dimension, '2026-10-03', 'receipt', 'stock-receipt', 'CSV-RECEIPT', 'invoice', 'invoice-line',
      '', '', 'stock-journal', 'original-invoice-journal', '', '1,000', '1,000', '5,00', '5,00', '0,00', '0,00', '', '', '', '', '', '0,00', '0,00', '0,00'],
  ];
  const bytes = encode(records);
  const good = await readStockCsvResponse(new Response(bytes, { headers: headers(bytes) }), context);
  assert.deepEqual(Buffer.from(good.bytes), bytes);
  for (const changed of [
    { 'X-CSV-Profile': 'FA-CSV-1' }, { 'X-CSV-Company': 'foreign-company' },
    { 'X-CSV-Dimension': 'foreign-product' }, { 'X-CSV-Snapshot': 'b'.repeat(64) }, { 'X-CSV-As-Of': '2026-10-04' },
    { 'X-CSV-SHA256': '0'.repeat(64) },
  ]) await assert.rejects(readStockCsvResponse(new Response(bytes, { headers: headers(bytes, scope.snapshotId, changed) }), context), invalid);
  for (const change of [record => { record[2][20] = 'return'; }, record => { record[2][27] = ''; },
    record => { record[2][31] = '2,000'; }, record => { record[1][36] = '2,000'; }]) {
    const altered = structuredClone(records); change(altered); const bad = encode(altered);
    await assert.rejects(readStockCsvResponse(new Response(bad, { headers: headers(bad) }), context), invalid,
      'A coherently rehashed 200 response must still satisfy the stock record invariants');
  }
  await assert.rejects(readStockCsvResponse(new Response(bytes.subarray(0, bytes.length - 3), { headers: headers(bytes) }), context), invalid);
  const abort = new AbortController(); abort.abort();
  await assert.rejects(readStockCsvResponse(new Response(bytes, { headers: headers(bytes) }), { ...context, signal: abort.signal }), error => error.name === 'AbortError');
  let cancelled = false;
  const oversized = new Response(new ReadableStream({ start(controller) { controller.enqueue(bytes); }, cancel() { cancelled = true; } }),
    { headers: headers(bytes, scope.snapshotId, { 'X-CSV-Bytes': String(bytes.length + 1), 'Content-Length': String(bytes.length + 1) }) });
  await assert.rejects(readStockCsvResponse(oversized, { ...context, maxBytes: bytes.length }), error => error.code === 'CSV_TOO_LARGE');
  assert.equal(cancelled, true, 'Rejected oversized streams are cancelled');
});

test('real HTTP stock exports are read-only scoped snapshots with exact current, historical and empty source records', async t => {
  const f = await stockHttpFixture(t);
  const session = await f.login(); const viewer = await f.login('viewer@demo.local'); const outsider = await f.login('outsider@demo.local');
  const admin = f.service.getUser('admin-user');
  const command = (action, input, key) => f.service.command(admin, COMPANY, action, input, key ?? crypto.randomUUID());
  const product = command('product.create', { code: 'HTTP-CSV-STOCK', name: '=CSV "İstanbul"; 🙂', unit: 'adet' });
  const buy = command('document.post', { kind: 'purchase', number: 'HTTP-STOCK-CSV-BUY', partyId: 'demo-supplier', date: '2026-10-01', dueDate: '2026-10-31',
    lines: [{ productId: product.id, description: 'Synthetic CSV stock buy', quantity: '2', unitPrice: '5', taxRate: '0' }] });
  const buyLine = f.service.read(admin, COMPANY, 'document', { id: buy.id }).lines[0];
  command('stock.receipt.post', { documentId: buy.id, number: 'HTTP-STOCK-CSV-RECEIPT', date: '2026-10-02', lines: [{ documentLineId: buyLine.id, quantity: '2' }] });
  const sale = command('document.post', { kind: 'sale', number: 'HTTP-STOCK-CSV-SALE', partyId: 'demo-customer', date: '2026-10-03', dueDate: '2026-10-31',
    lines: [{ productId: product.id, description: 'Synthetic CSV stock sale', quantity: '1', unitPrice: '10', taxRate: '20' }] });
  const saleLine = f.service.read(admin, COMPANY, 'document', { id: sale.id }).lines[0];
  const delivery = command('stock.delivery.post', { documentId: sale.id, number: 'HTTP-STOCK-CSV-DELIVERY', date: '2026-10-03', lines: [{ documentLineId: saleLine.id, quantity: '1' }] });
  const read = params => f.service.read(admin, COMPANY, 'stock-ledger', { productId: product.id, ...params });
  const url = report => `/api/companies/${COMPANY}/stock-ledger/export.csv?${new URLSearchParams({ productId: product.id, snapshot: report.snapshotId, ...(report.asOf ? { asOf: report.asOf } : {}) })}`;
  const before = { journals: f.service.read(admin, COMPANY, 'journals').length, audit: f.service.read(admin, COMPANY, 'audit').length,
    quantity: read().quantity, value: read().value };
  for (const asOf of [undefined, '2026-10-02', '1900-01-01']) {
    const report = read(asOf ? { asOf } : {});
    const result = await f.request(url(report), { session: viewer });
    assert.equal(result.status, 200, JSON.stringify(result.data));
    for (const [header, value] of Object.entries({ 'x-csv-profile': 'FA-STOCK-CSV-2', 'x-csv-report': 'stock-ledger', 'x-csv-company': COMPANY,
      'x-csv-as-of': report.asOf ?? 'all', 'x-csv-dimension': product.id, 'x-csv-snapshot': report.snapshotId,
      'x-csv-bytes': String(result.bytes.length), 'content-length': String(result.bytes.length), 'x-csv-sha256': sha256Bytes(result.bytes) })) assert.equal(result.headers.get(header), value);
    const parsed = assertStockCsv(result.bytes, report);
    assert.equal(parsed.rows[0]['Ürün Adı'], '\t' + product.name);
    const client = await readStockCsvResponse(new Response(result.bytes, { headers: result.headers }), { companyId: COMPANY,
      dimensionId: product.id, snapshotId: report.snapshotId, asOf: report.asOf, productCode: report.productCode, productName: report.name });
    assert.deepEqual(Buffer.from(client.bytes), result.bytes);
  }
  assert.deepEqual({ journals: f.service.read(admin, COMPANY, 'journals').length, audit: f.service.read(admin, COMPANY, 'audit').length,
    quantity: read().quantity, value: read().value }, before);
  const stale = read();
  command('stock.return.post', { deliveryId: delivery.id, number: 'HTTP-STOCK-CSV-RETURN', date: '2026-10-04', reason: 'Synthetic CSV snapshot update',
    lines: [{ deliveryLineId: delivery.lines[0].id, quantity: '0.500' }] });
  const changed = await f.request(url(stale), { session });
  assert.equal(changed.status, 409); assert.equal(changed.data.error.code, 'REPORT_CHANGED');
  assert.equal(changed.headers.get('content-disposition'), null);
  const current = read(); assert.notEqual(current.snapshotId, stale.snapshotId);
  assertStockCsv((await f.request(url(current), { session })).bytes, current);
  const denied = await f.request(url(current), { session: outsider });
  assert.equal(denied.status, 403); assert.equal(denied.data.error.code, 'FORBIDDEN');
  assert.equal(denied.headers.get('x-csv-sha256'), null);
  for (const query of [`productId=${product.id}`, `productId=${product.id}&snapshot=${current.snapshotId}&unexpected=1`,
    `productId=${product.id}&productId=${product.id}&snapshot=${current.snapshotId}`, `productId=foreign&snapshot=${current.snapshotId}`]) {
    const response = await f.request(`/api/companies/${COMPANY}/stock-ledger/export.csv?${query}`, { session });
    assert.ok([400, 404].includes(response.status)); assert.ok(response.data.error.code);
    assert.equal(response.headers.get('x-csv-profile'), null); assert.equal(response.headers.get('content-disposition'), null);
  }
  assert.throws(() => f.service.read(admin, COMPANY, 'stock-ledger', { productId: product.id }, { maxSourceRows: 0 }),
    error => error.code === 'CSV_EXPORT_TOO_LARGE' && error.status === 413);
  assert.equal(f.service.verifyAll().ok, true);
});
