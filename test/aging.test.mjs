import test from 'node:test';
import assert from 'node:assert/strict';
import { deriveAging, agingBucket, AGING_BUCKETS } from '../public/aging.mjs';
import { renderAgingSection } from '../public/aging-ui.mjs';
import { cashflowFixture, cashflowHttpFixture, cashflowDocument, cashflowPayment, cashflowCounts, financialFingerprint, errorEnvelope, assertReportHash, COMPANY } from './cashflow-helpers.mjs';

const row = (documentId, { kind = 'sale', partyId = 'p1', partyName = 'Synthetic Party', outstanding = '10.00', dueStatus = 'overdue', overdueDays = 1, settlementStatus = 'open', status = 'posted' } = {}) =>
  ({ documentId, kind, partyId, partyName, outstanding, dueStatus, overdueDays: dueStatus === 'overdue' ? overdueDays : 0, settlementStatus, status });

test('aging buckets follow the documented day boundaries', () => {
  assert.deepEqual(AGING_BUCKETS.map(bucket => bucket.key), ['current', 'days1to30', 'days31to60', 'days61to90', 'over90']);
  assert.equal(agingBucket(row('a', { dueStatus: 'future' })), 'current');
  assert.equal(agingBucket(row('a', { dueStatus: 'due' })), 'current');
  for (const [days, key] of [[1, 'days1to30'], [30, 'days1to30'], [31, 'days31to60'], [60, 'days31to60'], [61, 'days61to90'], [90, 'days61to90'], [91, 'over90'], [400, 'over90']])
    assert.equal(agingBucket(row('a', { overdueDays: days })), key, String(days));
  assert.throws(() => agingBucket(row('a', { dueStatus: 'none' })), { code: 'VALIDATION' });
  assert.throws(() => agingBucket({ ...row('a'), overdueDays: 0 }), { code: 'VALIDATION' });
});

test('deriveAging groups open rows per party, keeps credits as totals and reconciles with the list totals', () => {
  const rows = [
    row('s1', { outstanding: '100.00', dueStatus: 'future' }), row('s2', { outstanding: '20.50', overdueDays: 45 }),
    row('s3', { partyId: 'p2', partyName: 'Second Synthetic Party', outstanding: '300.00', overdueDays: 120 }),
    row('s4', { outstanding: '-5.00', settlementStatus: 'credit', dueStatus: 'none' }),
    row('s5', { outstanding: '0.00', settlementStatus: 'reversed', status: 'reversed', dueStatus: 'none' }),
    row('b1', { kind: 'purchase', partyId: 'v1', partyName: 'Synthetic Vendor', outstanding: '75.25', overdueDays: 10 }),
  ];
  const list = { rows, totals: { receivables: '420.50', payables: '75.25', customerCredits: '5.00', supplierCredits: '0.00' } };
  const aging = deriveAging(list);
  assert.deepEqual(aging.receivables.totals, { current: '100.00', days1to30: '0.00', days31to60: '20.50', days61to90: '0.00', over90: '300.00', total: '420.50' });
  assert.deepEqual(aging.receivables.parties.map(p => [p.partyId, p.total, p.oldestOverdueDays, p.documentIds]), [['p2', '300.00', 120, ['s3']], ['p1', '120.50', 45, ['s1', 's2']]]);
  assert.equal(aging.receivables.documentCount, 3);
  assert.deepEqual(aging.payables.totals, { current: '0.00', days1to30: '75.25', days31to60: '0.00', days61to90: '0.00', over90: '0.00', total: '75.25' });
  assert.equal(aging.customerCredits, '5.00');
  assert.throws(() => deriveAging({ rows, totals: { ...list.totals, receivables: '420.49' } }), { code: 'VALIDATION' });
  assert.throws(() => deriveAging({ rows: [row('x', { outstanding: '1.5' })], totals: list.totals }), { code: 'VALIDATION' });
});

