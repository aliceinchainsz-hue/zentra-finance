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
await runMatrix('remaining-modal-navigation-' + group, async h => {
  const { page, ui, dialog, expect, fingerprint, requests, mark, setStage, nav, select, login } = h;
  const chosen = variants.filter(([type, variant]) => !process.env.REMAINING_MODAL_ONLY || type + '/' + variant === process.env.REMAINING_MODAL_ONLY);
  assert.ok(chosen.length); const fixtures = chosen.map(([type, variant]) => remainingModalFixture(h, type, variant)); await login();
  h.result.promptDecisions = [];
  await page.evaluate(() => {
    window.__remainingModalEvents = [];
    const node = document.querySelector('#detail-dialog');
    for (const type of ['cancel', 'close']) node.addEventListener(type, event => window.__remainingModalEvents.push({ type, cancelable: event.cancelable, defaultPrevented: event.defaultPrevented, open: node.open, timestamp: performance.now(), forms: [...node.querySelectorAll('form')].map(form => ({ type: form.dataset.form, busy: form.getAttribute('aria-busy'), values: [...new FormData(form)] })) }));
    for (const type of ['keydown', 'keyup']) document.addEventListener(type, event => { if (event.key === 'Escape') window.__remainingModalEvents.push({ type, repeat: event.repeat, trusted: event.isTrusted, timestamp: performance.now(), open: node.open }); }, true);
  });
  let discard = true, prompts = 0; page.on('dialog', async prompt => { ++prompts; h.result.promptDecisions.push({ stage: h.result.stage, discard, message: prompt.message() }); await (discard ? prompt.accept() : prompt.dismiss()); });
  const original = fingerprint(), originalPosts = requests.filter(r => r.method === 'POST').length;
  for (const f of fixtures) {
    discard = true; await nav('overview'); await select(f.c);
    for (const action of ['close-button', 'Escape']) {
      h.result.stage = f.type + '/' + f.variant + '/' + action; setStage(h.result.stage); const form = await openRemainingModal(h, f);
      const name = f.type === 'order-action' && f.action === 'fulfill' ? 'documentNumber' : 'reason';
      await form.locator('[name="' + name + '"]').fill('Synthetic literal unsaved ' + f.type + '/' + f.variant);
      const captured = await form.evaluate(node => [...new FormData(node)]), beforePrompts = prompts; discard = false;
      await expect(form).not.toHaveAttribute('aria-busy', 'true');
      if (action === 'Escape') await page.keyboard.press('Escape'); else await ui('detail-close').click();
      h.result.nativeEvents = await page.evaluate(() => window.__remainingModalEvents);
      await expect(dialog).toBeVisible(); assert.equal(prompts, beforePrompts + 1); assert.deepEqual(await form.evaluate(node => [...new FormData(node)]), captured);
      assert.equal(fingerprint(), original); assert.equal(requests.filter(r => r.method === 'POST').length, originalPosts);
      mark(f.type + '/' + f.variant + '/' + action + '/decline-keeps-literal-modal-without-write');
      if (action === 'Escape') {
        await page.keyboard.press('Escape'); await expect(dialog).toBeVisible(); assert.equal(prompts, beforePrompts + 2);
        assert.deepEqual(await form.evaluate(node => [...new FormData(node)]), captured); assert.equal(fingerprint(), original); assert.equal(requests.filter(r => r.method === 'POST').length, originalPosts);
        mark(f.type + '/' + f.variant + '/repeated-Escape/decline-keeps-literal-modal-without-write');
      }
      discard = true; if (action === 'Escape') await page.keyboard.press('Escape'); else await ui('detail-close').click(); await expect(dialog).not.toBeVisible(); assert.equal(prompts, beforePrompts + (action === 'Escape' ? 3 : 2));
      assert.equal(fingerprint(), original); assert.equal(requests.filter(r => r.method === 'POST').length, originalPosts);
      mark(f.type + '/' + f.variant + '/' + action + '/explicit-discard-closes-without-write');
      h.result.nativeEvents = await page.evaluate(() => window.__remainingModalEvents);
    }
  }
});
