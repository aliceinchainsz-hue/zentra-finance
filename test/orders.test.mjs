import test from 'node:test';
import assert from 'node:assert/strict';
import { preparePeriodReview } from './reconciliation-helpers.mjs';
import { randomUUID } from 'node:crypto';
import { stockFixture, postStockDocument, expectDomain, COMPANY } from './stock-helpers.mjs';
import { refundInput, stockReceipt, supplierReturn } from './returns-helpers.mjs';
import { ordersProduct, createOrder, reserveOrder, releaseOrder, fulfillOrder, fulfillmentInput,
  reverseFulfillment, supply, availability, counts, persisted, rejectedUnchanged, sourceChain, concurrentCommands } from './orders-helpers.mjs';

const state = (f, order, asOf) => f.read('order', { id: order.id, ...(asOf ? { asOf } : {}) });
const rowState = order => order.lines.map(line => [line.fulfilledQuantity, line.reservedQuantity, line.remainingQuantity, line.canceledQuantity]);
const stockState = (f, product, asOf) => { const report = f.read('stock-ledger', { productId: product.id, ...(asOf ? { asOf } : {}) }); return [report.quantity, report.value]; };
const availableState = (f, product, asOf) => { const row = availability(f, product, asOf); return [row.quantity, row.reservedQuantity, row.availableQuantity]; };

test('sale/purchase orders and manual reservations have no financial effect; partial fulfillment creates ordinary linked invoices, stock and journals compatible with customer cash refunds', async t => {
  const f = await stockFixture(t), product = ordersProduct(f, 'SOURCE-CHAIN');
  const initial = counts(f), initialCash = f.read('overview').cashBalance;
  const purchase = createOrder(f, product, { kind: 'purchase', number: 'ORD-SOURCE-PURCHASE', quantity: '4', unitPrice: '5' });
  const sale = createOrder(f, product, { number: 'ORD-SOURCE-SALE', quantity: '3', unitPrice: '10' });
  assert.deepEqual([purchase.plannedNet, purchase.plannedTax, purchase.plannedTotal], ['20.00', '4.00', '24.00']);
  assert.deepEqual([sale.plannedNet, sale.plannedTax, sale.plannedTotal], ['30.00', '6.00', '36.00']);
  assert.deepEqual([sale.fulfilledNet, sale.fulfilledTax, sale.fulfilledTotal, sale.roundingDifference], ['0.00', '0.00', '0.00', null]);
  for (const key of ['documents', 'stock_movements', 'journals', 'payments', 'refunds']) assert.equal(counts(f)[key], initial[key]);
  assert.equal(f.read('overview').cashBalance, initialCash); assert.deepEqual(stockState(f, product), ['0.000', '0.00']);
  rejectedUnchanged(f, () => reserveOrder(f, purchase, '1'), 'ORDER_KIND');
  const purchaseA = fulfillOrder(f, purchase, '2', 'ORD-SOURCE-BUY-A', '2026-10-02');
  const a = sourceChain(f, purchaseA, { quantity: '2.000', net: '10.00', tax: '2.00', total: '12.00', stockKind: 'receipt', cost: '10.00' });
  assert.equal(state(f, purchase).status, 'partial');
  const purchaseB = fulfillOrder(f, purchase, '2', 'ORD-SOURCE-BUY-B', '2026-10-03');
  sourceChain(f, purchaseB, { quantity: '2.000', net: '10.00', tax: '2.00', total: '12.00', stockKind: 'receipt', cost: '10.00' });
  assert.equal(state(f, purchase).status, 'fulfilled'); assert.equal(state(f, purchase).roundingDifference, '0.00');
  const beforeReservation = counts(f), beforeValue = stockState(f, product), beforeTrial = persisted(f.read('trial-balance'));
  const reserve = reserveOrder(f, sale, '3', '2026-10-03'); assert.equal(reserve.kind, 'reserve');
  assert.deepEqual(availableState(f, product), ['4.000', '3.000', '1.000']);
  const release = releaseOrder(f, sale, '1', '2026-10-03'); assert.equal(release.kind, 'release');
  assert.deepEqual(availableState(f, product), ['4.000', '2.000', '2.000']);
  for (const key of ['documents', 'stock_movements', 'journals', 'payments', 'refunds']) assert.equal(counts(f)[key], beforeReservation[key]);
  assert.deepEqual(stockState(f, product), beforeValue); assert.deepEqual(persisted(f.read('trial-balance')), beforeTrial);
  assert.equal(reserve.documentId, null); assert.equal(reserve.stockMovementId, null);
  const saleA = fulfillOrder(f, sale, '1', 'ORD-SOURCE-SELL-A', '2026-10-04');
  const delivered = sourceChain(f, saleA, { quantity: '1.000', net: '10.00', tax: '2.00', total: '12.00', stockKind: 'delivery', cost: '5.00' });
  assert.equal(saleA.lines[0].reservationDelta, '-1.000'); assert.deepEqual(availableState(f, product), ['3.000', '1.000', '2.000']);
  const saleB = fulfillOrder(f, sale, '2', 'ORD-SOURCE-SELL-B', '2026-10-05');
  sourceChain(f, saleB, { quantity: '2.000', net: '20.00', tax: '4.00', total: '24.00', stockKind: 'delivery', cost: '10.00' });
  assert.equal(saleB.lines[0].reservationDelta, '-1.000');
  assert.deepEqual(rowState(state(f, sale)), [['3.000', '0.000', '0.000', '0.000']]);
  assert.deepEqual(availableState(f, product), ['1.000', '0.000', '1.000']); assert.equal(f.read('overview').cashBalance, initialCash);
  f.command('payment.post', { documentId: a.invoice.id, cashAccountId: 'demo-bank', number: 'ORD-SOURCE-PAY', date: '2026-10-05', amount: '12' });
  f.command('payment.post', { documentId: delivered.invoice.id, cashAccountId: 'demo-bank', number: 'ORD-SOURCE-RECEIVE', date: '2026-10-05', amount: '12' });
  const returned = f.command('stock.return.post', { deliveryId: delivered.stock.id, number: 'ORD-SOURCE-CUSTOMER-RETURN',
    date: '2026-10-06', reason: 'Synthetic commercial return on an order fulfillment', lines: [{ deliveryLineId: delivered.stock.lines[0].id, quantity: '1' }] });
  assert.equal(returned.creditTotal, '12.00'); assert.equal(returned.cost, '5.00');
  const refund = f.command('refund.post', refundInput(delivered.invoice, returned, '12', '2026-10-07', 'ORD-SOURCE-CUSTOMER-REFUND'));
  assert.equal(refund.kind, 'customer-refund'); assert.equal(refund.sourceJournalId, delivered.invoice.journalId);
  assert.equal(refund.sourceReturnJournalId, returned.journalId); assert.equal(f.read('overview').cashBalance, '19988.00');
  assert.equal(state(f, sale).status, 'fulfilled'); assert.equal(state(f, sale).lines[0].fulfilledQuantity, '3.000', 'Commercial return does not reopen the source order');
  assert.deepEqual(stockState(f, product), ['2.000', '10.00']); assert.equal(f.read('trial-balance').difference, '0.00');
  assert.equal(f.service.verifyAll().ok, true);
});

