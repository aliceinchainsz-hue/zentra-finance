import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { cashflowFixture, cashflowDocument, cashflowPayment, partialCashflowSources, cashflowCounts,
  financialFingerprint, independentCents, assertReportHash, concurrentCashflowPayments, expectDomain, COMPANY } from './cashflow-helpers.mjs';
import { customerScenario, supplierScenario, supplierReturn, refundInput } from './returns-helpers.mjs';
import { preparePeriodReview } from './reconciliation-helpers.mjs';

const dates = { asOf: '2026-10-03', referenceDate: '2026-10-05', horizonEnd: '2026-10-10' };
const preview = (f, document) => f.read('settlement-preview', { documentId: document.id });
const list = (f, params = dates) => f.read('settlement-list', { asOf: params.asOf, referenceDate: params.referenceDate });
const flow = (f, params = dates) => f.read('cash-flow', params);
const rowFor = (report, document) => { const matches = report.rows.filter(row => row.documentId === document.id); assert.equal(matches.length, 1); return matches[0]; };
const stable = value => { const { generatedAt, ...rest } = value; return rest; };
function scoped(report, asOf) {
  assert.equal(report.companyId, COMPANY); assert.equal(report.asOf, asOf); assert.equal(report.currency, 'TRY');
  assert.equal(report.ruleVersion, 'CASHFLOW-DUE-SOURCE-v1'); assertReportHash(report);
}
function unchangedRejection(f, run, code, status = 409) {
  const before = cashflowCounts(f.service), fingerprint = financialFingerprint(f.service);
  assert.throws(run, expectDomain(code, status)); assert.deepEqual(cashflowCounts(f.service), before);
  assert.equal(financialFingerprint(f.service), fingerprint);
}

test('due planning uses exact open invoice balances, inclusive date boundaries and cutoff cash without changing financial sources', async t => {
  const f = await cashflowFixture(t), s = partialCashflowSources(f);
  const onDate = cashflowDocument(f, { number: 'FLOW-DUE-TODAY', net: '200', taxRate: '0', dueDate: '2026-10-05' });
  const edge = cashflowDocument(f, { kind: 'purchase', number: 'FLOW-HORIZON-EDGE', net: '50', taxRate: '0', dueDate: '2026-10-10' });
  const outside = cashflowDocument(f, { number: 'FLOW-OUTSIDE', net: '100', taxRate: '0', dueDate: '2026-10-11' });
  const future = cashflowDocument(f, { number: 'FLOW-FUTURE-SOURCE', net: '70', taxRate: '0', date: '2026-10-04', dueDate: '2026-10-05' });
  const before = cashflowCounts(f.service), fingerprint = financialFingerprint(f.service), report = list(f), planned = flow(f);
  scoped(report, dates.asOf); scoped(planned, dates.asOf); assert.equal(report.referenceDate, dates.referenceDate);
  assert.deepEqual(report.totals, { receivables: '1100.00', payables: '400.00', customerCredits: '0.00', supplierCredits: '0.00' });
  assert.deepEqual([rowFor(report, s.sale).outstanding, rowFor(report, s.sale).paidAmount, rowFor(report, s.sale).dueStatus, rowFor(report, s.sale).overdueDays], ['800.00', '400.00', 'overdue', 2]);
  assert.deepEqual([rowFor(report, s.purchase).outstanding, rowFor(report, s.purchase).dueStatus], ['350.00', 'overdue']);
  assert.deepEqual([rowFor(report, onDate).dueStatus, rowFor(report, onDate).overdueDays], ['due', 0]);
  assert.equal(rowFor(report, edge).dueStatus, 'future'); assert.equal(rowFor(report, outside).dueStatus, 'future');
  assert.equal(report.rows.some(row => row.documentId === future.id), false, 'Future financial sources are excluded even when due within the horizon');
  assert.deepEqual([planned.openingBalance, planned.forecastInflow, planned.forecastOutflow, planned.closingBalance,
    planned.overdueInflow, planned.overdueOutflow, planned.outsideHorizonInflow, planned.outsideHorizonOutflow],
  ['20150.00', '1000.00', '400.00', '20750.00', '800.00', '350.00', '100.00', '0.00']);
  assert.deepEqual(planned.scheduledRows.map(row => row.documentId).sort(), [s.sale.id, s.purchase.id, onDate.id, edge.id].sort());
  assert.equal(planned.scheduledRows.find(row => row.documentId === s.sale.id).projectionDate, '2026-10-05');
  assert.equal(planned.scheduledRows.find(row => row.documentId === edge.id).projectionDate, '2026-10-10');
  const today = planned.buckets.find(row => row.date === '2026-10-05'), last = planned.buckets.find(row => row.date === '2026-10-10');
  assert.deepEqual([today.inflow, today.outflow, today.net, today.cumulativeBalance], ['1000.00', '350.00', '650.00', '20800.00']);
  assert.deepEqual([last.inflow, last.outflow, last.net, last.cumulativeBalance], ['0.00', '50.00', '-50.00', '20750.00']);
  for (const document of [s.sale, s.purchase, onDate, edge, outside]) {
    const row = rowFor(report, document); assert.equal(row.journalId, document.journalId);
    assert.ok(row.sourceRefs.some(ref => ref.sourceId === document.id && ref.journalId === document.journalId));
    const journal = f.read('journal', { id: row.journalId, asOf: dates.asOf }); assert.equal(journal.sourceId, document.id);
    assert.equal(journal.lines.reduce((sum, line) => sum + independentCents(line.debit), 0n), journal.lines.reduce((sum, line) => sum + independentCents(line.credit), 0n));
  }
  assert.equal(rowFor(report, s.sale).sourceRefs.some(ref => ref.sourceId === s.receipt.id), true);
  assert.equal(rowFor(report, s.purchase).sourceRefs.some(ref => ref.sourceId === s.payment.id), true);
  assert.deepEqual(stable(flow(f)), stable(planned)); assert.deepEqual(stable(list(f)), stable(report));
  assert.deepEqual(cashflowCounts(f.service), before); assert.equal(financialFingerprint(f.service), fingerprint);
  const empty = f.service.read(f.admin, 'demo-company-2', 'cash-flow', dates);
  assert.deepEqual([empty.openingBalance, empty.forecastInflow, empty.forecastOutflow, empty.closingBalance], ['0.00', '0.00', '0.00', '0.00']);
  assert.deepEqual(empty.scheduledRows, []); assert.deepEqual(empty.unscheduledCredits, []); assert.equal(f.service.verifyAll().ok, true);
});

