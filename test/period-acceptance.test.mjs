import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { PERIOD_ORACLE, buildExpectedPeriodJournalVectors, exactPeriodCents, expectedPeriodAccountBalances,
  formatPeriodCents, normalizePeriodAcceptanceArguments, runPeriodAcceptance, selectPeriodAuditOrigin } from '../scripts/period-acceptance.mjs';

const keys = ['opening', 'sale', 'purchase', 'receipt', 'supplierPayment', 'supplierStockPurchase', 'supplierStockReceipt', 'supplierStockPayment', 'supplierReturn', 'supplierRefund', 'customerStockPurchase', 'customerStockReceipt', 'customerSale', 'customerReceipt', 'customerDelivery', 'customerReturn', 'customerRefund', 'receiptInverse', 'replacementReceipt', 'cancelledSale', 'cancelledSaleInverse', 'transferOut', 'transferBack', 'adjustmentSale'];
const bindings = () => Object.fromEntries(keys.map(key => [key, { id: `opaque-source-${key}`, journalId: `opaque-journal-${key}`, total: '99999999.99', amount: '88888888.88' }]));

test('period oracle money is canonical exact decimal and preserves values beyond Number and SQLite ranges', () => {
  for (const value of ['0.00', '1.23', '-0.01', '20056.00', '184467440737095516.14', '-184467440737095516.14']) {
    assert.equal(formatPeriodCents(exactPeriodCents(value)), value);
  }
  assert.equal(exactPeriodCents('184467440737095516.14'), 18446744073709551614n);
  for (const value of ['-0.00', '00.00', '1e3', '1,23', '1.234', ' 1.23', '1.23 ', '1', 1.23, null]) assert.throws(() => exactPeriodCents(value));
  assert.throws(() => formatPeriodCents(123));
});

test('literal movement vectors ignore returned receipt monetary fields, balance every journal and retain every inverse', () => {
  const sources = bindings(), vectors = buildExpectedPeriodJournalVectors(sources, { adjustment: true });
  assert.equal(vectors.length, 24);
  assert.equal(vectors.reduce((sum, vector) => sum + vector.lines.length, 0), 56);
  for (const vector of vectors) {
    assert.equal(vector.lines.reduce((sum, row) => sum + exactPeriodCents(row.debit), 0n), vector.lines.reduce((sum, row) => sum + exactPeriodCents(row.credit), 0n));
    assert.equal(vector.sourceId, sources[vector.key].id);
    assert.equal(vector.journalId, sources[vector.key].journalId);
  }
  assert.equal(vectors.find(row => row.key === 'receiptInverse').reversalOf, sources.receipt.journalId);
  assert.equal(vectors.find(row => row.key === 'cancelledSaleInverse').reversalOf, sources.cancelledSale.journalId);
  assert.equal(vectors.find(row => row.key === 'sale').lines[0].debit, '1200.00');
  assert.equal(vectors.find(row => row.key === 'supplierRefund').lines[0].debit, '6.00');
});

test('four historical cuts and final balances agree with separately specified literal report expectations', () => {
  const vectors = buildExpectedPeriodJournalVectors(bindings(), { adjustment: true });
  for (const expected of [...PERIOD_ORACLE.history, { asOf: PERIOD_ORACLE.end, ...PERIOD_ORACLE.final }]) {
    const totals = expectedPeriodAccountBalances(vectors, expected.asOf);
    assert.equal(totals['120|demo-customer|'], expected.receivables);
    assert.equal(formatPeriodCents(-exactPeriodCents(totals['320|demo-supplier|'])), expected.payables);
    assert.equal(totals['102||demo-bank'], expected.bank);
    assert.equal(totals['100||demo-cash'] ?? '0.00', expected.cash);
    assert.equal(totals['153||'], expected.inventoryValue);
    assert.equal(formatPeriodCents(-exactPeriodCents(totals['600||'])), expected.netSales);
    assert.equal(Object.values(totals).reduce((sum, value) => sum + exactPeriodCents(value), 0n), 0n);
  }
  const before = expectedPeriodAccountBalances(buildExpectedPeriodJournalVectors(bindings()), PERIOD_ORACLE.end);
  assert.equal(before['120|demo-customer|'], '900.00');
  assert.equal(before['102||demo-bank'], '20056.00');
});

test('zero-net cash vectors preserve two distinct source events and do not disappear from the exact source witness', () => {
  const sources = bindings(), without = buildExpectedPeriodJournalVectors(sources, { transfers: false }), withTransfers = buildExpectedPeriodJournalVectors(sources);
  assert.equal(withTransfers.length - without.length, 2);
  const transfers = withTransfers.filter(row => row.sourceType === 'transfer');
  assert.equal(transfers.length, 2); assert.notEqual(transfers[0].sourceId, transfers[1].sourceId);
  const before = expectedPeriodAccountBalances(without, PERIOD_ORACLE.end), after = expectedPeriodAccountBalances(withTransfers, PERIOD_ORACLE.end);
  assert.equal(before['102||demo-bank'], after['102||demo-bank']);
  assert.equal(after['100||demo-cash'], '0.00');
  assert.equal(transfers.flatMap(vector => vector.lines).filter(row => row.cashAccountId === 'demo-cash').length, 2);
});