test('independent partial invoices preserve snapshot price/tax, expose planned versus actual penny differences, and reject a zero-valued part without consuming quantity or reservation', async t => {
  const f = await stockFixture(t), product = ordersProduct(f, 'ROUNDING'); supply(f, product, '0.003', '3.3333', '2026-10-02', 'ROUNDING');
  const order = createOrder(f, product, { number: 'ORD-THREE-PENNIES', quantity: '0.003', unitPrice: '5.0000', taxRate: '0' });
  assert.deepEqual([order.plannedNet, order.plannedTax, order.plannedTotal], ['0.02', '0.00', '0.02']);
  reserveOrder(f, order, '0.003', '2026-10-03');
  for (const suffix of ['A', 'B', 'C']) {
    const input = fulfillmentInput(order, '0.001', `ORD-PENNY-${suffix}`, '2026-10-04');
    // Caller additions cannot override any immutable order-line price or tax.
    input.lines[0].unitPrice = '999'; input.lines[0].taxRate = '99';
    const event = f.command('order.fulfill', input);
    const { invoice } = sourceChain(f, event, { quantity: '0.001', net: '0.01', tax: '0.00', total: '0.01', stockKind: 'delivery' });
    assert.equal(invoice.lines[0].unitPrice, '5.0000'); assert.equal(invoice.lines[0].taxRate, '0.00');
    assert.equal(invoice.lines[0].description, order.lines[0].description);
  }
  const completed = state(f, order);
  assert.deepEqual([completed.status, completed.fulfilledNet, completed.fulfilledTax, completed.fulfilledTotal, completed.roundingDifference],
    ['fulfilled', '0.03', '0.00', '0.03', '0.01']);
  assert.deepEqual(stockState(f, product), ['0.000', '0.00']);
  const zeroProduct = ordersProduct(f, 'ZERO-PART'); supply(f, zeroProduct, '0.100', '1', '2026-10-02', 'ZERO-PART');
  const tiny = createOrder(f, zeroProduct, { number: 'ORD-ZERO-PART', quantity: '0.100', unitPrice: '0.1000', taxRate: '0' });
  assert.equal(tiny.plannedTotal, '0.01'); reserveOrder(f, tiny, '0.100', '2026-10-03');
  rejectedUnchanged(f, () => fulfillOrder(f, tiny, '0.001', 'ORD-ZERO-REJECT', '2026-10-04', 'orders-zero-part-retry'), 'VALIDATION', 400);
  assert.deepEqual(rowState(state(f, tiny)), [['0.000', '0.100', '0.100', '0.000']]);
  assert.deepEqual(availableState(f, zeroProduct), ['0.100', '0.100', '0.000']);
  fulfillOrder(f, tiny, '0.100', 'ORD-ZERO-REJECT', '2026-10-04', 'orders-zero-part-retry');
  assert.equal(state(f, tiny).status, 'fulfilled'); assert.equal(f.service.verifyAll().ok, true);
});

