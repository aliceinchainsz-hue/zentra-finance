import test from 'node:test';
import assert from 'node:assert/strict';
import { preparePeriodReview } from './reconciliation-helpers.mjs';
import { randomUUID } from 'node:crypto';
import { stockFixture, postStockDocument, expectDomain, journalIsBalanced, COMPANY } from './stock-helpers.mjs';

function product(f, suffix = '1') {
  return f.command('product.create', { code: `STOCK-${suffix}`, name: `Synthetic stock ${suffix}`, unit: 'adet' });
}
function receive(f, document, quantity, number = randomUUID(), date = document.date) {
  return f.command('stock.receipt.post', { documentId: document.id, number, date,
    lines: [{ documentLineId: document.lines[0].id, quantity }] });
}
function deliver(f, document, quantity, number = randomUUID(), date = document.date) {
  return f.command('stock.delivery.post', { documentId: document.id, number, date,
    lines: [{ documentLineId: document.lines[0].id, quantity }] });
}
function returned(f, delivery, quantity, number = randomUUID(), date = delivery.date, key) {
  return f.command('stock.return.post', { deliveryId: delivery.id, number, date,
    reason: 'Synthetic customer return', lines: [{ deliveryLineId: delivery.lines[0].id, quantity }] }, key);
}
function ledger(f, item, asOf) { return f.read('stock-ledger', { productId: item.id, ...(asOf ? { asOf } : {}) }); }
function account(f, code) { return f.read('trial-balance').rows.find(row => row.accountCode === code); }
function balances(report, quantity, value) { assert.equal(report.quantity, quantity); assert.equal(report.value, value); }
function counts(f) {
  return Object.fromEntries(['documents', 'payments', 'journals', 'stock-movements', 'audit'].map(resource => [resource, f.read(resource).length]));
}
function journalAccounts(f, movement) {
  assert.ok(movement.journalId, 'A nonzero stock financial effect has a journal');
  const journal = f.read('journal', { id: movement.journalId });
  journalIsBalanced(journal);
  assert.equal(journal.sourceId, movement.id);
  return Object.fromEntries(journal.lines.map(line => [line.accountCode, [line.debit, line.credit]]));
}
function movementDetail(f, movement) { return f.read('stock-movement', { id: movement.id }); }

