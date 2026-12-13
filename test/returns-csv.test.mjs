import test from 'node:test';
import assert from 'node:assert/strict';
import { renderStockCsv } from '../src/core/stock-csv.mjs';
import { readStockCsvResponse } from '../public/stock-csv-download.mjs';
import { parseCsvBytes, csvObjects, sha256Bytes } from './csv-helpers.mjs';

// Expected wire labels and client fixtures are independent of both production
// header constants and the formatter. Rehashing altered bodies below proves
// rejection by semantic validation rather than an obsolete integrity header.
const FIRST_39 = [
  'Kayıt Türü', 'CSV Profili', 'Metin Koruması', 'Tutar Profili', 'Rapor',
  'Şirket Kimliği', 'Şirket Adı', 'Para Birimi', 'Finans Tarihi Kesiti', 'Tarih Kapsamı',
  'Üretim Zamanı', 'Kural Sürümü', 'Rapor Anlık Görüntüsü',
  'Ürün Kimliği', 'Ürün Kodu', 'Ürün Adı', 'Ölçü Birimi', 'Maliyet Kuralı', 'Kural Durumu',
  'İşlem Tarihi', 'Hareket Türü', 'Stok Hareket Kimliği', 'Hareket Numarası',
  'Kaynak Belge Kimliği', 'Kaynak Belge Satırı', 'Kaynak Teslim Kimliği', 'Kaynak Teslim Satırı',
  'Mali Fiş Kimliği', 'Kaynak Belge Fişi', 'Ters Hareket Kimliği',
  'Miktar Değişimi', 'Hareket Sonrası Miktar', 'Stok Değeri Değişimi', 'Hareket Sonrası Stok Değeri',
  'İade Net Kredisi', 'İade Vergi Kredisi', 'Son Stok Miktarı', 'Son Stok Değeri', 'Birim Maliyet',
];
const RETURN_HEADERS = [
  'Kaynak Alış Kabul Kimliği', 'Kaynak Alış Kabul Satırı', 'Özgün Alış Kabul Maliyet Payı',
  'İade Değerleme Farkı', 'İade Tahsis Kalıntısı',
];
const HEADERS = [...FIRST_39, ...RETURN_HEADERS];
const scope = {
  companyId: 'returns-csv-company', companyName: 'Sentetik iade şirketi', currency: 'TRY',
  asOf: null, scope: 'All posted financial dates', generatedAt: '2026-10-03T06:00:00.000Z',
  ruleVersion: 'TRY-LINE-HALF-UP-v1', costRuleVersion: 'STOCK-MWA-HALF-UP-v1',
  snapshotId: 'a'.repeat(64), productId: 'returns-csv-product', productCode: 'RET-CSV',
  name: 'İade "İstanbul"; 🙂', unit: 'adet',
};
const context = {
  companyId: scope.companyId, companyName: scope.companyName, report: 'stock-ledger', asOf: null,
  snapshotId: scope.snapshotId, dimensionId: scope.productId, productCode: scope.productCode,
  productName: scope.name, unit: scope.unit, costRuleVersion: scope.costRuleVersion,
  scope: scope.scope, ruleVersion: scope.ruleVersion,
};
const inputInvalid = error => error.code === 'CSV_INVALID_INPUT' && error.status === 400;
const responseInvalid = error => error.code === 'CSV_INVALID_RESPONSE';