test('historical settlements exclude future financial events, retain same-day reversals and do not change a prior snapshot when later sources arrive', async t => {
  const f = await cashflowFixture(t), sale = cashflowDocument(f, { number: 'FLOW-HISTORY', dueDate: '2026-10-03' });
  const paid = cashflowPayment(f, sale, { amount: '400', date: '2026-10-02', number: 'FLOW-HISTORY-IN' });
  const historicalBefore = list(f, { asOf: '2026-10-02', referenceDate: '2026-10-03' });
  const previousPreview = preview(f, sale), reverse = f.command('payment.reverse', { id: paid.id, date: '2026-10-03', reason: 'Synthetic historical payment correction' });
  assert.notEqual(preview(f, sale).snapshotId, previousPreview.snapshotId, 'An equal-net post/reversal adds source identities to the current preview');
  assert.deepEqual(stable(list(f, { asOf: '2026-10-02', referenceDate: '2026-10-03' })), stable(historicalBefore));
  f.command('document.reverse', { id: sale.id, date: '2026-10-04', reason: 'Synthetic history document correction' });
  for (const [asOf, amount, status, settlement, cash] of [
    ['2026-10-01', '1200.00', 'posted', 'open', '20000.00'], ['2026-10-02', '800.00', 'posted', 'open', '20400.00'],
    ['2026-10-03', '1200.00', 'posted', 'open', '20000.00'], ['2026-10-04', '0.00', 'reversed', 'reversed', '20000.00'],
  ]) {
    const report = list(f, { asOf, referenceDate: '2026-10-04' }), row = rowFor(report, sale);
    assert.deepEqual([row.outstanding, row.status, row.settlementStatus], [amount, status, settlement]); assert.equal(Object.hasOwn(row, 'currentStatus'), false);
    assert.equal(flow(f, { asOf, referenceDate: '2026-10-04', horizonEnd: '2026-10-10' }).openingBalance, cash);
    const paymentRef = row.sourceRefs.find(ref => ref.sourceId === paid.id);
    if (asOf === '2026-10-01') assert.equal(paymentRef, undefined);
    if (asOf === '2026-10-02') { assert.ok(paymentRef); assert.equal(paymentRef.reversalJournalId, null); assert.equal(row.reversalDate, null); }
    if (asOf >= '2026-10-03') assert.equal(paymentRef.reversalJournalId, reverse.reversalJournalId);
    if (status === 'reversed') assert.deepEqual([row.dueStatus, row.overdueDays], ['none', 0]);
  }
  const current = preview(f, sale); assert.equal(current.asOf, null); assert.equal(current.canPostPayment, false); assert.ok(current.blockers.includes('SOURCE_REVERSED'));
  assert.equal(f.service.verifyAll().ok, true);
});