test('weighted-average stock, fractional returns and fully paid customer credit reconcile exactly to physical and financial sources', async t => {
  const f = await stockFixture(t);
  const item = product(f);
  const purchaseA = postStockDocument(f, { number: 'STOCK-BUY-A', productId: item.id, quantity: '3', unitPrice: '0.3333' });
  const pending = f.read('inventory-overview');
  const pendingItem = pending.rows.find(row => row.productId === item.id);
  balances(pendingItem, '0.000', '0.00');
  assert.equal(pendingItem.pendingReceiptQuantity, '3.000', 'Invoicing is not physical receipt');
  assert.equal(pending.purchaseClearing, '1.00');
  const receiptA = receive(f, purchaseA, '3', 'STOCK-RECEIPT-A');
  assert.equal(receiptA.cost, '1.00');
  assert.equal(receiptA.sourceJournalId, purchaseA.journalId);
  assert.deepEqual(journalAccounts(f, receiptA), { '153': ['1.00', '0.00'], '159': ['0.00', '1.00'] });
  const purchaseB = postStockDocument(f, { number: 'STOCK-BUY-B', productId: item.id, quantity: '2', unitPrice: '0.5555' });
  const receiptB = receive(f, purchaseB, '2', 'STOCK-RECEIPT-B');
  assert.equal(receiptB.cost, '1.11');
  balances(ledger(f, item), '5.000', '2.11');
  assert.equal(ledger(f, item).unitCost, '0.4220');
  assert.equal(account(f, '159').balance, '0.00');
  assert.equal(account(f, '153').balance, '2.11');

  const sale = postStockDocument(f, { kind: 'sale', number: 'STOCK-SALE-A', productId: item.id,
    quantity: '5', unitPrice: '10', taxRate: '20' });
  f.command('payment.post', { documentId: sale.id, cashAccountId: 'demo-bank', date: sale.date, amount: '60', number: 'STOCK-PAID' });
  const delivery = deliver(f, sale, '1.001', 'STOCK-DELIVERY-A');
  assert.equal(delivery.cost, '0.42');
  assert.equal(delivery.sourceJournalId, sale.journalId);
  assert.deepEqual(journalAccounts(f, delivery), { '621': ['0.42', '0.00'], '153': ['0.00', '0.42'] });
  balances(ledger(f, item), '3.999', '1.69');
  const beforeReturnCash = f.read('overview').cashBalance;
  const returnA = returned(f, delivery, '0.500', 'STOCK-RETURN-A');
  const returnB = returned(f, delivery, '0.501', 'STOCK-RETURN-B');
  assert.deepEqual([returnA.cost, returnA.netCredit, returnA.taxCredit, returnA.creditTotal], ['0.21', '5.00', '1.00', '6.00']);
  assert.deepEqual([returnB.cost, returnB.netCredit, returnB.taxCredit, returnB.creditTotal], ['0.21', '5.01', '1.00', '6.01']);
  assert.deepEqual(journalAccounts(f, returnB), {
    '153': ['0.21', '0.00'], '621': ['0.00', '0.21'], '600': ['5.01', '0.00'],
    '391': ['1.00', '0.00'], '120': ['0.00', '6.01'],
  });
  balances(ledger(f, item), '5.000', '2.11');
  const returnedDelivery = movementDetail(f, delivery);
  assert.equal(returnedDelivery.lines[0].returnedQuantity, '1.001');
  assert.equal(returnedDelivery.lines[0].returnableQuantity, '0.000');
  const saleAfter = f.read('document', { id: sale.id });
  assert.equal(saleAfter.outstanding, '-12.01');
  assert.equal(saleAfter.customerCredit, '12.01');
  assert.equal(f.read('overview').cashBalance, beforeReturnCash, 'A commercial return never implies a cash refund');
  assert.equal(f.read('overview').receivables, '-12.01');
  assert.equal(f.read('overview').netSales, '39.99');
  assert.equal(account(f, '621').balance, '0.00');
  const beforeRejectedPayment = counts(f);
  assert.throws(() => f.command('payment.post', { documentId: sale.id, cashAccountId: 'demo-bank', date: sale.date,
    amount: '0.01', number: 'STOCK-CREDIT-CANNOT-COLLECT' }), expectDomain('OVERPAYMENT'));
  assert.deepEqual(counts(f), beforeRejectedPayment);
  const trial = f.read('trial-balance');
  assert.equal(trial.difference, '0.00');
  assert.equal(trial.totalDebit, trial.totalCredit);
  const rows = ledger(f, item).rows;
  for (const movement of [receiptA, receiptB, delivery, returnA, returnB]) {
    assert.ok(rows.some(row => row.sourceId === movement.id && row.journalId === movement.journalId && row.sourceJournalId === movement.sourceJournalId));
    assert.ok(f.read('audit').some(event => event.entityId === movement.id));
  }
  assert.equal(f.service.verifyAll().ok, true);
});

test('invoice-line credit allocation spans separate deliveries and zero-cost movements preserve exact final pennies', async t => {
  const f = await stockFixture(t);
  const item = product(f, 'ROUND');
  const purchase = postStockDocument(f, { number: 'STOCK-TINY-BUY', productId: item.id, quantity: '0.003', unitPrice: '3.3333' });
  receive(f, purchase, '0.003', 'STOCK-TINY-RECEIPT');
  const sale = postStockDocument(f, { kind: 'sale', number: 'STOCK-TINY-SALE', productId: item.id,
    quantity: '0.003', unitPrice: '3.3333', taxRate: '20' });
  assert.equal(sale.net, '0.01'); assert.equal(sale.tax, '0.00');
  const deliveries = ['A', 'B', 'C'].map(suffix => deliver(f, sale, '0.001', `STOCK-TINY-DELIVERY-${suffix}`));
  assert.deepEqual(deliveries.map(value => value.cost), ['0.00', '0.01', '0.00']);
  assert.equal(deliveries[0].journalId, null);
  assert.equal(deliveries[2].journalId, null);
  balances(ledger(f, item), '0.000', '0.00');
  const returns = deliveries.map((delivery, index) => returned(f, delivery, '0.001', `STOCK-TINY-RETURN-${index}`));
  assert.deepEqual(returns.map(value => value.cost), ['0.00', '0.01', '0.00']);
  assert.deepEqual(returns.map(value => value.netCredit), ['0.00', '0.01', '0.00'],
    'Allocate original invoice line cumulatively across deliveries, rather than rounding each independently');
  assert.deepEqual(returns.map(value => value.taxCredit), ['0.00', '0.00', '0.00']);
  assert.equal(returns[0].journalId, null);
  assert.equal(returns[2].journalId, null);
  assert.equal(journalIsBalanced(f.read('journal', { id: returns[1].journalId })), 2n,
    'The penny of original stock cost and the penny of commercial credit share one atomic journal');
  balances(ledger(f, item), '0.003', '0.01');
  assert.equal(f.read('document', { id: sale.id }).outstanding, '0.00');
  assert.equal(account(f, '600').balance, '0.00');
  assert.equal(account(f, '621').balance, '0.00');
  assert.equal(f.service.verifyAll().ok, true);
});

