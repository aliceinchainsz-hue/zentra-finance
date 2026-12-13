import test from 'node:test';
import assert from 'node:assert/strict';
import { preparePeriodReview } from './reconciliation-helpers.mjs';
import { randomUUID } from 'node:crypto';
import { stockFixture, postStockDocument, expectDomain, COMPANY } from './stock-helpers.mjs';
import { returnsProduct, stockReceipt, supplierReturn, supplierScenario, customerScenario,
  refundInput, sourceCounts, returnJournalAccounts } from './returns-helpers.mjs';

const ledger = (f, item, asOf) => f.read('stock-ledger', { productId: item.id, ...(asOf ? { asOf } : {}) });
const doc = (f, document, asOf) => f.read('document', { id: document.id, ...(asOf ? { asOf } : {}) });
const reverseRefund = (f, refund, date) => f.command('refund.reverse', { id: refund.id, date, reason: 'Synthetic refund reversal' });
const accountBalance = (f, code) => f.read('trial-balance').rows.find(row => row.accountCode === code)?.balance;
const persistedJournal = journal => { const { generatedAt, ...persisted } = journal; return persisted; };
function assertBalance(f, item, quantity, value) {
  const report = ledger(f, item); assert.equal(report.quantity, quantity); assert.equal(report.value, value);
}
function rejectedUnchanged(f, command, code, status = 409) {
  const before = sourceCounts(f); const cash = f.read('overview').cashBalance;
  assert.throws(command, expectDomain(code, status));
  assert.deepEqual(sourceCounts(f), before); assert.equal(f.read('overview').cashBalance, cash);
}

test('supplier returns separate current valuation, original receipt allocation and commercial credit, then source-bound cash settles the supplier credit', async t => {
  const f = await stockFixture(t); const s = supplierScenario(f, 'MWA');
  assertBalance(f, s.product, '4.000', '24.00');
  const returned = supplierReturn(f, s.receiptA, '1', '2026-10-03', 'RET-MWA-A');
  assert.deepEqual([returned.kind, returned.cost, returned.originalReceiptCost, returned.netCredit,
    returned.taxCredit, returned.creditTotal, returned.valuationVariance, returned.allocationResidual],
  ['supplier-return', '6.00', '5.00', '5.00', '1.00', '6.00', '1.00', '0.00']);
  assert.equal(returned.receiptId, s.receiptA.id);
  assert.equal(returned.lines[0].receiptLineId, s.receiptA.lines[0].id);
  assert.equal(returned.sourceJournalId, s.a.journalId);
  assert.deepEqual(returnJournalAccounts(f, returned), {
    '320': ['6.00', '0.00'], '191': ['0.00', '1.00'], '153': ['0.00', '6.00'], '689': ['1.00', '0.00'],
  });
  assertBalance(f, s.product, '3.000', '18.00');
  const after = doc(f, s.a); assert.equal(after.outstanding, '-6.00');
  assert.equal(after.supplierCredit, '6.00'); assert.equal(after.refundableAmount, '6.00');
  const cash = f.read('overview').cashBalance;
  assert.equal(cash, '19988.00', 'Physical/commercial return does not itself move cash');
  const first = f.command('refund.post', refundInput(s.a, returned, '2', '2026-10-04', 'RET-SUPPLIER-REFUND-1'));
  const last = f.command('refund.post', refundInput(s.a, returned, '4', '2026-10-05', 'RET-SUPPLIER-REFUND-2'));
  assert.equal(first.kind, 'supplier-refund'); assert.equal(last.sourceReturnJournalId, returned.journalId);
  assert.equal(last.sourceJournalId, s.a.journalId);
  assert.deepEqual(returnJournalAccounts(f, last), { '102': ['4.00', '0.00'], '320': ['0.00', '4.00'] });
  assert.equal(doc(f, s.a).outstanding, '0.00'); assert.equal(doc(f, s.a).supplierCredit, '0.00');
  assert.equal(doc(f, s.a).refundedAmount, '6.00'); assert.equal(doc(f, s.a).refundableAmount, '0.00');
  assert.equal(f.read('overview').cashBalance, '19994.00');
  const cashRows = f.read('cash-ledger', { cashAccountId: 'demo-bank' }).rows;
  for (const source of [first, last]) {
    assert.ok(cashRows.some(row => row.sourceId === source.id && row.journalId === source.journalId));
    assert.ok(f.read('audit').some(event => event.entityId === source.id));
  }
  const report = ledger(f, s.product); const row = report.rows.find(row => row.sourceId === returned.id);
  assert.deepEqual([row.originalReceiptCost, row.valuationVariance, row.allocationResidual], ['5.00', '1.00', '0.00']);
  assert.equal(f.read('inventory-overview').valuationVariance, '1.00');
  assert.equal(accountBalance(f, '159'), '0.00'); assert.equal(accountBalance(f, '689'), '1.00');
  assert.equal(f.read('trial-balance').difference, '0.00'); assert.equal(f.service.verifyAll().ok, true);
});

