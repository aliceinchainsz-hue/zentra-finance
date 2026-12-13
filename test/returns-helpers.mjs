import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { postStockDocument, journalIsBalanced } from './stock-helpers.mjs';

export function returnsProduct(f, suffix = '1') {
  return f.command('product.create', { code: `RET-${suffix}`, name: `Synthetic return ${suffix}`, unit: 'adet' });
}
export function stockReceipt(f, document, quantity, date = document.date, number = randomUUID()) {
  return f.command('stock.receipt.post', { documentId: document.id, number, date,
    lines: [{ documentLineId: document.lines[0].id, quantity }] });
}
export function supplierReturn(f, receipt, quantity, date = receipt.date, number = randomUUID(), key) {
  return f.command('stock.supplier-return.post', { receiptId: receipt.id, number, date,
    reason: 'Synthetic supplier return', lines: [{ receiptLineId: receipt.lines[0].id, quantity }] }, key);
}
export function refundInput(document, returned, amount, date = returned.date, number = randomUUID(), cashAccountId = 'demo-bank') {
  return { documentId: document.id, returnId: returned.id, cashAccountId, number, date, amount,
    reason: 'Synthetic source-bound cash refund' };
}
export function sourceCounts(f) {
  const counts = Object.fromEntries(['documents', 'payments', 'refunds', 'stock-movements', 'journals', 'audit']
    .map(resource => [resource, f.read(resource).length]));
  counts.idempotency = f.service.db.prepare('SELECT COUNT(*) AS count FROM idempotency').get().count;
  counts.outbox = f.service.db.prepare('SELECT COUNT(*) AS count FROM outbox').get().count;
  return counts;
}
export function returnJournalAccounts(f, source) {
  assert.ok(source.journalId);
  const journal = f.read('journal', { id: source.journalId });
  journalIsBalanced(journal);
  assert.equal(journal.sourceId, source.id);
  return Object.fromEntries(journal.lines.map(line => [line.accountCode, [line.debit, line.credit]]));
}
export function supplierScenario(f, suffix = '1') {
  const product = returnsProduct(f, suffix);
  const a = postStockDocument(f, { productId: product.id, number: `RET-BUY-A-${suffix}`,
    quantity: '2', unitPrice: '5', taxRate: '20', date: '2026-10-01' });
  const b = postStockDocument(f, { productId: product.id, number: `RET-BUY-B-${suffix}`,
    quantity: '2', unitPrice: '7', taxRate: '20', date: '2026-10-01' });
  const payment = f.command('payment.post', { documentId: a.id, cashAccountId: 'demo-bank',
    date: '2026-10-02', amount: '12', number: `RET-PAY-A-${suffix}` });
  const receiptA = stockReceipt(f, a, '2', '2026-10-02', `RET-RECEIPT-A-${suffix}`);
  const receiptB = stockReceipt(f, b, '2', '2026-10-02', `RET-RECEIPT-B-${suffix}`);
  return { product, a, b, payment, receiptA, receiptB };
}
export function customerScenario(f, suffix = 'C', paidAmount = '24') {
  const product = returnsProduct(f, suffix);
  const purchase = postStockDocument(f, { productId: product.id, number: `RET-C-BUY-${suffix}`,
    quantity: '2', unitPrice: '5', date: '2026-10-01' });
  stockReceipt(f, purchase, '2', '2026-10-01', `RET-C-RECEIPT-${suffix}`);
  const sale = postStockDocument(f, { kind: 'sale', productId: product.id, number: `RET-C-SALE-${suffix}`,
    quantity: '2', unitPrice: '10', taxRate: '20', date: '2026-10-01' });
  const payment = f.command('payment.post', { documentId: sale.id, cashAccountId: 'demo-bank',
    date: '2026-10-02', amount: paidAmount, number: `RET-C-PAY-${suffix}` });
  const delivery = f.command('stock.delivery.post', { documentId: sale.id, date: '2026-10-02',
    number: `RET-C-DELIVERY-${suffix}`, lines: [{ documentLineId: sale.lines[0].id, quantity: '2' }] });
  const returned = quantity => f.command('stock.return.post', { deliveryId: delivery.id,
    number: randomUUID(), date: '2026-10-03', reason: 'Synthetic customer return',
    lines: [{ deliveryLineId: delivery.lines[0].id, quantity }] });
  return { product, purchase, sale, payment, delivery, returned };
}
