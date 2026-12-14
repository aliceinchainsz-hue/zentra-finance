import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { renderAgingCsv, renderVatCsv, AGING_CSV_HEADERS, VAT_CSV_HEADERS } from '../src/core/report-csv.mjs';
import { reportCsvPath, readReportCsv } from '../public/report-csv-download.mjs';
import { cashflowFixture, cashflowHttpFixture, cashflowDocument, errorEnvelope, COMPANY } from './cashflow-helpers.mjs';
import { customerScenario, supplierScenario, supplierReturn } from './returns-helpers.mjs';

const cents = value => value.startsWith('-') ? -BigInt(value.slice(1).replace('.', '')) : BigInt(value.replace('.', ''));
const sum = (items, key) => items.reduce((total, item) => total + cents(item[key]), 0n);
const rateOf = (report, rate) => report.rates.find(row => row.taxRate === rate) ?? { outputVat: '0.00', inputVat: '0.00' };
const parse = text => text.replace(/^\uFEFF/u, '').trimEnd().split('\r\n').map(line => line.slice(1, -1).split('";"').map(cell => cell.replaceAll('""', '"')));

test('VAT summary splits each journal by the tax rates of its own source lines, reversals and returns included', async t => {
  const f = await cashflowFixture(t), scope = { from: '2026-10-01', asOf: '2026-10-31' };
  const before = f.read('vat-summary', scope);
  const posted = f.command('document.post', { kind: 'sale', number: 'VAT-RATE-SALE', date: '2026-10-02', dueDate: '2026-10-30', partyId: 'demo-customer',
    lines: [{ description: 'Synthetic line A', quantity: '1', unitPrice: '1000', taxRate: '20' }, { description: 'Synthetic line B', quantity: '1', unitPrice: '500', taxRate: '10' }] });
  cashflowDocument(f, { kind: 'purchase', number: 'VAT-RATE-BUY', net: '100', taxRate: '1', date: '2026-10-02', dueDate: '2026-10-30' });
  const after = f.read('vat-summary', scope);
  const sale = after.sources.find(source => source.sourceId === posted.id);
  assert.deepEqual(sale.rates.map(r => [r.taxRate, r.outputVat]), [['10.00', '50.00'], ['20.00', '200.00']]);
  const lineRates = f.read('document', { id: posted.id }).lines.map(line => line.taxRate);
  const r20 = lineRates.find(rate => cents(rateOf(after, rate).outputVat) - cents(rateOf(before, rate).outputVat) === 20000n);
  assert.ok(r20, 'output VAT for the 20 % lines is attributed to that rate');
  for (const report of [before, after]) {
    for (const key of ['outputVat', 'inputVat']) assert.equal(sum(report.rates, key), cents(report.totals[key]), 'rate rows add up to the totals');
    for (const source of report.sources) for (const key of ['outputVat', 'inputVat']) assert.equal(sum(source.rates, key), cents(source[key]));
  }
  assert.equal(after.rateRuleVersion, 'VAT-RATE-SOURCE-LINES-v1');
  f.command('document.reverse', { id: posted.id, date: '2026-10-05', reason: 'Synthetic rate reversal' });
  const reversed = f.read('vat-summary', scope);
  const reversal = reversed.sources.find(source => source.sourceType === 'document-reversal' && source.sourceId === posted.id);
  assert.deepEqual(reversal.rates.map(r => [r.taxRate, r.outputVat]), [['10.00', '-50.00'], ['20.00', '-200.00']]);
  assert.equal(reversed.rates.some(r => r.taxRate === null), before.rates.some(r => r.taxRate === null), 'no new unattributed amount');
});

test('commercial returns are split by the returned invoice lines', async t => {
  const f = await cashflowFixture(t);
  const customer = customerScenario(f, 'VATR'); const returned = customer.returned('1');
  const supplier = supplierScenario(f, 'VATS'); const back = supplierReturn(f, supplier.receiptA, '1', '2026-10-03', 'VAT-S-RET');
  const report = f.read('vat-summary', { from: '2026-10-01', asOf: '2026-10-31' });
  const customerReturn = report.sources.find(source => source.sourceId === returned.id), supplierBack = report.sources.find(source => source.sourceId === back.id);
  assert.ok(customerReturn && supplierBack);
  assert.ok(cents(customerReturn.outputVat) < 0n && customerReturn.rates.every(r => r.taxRate !== null));
  assert.ok(cents(supplierBack.inputVat) < 0n && supplierBack.rates.every(r => r.taxRate !== null));
  assert.equal(sum(customerReturn.rates, 'outputVat'), cents(customerReturn.outputVat));
  assert.equal(sum(supplierBack.rates, 'inputVat'), cents(supplierBack.inputVat));
});