test('selected later order lines and mixed input ordering preserve source line identities without treating source ordinals as event or invoice ordinals', async t => {
  const f = await stockFixture(t), first = ordersProduct(f, 'LINE-FIRST'), second = ordersProduct(f, 'LINE-SECOND');
  supply(f, first, '1', '3', '2026-10-02', 'LINE-FIRST'); supply(f, second, '2', '5', '2026-10-02', 'LINE-SECOND');
  const order = createOrder(f, first, { number: 'ORD-MULTI-LINE', lines: [
    { productId: first.id, description: 'Synthetic first source line', quantity: '1', unitPrice: '7', taxRate: '0' },
    { productId: second.id, description: 'Synthetic second source line', quantity: '2', unitPrice: '11', taxRate: '20' },
  ] });
  const onlySecond = { id: order.id, date: '2026-10-03', reason: 'Only second source line selected',
    lines: [{ orderLineId: order.lines[1].id, quantity: '1' }] };
  const reserve = f.command('order.reserve', onlySecond); const release = f.command('order.release', {
    ...onlySecond, lines: [{ orderLineId: order.lines[1].id, quantity: '0.500' }],
  });
  for (const event of [reserve, release]) { assert.equal(event.lines.length, 1); assert.equal(event.lines[0].orderLineId, order.lines[1].id); }
  const event = f.command('order.fulfill', { id: order.id, date: '2026-10-04', dueDate: '2026-10-31',
    documentNumber: 'ORD-MULTI-SECOND-INV', stockNumber: 'ORD-MULTI-SECOND-STOCK', lines: [{ orderLineId: order.lines[1].id, quantity: '1' }] });
  const invoice = f.read('document', { id: event.documentId }), stock = f.read('stock-movement', { id: event.stockMovementId });
  assert.equal(invoice.lines.length, 1); assert.equal(invoice.lines[0].productId, second.id);
  assert.deepEqual([invoice.net, invoice.tax, invoice.total], ['11.00', '2.20', '13.20']);
  assert.equal(event.lines[0].orderLineId, order.lines[1].id); assert.equal(event.lines[0].reservationDelta, '-0.500');
  assert.equal(event.lines[0].documentLineId, invoice.lines[0].id); assert.equal(event.lines[0].stockLineId, stock.lines[0].id);
  assert.deepEqual(rowState(state(f, order)), [['0.000', '0.000', '1.000', '0.000'], ['1.000', '0.000', '1.000', '0.000']]);
  const mixed = f.command('order.fulfill', { id: order.id, date: '2026-10-05', dueDate: '2026-10-31',
    documentNumber: 'ORD-MULTI-MIXED-INV', stockNumber: 'ORD-MULTI-MIXED-STOCK', lines: [
      { orderLineId: order.lines[1].id, quantity: '1' }, { orderLineId: order.lines[0].id, quantity: '1' },
    ] });
  const mixedInvoice = f.read('document', { id: mixed.documentId }), mixedStock = f.read('stock-movement', { id: mixed.stockMovementId });
  assert.deepEqual([mixedInvoice.net, mixedInvoice.tax, mixedInvoice.total], ['18.00', '2.20', '20.20']);
  for (const linked of mixed.lines) {
    const original = order.lines.find(line => line.id === linked.orderLineId), docLine = mixedInvoice.lines.find(line => line.id === linked.documentLineId),
      stockLine = mixedStock.lines.find(line => line.id === linked.stockLineId);
    assert.ok(original && docLine && stockLine); assert.equal(docLine.productId, original.productId); assert.equal(docLine.description, original.description);
    assert.equal(docLine.unitPrice, original.unitPrice); assert.equal(docLine.taxRate, original.taxRate); assert.equal(stockLine.documentLineId, docLine.id);
    assert.equal(stockLine.productId, original.productId); assert.equal(linked.quantityDelta, '1.000');
  }
  assert.equal(state(f, order).status, 'fulfilled'); assert.deepEqual(stockState(f, first), ['0.000', '0.00']);
  assert.deepEqual(stockState(f, second), ['0.000', '0.00']); assert.equal(f.service.verifyAll().ok, true);
});

