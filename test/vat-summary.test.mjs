import test from 'node:test';
import assert from 'node:assert/strict';
import { cashflowFixture, cashflowHttpFixture, cashflowDocument, cashflowCounts, financialFingerprint, errorEnvelope, assertReportHash, COMPANY } from './cashflow-helpers.mjs';

const cents = value => value.startsWith('-') ? -BigInt(value.slice(1).replace('.', '')) : BigInt(value.replace('.', ''));

test('VAT summary reads output (391) and input (191) VAT from posted journals, by month and source', async t => {
  const f = await cashflowFixture(t);
  const scope = { from: '2026-10-01', asOf: '2026-10-31' };
  const before = f.read('vat-summary', scope);
  const sale = cashflowDocument(f, { number: 'VAT-SALE', net: '1000', taxRate: '20', date: '2026-10-02', dueDate: '2026-10-30' });
  cashflowDocument(f, { kind: 'purchase', number: 'VAT-BUY', net: '500', taxRate: '10', date: '2026-10-02', dueDate: '2026-10-30' });
  cashflowDocument(f, { number: 'VAT-SALE-ZERO', net: '70', taxRate: '0', date: '2026-10-02', dueDate: '2026-10-30' });
  const counts = cashflowCounts(f.service), fingerprint = financialFingerprint(f.service);
  const after = f.read('vat-summary', scope);
  assert.deepEqual(cashflowCounts(f.service), counts); assert.equal(financialFingerprint(f.service), fingerprint);
  assertReportHash(after);
  assert.equal(after.vatRuleVersion, 'VAT-JOURNAL-191-391-v1');
  assert.equal(cents(after.totals.outputVat) - cents(before.totals.outputVat), 20000n);
  assert.equal(cents(after.totals.inputVat) - cents(before.totals.inputVat), 5000n);
  assert.equal(cents(after.totals.netVat), cents(after.totals.outputVat) - cents(after.totals.inputVat));
  assert.ok(after.months.every(month => month.month === '2026-10'));
  const saleSource = after.sources.find(source => source.journalId === sale.journalId);
  assert.deepEqual([saleSource.sourceType, saleSource.outputVat, saleSource.inputVat, saleSource.netVat], ['document', '200.00', '0.00', '200.00']);
  assert.equal(after.sources.some(source => source.sourceId === 'VAT-SALE-ZERO'), false, 'zero-rate documents post no VAT line');

  f.command('document.reverse', { id: sale.id, date: '2026-10-05', reason: 'Synthetic VAT reversal' });
  const reversed = f.read('vat-summary', scope);
  assert.equal(cents(reversed.totals.outputVat) - cents(before.totals.outputVat), 0n, 'reversal cancels output VAT in the same month');
  assert.ok(reversed.sourceTypes.some(type => type.sourceType === 'document-reversal' && type.outputVat === '-200.00'));
  const later = f.read('vat-summary', { from: '2026-10-03', asOf: '2026-10-31' });
  assert.equal(later.sources.some(source => source.journalId === sale.journalId), false, 'from bound excludes earlier journals');
  assert.equal(later.from, '2026-10-03');

  const all = f.read('vat-summary'), trial = f.read('trial-balance');
  const account = code => trial.rows.find(row => row.accountCode === code);
  assert.equal(cents(all.totals.outputVat), -cents(account('391').balance));
  assert.equal(all.totals.inputVat, account('191').balance);
  const sum = key => all.months.reduce((total, month) => total + cents(month[key]), 0n);
  assert.equal(sum('outputVat'), cents(all.totals.outputVat)); assert.equal(sum('inputVat'), cents(all.totals.inputVat));
  assert.equal(all.position, cents(all.totals.netVat) > 0n ? 'payable' : cents(all.totals.netVat) < 0n ? 'carry-forward' : 'zero');

  assert.throws(() => f.read('vat-summary', { from: '2026-11-01', asOf: '2026-10-31' }), { code: 'VALIDATION' });
  assert.throws(() => f.read('vat-summary', { from: '2026-02-30' }), { code: 'VALIDATION' });
});

test('HTTP VAT summary: viewer may read; unknown, duplicate or invalid parameters and writes are refused', async t => {
  const f = await cashflowHttpFixture(t), viewer = await f.login('viewer@demo.local'), outsider = await f.login('outsider@demo.local');
  const base = '/api/companies/' + COMPANY + '/vat-summary';
  const ok = await f.request(base + '?from=2026-01-01&asOf=2026-12-31', { session: viewer });
  assert.equal(ok.status, 200, JSON.stringify(ok.data)); assertReportHash(ok.data);
  assert.equal((await f.request(base, { session: viewer })).status, 200);
  for (const suffix of ['?month=2026-10', '?from=2026-01-01&from=2026-02-01', '?asOf=2026-13-01', '?from=2026-12-01&asOf=2026-01-01'])
    errorEnvelope(await f.request(base + suffix, { session: viewer }), 400, 'VALIDATION');
  errorEnvelope(await f.request(base + '/2026', { session: viewer }), 404, 'NOT_FOUND');
  errorEnvelope(await f.request(base, { session: viewer, method: 'POST', body: {} }), 405, 'METHOD_NOT_ALLOWED');
  errorEnvelope(await f.request(base, { session: outsider }), 403, 'COMPANY_FORBIDDEN');
});
