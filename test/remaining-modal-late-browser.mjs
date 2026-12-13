import assert from 'node:assert/strict';
import { runMatrix } from './support/matrix-browser.mjs';
import { remainingModalFixture, openRemainingModal } from './support/remaining-modal-fixtures.mjs';

const group = process.env.REMAINING_MODAL_GROUP;
const variants = {
  stock: [['stock-reverse', 'receipt'], ['stock-reverse', 'delivery'], ['stock-reverse', 'customer-return'], ['stock-reverse', 'supplier-return'], ['refund-reverse', 'customer'], ['refund-reverse', 'supplier']],
  orders: [['order-action', 'reserve-sale'], ['order-action', 'release-sale'], ['order-action', 'fulfill-sale'], ['order-action', 'fulfill-purchase'], ['order-action', 'cancel-sale'], ['order-action', 'cancel-purchase'], ['order-event-reverse', 'reverse-sale'], ['order-event-reverse', 'reverse-purchase']],
  review: [['reconciliation-void', 'created'], ['reconciliation-void', 'confirmed'], ['correction-request', 'closed-source']],
}[group];
if (!variants) throw Error('Select one declared bounded remaining modal group.');
await runMatrix('remaining-modal-late-' + group, async h => {
    const { page, ui, dialog, expect, nav, select, login, fill, hold, requests, fingerprint, mark, setStage } = h;
  const date = '2026-10-05', reason = 'Synthetic subject remaining modal command';
  const chosen = variants.filter(([type, variant]) => !process.env.REMAINING_MODAL_ONLY || type + '/' + variant === process.env.REMAINING_MODAL_ONLY); assert.ok(chosen.length);
  const modes = process.env.REMAINING_MODAL_DROP_ONLY === 'true' ? [true] : [false, true];
  const fixtures = chosen.flatMap(([type, variant]) => modes.map(drop => {
    const f = { ...remainingModalFixture(h, type, variant), drop };
    if (['order-action', 'order-event-reverse'].includes(type)) {
      f.newOrder = f.cmd('order.create', { kind: 'sale', number: 'SETUP-NEW-MODAL-ORDER', partyId: f.customer.id, date: '2026-10-01', expectedDate: '2026-10-31', lines: [{ productId: f.product.id, description: 'Synthetic newer independent modal', quantity: '2', unitPrice: '10', taxRate: '0' }] });
    }
    if (type === 'reconciliation-void') {
      const preview = f.get('reconciliation-preview', { kind: 'party', targetId: f.customer.id, asOf: '2026-10-06' });
      f.newReconciliation = f.cmd('reconciliation.create', { kind: 'party', targetId: f.customer.id, asOf: '2026-10-06', declaredBalance: preview.balance, expectedSnapshot: preview.sourceDigest, reason: 'Synthetic newer independent modal' });
    }
    return f;
  }));
  await login(); let prompts = 0; page.on('dialog', async prompt => { ++prompts; await prompt.accept(); });
  for (const f of fixtures) {
    setStage(f.type + '/' + f.variant + '/' + (f.drop ? 'lost-reply' : 'late-201'));
    await nav('overview'); await select(f.c); const form = await openRemainingModal(h, f);
    // Programmatic fill splits focus and insertText. A real pointer gesture
    // retires the modal's queued autofocus before either fill phase begins.
    if (['order-action', 'order-event-reverse'].includes(f.type)) await form.locator('input[type="text"]').first().click();
    await fill(form, f.type === 'order-action' && f.action === 'fulfill' ? { date, dueDate: '2026-10-31', documentNumber: 'SUBJECT-INVOICE', stockNumber: 'SUBJECT-STOCK' } : { reason, ...(['stock-reverse', 'refund-reverse', 'order-action', 'order-event-reverse'].includes(f.type) ? { date } : {}) });
    if (f.type === 'order-action' && f.action !== 'cancel') await ui('order-quantity-' + f.source.lines[0].id).fill('1');
    const expected = f.type === 'order-action' && f.action === 'fulfill' ? { date, dueDate: '2026-10-31', documentNumber: 'SUBJECT-INVOICE', stockNumber: 'SUBJECT-STOCK' } : { reason, ...(['stock-reverse', 'refund-reverse', 'order-action', 'order-event-reverse'].includes(f.type) ? { date } : {}) };
    for (const [name, value] of Object.entries(expected)) await expect(form.locator('[name="' + name + '"]').first()).toHaveValue(value);
    if (f.type === 'order-action' && f.action !== 'cancel') await expect(ui('order-quantity-' + f.source.lines[0].id)).toHaveValue('1');
    await form.evaluate(node => { window.__subjectNativeEvents = []; for (const type of ['invalid', 'submit']) node.addEventListener(type, event => window.__subjectNativeEvents.push({ type, name: event.target.name || null }), true); });
    assert.equal(await form.evaluate(node => [...node.elements].every(control => !control.willValidate || control.validity.valid)), true, 'Subject input must be valid before waiting for any financial POST');
    const suffix = f.type === 'stock-reverse' ? '/stock-movements/' + f.source.id + '/reverse' : f.type === 'refund-reverse' ? '/refunds/' + f.source.id + '/reverse' : f.type === 'order-action' ? '/orders/' + f.source.id + '/' + f.action : f.type === 'order-event-reverse' ? '/order-events/' + f.event.id + '/reverse' : f.type === 'reconciliation-void' ? '/reconciliations/' + f.source.id + '/void' : '/correction-requests';
    const path = '/api/companies/' + f.c.id + suffix, oldPosts = requests.filter(r => r.method === 'POST').length;
    const before = fingerprint(), reply = await hold(url => url.pathname === path, { method: 'POST', drop: f.drop });
    await form.locator('[type="submit"]').click();
    try { await reply.ready(); } catch (error) { h.result.subjectDiagnostic = { type: f.type, variant: f.variant, drop: f.drop, expectedSource: f.source.id, form: await form.evaluate(node => ({ dataset: { ...node.dataset }, busy: node.getAttribute('aria-busy'), valid: [...node.elements].every(control => !control.willValidate || control.validity.valid), controls: [...node.querySelectorAll('input,select,textarea')].map(control => ({ name: control.name, value: control.value, valid: control.validity.valid, disabled: control.disabled })), error: node.querySelector('.form-error')?.textContent })), subjectPosts: requests.filter(r => r.method === 'POST' && r.path === path).length, nativeEvents: await page.evaluate(() => window.__subjectNativeEvents), routeEntered: reply.record.entered, routePhase: reply.record.phase, actualHttpStatus: reply.record.status }; throw error; }
    assert.equal(reply.record.status, 201); assert.notEqual(fingerprint(), before);
    assert.equal(reply.record.entered, true); assert.equal(reply.record.phase, 'real-response-ready'); const beforeDuplicateEvents = await page.evaluate(() => window.__subjectNativeEvents); assert.equal(beforeDuplicateEvents.filter(event => event.type === 'invalid').length, 0); assert.equal(beforeDuplicateEvents.filter(event => event.type === 'submit').length, 1);
    assert.equal(await form.locator('input,select,textarea,button').evaluateAll(nodes => nodes.every(node => node.disabled)), true);
    await form.evaluate(node => node.requestSubmit()); assert.equal(requests.filter(r => r.method === 'POST').length, oldPosts + 1);
    if (f.type === 'stock-reverse') assert.equal(f.get('stock-movement', { id: f.source.id }).currentStatus, 'reversed');
    if (f.type === 'refund-reverse') assert.equal(f.get('refund', { id: f.source.id }).status, 'reversed');
    if (f.type === 'order-action') {
      const order = f.get('order', { id: f.source.id }), events = order.events.filter(event => event.kind === f.action && event.date === date); assert.equal(events.length, 1);
      if (f.action === 'cancel') assert.equal(order.status, 'canceled');
      if (f.action === 'fulfill') { const event = f.get('order-event', { id: events[0].id }); assert.equal(f.get('document', { id: event.documentId }).total, '10.00'); assert.equal(f.get('stock-movement', { id: event.stockMovementId }).kind, f.variant.endsWith('sale') ? 'delivery' : 'receipt'); }
    }
    if (f.type === 'order-event-reverse') { const event = f.get('order-event', { id: f.event.id }); assert.equal(event.status, 'reversed'); assert.equal(f.get('document', { id: event.documentId }).status, 'reversed'); assert.equal(f.get('stock-movement', { id: event.stockMovementId }).currentStatus, 'reversed'); }
    if (f.type === 'reconciliation-void') assert.equal(f.get('reconciliation', { id: f.source.id }).status, 'void');
    if (f.type === 'correction-request') { const records = f.get('correction-requests').filter(record => record.reason === reason); assert.equal(records.length, 1); assert.equal(records[0].sourceJournalId, f.source.journalId); assert.equal(f.get('periods').find(period => period.id === f.period.id).status, 'closed'); }
    const committed = fingerprint(), beforeClosePrompts = prompts; await ui('detail-close').click(); await expect(dialog).not.toBeVisible(); assert.equal(prompts, beforeClosePrompts, 'Busy close abandons UI ownership, not the persisted command');
    let current;
    if (f.type === 'stock-reverse') { current = ui('product-form'); await fill(current, { code: 'NEW-RAW', name: 'Synthetic newer literal product', unit: 'raw unit ' }); await ui('stock-source-link-' + f.source.id).click(); }
    else if (f.type === 'refund-reverse') { current = ui('refund-form'); await fill(current, { number: 'Synthetic newer literal refund', reason: 'raw reason ' }); await ui('source-link-' + f.source.id).first().click(); }
    else if (['order-action', 'order-event-reverse'].includes(f.type)) { await ui('order-detail-' + f.newOrder.id).click(); await ui('order-cancel').click(); current = ui('order-action-form'); await fill(current, { reason: 'Synthetic newer literal order cancel ' }); }
    else if (f.type === 'reconciliation-void') { await ui('reconciliation-detail-' + f.newReconciliation.id).click(); await ui('reconciliation-void').click(); current = ui('reconciliation-void-form'); await fill(current, { reason: 'Synthetic newer literal reconciliation void ' }); }
    else { await ui('source-link-' + f.source.id).first().click(); await dialog.getByTestId('journal-link-' + f.source.journalId).click(); await ui('correction-check').click(); current = ui('correction-form'); await fill(current, { reason: 'Synthetic newer literal correction request ' }); }
    await expect(current).toBeAttached(); await expect(dialog).toBeVisible();
    // Focus only after the current UI is rendered, before releasing the old
    // real reply. This gives the late callback a settled newer owner to respect.
    const focus = await current.evaluate(node => Boolean(node.closest('#detail-dialog'))) ? current.locator('input,textarea').first() : ui('detail-close'); await focus.focus(); await expect(focus).toBeFocused();
    const captured = await current.evaluate(node => [...new FormData(node)]), modal = await dialog.textContent(), toast = await page.locator('#toast').textContent();
    const gets = requests.filter(r => r.method === 'GET').length;
    reply.release(); await reply.settled(); await page.evaluate(() => new Promise(done => requestAnimationFrame(() => requestAnimationFrame(done))));
    await expect(dialog).toBeVisible(); assert.deepEqual(await current.evaluate(node => [...new FormData(node)]), captured); assert.equal(await dialog.textContent(), modal); assert.equal(await page.locator('#toast').textContent(), toast); await expect(focus).toBeFocused();
    assert.equal(requests.filter(r => r.method === 'POST').length, oldPosts + 1); assert.equal(requests.filter(r => r.method === 'GET').length, gets); assert.equal(fingerprint(), committed);
    h.result.subjectObservations ??= []; h.result.subjectObservations.push({ type: f.type, variant: f.variant, drop: f.drop, nativeEvents: await page.evaluate(() => window.__subjectNativeEvents), routeEntered: reply.record.entered, routePhase: reply.record.phase, actualHttpStatus: reply.record.status });
    await reply.dispose(); mark(f.type + '/' + f.variant + '/closed-reopened-' + (f.drop ? 'lost-reply' : 'late-201') + '-keeps-new-literal-owner', { actualHttpStatus: 201, noAutomaticPost: true, noLateReadOrToast: true, financialSnapshotUnchangedAfterReply: true });
  }
});