test('return credits and partial cash refunds remain separately undated in their correct directions rather than being netted into invoice due forecasts', async t => {
  const f = await cashflowFixture(t), customer = customerScenario(f, 'FLOW-CREDITS-C'), supplier = supplierScenario(f, 'FLOW-CREDITS-S');
  const customerReturn = customer.returned('1'), supplierReturned = supplierReturn(f, supplier.receiptA, '1', '2026-10-03', 'FLOW-SUPPLIER-RETURN');
  const customerRefund = f.command('refund.post', refundInput(customer.sale, customerReturn, '5', '2026-10-04', 'FLOW-CUSTOMER-REFUND'));
  const supplierRefund = f.command('refund.post', refundInput(supplier.a, supplierReturned, '2', '2026-10-04', 'FLOW-SUPPLIER-REFUND'));
  const params = { asOf: '2026-10-04', referenceDate: '2026-10-04', horizonEnd: '2026-10-31' }, before = financialFingerprint(f.service);
  const report = list(f, params), planned = flow(f, params);
  assert.deepEqual(report.totals, { receivables: '0.00', payables: '26.80', customerCredits: '7.00', supplierCredits: '4.00' });
  assert.deepEqual([rowFor(report, customer.sale).outstanding, rowFor(report, customer.sale).commercialReturnCredit,
    rowFor(report, customer.sale).refundedAmount, rowFor(report, customer.sale).settlementStatus, rowFor(report, customer.sale).dueStatus],
  ['-7.00', '12.00', '5.00', 'credit', 'none']);
  assert.deepEqual([rowFor(report, supplier.a).outstanding, rowFor(report, supplier.a).settlementStatus], ['-4.00', 'credit']);
  assert.deepEqual(planned.unscheduledCredits.map(row => [row.documentId, row.direction, row.amount]).sort(),
    [[customer.sale.id, 'outflow', '7.00'], [supplier.a.id, 'inflow', '4.00']].sort());
  assert.equal(planned.scheduledRows.some(row => [customer.sale.id, supplier.a.id].includes(row.documentId)), false);
  assert.deepEqual([planned.openingBalance, planned.forecastInflow, planned.forecastOutflow, planned.closingBalance], ['20009.00', '0.00', '26.80', '19982.20']);
  for (const [document, returned, refund] of [[customer.sale, customerReturn, customerRefund], [supplier.a, supplierReturned, supplierRefund]]) {
    const refs = rowFor(report, document).sourceRefs; assert.ok(refs.some(ref => ref.sourceId === returned.id)); assert.ok(refs.some(ref => ref.sourceId === refund.id));
    const outcome = preview(f, document); assert.equal(outcome.canPostPayment, false); assert.ok(outcome.blockers.includes('CREDIT_BALANCE'));
  }
  f.command('refund.reverse', { id: supplierRefund.id, date: '2026-10-05', reason: 'Synthetic supplier refund correction' });
  assert.deepEqual(stable(flow(f, params)), stable(planned), 'A later refund reversal cannot leak into a prior projection');
  assert.equal(flow(f, { ...params, asOf: '2026-10-05', referenceDate: '2026-10-05' }).unscheduledCredits.find(row => row.documentId === supplier.a.id).amount, '6.00');
  assert.notEqual(financialFingerprint(f.service), before, 'Only the explicit refund reversal changed financial state'); assert.equal(f.service.verifyAll().ok, true);
});