test('stock ceilings, malformed quantities and scoped source identifiers reject atomically; successful idempotency never bypasses fresh authorization', async t => {
  const f = await stockFixture(t);
  const item = product(f, 'BOUND');
  const purchase = postStockDocument(f, { number: 'STOCK-BOUND-BUY', productId: item.id, quantity: '2', unitPrice: '5' });
  const receiptInput = { documentId: purchase.id, number: 'STOCK-BOUND-RECEIPT', date: purchase.date,
    lines: [{ documentLineId: purchase.lines[0].id, quantity: '2' }] };
  const receipt = f.command('stock.receipt.post', receiptInput, 'stock-idempotent-receipt');
  const settled = counts(f);
  assert.deepEqual(f.command('stock.receipt.post', receiptInput, 'stock-idempotent-receipt'), receipt);
  assert.deepEqual(counts(f), settled);
  assert.throws(() => f.command('stock.receipt.post', { ...receiptInput, number: 'CHANGED' }, 'stock-idempotent-receipt'), expectDomain('IDEMPOTENCY_CONFLICT'));
  const sale = postStockDocument(f, { kind: 'sale', number: 'STOCK-BOUND-SALE', productId: item.id, quantity: '3', unitPrice: '10' });
  const invalidInputs = [
    ['stock.delivery.post', { documentId: sale.id, number: 'OVER-STOCK', date: sale.date, lines: [{ documentLineId: sale.lines[0].id, quantity: '2.001' }] }, 'INSUFFICIENT_STOCK', 409],
    ['stock.delivery.post', { documentId: sale.id, number: 'OVER-SALE', date: sale.date, lines: [{ documentLineId: sale.lines[0].id, quantity: '3.001' }] }, 'QUANTITY_EXCEEDED', 409],
    ['stock.receipt.post', { ...receiptInput, number: 'OVER-PURCHASE', lines: [{ documentLineId: purchase.lines[0].id, quantity: '0.001' }] }, 'QUANTITY_EXCEEDED', 409],
  ];
  for (const [action, input, code, status] of invalidInputs) {
    const before = counts(f); const state = ledger(f, item);
    assert.throws(() => f.command(action, input), expectDomain(code, status));
    assert.deepEqual(counts(f), before);
    balances(ledger(f, item), state.quantity, state.value);
  }
  for (const quantity of ['-1', '0', '0.0001', '1e0', 1, null]) {
    const before = counts(f);
    assert.throws(() => f.command('stock.delivery.post', { documentId: sale.id, number: randomUUID(), date: sale.date,
      lines: [{ documentLineId: sale.lines[0].id, quantity }] }), expectDomain('VALIDATION', 400));
    assert.deepEqual(counts(f), before);
  }
  const delivery = deliver(f, sale, '1', 'STOCK-BOUND-DELIVERY');
  const beforeOverReturn = counts(f);
  assert.throws(() => returned(f, delivery, '1.001', 'OVER-RETURN'), expectDomain('QUANTITY_EXCEEDED'));
  assert.deepEqual(counts(f), beforeOverReturn);
  const outsider = f.service.getUser('outsider-user');
  const viewer = f.service.getUser('viewer-user');
  assert.throws(() => f.service.read(outsider, COMPANY, 'stock-ledger', { productId: item.id }), expectDomain('FORBIDDEN', 403));
  assert.equal(f.service.read(viewer, COMPANY, 'stock-ledger', { productId: item.id }).quantity, '1.000');
  assert.throws(() => f.command('product.create', { code: 'VIEWER', name: 'Blocked', unit: 'adet' }, 'viewer-product', viewer), expectDomain('FORBIDDEN', 403));
  assert.throws(() => f.service.read(f.admin, 'demo-company-2', 'stock-ledger', { productId: item.id }), expectDomain('NOT_FOUND', 404));
  f.service.accessCommand(f.admin,'membership.set',{id:f.admin.id,companyId:COMPANY,granted:false,expectedRevision:f.admin.revision,
    reason:'Synthetic stock access withdrawal'},'stock-withdraw-admin-membership');
  assert.throws(() => f.command('stock.receipt.post', receiptInput, 'stock-idempotent-receipt'), expectDomain('UNAUTHENTICATED', 401),
    'Membership withdrawal revokes the previously captured user epoch');
  assert.throws(() => f.command('stock.receipt.post', receiptInput, 'stock-idempotent-receipt',f.service.getUser(f.admin.id)), expectDomain('FORBIDDEN', 403),
    'A fresh user still cannot replay a receipt after company access is withdrawn');
  assert.equal(f.service.verifyAll().ok,true);
});