test('source ID omissions and duplicate journal claims fail before a misleading oracle can be constructed', () => {
  const missing = bindings(); delete missing.supplierReturn;
  assert.throws(() => buildExpectedPeriodJournalVectors(missing), /Missing opaque source binding/u);
  const duplicate = bindings(); duplicate.customerRefund.journalId = duplicate.supplierRefund.journalId;
  assert.throws(() => buildExpectedPeriodJournalVectors(duplicate), /Duplicate journal binding/u);
  const invalid = bindings(); invalid.receipt.journalId = '';
  assert.throws(() => buildExpectedPeriodJournalVectors(invalid), /Missing opaque source binding/u);
  const input = bindings(), original = structuredClone(input); buildExpectedPeriodJournalVectors(input, { adjustment: true });
  assert.deepEqual(input, original, 'The independent witness does not mutate opaque receipt bindings');
});

test('typed original and inverse audit claims remain distinct when reversal payloads retain both journal IDs', () => {
  const sources = bindings(); sources.receiptInverse.id = sources.receipt.id; sources.cancelledSaleInverse.id = sources.cancelledSale.id;
  const vectors = buildExpectedPeriodJournalVectors(sources), rows = [];
  for (const [originalKey, inverseKey, entityType, createAction, reverseAction] of [
    ['receipt', 'receiptInverse', 'payment', 'payment.post', 'payment.reverse'],
    ['cancelledSale', 'cancelledSaleInverse', 'document', 'document.post', 'document.reverse'],
  ]) {
    const original = vectors.find(row => row.key === originalKey), inverse = vectors.find(row => row.key === inverseKey);
    const creation = { id: `${originalKey}-creation-audit`, action: createAction, entityType, entityId: original.sourceId,
      payload: { id: original.sourceId, journalId: original.journalId, reversalJournalId: null } };
    const reversal = { id: `${originalKey}-inverse-audit`, action: reverseAction, entityType, entityId: original.sourceId,
      payload: { id: original.sourceId, journalId: original.journalId, reversalJournalId: inverse.journalId } };
    rows.push(creation, reversal);
    assert.equal(selectPeriodAuditOrigin(original, rows).id, creation.id);
    assert.equal(selectPeriodAuditOrigin(inverse, rows).id, reversal.id);
    assert.throws(() => selectPeriodAuditOrigin(original, [reversal]), /One exact typed audit origin/u);
    assert.throws(() => selectPeriodAuditOrigin(original, [creation, { ...creation, id: 'duplicate-typed-claim' }]), /One exact typed audit origin/u);
    assert.throws(() => selectPeriodAuditOrigin(original, [{ ...creation, entityType: 'wrong-source-kind' }]), /One exact typed audit origin/u);
    assert.throws(() => selectPeriodAuditOrigin(inverse, [{ ...reversal, payload: { ...reversal.payload, reversalJournalId: 'unrelated-inverse' } }]), /One exact typed audit origin/u);
  }
  assert.equal(selectPeriodAuditOrigin(vectors.find(row => row.key === 'opening'), []), null);
});

test('acceptance CLI arguments require an explicit location and resolve a relative create-only output', () => {
  const output = join(tmpdir(), 'finance-period-test-cli-output');
  assert.deepEqual(normalizePeriodAcceptanceArguments(['--out', output]), { out: resolve(output) });
  assert.deepEqual(normalizePeriodAcceptanceArguments(['--out', '.\\data\\acceptance\\period-2026']), { out: resolve('.\\data\\acceptance\\period-2026') });
  for (const args of [[], ['--out'], ['--output', output], ['--out', ''], ['--out', output, '--overwrite'], ['--out', output + ' '], null]) {
    assert.throws(() => normalizePeriodAcceptanceArguments(args), /Usage/u);
  }
});

test('existing acceptance evidence is rejected byte-for-byte before a runtime database is initialized', async () => {
  const prefix = 'finance-period-acceptance-existing-test-', directory = mkdtempSync(join(tmpdir(), prefix));
  try {
    const sentinelPath = join(directory, 'sentinel.json'), sentinel = Buffer.from('{"existingEvidence":"must survive"}\n');
    writeFileSync(sentinelPath, sentinel, { flag: 'wx' });
    const before = readdirSync(directory).sort();
    await assert.rejects(runPeriodAcceptance({ out: directory }), /Output must not exist/u);
    assert.deepEqual(readFileSync(sentinelPath), sentinel); assert.deepEqual(readdirSync(directory).sort(), before);
    await assert.rejects(runPeriodAcceptance({ out: '.\\relative' }), /absolute new output/u);
  } finally {
    assert.equal(dirname(resolve(directory)), resolve(tmpdir())); assert.ok(basename(directory).startsWith(prefix));
    rmSync(directory, { recursive: true, force: true });
  }
});