test('guarded payments reject stale source changes atomically while an unchanged cached receipt and fresh authority retain existing payment semantics', async t => {
  const f = await cashflowFixture(t), sale = cashflowDocument(f, { number: 'FLOW-GUARDED' }), firstPreview = preview(f, sale);
  scoped(firstPreview, null); assert.equal(firstPreview.document.outstanding, '1200.00'); assert.equal(firstPreview.canPostPayment, true); assert.deepEqual(firstPreview.blockers, []);
  const input = { documentId: sale.id, cashAccountId: 'demo-bank', date: '2026-10-02', amount: '400', number: 'FLOW-GUARDED-IN', expectedSnapshot: firstPreview.snapshotId }, key = randomUUID();
  const payment = f.command('payment.post', input, key), after = cashflowCounts(f.service);
  assert.deepEqual(f.command('payment.post', input, key), payment); assert.deepEqual(cashflowCounts(f.service), after);
  unchangedRejection(f, () => f.command('payment.post', { ...input, number: 'FLOW-STALE-IN', amount: '1' }, randomUUID()), 'PAYMENT_SOURCE_CHANGED');
  unchangedRejection(f, () => f.command('payment.post', { ...input, amount: '401' }, key), 'IDEMPOTENCY_CONFLICT');
  f.command('payment.reverse', { id: payment.id, date: '2026-10-03', reason: 'Synthetic same-balance new source' });
  const changed = preview(f, sale); assert.equal(changed.document.outstanding, '1200.00'); assert.notEqual(changed.snapshotId, firstPreview.snapshotId);
  unchangedRejection(f, () => f.command('payment.post', { ...input, date: '2026-10-03', number: 'FLOW-ZERO-NET-STALE' }), 'PAYMENT_SOURCE_CHANGED');
  assert.deepEqual(f.command('payment.post', input, key), payment, 'A valid cached guarded receipt is not re-executed after source reversal');
  for (const wrong of ['', 'x'.repeat(64), 'a'.repeat(63), 123, null]) unchangedRejection(f, () => f.command('payment.post', { ...input, number: randomUUID(), expectedSnapshot: wrong }), 'VALIDATION', 400);
  unchangedRejection(f, () => f.service.command(f.viewer, COMPANY, 'payment.post', input, key), 'FORBIDDEN', 403);
  unchangedRejection(f, () => f.service.command(f.admin, 'demo-company-2', 'payment.post', { ...input, expectedSnapshot: changed.snapshotId }, randomUUID()), 'NOT_FOUND', 404);
  const freshInput = { ...input, date: '2026-10-03', number: 'FLOW-FRESH-IN', expectedSnapshot: changed.snapshotId };
  const currentPayment = f.command('payment.post', freshInput); assert.equal(currentPayment.amount, '400.00'); assert.equal(f.read('document', { id: sale.id }).outstanding, '800.00');
  const accountantInput = { ...freshInput, amount: '100', number: 'FLOW-ACCOUNTANT-IN', expectedSnapshot: preview(f, sale).snapshotId }, accountantKey = randomUUID();
  f.service.command(f.accountant, COMPANY, 'payment.post', accountantInput, accountantKey);
  const target = f.service.accessRead(f.service.getUser('admin-user')).users.find(user => user.id === 'accountant-user');
  f.service.accessCommand(f.service.getUser('admin-user'), 'user.update', { id: target.id, name: target.name, role: 'viewer', active: true, expectedRevision: target.revision, reason: 'Synthetic guarded payment fresh-role boundary' }, randomUUID());
  unchangedRejection(f, () => f.service.command(f.service.getUser(target.id), COMPANY, 'payment.post', accountantInput, accountantKey), 'FORBIDDEN', 403);
  assert.equal(f.service.verifyAll().ok, true);
});

test('independent SQLite writers deduplicate the same guarded payment and serialize different payment keys against the same remaining source', async t => {
  const f = await cashflowFixture(t), sale = cashflowDocument(f, { net: '10', taxRate: '0', number: 'FLOW-WRITER-A' });
  const input = { documentId: sale.id, cashAccountId: 'demo-bank', date: '2026-10-02', amount: '6', number: 'FLOW-WRITER-SAME', expectedSnapshot: preview(f, sale).snapshotId }, key = randomUUID();
  const before = cashflowCounts(f.service), duplicate = await concurrentCashflowPayments(f, [{ input, key }, { input, key }]);
  assert.equal(duplicate.filter(result => result.result).length, 2); assert.equal(duplicate[0].result.id, duplicate[1].result.id);
  const after = cashflowCounts(f.service); for (const name of ['payments', 'journals', 'audit', 'outbox', 'idempotency']) assert.equal(after[name], before[name] + 1, name);
  assert.equal(f.read('document', { id: sale.id }).outstanding, '4.00');
  const second = cashflowDocument(f, { net: '10', taxRate: '0', number: 'FLOW-WRITER-B' }), snapshot = preview(f, second).snapshotId;
  const raced = await concurrentCashflowPayments(f, [1, 2].map(index => ({ key: randomUUID(), input: { ...input, documentId: second.id, number: `FLOW-WRITER-RACE-${index}`, expectedSnapshot: snapshot } })));
  assert.equal(raced.filter(result => result.result).length, 1); assert.deepEqual(raced.filter(result => result.error).map(result => result.error), [{ code: 'PAYMENT_SOURCE_CHANGED', status: 409 }]);
  assert.equal(f.read('document', { id: second.id }).outstanding, '4.00'); assert.equal(f.read('overview').cashBalance, '20012.00'); assert.equal(f.service.verifyAll().ok, true);
});

