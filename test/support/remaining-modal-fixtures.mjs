import { preparePeriodReview } from '../reconciliation-helpers.mjs';

// Existing production commands create disposable synthetic prerequisites.
// They are setup, not acceptance of the UI forms used by the subject scenarios.
export function remainingModalFixture(h, type, variant) {
  const c = h.company(type + '-' + variant), cmd = (action, input) => h.command(c, action, input), get = (resource, params = {}) => h.read(c, resource, params);
  const customer = cmd('party.create', { code: 'C', name: 'Synthetic customer', kind: 'customer' });
  const supplier = cmd('party.create', { code: 'S', name: 'Synthetic supplier', kind: 'supplier' });
  const bank = cmd('cash-account.create', { name: 'Synthetic bank', kind: 'bank' });
  const product = cmd('product.create', { code: 'P', name: 'Synthetic product', unit: 'adet' });
  let serial = 0;
  const doc = (kind, stock = true, quantity = '2') => {
    const d = cmd('document.post', { kind, number: 'SETUP-DOC-' + ++serial, partyId: (kind === 'sale' ? customer : supplier).id, date: '2026-10-01', dueDate: '2026-10-31', lines: [{ ...(stock ? { productId: product.id } : {}), description: 'Synthetic prerequisite', quantity, unitPrice: '10', taxRate: '0' }] });
    return get('document', { id: d.id });
  };
  const pay = d => cmd('payment.post', { documentId: d.id, cashAccountId: bank.id, amount: d.total, date: '2026-10-02', number: 'SETUP-PAY-' + ++serial });
  const stock = (kind, d, quantity = '2') => {
    const s = cmd('stock.' + kind + '.post', { documentId: d.id, date: '2026-10-02', number: 'SETUP-STOCK-' + ++serial, lines: [{ documentLineId: d.lines[0].id, quantity }] });
    return get('stock-movement', { id: s.id });
  };
  pay(doc('sale', false, '10')); stock('receipt', doc('purchase', true, '10'), '10');
  const f = { type, variant, c, cmd, get, customer, supplier, bank, product };
  if (['stock-reverse', 'refund-reverse'].includes(type)) {
    const returned = variant.includes('return') || type === 'refund-reverse';
    const customerSide = variant === 'delivery' || variant === 'customer-return' || variant === 'customer';
    const d = doc(customerSide ? 'sale' : 'purchase'); if (returned) pay(d);
    const movement = stock(customerSide ? 'delivery' : 'receipt', d);
    if (!returned) f.source = movement;
    else {
      const source = cmd(customerSide ? 'stock.return.post' : 'stock.supplier-return.post', { [customerSide ? 'deliveryId' : 'receiptId']: movement.id, date: '2026-10-03', number: 'SETUP-RETURN', reason: 'Synthetic prerequisite return', lines: [{ [customerSide ? 'deliveryLineId' : 'receiptLineId']: movement.lines[0].id, quantity: '1' }] });
      f.source = get('stock-movement', { id: source.id });
      if (type === 'refund-reverse') f.source = cmd('refund.post', { documentId: d.id, returnId: source.id, cashAccountId: bank.id, date: '2026-10-04', amount: '5', number: 'SETUP-REFUND', reason: 'Synthetic prerequisite refund' });
    }
  } else if (['order-action', 'order-event-reverse'].includes(type)) {
    const direction = variant.endsWith('purchase') ? 'purchase' : 'sale';
    const o = cmd('order.create', { kind: direction, number: 'SETUP-ORDER', partyId: (direction === 'sale' ? customer : supplier).id, date: '2026-10-01', expectedDate: '2026-10-31', lines: [{ productId: product.id, description: 'Synthetic order source', quantity: '3', unitPrice: '10', taxRate: '0' }] });
    f.source = get('order', { id: o.id }); f.action = variant.split('-')[0];
    if (type === 'order-event-reverse') f.event = cmd('order.fulfill', { id: o.id, date: '2026-10-03', dueDate: '2026-10-31', documentNumber: 'SETUP-FULFILL-INVOICE', stockNumber: 'SETUP-FULFILL-STOCK', lines: [{ orderLineId: f.source.lines[0].id, quantity: '1' }] });
    else if (f.action === 'release' || f.action === 'cancel' && direction === 'sale') cmd('order.reserve', { id: o.id, date: '2026-10-03', reason: 'Synthetic prerequisite reservation', lines: [{ orderLineId: f.source.lines[0].id, quantity: '1' }] });
  } else if (type === 'reconciliation-void') {
    const preview = get('reconciliation-preview', { kind: 'party', targetId: customer.id, asOf: '2026-10-05' });
    f.source = cmd('reconciliation.create', { kind: 'party', targetId: customer.id, asOf: '2026-10-05', declaredBalance: preview.balance, expectedSnapshot: preview.sourceDigest, reason: 'Synthetic prerequisite reconciliation' });
    if (variant === 'confirmed') cmd('reconciliation.confirm', { id: f.source.id, reason: 'Synthetic prerequisite confirmation', expectedSnapshot: f.source.sourceDigest });
  } else if (type === 'correction-request') {
    f.source = doc('sale', false); f.period = get('periods')[0];
    cmd('period.review-close', preparePeriodReview(h.service, h.actor(), c.id, f.period));
  } else throw Error('Undeclared remaining modal type');
  return f;
}

export async function openRemainingModal(h, f) {
  const { nav, ui, dialog, loaded } = h;
  if (f.type === 'stock-reverse') {
    await nav('stock'); await ui('stock-tab-products').click(); await loaded(); await ui('stock-source-link-' + f.source.id).click(); await dialog.locator('[data-action="stock-reverse-confirm"]').click();
  } else if (f.type === 'refund-reverse') {
    await nav('payments'); await ui('payment-tab-refunds').click(); await loaded(); await ui('source-link-' + f.source.id).first().click(); await dialog.locator('[data-action="refund-reverse-confirm"]').click();
  } else if (['order-action', 'order-event-reverse'].includes(f.type)) {
    await nav('orders'); await ui('orders-list-tab').click(); await loaded(); await ui('order-detail-' + f.source.id).click();
    if (f.type === 'order-action') await ui('order-' + f.action).click();
    else { await ui('order-event-detail-' + f.event.id).click(); await ui('order-event-reverse-' + f.event.id).click(); }
  } else if (f.type === 'reconciliation-void') {
    await nav('reconciliations'); await ui('reconciliation-detail-' + f.source.id).click(); await ui('reconciliation-void').click();
  } else {
    await nav('documents'); await ui('documents-list-tab').click(); await loaded(); await ui('source-link-' + f.source.id).first().click(); await dialog.getByTestId('journal-link-' + f.source.journalId).click(); await ui('correction-check').click();
  }
  const form = h.page.locator('[data-form="' + f.type + '"]'); await form.waitFor(); return form;
}
