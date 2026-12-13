import assert from 'node:assert/strict';
import { runMatrix } from './support/matrix-browser.mjs';
import { remainingModalFixture } from './support/remaining-modal-fixtures.mjs';

// A precisely armed scheduling model, not a claim about the missing historical
// trace: run the actual order autofocus callback between focus and insertText.
await runMatrix('release-submit-discriminator', async h => {
  const { page, ui, expect, nav, loaded, select, login, fill, hold, requests, fingerprint, mark, setStage } = h;
  const fixtures = [false, true].map(pointer => ({ ...remainingModalFixture(h, 'order-action', 'release-sale'), pointer }));
  await login(); page.on('dialog', prompt => prompt.accept());
  for (const f of fixtures) {
    setStage(f.pointer ? 'pointer-input-control' : 'programmatic-focus-race-model');
    await nav('overview'); await select(f.c); await nav('orders'); await ui('orders-list-tab').click(); await loaded(); await ui('order-detail-' + f.source.id).click(); await expect(ui('order-release')).toBeVisible();
    await page.evaluate(() => {
      const original = window.requestAnimationFrame.bind(window);
      window.__releaseModel = { callbacks: [], events: [], phase: 'setup' };
      window.requestAnimationFrame = callback => {
        const code = String(callback);
        if (code.includes('interaction!==focusInteractionEpoch') && code.includes('orderState.dialogEpoch')) { window.__releaseModel.callbacks.push(callback); return 0; }
        return original(callback);
      };
      window.__restoreReleaseFrame = () => { window.requestAnimationFrame = original; };
    });
    await ui('order-release').click(); const form = ui('order-action-form'); await expect(form).toBeVisible(); await expect(form).toHaveAttribute('data-id', f.source.id); await expect(form).toHaveAttribute('data-kind', 'release');
    assert.equal(await page.evaluate(() => window.__releaseModel.callbacks.length), 1, 'Exactly the actual new order modal callback is armed');
    await form.evaluate(node => {
      for (const type of ['invalid', 'submit']) node.addEventListener(type, event => window.__releaseModel.events.push({ type, phase: window.__releaseModel.phase, name: event.target.name || null }), true);
    });
    const reason = form.locator('[name="reason"]');
    if (f.pointer) await reason.click(); await reason.selectText(); await expect(reason).toBeFocused();
    await page.evaluate(() => window.__releaseModel.callbacks.shift()(performance.now()));
    const focusedAfterCallback = await page.evaluate(() => document.activeElement?.name);
    assert.equal(focusedAfterCallback, f.pointer ? 'reason' : 'date');
    const text = 'Synthetic precisely armed release input'; await page.keyboard.insertText(text);
    await fill(form, { date: '2026-10-05' }); await ui('order-quantity-' + f.source.lines[0].id).fill('1');
    const before = fingerprint(), oldPosts = requests.filter(r => r.method === 'POST').length;
    await page.evaluate(() => { window.__releaseModel.phase = 'subject-click'; });
    if (!f.pointer) {
      await expect(reason).toHaveValue(''); assert.equal(await reason.evaluate(node => node.validity.valueMissing), true);
      await form.locator('[type="submit"]').click();
      const events = await page.evaluate(() => window.__releaseModel.events); assert.ok(events.some(event => event.type === 'invalid' && event.phase === 'subject-click' && event.name === 'reason')); assert.equal(events.filter(event => event.type === 'submit').length, 0);
      assert.equal(requests.filter(r => r.method === 'POST').length, oldPosts); assert.equal(fingerprint(), before);
      mark('controlled-autofocus-between-programmatic-focus-and-insertText-leaves-required-reason-empty-native-invalid-no-post', { modeledTimingOnly: true, originalHistoricalCauseProven: false, actualPostCount: 0 });
    } else {
      await expect(reason).toHaveValue(text); assert.equal(await form.evaluate(node => [...node.elements].every(control => !control.willValidate || control.validity.valid)), true);
      const path = '/api/companies/' + f.c.id + '/orders/' + f.source.id + '/release', reply = await hold(url => url.pathname === path, { method: 'POST', drop: true });
      await form.locator('[type="submit"]').click(); await reply.ready(); assert.equal(reply.record.status, 201); assert.equal(requests.filter(r => r.method === 'POST').length, oldPosts + 1);
      const events = f.get('order', { id: f.source.id }).events.filter(event => event.kind === 'release' && event.date === '2026-10-05'); assert.equal(events.length, 1); const committed = fingerprint(); assert.notEqual(committed, before);
      reply.release(); await reply.settled(); await expect(form.locator('.form-error')).toContainText('AMBIGUOUS_RESPONSE'); await expect(reason).toHaveValue(text); assert.equal(fingerprint(), committed); assert.equal(requests.filter(r => r.method === 'POST').length, oldPosts + 1); await reply.dispose();
      mark('actual-pointer-input-invalidates-old-autofocus-keeps-literal-reason-real201-then-lost-reply-without-extra-post', { modeledTimingOnly: true, actualHttpStatus: 201, originalHistoricalCauseProven: false });
    }
    h.result.discriminatingEvidence ??= []; h.result.discriminatingEvidence.push({ pointer: f.pointer, focusedAfterCallback, events: await page.evaluate(() => window.__releaseModel.events) });
    await page.evaluate(() => window.__restoreReleaseFrame());
  }
  h.result.historicalDiagnosis = 'UNKNOWN: the original ready=false trace lacks input/invalid/submit/request/route-entry observations. This controlled pair proves one driver scheduling mechanism, not the historical cause.';
});