test('split receipt pennies retain all three bases: zero cost and zero commercial credit can still require a residual/variance journal', async t => {
  const f = await stockFixture(t); const item = returnsProduct(f, 'THREE-BASES');
  const purchase = postStockDocument(f, { productId: item.id, number: 'RET-TINY-BUY',
    quantity: '0.003', unitPrice: '3.3333', date: '2026-10-01' });
  assert.equal(purchase.net, '0.01');
  const receiptA = stockReceipt(f, purchase, '0.001', '2026-10-02', 'RET-TINY-R1');
  const receiptB = stockReceipt(f, purchase, '0.002', '2026-10-02', 'RET-TINY-R2');
  assert.deepEqual([receiptA.cost, receiptB.cost], ['0.00', '0.01']);
  const first = supplierReturn(f, receiptB, '0.001', '2026-10-03', 'RET-TINY-S1');
  assert.deepEqual([first.cost, first.originalReceiptCost, first.netCredit, first.valuationVariance, first.allocationResidual],
    ['0.00', '0.01', '0.00', '-0.01', '0.01']);
  assert.deepEqual(returnJournalAccounts(f, first), { '159': ['0.01', '0.00'], '689': ['0.00', '0.01'] });
  assertBalance(f, item, '0.002', '0.01');
  assert.equal(accountBalance(f, '159'), '0.01');
  rejectedUnchanged(f, () => f.command('refund.post', refundInput(purchase, first, '0.01', '2026-10-03')), 'REFUND_EXCEEDS_SOURCE');
  const second = supplierReturn(f, receiptB, '0.001', '2026-10-03', 'RET-TINY-S2');
  assert.deepEqual([second.cost, second.originalReceiptCost, second.netCredit, second.valuationVariance, second.allocationResidual],
    ['0.01', '0.00', '0.01', '0.01', '-0.01']);
  assert.deepEqual(returnJournalAccounts(f, second), {
    '320': ['0.01', '0.00'], '153': ['0.00', '0.01'], '159': ['0.00', '0.01'], '689': ['0.01', '0.00'],
  });
  const third = supplierReturn(f, receiptA, '0.001', '2026-10-03', 'RET-TINY-S3');
  assert.equal(third.journalId, null); assert.equal(third.creditTotal, '0.00');
  assertBalance(f, item, '0.000', '0.00');
  assert.equal(doc(f, purchase).commercialReturnCredit, '0.01');
  assert.equal(accountBalance(f, '159'), '0.00'); assert.equal(accountBalance(f, '689'), '0.00');
  assert.equal(f.service.verifyAll().ok, true);
});