function row(id, kind, quantityBefore, quantityDelta, quantityAfter, valueBefore, valueDelta, valueAfter, extra = {}) {
  return {
    id, lineNo: 1, productId: scope.productId, productCode: scope.productCode, productName: scope.name, unit: scope.unit,
    movementId: `m-${id}`, sourceId: `m-${id}`, sourceType: 'stock-movement', number: `RET-${id}`, kind, date: '2026-10-01',
    documentId: 'purchase-a', documentLineId: 'purchase-a-line', sourceJournalId: 'purchase-a-journal', journalId: `j-${id}`,
    deliveryId: null, deliveryLineId: null, receiptId: null, receiptLineId: null, originalLineId: null, reversalMovementId: null,
    quantityBefore, quantityDelta, quantityAfter, quantityBalance: quantityAfter,
    valueBefore, valueDelta, valueAfter, valueBalance: valueAfter, netCredit: '0.00', taxCredit: '0.00',
    originalReceiptCost: '0.00', valuationVariance: '0.00', allocationResidual: '0.00', ...extra,
  };
}
function returnReport(negativeVariance = false) {
  const source = negativeVariance
    ? { receiptId: 'm-b', receiptLineId: 'b', documentId: 'purchase-b', documentLineId: 'purchase-b-line', sourceJournalId: 'purchase-b-journal' }
    : { receiptId: 'm-a', receiptLineId: 'a' };
  return { ...scope, quantity: '2.000', value: '4.00', unitCost: '2.0000', rows: [
    row('a', 'receipt', '0.000', '1.000', '1.000', '0.00', '1.00', '1.00'),
    row('b', 'receipt', '1.000', '1.000', '2.000', '1.00', '3.00', '4.00', {
      date: '2026-10-02', documentId: 'purchase-b', documentLineId: 'purchase-b-line', sourceJournalId: 'purchase-b-journal',
    }),
    row('s', 'supplier-return', '2.000', '-0.500', '1.500', '4.00', '-1.00', '3.00', {
      ...source, date: '2026-10-03', reversalMovementId: 'm-r', taxCredit: '0.10',
      netCredit: negativeVariance ? '1.49' : '0.51', originalReceiptCost: negativeVariance ? '1.50' : '0.50',
      valuationVariance: negativeVariance ? '-0.50' : '0.50', allocationResidual: negativeVariance ? '0.01' : '-0.01',
    }),
    row('r', 'reversal', '1.500', '0.500', '2.000', '3.00', '1.00', '4.00', {
      ...source, date: '2026-10-04', originalLineId: 's', taxCredit: '-0.10',
      netCredit: negativeVariance ? '-1.49' : '-0.51', originalReceiptCost: negativeVariance ? '-1.50' : '-0.50',
      valuationVariance: negativeVariance ? '0.50' : '-0.50', allocationResidual: negativeVariance ? '-0.01' : '0.01',
    }),
  ] };
}
function wire(records) {
  return Buffer.from('\uFEFF' + records.map(record => record.map(cell => `"${cell.replaceAll('"', '""')}"`).join(';')).join('\r\n') + '\r\n', 'utf8');
}
function response(records, responseContext = context) {
  const bytes = wire(records);
  return new Response(bytes, { headers: {
    'Content-Type': 'text/csv; charset=utf-8',
    'Content-Disposition': `attachment; filename="stock-ledger_${responseContext.companyId}_${responseContext.asOf ?? 'all'}.csv"`,
    'Content-Length': String(bytes.length), 'X-CSV-Bytes': String(bytes.length), 'X-CSV-SHA256': sha256Bytes(bytes),
    'X-CSV-Profile': 'FA-STOCK-CSV-2', 'X-CSV-Report': 'stock-ledger', 'X-CSV-Company': responseContext.companyId,
    'X-CSV-As-Of': responseContext.asOf ?? 'all', 'X-CSV-Dimension': responseContext.dimensionId,
    'X-CSV-Snapshot': responseContext.snapshotId,
  } });
}
function manualRecords() {
  const common = ['FA-STOCK-CSV-2', 'TAB_PREFIX_FOR_RISKY_TEXT', 'DECIMAL_COMMA_LARGE_EXACT_TEXT_TAB',
    'stock-ledger', scope.companyId, scope.companyName, 'TRY', 'all', scope.scope, scope.generatedAt, scope.ruleVersion, scope.snapshotId];
  const product = [scope.productId, scope.productCode, scope.name, scope.unit, scope.costRuleVersion, 'TASLAK'];
  const prefix = type => [type, ...common, ...product];
  return [HEADERS,
    [...prefix('KAPSAM'), ...Array(17).fill(''), '2,000', '4,00', '2,0000', '', '', '', '', ''],
    [...prefix('HAREKET'), '2026-10-01', 'receipt', 'm-a', 'RET-a', 'purchase-a', 'purchase-a-line', '', '',
      'j-a', 'purchase-a-journal', '', '1,000', '1,000', '1,00', '1,00', '0,00', '0,00', '', '', '', '', '', '0,00', '0,00', '0,00'],
    [...prefix('HAREKET'), '2026-10-02', 'receipt', 'm-b', 'RET-b', 'purchase-b', 'purchase-b-line', '', '',
      'j-b', 'purchase-b-journal', '', '1,000', '2,000', '3,00', '4,00', '0,00', '0,00', '', '', '', '', '', '0,00', '0,00', '0,00'],
    [...prefix('HAREKET'), '2026-10-03', 'supplier-return', 'm-s', 'RET-s', 'purchase-a', 'purchase-a-line', '', '',
      'j-s', 'purchase-a-journal', 'm-r', '-0,500', '1,500', '-1,00', '3,00', '0,51', '0,10', '', '', '', 'm-a', 'a', '0,50', '0,50', '-0,01'],
    [...prefix('HAREKET'), '2026-10-04', 'reversal', 'm-r', 'RET-r', 'purchase-a', 'purchase-a-line', '', '',
      'j-r', 'purchase-a-journal', '', '0,500', '2,000', '1,00', '4,00', '-0,51', '-0,10', '', '', '', 'm-a', 'a', '-0,50', '-0,50', '0,01'],
  ];
}