test('every physical OUT path protects all active reservations, including standalone delivery, supplier return, receipt reversal and customer-return reversal', async t => {
  const f = await stockFixture(t), product = ordersProduct(f, 'OUT-PATHS');
  const { document: purchase, receipt } = supply(f, product, '2', '5', '2026-10-02', 'OUT-PATHS');
  const order = createOrder(f, product, { number: 'ORD-LOCKED-STOCK', quantity: '2' }); reserveOrder(f, order, '2', '2026-10-03');
  const sale = postStockDocument(f, { kind: 'sale', number: 'ORD-STANDALONE-SALE', productId: product.id, quantity: '1', unitPrice: '10', date: '2026-10-03' });
  rejectedUnchanged(f, () => f.command('stock.delivery.post', { documentId: sale.id, number: 'ORD-STANDALONE-OUT', date: '2026-10-04',
    lines: [{ documentLineId: sale.lines[0].id, quantity: '0.001' }] }), 'INSUFFICIENT_AVAILABLE_STOCK');
  rejectedUnchanged(f, () => supplierReturn(f, receipt, '0.001', '2026-10-04', 'ORD-SUPPLIER-OUT'), 'INSUFFICIENT_AVAILABLE_STOCK');
  rejectedUnchanged(f, () => f.command('stock.reverse', { id: receipt.id, date: '2026-10-04', reason: 'Reserved receipt cannot leave stock' }), 'INSUFFICIENT_AVAILABLE_STOCK');
  assert.equal(f.read('document', { id: purchase.id }).outstanding, '10.00');
  const otherProduct = ordersProduct(f, 'RETURN-REVERSE'); supply(f, otherProduct, '2', '5', '2026-10-02', 'RETURN-REVERSE');
  const sold = postStockDocument(f, { kind: 'sale', number: 'ORD-RETURN-REVERSE-SALE', productId: otherProduct.id, quantity: '1', unitPrice: '10', date: '2026-10-03' });
  const delivered = f.command('stock.delivery.post', { documentId: sold.id, number: 'ORD-RETURN-REVERSE-DELIVERY', date: '2026-10-03',
    lines: [{ documentLineId: sold.lines[0].id, quantity: '1' }] });
  const returned = f.command('stock.return.post', { deliveryId: delivered.id, number: 'ORD-RETURN-REVERSE-IN', date: '2026-10-04',
    reason: 'Synthetic restored physical stock', lines: [{ deliveryLineId: delivered.lines[0].id, quantity: '1' }] });
  const next = createOrder(f, otherProduct, { number: 'ORD-RETURN-REVERSE-RESERVE', quantity: '2' }); reserveOrder(f, next, '2', '2026-10-05');
  rejectedUnchanged(f, () => f.command('stock.reverse', { id: returned.id, date: '2026-10-06', reason: 'Reserved customer-return stock cannot leave' }), 'INSUFFICIENT_AVAILABLE_STOCK');
  releaseOrder(f, next, '1', '2026-10-06');
  f.command('stock.reverse', { id: returned.id, date: '2026-10-06', reason: 'Explicit release now permits the quantity-negative inverse' });
  assert.deepEqual(availableState(f, otherProduct), ['1.000', '1.000', '0.000']);
  assert.equal(f.service.verifyAll().ok, true);
});