test('customer cash refunds use each return entitlement exactly once and preserve immutable original invoice, payment and stock journals', async t => {
  const f = await stockFixture(t); const item = returnsProduct(f, 'CUSTOMER');
  const a = postStockDocument(f, { productId: item.id, number: 'RET-C-FRACTION-A', quantity: '3', unitPrice: '0.3333', date: '2026-10-01' });
  stockReceipt(f, a, '3', '2026-10-01');
  const b = postStockDocument(f, { productId: item.id, number: 'RET-C-FRACTION-B', quantity: '2', unitPrice: '0.5555', date: '2026-10-01' });
  stockReceipt(f, b, '2', '2026-10-01');
  const sale = postStockDocument(f, { kind: 'sale', productId: item.id, number: 'RET-C-FRACTION-SALE',
    quantity: '5', unitPrice: '10', taxRate: '20', date: '2026-10-01' });
  const payment = f.command('payment.post', { documentId: sale.id, cashAccountId: 'demo-bank', date: '2026-10-02', amount: '60', number: 'RET-C-PAID' });
  const delivery = f.command('stock.delivery.post', { documentId: sale.id, date: '2026-10-02', number: 'RET-C-DELIVERY',
    lines: [{ documentLineId: sale.lines[0].id, quantity: '1.001' }] });
  const firstReturn = f.command('stock.return.post', { deliveryId: delivery.id, date: '2026-10-03',
    number: randomUUID(), reason: 'Fractional customer refund source', lines: [{ deliveryLineId: delivery.lines[0].id, quantity: '0.500' }] });
  const originals = [sale, payment, delivery, firstReturn].map(source => [source.journalId, persistedJournal(f.read('journal', { id: source.journalId }))]);
  const beforeCash = f.read('overview').cashBalance;
  const firstRefund = f.command('refund.post', refundInput(sale, firstReturn, '5', '2026-10-04', 'RET-C-RF-1'));
  const secondReturn = f.command('stock.return.post', { deliveryId: delivery.id, date: '2026-10-04',
    number: randomUUID(), reason: 'Additional return after active partial refund', lines: [{ deliveryLineId: delivery.lines[0].id, quantity: '0.501' }] });
  assert.deepEqual([firstReturn.creditTotal, secondReturn.creditTotal], ['6.00', '6.01']);
  const midway = doc(f, sale);
  assert.equal(midway.commercialReturnCredit, '12.01'); assert.equal(midway.refundedAmount, '5.00');
  assert.equal(midway.outstanding, '-7.01'); assert.equal(midway.customerCredit, '7.01');
  assert.equal(f.read('stock-movement', { id: firstReturn.id }).refundableAmount, '1.00');
  assert.equal(f.read('stock-movement', { id: secondReturn.id }).refundableAmount, '6.01');
  assert.equal(midway.lines[0].fulfilledQuantity, '1.001');
  assert.equal(f.read('stock-movement', { id: delivery.id }).lines[0].returnedQuantity, '1.001');
  assert.equal(midway.lines[0].quantity, '5.000', 'Commercial return does not re-fulfill the invoiced quantity');
  assert.equal(f.service.verifyAll().ok, true);
  originals.push([secondReturn.journalId, persistedJournal(f.read('journal', { id: secondReturn.journalId }))]);
  const refunds = [firstRefund,
    f.command('refund.post', refundInput(sale, firstReturn, '1', '2026-10-04', 'RET-C-RF-2')),
    f.command('refund.post', refundInput(sale, secondReturn, '6.01', '2026-10-04', 'RET-C-RF-3'))];
  assert.equal(beforeCash, '20060.00'); assert.equal(f.read('overview').cashBalance, '20047.99');
  assert.ok(refunds.every(source => source.kind === 'customer-refund'));
  assert.deepEqual(returnJournalAccounts(f, refunds[2]), { '120': ['6.01', '0.00'], '102': ['0.00', '6.01'] });
  assert.equal(doc(f, sale).outstanding, '0.00'); assert.equal(doc(f, sale).refundedAmount, '12.01');
  assert.equal(doc(f, sale).customerCredit, '0.00'); assert.equal(doc(f, sale).refundableAmount, '0.00');
  assertBalance(f, item, '5.000', '2.11');
  for (const [id, original] of originals) assert.deepEqual(persistedJournal(f.read('journal', { id })), original);
  const party = f.read('party-ledger', { partyId: 'demo-customer' }); assert.equal(party.balance, '0.00');
  assert.ok(refunds.every(source => party.rows.some(row => row.sourceId === source.id && row.journalId === source.journalId)));
  assert.equal(f.service.verifyAll().ok, true);
});

test('refund limits intersect source credit, invoice signed credit and available cash; supplier refund reversal cannot overdraw its cash account', async t => {
  const f = await stockFixture(t); const paid = customerScenario(f, 'CAP-PAID');
  const supplier = supplierScenario(f, 'CASH-CAP'); const returned = supplierReturn(f, supplier.receiptA, '1', '2026-10-03');
  const a = paid.returned('1'); const b = paid.returned('1');
  rejectedUnchanged(f, () => f.command('refund.post', refundInput(paid.sale, a, '12.01', '2026-10-04')), 'REFUND_EXCEEDS_SOURCE');
  const empty = f.command('cash-account.create', { name: 'Refund empty cash', kind: 'cash' });
  rejectedUnchanged(f, () => f.command('refund.post', refundInput(paid.sale, a, '1', '2026-10-04', 'RET-EMPTY-CASH', empty.id)), 'INSUFFICIENT_CASH');
  const partial = customerScenario(f, 'CAP-PARTIAL', '6'); const partialA = partial.returned('1');
  assert.equal(doc(f, partial.sale).outstanding, '6.00');
  rejectedUnchanged(f, () => f.command('refund.post', refundInput(partial.sale, partialA, '1', '2026-10-04')), 'REFUND_EXCEEDS_CREDIT');
  const partialB = partial.returned('1'); assert.equal(doc(f, partial.sale).customerCredit, '6.00');
  rejectedUnchanged(f, () => f.command('refund.post', refundInput(partial.sale, partialB, '7', '2026-10-04')), 'REFUND_EXCEEDS_CREDIT');
  f.command('refund.post', refundInput(partial.sale, partialA, '6', '2026-10-04'));
  rejectedUnchanged(f, () => f.command('refund.post', refundInput(partial.sale, partialB, '0.01', '2026-10-04')), 'REFUND_EXCEEDS_CREDIT');
  const incoming = f.command('refund.post', refundInput(supplier.a, returned, '6', '2026-10-04', 'RET-SUPPLIER-TO-CASH', empty.id));
  assert.equal(f.read('cash-ledger', { cashAccountId: empty.id }).balance, '6.00');
  f.command('transfer.post', { fromCashAccountId: empty.id, toCashAccountId: 'demo-bank', date: '2026-10-05', amount: '6', reference: 'Consume supplier refund cash' });
  rejectedUnchanged(f, () => reverseRefund(f, incoming, '2026-10-06'), 'INSUFFICIENT_CASH');
  assert.equal(f.read('refund', { id: incoming.id }).status, 'posted');
  assert.equal(doc(f, supplier.a).outstanding, '0.00');
  assert.equal(f.service.verifyAll().ok, true);
});