test('guarded payment source, audit, outbox and cache failures roll back together and do not override closed-period or financial-date rules', async t => {
  const f = await cashflowFixture(t), sale = cashflowDocument(f, { number: 'FLOW-ROLLBACK' });
  const input = { documentId: sale.id, cashAccountId: 'demo-bank', date: '2026-10-02', amount: '1', number: 'FLOW-ROLLBACK-IN', expectedSnapshot: preview(f, sale).snapshotId };
  for (const table of ['payments', 'audit', 'outbox', 'idempotency']) {
    const before = cashflowCounts(f.service), fingerprint = financialFingerprint(f.service);
    const originalRun = f.service._run; let injected = false;
    // Throw after the real targeted insert, within the actual writer transaction.
    // A temporary trigger would itself invalidate the canonical schema preflight.
    f.service._run = function(sql, ...args) { const result = originalRun.call(this, sql, ...args);
      if (new RegExp(`^INSERT INTO ${table}\\b`, 'i').test(sql)) { injected = true; throw new Error('CASHFLOW_INJECTED_FAILURE'); }
      return result; };
    try { assert.throws(() => f.command('payment.post', input), /CASHFLOW_INJECTED_FAILURE/); assert.equal(injected, true); }
    finally { f.service._run = originalRun; }
    assert.deepEqual(cashflowCounts(f.service), before); assert.equal(financialFingerprint(f.service), fingerprint); assert.equal(preview(f, sale).snapshotId, input.expectedSnapshot);
  }
  unchangedRejection(f, () => f.command('payment.post', { ...input, date: '2026-09-30' }), 'DATE_ORDER', 400);
  const period = f.read('periods').find(row => row.status === 'open');
  f.command('period.review-close', preparePeriodReview(f.service, f.service.getUser('admin-user'), COMPANY, period));
  assert.equal(preview(f, sale).canPostPayment, true, 'Preview without payment date is source eligibility, not a period permission');
  unchangedRejection(f, () => f.command('payment.post', input), 'PERIOD_CLOSED'); assert.equal(f.service.verifyAll().ok, true);
});

test('report aggregates remain exact beyond SQLite int64 while strict report dates and parameters reject invalid planning scopes without effects', async t => {
  const f = await cashflowFixture(t);
  for (let index = 0; index < 2; index++) cashflowDocument(f, { number: `FLOW-EXACT-${index}`, quantity: '100', net: '922337203685477.5807', taxRate: '0', dueDate: '2026-10-03' });
  const report = list(f, { asOf: '2026-10-03' }), planned = flow(f, { asOf: '2026-10-03', horizonEnd: '2026-10-03' });
  assert.equal(report.referenceDate, '2026-10-03'); assert.equal(report.totals.receivables, '184467440737095516.14');
  assert.equal(planned.forecastInflow, '184467440737095516.14'); assert.equal(planned.closingBalance, '184467440737115516.14');
  assert.equal(planned.buckets.find(row => row.date === '2026-10-03').cumulativeBalance, '184467440737115516.14');
  for (const [resource, params] of [
    ['settlement-list', {}], ['cash-flow', { asOf: '2026-10-03' }], ['settlement-list', { asOf: '2026-10-03', referenceDate: '2026-10-02' }],
    ['cash-flow', { asOf: '2026-10-03', referenceDate: '2026-10-04', horizonEnd: '2026-10-03' }],
    ['cash-flow', { asOf: '2026-10-03', horizonEnd: '2027-10-05' }], ['settlement-list', { asOf: '2026-02-30' }],
    ['settlement-list', { asOf: '2026-10-03', unknown: '1' }], ['settlement-preview', { documentId: 'x', asOf: '2026-10-03' }],
  ]) unchangedRejection(f, () => f.read(resource, params), 'VALIDATION', 400);
  unchangedRejection(f, () => f.service.read(f.outsider, COMPANY, 'settlement-list', { asOf: '2026-10-03' }), 'FORBIDDEN', 403);
  assert.equal(f.service.verifyAll().ok, true);
});