test('stock chronology, period closure, reversal dependencies and historical quantities survive a second database connection', async t => {
  const f = await stockFixture(t);
  const item = product(f, 'HISTORY');
  const purchase = postStockDocument(f, { number: 'STOCK-HISTORY-BUY', productId: item.id, quantity: '2', unitPrice: '5', date: '2026-10-01' });
  const receipt = receive(f, purchase, '2', 'STOCK-HISTORY-RECEIPT', '2026-10-03');
  const sale = postStockDocument(f, { kind: 'sale', number: 'STOCK-HISTORY-SALE', productId: item.id, quantity: '1', unitPrice: '10', taxRate: '20', date: '2026-10-01' });
  assert.throws(() => deliver(f, sale, '1', 'STOCK-BACKDATED', '2026-10-02'), expectDomain('STOCK_DATE_ORDER'));
  const delivery = deliver(f, sale, '1', 'STOCK-HISTORY-DELIVERY', '2026-10-04');
  const customerReturn = returned(f, delivery, '0.500', 'STOCK-HISTORY-RETURN', '2026-10-05');
  balances(ledger(f, item, '2026-10-02'), '0.000', '0.00');
  balances(ledger(f, item, '2026-10-03'), '2.000', '10.00');
  balances(ledger(f, item, '2026-10-04'), '1.000', '5.00');
  balances(ledger(f, item, '2026-10-05'), '1.500', '7.50');
  assert.throws(() => f.read('stock-movement', { id: delivery.id, asOf: '2026-10-03' }), expectDomain('OUTSIDE_DATE_SCOPE', 404));
  assert.throws(() => f.command('document.reverse', { id: sale.id, date: '2026-10-06', reason: 'Blocked active stock' }), expectDomain('STOCK_DEPENDENCY'));
  assert.throws(() => f.command('stock.reverse', { id: receipt.id, date: '2026-10-06', reason: 'Blocked later stock' }), expectDomain('STOCK_NOT_LATEST'));
  assert.throws(() => f.command('stock.reverse', { id: delivery.id, date: '2026-10-06', reason: 'Blocked active return' }), expectDomain('STOCK_DEPENDENCY'));
  const reverseReturn = f.command('stock.reverse', { id: customerReturn.id, date: '2026-10-06', reason: 'Reverse customer return' });
  assert.ok(reverseReturn.reversalJournalId);
  balances(ledger(f, item), '1.000', '5.00');
  const oldReturn = f.read('stock-movement', { id: customerReturn.id, asOf: '2026-10-05' });
  assert.equal(oldReturn.status, 'posted'); assert.equal(oldReturn.currentStatus, 'reversed');
  assert.equal(oldReturn.reversalJournalId, null);
  assert.equal(oldReturn.reversalDate, null);
  const reverseDelivery = f.command('stock.reverse', { id: delivery.id, date: '2026-10-07', reason: 'Reverse latest delivery' });
  assert.ok(reverseDelivery.reversalJournalId);
  balances(ledger(f, item), '2.000', '10.00');
  f.command('stock.reverse', { id: receipt.id, date: '2026-10-08', reason: 'Reverse latest receipt' });
  balances(ledger(f, item), '0.000', '0.00');
  f.command('document.reverse', { id: sale.id, date: '2026-10-08', reason: 'Reverse source after stock' });
  f.command('document.reverse', { id: purchase.id, date: '2026-10-08', reason: 'Reverse source after stock' });
  const second = f.open();
  const restartedAdmin = second.getUser('admin-user');
  const restoredHistory = second.read(restartedAdmin, COMPANY, 'stock-ledger', { productId: item.id, asOf: '2026-10-05' });
  balances(restoredHistory, '1.500', '7.50');
  assert.deepEqual(restoredHistory.rows, ledger(f, item, '2026-10-05').rows);
  assert.equal(second.verifyAll().ok, true);
  const unreceived = postStockDocument(f, { number: 'STOCK-CLOSED-PENDING', productId: item.id,
    quantity: '1', unitPrice: '5', date: '2026-10-09' });
  const period = f.read('periods').find(row => row.status === 'open');
  f.command('period.review-close', preparePeriodReview(f.service, f.admin, 'demo-company', period));
  const beforeClosed = counts(f);
  assert.throws(() => receive(f, unreceived, '1', 'STOCK-CLOSED', '2026-10-09'), expectDomain('PERIOD_CLOSED'));
  assert.deepEqual(counts(f), beforeClosed);
});