test('global product dates, own order chronology and inclusive historical availability prevent future-funded reservations and backdated IN movements', async t => {
  const f = await stockFixture(t), product = ordersProduct(f, 'DATES'); supply(f, product, '2', '5', '2026-10-05', 'DATES');
  const order = createOrder(f, product, { number: 'ORD-DATES', quantity: '2' });
  rejectedUnchanged(f, () => reserveOrder(f, order, '1', '2026-10-04'), 'ORDER_DATE_ORDER');
  reserveOrder(f, order, '2', '2026-10-06');
  rejectedUnchanged(f, () => releaseOrder(f, order, '1', '2026-10-05'), 'ORDER_DATE_ORDER');
  const future = postStockDocument(f, { number: 'ORD-DATES-NEW-BUY', productId: product.id, quantity: '1', unitPrice: '5', date: '2026-10-01' });
  rejectedUnchanged(f, () => stockReceipt(f, future, '1', '2026-10-05', 'ORD-DATES-BACKDATED-IN'), 'ORDER_DATE_ORDER');
  stockReceipt(f, future, '1', '2026-10-07', 'ORD-DATES-VALID-IN');
  assert.deepEqual(availableState(f, product, '2026-10-04'), ['0.000', '0.000', '0.000']);
  assert.deepEqual(availableState(f, product, '2026-10-05'), ['2.000', '0.000', '2.000']);
  assert.deepEqual(availableState(f, product, '2026-10-06'), ['2.000', '2.000', '0.000']);
  assert.deepEqual(availableState(f, product, '2026-10-07'), ['3.000', '2.000', '1.000']);
  assert.equal(state(f, order, '2026-10-05').events.length, 0);
  assert.equal(state(f, order, '2026-10-06').events.length, 1);
  assert.throws(() => f.read('order-event', { id: state(f, order).events[0].id, asOf: '2026-10-05' }), expectDomain('OUTSIDE_DATE_SCOPE', 404));
  releaseOrder(f, order, '2', '2026-10-08');
  const service = f.open(), user = service.getUser('admin-user');
  assert.deepEqual(persisted(service.read(user, COMPANY, 'order-availability', { asOf: '2026-10-06' })), persisted(f.read('order-availability', { asOf: '2026-10-06' })));
  assert.equal(service.verifyAll().ok, true);
});