test('refund chronology, latest-source reversal and active-refund dependencies produce stable historical credit and cash snapshots', async t => {
  const f = await stockFixture(t); const s = supplierScenario(f, 'HISTORY');
  const returned = supplierReturn(f, s.receiptA, '1', '2026-10-03', 'RET-HISTORY-SOURCE');
  const first = f.command('refund.post', refundInput(s.a, returned, '2', '2026-10-04', 'RET-HISTORY-R1'));
  const last = f.command('refund.post', refundInput(s.a, returned, '4', '2026-10-05', 'RET-HISTORY-R2'));
  for (const [action, input] of [
    ['stock.reverse', { id: returned.id, date: '2026-10-06', reason: 'Blocked active refund' }],
    ['payment.reverse', { id: s.payment.id, date: '2026-10-06', reason: 'Blocked active refund' }],
    ['document.reverse', { id: s.a.id, date: '2026-10-06', reason: 'Blocked active refund' }],
  ]) rejectedUnchanged(f, () => f.command(action, input), 'ACTIVE_REFUNDS');
  rejectedUnchanged(f, () => reverseRefund(f, first, '2026-10-06'), 'REFUND_NOT_LATEST');
  rejectedUnchanged(f, () => reverseRefund(f, last, '2026-10-04'), 'REFUND_DATE_ORDER');
  reverseRefund(f, last, '2026-10-06'); reverseRefund(f, first, '2026-10-07');
  for (const [cutoff, outstanding, cash] of [
    ['2026-10-02', '0.00', '19988.00'], ['2026-10-03', '-6.00', '19988.00'],
    ['2026-10-04', '-4.00', '19990.00'], ['2026-10-05', '0.00', '19994.00'],
    ['2026-10-06', '-4.00', '19990.00'], ['2026-10-07', '-6.00', '19988.00'],
  ]) {
    assert.equal(doc(f, s.a, cutoff).outstanding, outstanding);
    assert.equal(f.read('overview', { asOf: cutoff }).cashBalance, cash);
  }
  const historical = f.read('refund', { id: first.id, asOf: '2026-10-05' });
  assert.equal(historical.status, 'posted'); assert.equal(historical.currentStatus, 'reversed');
  assert.equal(historical.reversalDate, null); assert.equal(historical.reversalJournalId, null);
  assert.throws(() => f.read('refund', { id: first.id, asOf: '2026-10-03' }), expectDomain('OUTSIDE_DATE_SCOPE', 404));
  f.command('stock.reverse', { id: returned.id, date: '2026-10-08', reason: 'Undo supplier return after refunds' });
  assertBalance(f, s.product, '4.000', '24.00'); assert.equal(doc(f, s.a).outstanding, '0.00');
  const reopened = f.open(); const user = reopened.getUser('admin-user');
  assert.equal(reopened.read(user, COMPANY, 'document', { id: s.a.id, asOf: '2026-10-03' }).outstanding, '-6.00');
  assert.equal(reopened.verifyAll().ok, true);
  const newReturn = supplierReturn(f, s.receiptA, '1', '2026-10-09', 'RET-HISTORY-FOR-CLOSED-PERIOD');
  const sameInvoiceLatest = f.command('refund.post', refundInput(s.a, newReturn, '1', '2026-10-09', 'RET-HISTORY-CASH-FIRST'));
  f.command('payment.post', { documentId: s.b.id, cashAccountId: 'demo-bank', date: '2026-10-09', amount: '16.80', number: 'RET-HISTORY-PAY-B' });
  const otherReturn = supplierReturn(f, s.receiptB, '1', '2026-10-09', 'RET-HISTORY-OTHER-INVOICE');
  const sameCashLatest = f.command('refund.post', refundInput(s.b, otherReturn, '1', '2026-10-09', 'RET-HISTORY-CASH-LAST'));
  rejectedUnchanged(f, () => reverseRefund(f, sameInvoiceLatest, '2026-10-10'), 'REFUND_NOT_LATEST');
  reverseRefund(f, sameCashLatest, '2026-10-10'); reverseRefund(f, sameInvoiceLatest, '2026-10-10');
  const period = f.read('periods').find(row => row.status === 'open'); f.command('period.review-close', preparePeriodReview(f.service, f.admin, 'demo-company', period));
  rejectedUnchanged(f, () => f.command('refund.post', refundInput(s.a, newReturn, '1', '2026-10-10')), 'PERIOD_CLOSED');
});