const reportBase = { companyId: 'demo-company', currency: 'TRY', asOf: '2026-10-31', generatedAt: '2026-10-31T10:00:00.000Z', snapshotId: 'a'.repeat(64) };

test('aging CSV: BOM, quoted cells, decimal comma, formula-like text guarded with a TAB', () => {
  const party = { partyId: '=cmd|calc', partyName: '+Synthetic "Quoted" Co', current: '1.00', days1to30: '0.00', days31to60: '0.00', days61to90: '0.00', over90: '1234.50', total: '1235.50', oldestOverdueDays: 120, documentIds: ['d1', 'd2'] };
  const totals = { current: '1.00', days1to30: '0.00', days31to60: '0.00', days61to90: '0.00', over90: '1234.50', total: '1235.50' };
  const csv = renderAgingCsv({ ...reportBase, referenceDate: '2026-11-15', agingRuleVersion: 'AGING-DUE-BUCKETS-v1', receivables: { parties: [party], totals }, payables: { parties: [], totals: { ...totals, current: '0.00', over90: '0.00', total: '0.00' } }, customerCredits: '0.00', supplierCredits: '5.00' });
  const text = Buffer.concat(csv.chunks).toString('utf8');
  assert.ok(text.startsWith('\uFEFF'));
  const rows = parse(text);
  assert.deepEqual(rows[0], [...AGING_CSV_HEADERS]);
  const partyRow = rows.find(row => row[0] === 'CARİ');
  assert.equal(partyRow[AGING_CSV_HEADERS.indexOf('Cari Kimliği')], '\t=cmd|calc');
  assert.equal(partyRow[AGING_CSV_HEADERS.indexOf('Cari Adı')], '\t+Synthetic "Quoted" Co');
  assert.equal(partyRow[AGING_CSV_HEADERS.indexOf('90 Günden Fazla')], '1234,50');
  assert.equal(rows.filter(row => row[0] === 'TOPLAM').length, 2);
  assert.equal(rows.find(row => row[0] === 'KAPSAM')[AGING_CSV_HEADERS.indexOf('Tedarikçi İade Alacağı')], '5,00');
  assert.equal(csv.sha256, createHash('sha256').update(text).digest('hex'));
  assert.throws(() => renderAgingCsv({ ...reportBase, referenceDate: '2026-11-15', agingRuleVersion: 'x', receivables: { parties: [{ ...party, total: '1.5' }], totals }, payables: { parties: [], totals }, customerCredits: '0.00', supplierCredits: '0.00' }), { code: 'CSV_INVALID_INPUT' });
});

test('VAT CSV lists scope, months, rates (unattributed labelled) and per-rate sources', () => {
  const money = (o, i) => ({ outputVat: o, inputVat: i, netVat: '0.00' });
  const csv = renderVatCsv({ ...reportBase, from: null, vatRuleVersion: 'VAT-JOURNAL-191-391-v1', position: 'zero', totals: money('10.00', '10.00'),
    months: [{ month: '2026-10', ...money('10.00', '10.00'), journalCount: 2 }], rates: [{ taxRate: '20', ...money('10.00', '0.00'), journalCount: 1 }, { taxRate: null, ...money('0.00', '10.00'), journalCount: 1 }],
    sources: [{ month: '2026-10', date: '2026-10-02', journalId: 'j1', journalNumber: 'J-1', sourceType: 'document', sourceId: 's1', description: '@SUM(A1)', ...money('10.00', '0.00'), rates: [{ taxRate: '20', ...money('10.00', '0.00') }] }] });
  const rows = parse(Buffer.concat(csv.chunks).toString('utf8'));
  assert.deepEqual(rows[0], [...VAT_CSV_HEADERS]);
  assert.deepEqual(rows.slice(1).map(row => row[0]), ['KAPSAM', 'AY', 'ORAN', 'ORAN', 'KAYNAK']);
  assert.equal(rows[4][VAT_CSV_HEADERS.indexOf('KDV Oranı')], 'Eşleşmeyen');
  assert.equal(rows[5][VAT_CSV_HEADERS.indexOf('Açıklama')], '\t@SUM(A1)');
  assert.equal(csv.filename, 'vat-summary_demo-company_2026-10-31.csv');
});