test('cancel preserves completed sources, releases only remaining reservations and stays canceled after an atomic inverse; open-order inverses preserve latest and financial dependency rules without auto-reserving', async t => {
  const f = await stockFixture(t), product = ordersProduct(f, 'CANCEL'); supply(f, product, '4', '5', '2026-10-02', 'CANCEL');
  const canceled = createOrder(f, product, { number: 'ORD-CANCEL-PARTIAL', quantity: '4' }); reserveOrder(f, canceled, '3', '2026-10-03');
  const first = fulfillOrder(f, canceled, '1', 'ORD-CANCEL-ONE', '2026-10-04');
  const beforeCancel = counts(f), cash = f.read('overview').cashBalance;
  const cancel = f.command('order.cancel', { id: canceled.id, date: '2026-10-05', reason: 'Synthetic remaining work canceled' });
  assert.equal(cancel.kind, 'cancel'); assert.equal(cancel.lines[0].reservationDelta, '-2.000');
  assert.equal(state(f, canceled).status, 'canceled'); assert.deepEqual(rowState(state(f, canceled)), [['1.000', '0.000', '0.000', '3.000']]);
  assert.equal(f.read('document', { id: first.documentId }).status, 'posted'); assert.equal(f.read('stock-movement', { id: first.stockMovementId }).status, 'posted');
  for (const key of ['documents', 'stock_movements', 'journals', 'payments', 'refunds']) assert.equal(counts(f)[key], beforeCancel[key]);
  assert.equal(f.read('overview').cashBalance, cash);
  for (const call of [() => reserveOrder(f, canceled, '1', '2026-10-06'), () => releaseOrder(f, canceled, '1', '2026-10-06'),
    () => fulfillOrder(f, canceled, '1', 'ORD-CANCEL-BLOCKED', '2026-10-06')]) rejectedUnchanged(f, call, 'ORDER_CLOSED');
  const inverse = reverseFulfillment(f, first, '2026-10-06'); assert.equal(inverse.kind, 'fulfill-reversal'); assert.equal(inverse.reversalOf, first.id);
  assert.equal(inverse.lines[0].quantityDelta, '-1.000'); assert.equal(inverse.lines[0].reservationDelta, '0.000');
  assert.deepEqual(rowState(state(f, canceled)), [['0.000', '0.000', '0.000', '4.000']]); assert.equal(state(f, canceled).status, 'canceled');
  const history = state(f, canceled, '2026-10-04');
  assert.equal(history.status, 'partial'); assert.equal(history.currentStatus, 'canceled'); assert.equal(history.canceledDate, null); assert.equal(history.canceledReason, null);
  assert.deepEqual(rowState(history), [['1.000', '2.000', '3.000', '0.000']]);
  assert.equal(history.events.find(event => event.id === first.id).reversalEventId, null);
  assert.equal(history.events.some(event => event.id === inverse.id || event.id === cancel.id), false);
  const open = createOrder(f, product, { number: 'ORD-OPEN-INVERSE', quantity: '2' });
  const a = fulfillOrder(f, open, '1', 'ORD-OPEN-FIRST', '2026-10-07');
  const b = fulfillOrder(f, open, '1', 'ORD-OPEN-LAST', '2026-10-08');
  rejectedUnchanged(f, () => reverseFulfillment(f, a, '2026-10-09'), 'ORDER_FULFILLMENT_NOT_LATEST');
  rejectedUnchanged(f, () => f.command('document.reverse', { id: b.documentId, date: '2026-10-09', reason: 'Combined source only' }), 'ORDER_MANAGED_SOURCE');
  rejectedUnchanged(f, () => f.command('stock.reverse', { id: b.stockMovementId, date: '2026-10-09', reason: 'Combined source only' }), 'ORDER_MANAGED_SOURCE');
  const payment = f.command('payment.post', { documentId: b.documentId, cashAccountId: 'demo-bank', number: 'ORD-OPEN-PAYMENT', date: '2026-10-09', amount: '12' });
  rejectedUnchanged(f, () => reverseFulfillment(f, b, '2026-10-10'), 'ACTIVE_PAYMENTS');
  assert.equal(f.read('stock-movement', { id: b.stockMovementId }).status, 'posted', 'Failed nested invoice inverse rolls back the preceding stock inverse');
  f.command('payment.reverse', { id: payment.id, date: '2026-10-10', reason: 'Synthetic dependency cleared' });
  reverseFulfillment(f, b, '2026-10-10'); assert.deepEqual(rowState(state(f, open)), [['1.000', '0.000', '1.000', '0.000']]);
  reserveOrder(f, open, '1', '2026-10-11'); reverseFulfillment(f, a, '2026-10-12');
  assert.equal(state(f, open).status, 'open'); assert.deepEqual(rowState(state(f, open)), [['0.000', '1.000', '2.000', '0.000']]);
  assert.deepEqual(availableState(f, product), ['4.000', '1.000', '3.000']);
  const period = f.read('periods').find(row => row.status === 'open'); f.command('period.review-close', preparePeriodReview(f.service, f.admin, 'demo-company', period));
  rejectedUnchanged(f, () => releaseOrder(f, open, '1', '2026-10-12'), 'PERIOD_CLOSED');
  assert.equal(f.service.verifyAll().ok, true);
});