test('supplier return and refund failures roll back source, journal, audit, outbox and retry key; fresh authority protects an already committed replay', async t => {
  const f = await stockFixture(t); const s = supplierScenario(f, 'ATOMIC');
  const returnBody = { receiptId: s.receiptA.id, number: 'RET-ATOMIC-SUPPLIER', date: '2026-10-03',
    reason: 'Atomic supplier return', lines: [{ receiptLineId: s.receiptA.lines[0].id, quantity: '1' }] };
  async function failsAtomically(action, input, key) {
    const before = sourceCounts(f); const stockBefore = ledger(f, s.product); const docBefore = doc(f, s.a).outstanding;
    f.service.db.exec("CREATE TEMP TRIGGER returns_test_audit_failure BEFORE INSERT ON audit BEGIN SELECT RAISE(ABORT,'RETURNS_TEST_AUDIT_FAILURE'); END");
    try { assert.throws(() => f.command(action, input, key), /RETURNS_TEST_AUDIT_FAILURE/); }
    finally { f.service.db.exec('DROP TRIGGER returns_test_audit_failure'); }
    assert.deepEqual(sourceCounts(f), before); assert.equal(doc(f, s.a).outstanding, docBefore);
    assertBalance(f, s.product, stockBefore.quantity, stockBefore.value);
    assert.equal(f.service.verifyAll().ok, true);
  }
  await failsAtomically('stock.supplier-return.post', returnBody, 'returns-atomic-source');
  const returned = f.command('stock.supplier-return.post', returnBody, 'returns-atomic-source');
  const body = refundInput(s.a, returned, '2', '2026-10-04', 'RET-ATOMIC-REFUND');
  await failsAtomically('refund.post', body, 'returns-atomic-refund');
  const refund = f.command('refund.post', body, 'returns-atomic-refund'); const committed = sourceCounts(f);
  assert.equal(f.command('refund.post', body, 'returns-atomic-refund').id, refund.id);
  assert.deepEqual(sourceCounts(f), committed);
  rejectedUnchanged(f, () => f.command('refund.post', { ...body, amount: '1' }, 'returns-atomic-refund'), 'IDEMPOTENCY_CONFLICT');
  const before = f.read('refunds').find(source => source.id === refund.id);
  assert.throws(() => f.service.db.prepare("UPDATE refunds SET number='ILLEGAL' WHERE id=?").run(refund.id), /IMMUTABLE|SOURCE|REFUND/i);
  assert.throws(() => f.service.db.prepare('DELETE FROM refunds WHERE id=?').run(refund.id), /IMMUTABLE|SOURCE|REFUND/i);
  assert.deepEqual(f.read('refunds').find(source => source.id === refund.id), before);
  const viewer = f.service.getUser('viewer-user');
  assert.equal(f.service.read(viewer, COMPANY, 'refund', { id: refund.id }).id, refund.id);
  assert.throws(() => f.command('refund.post', { ...body, number: 'RET-VIEWER' }, 'returns-viewer', viewer), expectDomain('FORBIDDEN', 403));
  assert.throws(() => f.service.read(f.admin, 'demo-company-2', 'refund', { id: refund.id }), expectDomain('NOT_FOUND', 404));
  f.service.accessCommand(f.admin,'membership.set',{id:f.admin.id,companyId:COMPANY,granted:false,expectedRevision:f.admin.revision,
    reason:'Synthetic refund source access withdrawal'},'returns-withdraw-admin-membership');
  assert.throws(() => f.command('refund.post', body, 'returns-atomic-refund'), expectDomain('UNAUTHENTICATED', 401));
  assert.throws(() => f.command('refund.post', body, 'returns-atomic-refund',f.service.getUser(f.admin.id)), expectDomain('FORBIDDEN', 403));
  assert.equal(f.service.verifyAll().ok,true);
});