test('HTTP CSV export for aging and VAT binds the on-screen snapshot and refuses bad requests', async t => {
  const f = await cashflowHttpFixture(t), viewer = await f.login('viewer@demo.local'), outsider = await f.login('outsider@demo.local');
  const base = '/api/companies/' + COMPANY;
  const list = (await f.request(base + '/settlement-list?asOf=2026-10-03&referenceDate=2026-10-20', { session: viewer })).data;
  const aging = await f.request(base + '/aging/export.csv?snapshot=' + list.snapshotId + '&asOf=2026-10-03&referenceDate=2026-10-20', { session: viewer });
  assert.equal(aging.status, 200);
  assert.equal(aging.headers.get('x-csv-report'), 'aging');
  assert.equal(aging.headers.get('x-csv-source-snapshot'), list.snapshotId);
  assert.equal(aging.headers.get('x-csv-sha256'), createHash('sha256').update(aging.bytes).digest('hex'));
  assert.match(aging.headers.get('content-disposition'), /attachment; filename="aging_demo-company_2026-10-03\.csv"/);
  const vat = (await f.request(base + '/vat-summary?asOf=2026-12-31', { session: viewer })).data;
  const vatCsv = await f.request(base + '/vat-summary/export.csv?snapshot=' + vat.snapshotId + '&asOf=2026-12-31', { session: viewer });
  assert.equal(vatCsv.status, 200); assert.equal(vatCsv.headers.get('x-csv-snapshot'), vat.snapshotId);
  assert.equal(parse(vatCsv.bytes.toString('utf8'))[0][0], 'Kayıt Türü');
  errorEnvelope(await f.request(base + '/vat-summary/export.csv?snapshot=' + 'b'.repeat(64) + '&asOf=2026-12-31', { session: viewer }), 409, 'REPORT_CHANGED');
  errorEnvelope(await f.request(base + '/vat-summary/export.csv?asOf=2026-12-31', { session: viewer }), 400, 'CSV_SNAPSHOT_REQUIRED');
  errorEnvelope(await f.request(base + '/aging/export.csv?snapshot=' + list.snapshotId + '&asOf=2026-10-03&partyId=x', { session: viewer }), 400, 'CSV_QUERY');
  errorEnvelope(await f.request(base + '/vat-summary/export.csv?snapshot=' + vat.snapshotId + '&asOf=2026-12-31&asOf=2026-12-30', { session: viewer }), 400, 'CSV_QUERY');
  errorEnvelope(await f.request(base + '/aging/export.csv', { session: viewer, method: 'POST', body: {} }), 405, 'METHOD_NOT_ALLOWED');
  const denied = await f.request(base + '/vat-summary/export.csv?snapshot=' + vat.snapshotId + '&asOf=2026-12-31', { session: outsider });
  assert.ok([403, 404].includes(denied.status));
  assert.equal((await f.request(base + '/vat-summary/export.csv?snapshot=' + vat.snapshotId)).status, 401);
});

test('browser helpers build the export path and verify the downloaded file', async () => {
  const snapshotId = 'c'.repeat(64);
  assert.equal(reportCsvPath('demo company', 'aging', { snapshotId, asOf: '2026-10-03', referenceDate: '2026-10-20' }), '/api/companies/demo%20company/aging/export.csv?snapshot=' + snapshotId + '&asOf=2026-10-03&referenceDate=2026-10-20');
  assert.equal(reportCsvPath('c1', 'vat-summary', { snapshotId, from: null, asOf: null }), '/api/companies/c1/vat-summary/export.csv?snapshot=' + snapshotId);
  assert.throws(() => reportCsvPath('c1', 'trial-balance', { snapshotId }));
  assert.throws(() => reportCsvPath('c1', 'aging', { snapshotId: 'x' }));
  const bytes = Buffer.from('\uFEFF"a"\r\n');
  const headers = { 'content-type': 'text/csv; charset=utf-8', 'x-csv-report': 'vat-summary', 'x-csv-bytes': String(bytes.length), 'x-csv-sha256': createHash('sha256').update(bytes).digest('hex'), 'x-csv-snapshot': snapshotId, 'content-disposition': 'attachment; filename="vat-summary_c1_all.csv"' };
  const digest = async value => createHash('sha256').update(value).digest();
  const ok = await readReportCsv(new Response(bytes, { headers }), { resource: 'vat-summary', snapshotId, digest });
  assert.equal(ok.filename, 'vat-summary_c1_all.csv');
  await assert.rejects(readReportCsv(new Response(bytes, { headers: { ...headers, 'x-csv-sha256': '0'.repeat(64) } }), { resource: 'vat-summary', snapshotId, digest }), /özeti/);
  await assert.rejects(readReportCsv(new Response(bytes, { headers: { ...headers, 'x-csv-snapshot': 'd'.repeat(64) } }), { resource: 'vat-summary', snapshotId, digest }), /eşleşmiyor/);
  await assert.rejects(readReportCsv(new Response(JSON.stringify({ error: { code: 'REPORT_CHANGED', message: 'Rapor değişti.' } }), { status: 409, headers: { 'content-type': 'application/json' } }), { resource: 'vat-summary', snapshotId, digest }), /REPORT_CHANGED/);
});