test('source quantity, line identity, immutable rows, idempotency and fresh roles protect order commands; injected audit/outbox faults roll back nested sources and retry keys', async t => {
  const f = await stockFixture(t), product = ordersProduct(f, 'ATOMIC'); supply(f, product, '3', '5', '2026-10-02', 'ATOMIC');
  const orderInput = { kind: 'sale', number: 'ORD-ATOMIC', partyId: 'demo-customer', date: '2026-10-01', expectedDate: '2026-10-31',
    lines: [{ productId: product.id, description: 'Synthetic atomic order', quantity: '2', unitPrice: '10', taxRate: '20' }] };
  function fault(action, input, key, table) {
    const before = counts(f), beforeState = persisted({ orders: f.read('orders'), availability: f.read('order-availability'),
      stock: f.read('stock-ledger', { productId: product.id }), trial: f.read('trial-balance'), cash: f.read('overview').cashBalance });
    f.service.db.exec(`CREATE TEMP TRIGGER orders_test_fault BEFORE INSERT ON ${table} BEGIN SELECT RAISE(ABORT,'ORDERS_TEST_FAULT'); END`);
    try { assert.throws(() => f.command(action, input, key), /ORDERS_TEST_FAULT/); }
    finally { f.service.db.exec('DROP TRIGGER orders_test_fault'); }
    assert.deepEqual(counts(f), before);
    assert.deepEqual(persisted({ orders: f.read('orders'), availability: f.read('order-availability'),
      stock: f.read('stock-ledger', { productId: product.id }), trial: f.read('trial-balance'), cash: f.read('overview').cashBalance }), beforeState);
    assert.equal(f.service.verifyAll().ok, true); return f.command(action, input, key);
  }
  const order = fault('order.create', orderInput, 'orders-atomic-create', 'audit');
  const reserveInput = { id: order.id, date: '2026-10-03', reason: 'Synthetic fault reserve', lines: [{ orderLineId: order.lines[0].id, quantity: '1' }] };
  const reserved = fault('order.reserve', reserveInput, 'orders-atomic-reserve', 'outbox');
  const afterReserve = counts(f); assert.equal(f.command('order.reserve', reserveInput, 'orders-atomic-reserve').id, reserved.id); assert.deepEqual(counts(f), afterReserve);
  rejectedUnchanged(f, () => f.command('order.reserve', { ...reserveInput, reason: 'Changed request' }, 'orders-atomic-reserve'), 'IDEMPOTENCY_CONFLICT');
  rejectedUnchanged(f, () => reserveOrder(f, order, '1.001'), 'ORDER_QUANTITY_EXCEEDED');
  rejectedUnchanged(f, () => releaseOrder(f, order, '1.001'), 'RESERVATION_EXCEEDED');
  rejectedUnchanged(f, () => fulfillOrder(f, order, '2.001', 'ORD-TOO-MUCH'), 'ORDER_QUANTITY_EXCEEDED');
  const other = createOrder(f, product, { number: 'ORD-WRONG-LINE', quantity: '1' });
  rejectedUnchanged(f, () => f.command('order.reserve', { ...reserveInput, lines: [{ orderLineId: other.lines[0].id, quantity: '0.001' }] }), 'NOT_FOUND', 404);
  for (const quantity of ['0', '-1', '0.0001', '1e0', 1, null]) rejectedUnchanged(f, () => reserveOrder(f, order, quantity), 'VALIDATION', 400);
  const releaseInput = { ...reserveInput, reason: 'Fault release', lines: [{ orderLineId: order.lines[0].id, quantity: '0.500' }] };
  fault('order.release', releaseInput, 'orders-atomic-release', 'audit');
  const fulfillment = fault('order.fulfill', fulfillmentInput(order, '0.500', 'ORD-ATOMIC-FULFILL'), 'orders-atomic-fulfill', 'outbox');
  fault('order.fulfillment.reverse', { id: fulfillment.id, date: '2026-10-05', reason: 'Fault inverse' }, 'orders-atomic-inverse', 'audit');
  fault('order.cancel', { id: order.id, date: '2026-10-06', reason: 'Fault cancel' }, 'orders-atomic-cancel', 'outbox');
  const immutable = persisted(state(f, order));
  for (const [table, sourceId] of [['orders', order.id], ['order_lines', order.lines[0].id], ['order_events', reserved.id], ['order_event_lines', reserved.lines[0].id]]) {
    assert.throws(() => f.service.db.prepare(`DELETE FROM ${table} WHERE id=?`).run(sourceId), /IMMUTABLE|ORDER|SOURCE/i);
    const column = table === 'orders' ? 'number' : table === 'order_lines' ? 'description' : table === 'order_events' ? 'reason' : 'quantity_delta';
    assert.throws(() => f.service.db.prepare(`UPDATE ${table} SET ${column}=${column} WHERE id=?`).run(sourceId), /IMMUTABLE|ORDER|SOURCE/i);
  }
  assert.deepEqual(persisted(state(f, order)), immutable);
  const viewer = f.service.getUser('viewer-user'), outsider = f.service.getUser('outsider-user');
  assert.equal(f.service.read(viewer, COMPANY, 'order', { id: order.id }).id, order.id);
  assert.throws(() => f.command('order.create', { ...orderInput, number: 'ORD-VIEWER' }, 'orders-viewer', viewer), expectDomain('FORBIDDEN', 403));
  assert.throws(() => f.service.read(outsider, COMPANY, 'orders'), expectDomain('FORBIDDEN', 403));
  assert.throws(() => f.service.read(f.admin, 'demo-company-2', 'order', { id: order.id }), expectDomain('NOT_FOUND', 404));
  assert.throws(() => f.service.read(f.admin, 'demo-company-2', 'order-event', { id: reserved.id }), expectDomain('NOT_FOUND', 404));
  const foreignProduct = f.command('product.create', { code: 'ORD-OTHER-COMPANY', name: 'Synthetic scoped product', unit: 'adet' }, randomUUID(), f.admin, 'demo-company-2');
  rejectedUnchanged(f, () => f.command('order.create', { ...orderInput, number: 'ORD-FOREIGN-PRODUCT', lines: [{ ...orderInput.lines[0], productId: foreignProduct.id }] }), 'NOT_FOUND', 404);
  f.service.accessCommand(f.admin,'user.create',{username:'orders-guardian@synthetic.local',name:'Synthetic second administrator',role:'admin',
    password:'Synthetic-Guardian-2026',companyIds:[COMPANY],reason:'Preserve an administrator during order role revocation'},'orders-create-guardian');
  f.service.accessCommand(f.admin,'user.update',{id:f.admin.id,name:f.admin.name,role:'viewer',active:true,expectedRevision:f.admin.revision,
    reason:'Synthetic order writer role downgrade'},'orders-downgrade-admin');
  assert.throws(() => f.command('order.create', orderInput, 'orders-atomic-create'), expectDomain('UNAUTHENTICATED', 401));
  assert.throws(() => f.command('order.reserve', reserveInput, 'orders-atomic-reserve'), expectDomain('UNAUTHENTICATED', 401));
  const fresh=f.service.getUser(f.admin.id);
  assert.throws(() => f.command('order.create', orderInput, 'orders-atomic-create',fresh), expectDomain('FORBIDDEN', 403));
  assert.throws(() => f.command('order.reserve', reserveInput, 'orders-atomic-reserve',fresh), expectDomain('FORBIDDEN', 403));
  assert.equal(f.service.verifyAll().ok,true);
});