test('service aging report is read-only, snapshot-hashed and matches the settlement list', async t => {
  const f = await cashflowFixture(t);
  const params = { asOf: '2026-10-03', referenceDate: '2026-12-31' };
  const before = f.read('aging', params);
  const old = cashflowDocument(f, { number: 'AGING-OLD', net: '1000', taxRate: '0', dueDate: '2026-10-01' });
  cashflowPayment(f, old, { amount: '400', number: 'AGING-OLD-PAY' });
  cashflowDocument(f, { number: 'AGING-RECENT', net: '50', taxRate: '0', dueDate: '2026-12-15' });
  cashflowDocument(f, { kind: 'purchase', number: 'AGING-BUY', net: '80', taxRate: '0', dueDate: '2027-01-10' });
  const counts = cashflowCounts(f.service), fingerprint = financialFingerprint(f.service);
  const report = f.read('aging', params), list = f.read('settlement-list', params);
  assert.deepEqual(cashflowCounts(f.service), counts); assert.equal(financialFingerprint(f.service), fingerprint);
  assertReportHash(report);
  assert.equal(report.settlementSnapshotId, list.snapshotId);
  assert.equal(report.receivables.totals.total, list.totals.receivables);
  assert.equal(report.payables.totals.total, list.totals.payables);
  const cents = value => BigInt(value.replace('.', ''));
  const delta = (side, key) => cents(report[side].totals[key]) - cents(before[side].totals[key]);
  assert.equal(delta('receivables', 'over90'), 60000n, 'old invoice: 1000 - 400 paid, 91 days overdue');
  assert.equal(delta('receivables', 'days1to30'), 5000n, 'recent invoice is 16 days overdue');
  assert.equal(delta('payables', 'current'), 8000n);
  assert.equal(report.snapshotId, f.read('aging', params).snapshotId, 'same sources give the same snapshot id');
  assert.throws(() => f.read('aging', { asOf: '2026-10-03', referenceDate: '2026-10-02' }), { code: 'VALIDATION' });
  assert.throws(() => f.read('aging', { asOf: '2026-10-03', partyId: 'x' }), { code: 'VALIDATION' });
  assert.throws(() => f.service.read(f.outsider, COMPANY, 'aging', params), error => ['FORBIDDEN', 'UNAUTHENTICATED'].includes(error.code));
});

test('HTTP aging route: viewer may read; bad parameters, sub paths and writes are refused', async t => {
  const f = await cashflowHttpFixture(t), viewer = await f.login('viewer@demo.local'), outsider = await f.login('outsider@demo.local');
  const base = '/api/companies/' + COMPANY + '/aging';
  const ok = await f.request(base + '?asOf=2026-10-03&referenceDate=2026-10-20', { session: viewer });
  assert.equal(ok.status, 200, JSON.stringify(ok.data)); assertReportHash(ok.data);
  assert.equal(ok.data.agingRuleVersion, 'AGING-DUE-BUCKETS-v1');
  for (const suffix of ['', '?asOf=2026-10-03&asOf=2026-10-04', '?asOf=2026-10-03&partyId=x', '?asOf=2026-02-30'])
    errorEnvelope(await f.request(base + suffix, { session: viewer }), 400, 'VALIDATION');
  errorEnvelope(await f.request(base + '/x?asOf=2026-10-03', { session: viewer }), 404, 'NOT_FOUND');
  errorEnvelope(await f.request(base, { session: viewer, method: 'POST', body: {} }), 405, 'METHOD_NOT_ALLOWED');
  errorEnvelope(await f.request(base + '?asOf=2026-10-03', { session: outsider }), 403, 'COMPANY_FORBIDDEN');
});

test('aging view escapes party names and links each party to its open documents', () => {
  const list = { asOf: '2026-10-03', referenceDate: '2026-10-20', rows: [row('d<1>', { partyName: '<b>Synthetic & Co</b>', overdueDays: 70 })], totals: { receivables: '10.00', payables: '0.00', customerCredits: '0.00', supplierCredits: '0.00' } };
  const h = { card: (title, subtitle, body) => '<section>' + title + '|' + subtitle + body + '</section>', table: (headers, rows, id) => '<table data-testid="' + id + '">' + rows.join('') + '</table>', money: value => value };
  const html = renderAgingSection(list, h);
  assert.match(html, /data-testid="aging-receivables"/);
  assert.match(html, /&lt;b&gt;Synthetic &amp; Co&lt;\/b&gt;/);
  assert.doesNotMatch(html, /<b>Synthetic/);
  assert.match(html, /data-bucket="days61to90"[^>]*>10\.00/);
  assert.equal(renderAgingSection({ rows: [], totals: { receivables: '1.00', payables: '0.00', customerCredits: '0.00', supplierCredits: '0.00' } }, h), '', 'inconsistent lists render nothing');
});