test('stock source immutability and an injected audit failure protect quantities, cost journals and idempotency in one transaction', async t => {
  const f = await stockFixture(t);
  const item = product(f, 'ATOMIC');
  const purchase = postStockDocument(f, { number: 'STOCK-ATOMIC-BUY', productId: item.id, quantity: '2', unitPrice: '5' });
  const receipt = receive(f, purchase, '2', 'STOCK-ATOMIC-RECEIPT');
  const sale = postStockDocument(f, { kind: 'sale', number: 'STOCK-ATOMIC-SALE', productId: item.id, quantity: '1', unitPrice: '10' });
  const before = counts(f);
  const beforeInventory = ledger(f, item);
  const beforeIdempotency = f.service.db.prepare('SELECT COUNT(*) AS count FROM idempotency').get().count;
  f.service.db.exec("CREATE TEMP TRIGGER stock_test_audit_failure BEFORE INSERT ON audit BEGIN SELECT RAISE(ABORT,'STOCK_TEST_AUDIT_FAILURE'); END");
  try {
    assert.throws(() => f.command('stock.delivery.post', { documentId: sale.id, number: 'STOCK-ATOMIC-DELIVERY', date: sale.date,
      lines: [{ documentLineId: sale.lines[0].id, quantity: '1' }] }, 'stock-atomic-key'), /STOCK_TEST_AUDIT_FAILURE/);
  } finally { f.service.db.exec('DROP TRIGGER stock_test_audit_failure'); }
  assert.deepEqual(counts(f), before);
  balances(ledger(f, item), beforeInventory.quantity, beforeInventory.value);
  assert.equal(f.service.db.prepare('SELECT COUNT(*) AS count FROM idempotency').get().count, beforeIdempotency);
  const unchanged = movementDetail(f, receipt);
  // Fixed test SQL targets existing posted sources; no catalog change bypasses safeguards.
  assert.throws(() => f.service.db.prepare("UPDATE stock_movements SET number='ILLEGAL' WHERE id=?").run(receipt.id), /IMMUTABLE|SOURCE|STOCK/i);
  assert.throws(() => f.service.db.prepare('DELETE FROM stock_movements WHERE id=?').run(receipt.id), /IMMUTABLE|SOURCE|STOCK/i);
  assert.deepEqual(movementDetail(f, receipt).lines, unchanged.lines);
  const good = deliver(f, sale, '1', 'STOCK-AFTER-ROLLBACK');
  assert.equal(good.cost, '5.00');
  balances(ledger(f, item), '1.000', '5.00');
  assert.equal(f.service.verifyAll().ok, true);
});

test('quantities above Number precision retain every thousandth and legitimate zero-cost deliveries remain distinct from pending cost', async t => {
  const f = await stockFixture(t);
  const item = product(f, 'BIG');
  const purchase = postStockDocument(f, { number: 'STOCK-BIG-BUY', productId: item.id,
    quantity: '9007199254740.993', unitPrice: '0.0001' });
  assert.equal(purchase.net, '900719925.47');
  receive(f, purchase, '9007199254740.993', 'STOCK-BIG-RECEIPT');
  balances(ledger(f, item), '9007199254740.993', '900719925.47');
  const sale = postStockDocument(f, { kind: 'sale', number: 'STOCK-BIG-SALE', productId: item.id, quantity: '0.001', unitPrice: '10' });
  const pending = f.read('inventory-overview');
  assert.equal(pending.hasPendingDeliveries, true);
  const delivery = deliver(f, sale, '0.001', 'STOCK-BIG-DELIVERY');
  assert.equal(delivery.cost, '0.00'); assert.equal(delivery.journalId, null);
  balances(ledger(f, item), '9007199254740.992', '900719925.47');
  assert.equal(f.read('inventory-overview').hasPendingDeliveries, false,
    'A completed zero-cost stock delivery cannot remain classified as uninvoiced or pending valuation');
  const result = returned(f, delivery, '0.001', 'STOCK-BIG-RETURN');
  assert.equal(result.cost, '0.00'); assert.equal(result.creditTotal, '0.01');
  assert.ok(result.journalId, 'Nonzero commercial credit still needs a journal even when cost is zero');
  balances(ledger(f, item), '9007199254740.993', '900719925.47');
  assert.equal(f.service.verifyAll().ok, true);
});