test('independent connections competing for the last stock unit accept one reservation; concurrent exact-key fulfillment retries commit one event, invoice, stock source and audit', async t => {
  const f = await stockFixture(t), product = ordersProduct(f, 'RACE'); supply(f, product, '1', '5', '2026-10-02', 'RACE');
  const orders = ['A', 'B'].map(suffix => createOrder(f, product, { number: 'ORD-RACE-' + suffix, quantity: '1' }));
  const before = counts(f);
  const outcomes = await concurrentCommands(f, orders.map((order, index) => ({ action: 'order.reserve', key: 'orders-race-reserve-' + index,
    input: { id: order.id, date: '2026-10-03', reason: 'Synthetic simultaneous last-unit reservation', lines: [{ orderLineId: order.lines[0].id, quantity: '1' }] } })));
  const accepted = outcomes.filter(value => value.result), denied = outcomes.filter(value => value.error);
  assert.equal(accepted.length, 1, JSON.stringify(outcomes)); assert.equal(denied.length, 1); assert.equal(denied[0].error.code, 'INSUFFICIENT_AVAILABLE_STOCK'); assert.equal(denied[0].error.status, 409);
  assert.equal(counts(f).order_events, before.order_events + 1); assert.equal(counts(f).audit, before.audit + 1); assert.equal(counts(f).journals, before.journals);
  assert.deepEqual(availableState(f, product), ['1.000', '1.000', '0.000']);
  const winner = orders.find(order => order.id === accepted[0].result.orderId), loser = orders.find(order => order.id !== winner.id);
  rejectedUnchanged(f, () => fulfillOrder(f, loser, '1', 'ORD-RACE-LOSER', '2026-10-04'), 'INSUFFICIENT_AVAILABLE_STOCK');
  const settled = counts(f), body = fulfillmentInput(winner, '1', 'ORD-RACE-WINNER', '2026-10-04');
  const retries = await concurrentCommands(f, [1, 2].map(() => ({ action: 'order.fulfill', input: body, key: 'orders-race-same-key' })));
  assert.ok(retries.every(value => value.result), JSON.stringify(retries)); assert.equal(retries[0].result.id, retries[1].result.id);
  assert.equal(retries[0].result.documentId, retries[1].result.documentId); assert.equal(retries[0].result.stockMovementId, retries[1].result.stockMovementId);
  const committed = counts(f); assert.equal(committed.order_events, settled.order_events + 1); assert.equal(committed.documents, settled.documents + 1);
  assert.equal(committed.stock_movements, settled.stock_movements + 1); assert.equal(committed.idempotency, settled.idempotency + 1);
  assert.equal(f.read('audit').filter(event => event.entityId === retries[0].result.id).length, 1);
  sourceChain(f, retries[0].result, { quantity: '1.000', net: '10.00', tax: '2.00', total: '12.00', stockKind: 'delivery', cost: '5.00' });
  assert.equal(state(f, winner).status, 'fulfilled'); assert.equal(state(f, loser).status, 'open');
  assert.deepEqual(availableState(f, product), ['0.000', '0.000', '0.000']); assert.equal(f.service.verifyAll().ok, true);
});