test('supplier CSV exposes positive and negative valuation differences, exact inverse credits and historical cutoff without a future reversal link', () => {
  for (const negative of [false, true]) {
    const report = returnReport(negative);
    const rendered = renderStockCsv(report);
    const bytes = Buffer.concat(rendered.chunks);
    assert.equal(rendered.sha256, sha256Bytes(bytes));
    const records = parseCsvBytes(bytes), rows = csvObjects(records);
    assert.deepEqual(rows[3] && RETURN_HEADERS.map(header => rows[3][header]), negative
      ? ['m-b', 'b', '1,50', '-0,50', '0,01'] : ['m-a', 'a', '0,50', '0,50', '-0,01']);
    assert.deepEqual(RETURN_HEADERS.map(header => rows[4][header]), negative
      ? ['m-b', 'b', '-1,50', '0,50', '-0,01'] : ['m-a', 'a', '-0,50', '-0,50', '0,01']);
    assert.equal(rows[3]['İade Net Kredisi'], negative ? '1,49' : '0,51');
    assert.equal(rows[4]['İade Net Kredisi'], negative ? '-1,49' : '-0,51');
    assert.equal(rows[4]['İade Vergi Kredisi'], '-0,10');
    const historical = { ...report, asOf: '2026-10-03', quantity: '1.500', value: '3.00', unitCost: '2.0000',
      rows: report.rows.slice(0, 3).map(item => ({ ...item, reversalMovementId: null })) };
    const historicalRows = csvObjects(parseCsvBytes(Buffer.concat(renderStockCsv(historical).chunks)));
    assert.equal(historicalRows.length, 4);
    assert.equal(historicalRows[0]['Finans Tarihi Kesiti'], '2026-10-03');
    assert.equal(historicalRows[0]['Son Stok Miktarı'], '1,500');
    assert.equal(historicalRows[0]['Son Stok Değeri'], '3,00');
    assert.equal(historicalRows[3]['Ters Hareket Kimliği'], '');
  }
});

test('C/V/R-only supplier effects require journals while a completely zero financial effect permits null journals', () => {
  const report = { ...scope, quantity: '100.400', value: '0.01', unitCost: '0.0001', rows: [
    row('a', 'receipt', '0.000', '1.000', '1.000', '0.00', '0.01', '0.01'),
    row('b', 'receipt', '1.000', '100.000', '101.000', '0.01', '0.00', '0.01', { journalId: null }),
    row('s', 'supplier-return', '101.000', '-0.600', '100.400', '0.01', '0.00', '0.01', {
      receiptId: 'm-a', receiptLineId: 'a', originalReceiptCost: '0.01', valuationVariance: '-0.01', allocationResidual: '0.01',
    }),
  ] };
  const csv = csvObjects(parseCsvBytes(Buffer.concat(renderStockCsv(report).chunks)));
  assert.deepEqual(['Stok Değeri Değişimi', 'İade Net Kredisi', 'İade Vergi Kredisi'].map(header => csv[3][header]), ['0,00', '0,00', '0,00']);
  assert.deepEqual(RETURN_HEADERS.slice(2).map(header => csv[3][header]), ['0,01', '-0,01', '0,01']);
  report.rows[2].journalId = null;
  assert.throws(() => renderStockCsv(report), inputInvalid);
  Object.assign(report.rows[2], { originalReceiptCost: '0.00', valuationVariance: '0.00', allocationResidual: '0.00' });
  const noEffect = csvObjects(parseCsvBytes(Buffer.concat(renderStockCsv(report).chunks)));
  assert.equal(noEffect[3]['Mali Fiş Kimliği'], '');
  assert.equal(noEffect[2]['Mali Fiş Kimliği'], '', 'A zero-cost receipt also retains its legitimate null journal');
});

