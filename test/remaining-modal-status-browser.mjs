import assert from 'node:assert/strict';
import { runMatrix } from './support/matrix-browser.mjs';

const baseline = process.env.EXPECT_MISSING_SAVED_STATUS === 'true';
await runMatrix('remaining-modal-saved-status', async h => {
  const { company, command, read, page, ui, dialog, expect, until, nav, fill, loaded, login, select, hold, requests, mark, result, setStage, fingerprint } = h;
  const date = '2026-10-05', reason = 'Synthetic remaining modal saved status';
  result.oldBugs = [];
  const fixtures = ['stock-reverse', 'order-action', 'order-event-reverse'].map(type => {
    const c = company(type), cmd = (action, input) => command(c, action, input), get = (resource, params = {}) => read(c, resource, params);
    const supplier = cmd('party.create', { code: 'S', name: 'Synthetic supplier', kind: 'supplier' });
    const customer = cmd('party.create', { code: 'C', name: 'Synthetic customer', kind: 'customer' });
    const product = cmd('product.create', { code: 'P', name: 'Synthetic stock product', unit: 'adet' });
    const purchase = cmd('document.post', { kind: 'purchase', number: 'SETUP-PURCHASE', partyId: supplier.id, date: '2026-10-01', dueDate: '2026-10-31', lines: [{ productId: product.id, description: 'Synthetic stock setup', quantity: '10', unitPrice: '10', taxRate: '0' }] });
    const detail = get('document', { id: purchase.id });
    const receipt = cmd('stock.receipt.post', { documentId: purchase.id, date: '2026-10-02', number: 'SETUP-RECEIPT', lines: [{ documentLineId: detail.lines[0].id, quantity: '10' }] });
    if (type === 'stock-reverse') return { type, c, get, receipt, path: '/stock-movements/' + receipt.id + '/reverse' };
    const created = cmd('order.create', { kind: 'sale', number: 'SETUP-ORDER', partyId: customer.id, date: '2026-10-01', expectedDate: '2026-10-31', lines: [{ productId: product.id, description: 'Synthetic order setup', quantity: '3', unitPrice: '10', taxRate: '0' }] });
    const order = get('order', { id: created.id });
    const event = cmd('order.fulfill', { id: order.id, date: '2026-10-03', dueDate: '2026-10-31', documentNumber: 'SETUP-FULFILL-INVOICE', stockNumber: 'SETUP-FULFILL-STOCK', lines: [{ orderLineId: order.lines[0].id, quantity: '1' }] });
    return { type, c, get, order, event, path: type === 'order-action' ? '/orders/' + order.id + '/reserve' : '/order-events/' + event.id + '/reverse' };
  });
  await login();
  let discard = true, prompts = 0;
  page.on('dialog', async prompt => { ++prompts; await (discard ? prompt.accept() : prompt.dismiss()); });
  for (const f of fixtures) {
    setStage(f.type); discard = true; await nav('overview'); await select(f.c); await nav('stock'); await ui('stock-tab-products').click(); await loaded();
    const productForm = ui('product-form'); await fill(productForm, { code: 'KEEP-RAW', name: 'Unsaved product ' + f.type, unit: 'raw unit' });
    const draft = await productForm.evaluate(node => [...new FormData(node)]);
    if (f.type === 'stock-reverse') {
      await ui('stock-source-link-' + f.receipt.id).click(); await dialog.locator('[data-action="stock-reverse-confirm"]').click();
      await fill(ui('stock-reverse-form'), { date, reason });
    } else {
      await ui('stock-source-link-' + f.event.stockMovementId).click();
      if (f.type === 'order-action') {
        await ui('order-detail-' + f.order.id).click(); await ui('order-reserve').click();
        await fill(ui('order-action-form'), { date, reason }); await ui('order-quantity-' + f.order.lines[0].id).fill('1');
      } else {
        await ui('order-event-detail-' + f.event.id).click(); await ui('order-event-reverse-' + f.event.id).click();
        await fill(ui('order-event-reverse-form'), { date, reason });
      }
    }
    const form = page.locator('[data-form="' + f.type + '"]'); await form.waitFor();
    const oldPosts = requests.filter(r => r.method === 'POST').length, oldPrompts = prompts, before = fingerprint();
    const path = '/api/companies/' + f.c.id + f.path, reply = await hold(url => url.pathname === path, { method: 'POST' });
    discard = false; await form.locator('[type="submit"]').click(); await reply.ready(); assert.equal(reply.record.status, 201); assert.notEqual(fingerprint(), before);
    if (f.type === 'stock-reverse') assert.equal(f.get('stock-movement', { id: f.receipt.id }).currentStatus, 'reversed');
    else if (f.type === 'order-action') assert.equal(f.get('order', { id: f.order.id }).events.filter(e => e.kind === 'reserve' && e.date === date).length, 1);
    else { const e = f.get('order-event', { id: f.event.id }); assert.equal(e.status, 'reversed'); assert.equal(f.get('document', { id: e.documentId }).status, 'reversed'); assert.equal(f.get('stock-movement', { id: e.stockMovementId }).currentStatus, 'reversed'); }
    const committed = fingerprint(); reply.release(); await reply.settled(); await expect(dialog).not.toBeVisible();
    await until(() => productForm.getAttribute('aria-busy').then(v => v !== 'true'), 'original page is settled');
    assert.equal(prompts, oldPrompts + 1); assert.deepEqual(await productForm.evaluate(node => [...new FormData(node)]), draft); assert.equal(fingerprint(), committed);
    assert.equal(requests.filter(r => r.method === 'POST').length, oldPosts + 1);
    const visible = await page.locator('#toast').isVisible(), text = await page.locator('#toast').textContent();
    const honest = visible && text.includes('kaydedildi') && text.includes('koruduğunuz');
    if (!honest) result.oldBugs.push({ type: f.type, actualHttpStatus: 201, otherDraftPreserved: true, savedStatusMissing: true });
    assert.equal(honest, !baseline, 'committed original command must report saved state when another draft blocks navigation');
    await reply.dispose(); mark(f.type + '-real-201-other-draft-preserved-' + (baseline ? 'missing-status-confirmed' : 'saved-status-visible'), { actualHttpStatus: 201, financialSnapshotUnchangedAfterReply: true });
  }
  assert.equal(result.oldBugs.length, baseline ? 3 : 0);
});