test('FA2 keeps the literal first39 fields and always44 cells, rejects missing explicit new amounts and malformed row widths', async () => {
  const report = returnReport();
  const records = parseCsvBytes(Buffer.concat(renderStockCsv(report).chunks));
  assert.deepEqual(records[0].slice(0, 39), FIRST_39);
  assert.deepEqual(records[0], HEADERS);
  for (const record of records) assert.equal(record.length, 44);
  assert.deepEqual(records[1].slice(39), Array(5).fill(''));
  for (const record of records.slice(2)) assert.deepEqual(record.slice(36, 39), ['', '', '']);
  assert.deepEqual(records[2].slice(39), ['', '', '0,00', '0,00', '0,00']);
  for (const index of [0, 2, 3]) for (const field of ['originalReceiptCost', 'valuationVariance', 'allocationResidual']) {
    const missing = structuredClone(report); delete missing.rows[index][field];
    assert.throws(() => renderStockCsv(missing), inputInvalid, `${field} cannot silently default to zero`);
  }
  const good = manualRecords();
  await readStockCsvResponse(response(good), context);
  for (const mutate of [items => items[4].pop(), items => items[1].push(''), items => { items[2][41] = ''; },
    items => { items[0][39] = 'Kabul Kimliği'; }]) {
    const bad = structuredClone(good); mutate(bad);
    await assert.rejects(readStockCsvResponse(response(bad), context), responseInvalid);
  }
});

test('client rejects coherently rehashed bad supplier references, C/V/R and journals, missing visible inverses and balanced but incorrect inverse quantities', async () => {
  const good = manualRecords();
  const accepted = await readStockCsvResponse(response(good), context);
  assert.deepEqual(Buffer.from(accepted.bytes), wire(good), 'Accepted wire fixture was not produced by the application formatter');
  const corruptions = [
    ['missing receipt', items => { items[4][39] = ''; }],
    ['wrong inverse receipt line', items => { items[5][40] = 'other-receipt-line'; }],
    ['supplier has delivery source', items => { items[4][25] = 'delivery'; }],
    ['wrong inverse source journal', items => { items[5][28] = 'other-invoice-journal'; }],
    ['incorrect variance identity', items => { items[4][42] = '0,49'; }],
    ['nonzero legacy return fields', items => { items[2][43] = '0,01'; }],
    ['missing nonzero original journal', items => { items[4][27] = ''; }],
    ['missing nonzero inverse journal', items => { items[5][27] = ''; }],
    ['both rows satisfy own identities but inverse net/residual differs', items => { items[4][34] = '0,52'; items[4][43] = '-0,02'; }],
    ['balanced inverse quantity and corrected ending cost', items => {
      items[5][30] = '0,400'; items[5][31] = '1,900'; items[1][36] = '1,900'; items[1][38] = '2,1053';
    }],
    ['balanced inverse value and corrected variance/ending cost', items => {
      items[5][32] = '0,99'; items[5][33] = '3,99'; items[5][42] = '-0,49'; items[1][37] = '3,99'; items[1][38] = '1,9950';
    }],
    ['balanced final state but missing visible inverse', items => {
      items.pop(); items[1][36] = '1,500'; items[1][37] = '3,00'; items[1][38] = '2,0000';
    }],
  ];
  for (const [name, mutate] of corruptions) {
    const changed = structuredClone(good); mutate(changed);
    await assert.rejects(readStockCsvResponse(response(changed), context), responseInvalid, name);
  }
  const cvrOnly = structuredClone(good);
  cvrOnly.pop();
  Object.assign(cvrOnly[1], { 36: '100,400', 37: '0,01', 38: '0,0001' });
  Object.assign(cvrOnly[2], { 32: '0,01', 33: '0,01' });
  Object.assign(cvrOnly[3], { 27: '', 30: '100,000', 31: '101,000', 32: '0,00', 33: '0,01' });
  Object.assign(cvrOnly[4], { 29: '', 30: '-0,600', 31: '100,400', 32: '0,00', 33: '0,01',
    34: '0,00', 35: '0,00', 41: '0,01', 42: '-0,01', 43: '0,01' });
  await readStockCsvResponse(response(cvrOnly), context);
  cvrOnly[4][27] = '';
  await assert.rejects(readStockCsvResponse(response(cvrOnly), context), responseInvalid,
    'C/V/R-only effects require a journal even when stock value change and commercial credits are zero');
  const zero = structuredClone(good);
  zero.splice(3);
  Object.assign(zero[1], { 36: '0,000', 37: '0,00', 38: '0,0000' });
  Object.assign(zero[2], { 27: '', 29: 'm-zero-inverse', 32: '0,00', 33: '0,00' });
  const inverse = [...zero[2]];
  Object.assign(inverse, { 20: 'reversal', 21: 'm-zero-inverse', 22: 'ZERO-INVERSE', 29: '', 30: '-1,000', 31: '0,000' });
  zero.push(inverse);
  await readStockCsvResponse(response(zero), context);
  zero[3][27] = 'invented-zero-effect-journal';
  await assert.rejects(readStockCsvResponse(response(zero), context), responseInvalid,
    'A zero-effect inverse cannot claim a journal when its original has none');
});
