import assert from 'node:assert/strict';
import { runMatrix } from './support/matrix-browser.mjs';
import { preparePeriodReview } from './reconciliation-helpers.mjs';

// Existing operational closure policy only: actual local commit first, then
// deliver or drop its reply after the old modal has lost its physical owner.
await runMatrix('period-close-late-owner', async h => {
  const { page, ui, dialog, expect, nav, fill, login, select, company, command, read, service, actor, hold, requests, fingerprint, mark, setStage } = h;
  const fixtures = ['empty', 'source-bearing'].flatMap(variant => [false, true].map(drop => {
    const c = company('period-close-' + variant), cmd = (action, input) => command(c, action, input), get = (resource, params = {}) => read(c, resource, params);
    if (variant === 'source-bearing') {
      const customer = cmd('party.create', { code: 'C', name: 'Synthetic period closure customer', kind: 'customer' });
      cmd('document.post', { kind: 'sale', number: 'SETUP-PERIOD-SOURCE', partyId: customer.id, date: '2026-10-01', dueDate: '2026-10-31', lines: [{ description: 'Synthetic existing operational source', quantity: '1', unitPrice: '10', taxRate: '0' }] });
    }
    const period = get('periods')[0]; assert.equal(period.status, 'open'); preparePeriodReview(service, actor(), c.id, period);
    const readiness = get('period-readiness', { id: period.id }); assert.equal(readiness.ready, true); assert.equal(readiness.requirements.length > 0, variant === 'source-bearing');
    return { variant, drop, c, get, period };
  }));
  await login(); let prompts = 0; page.on('dialog', async prompt => { ++prompts; await prompt.accept(); });
  for (const f of fixtures) {
    setStage(f.variant + '/' + (f.drop ? 'lost-reply' : 'late-201')); await nav('overview'); await select(f.c); await nav('audit');
    await ui('period-readiness-' + f.period.id).click(); const form = ui('period-review-close-form'); await expect(form).toBeVisible();
    const reason = 'Synthetic operational closure ' + f.variant + '/' + (f.drop ? 'lost' : 'late'); await fill(form, { reason });
    const path = '/api/companies/' + f.c.id + '/periods/' + f.period.id + '/review-close', oldPosts = requests.filter(r => r.method === 'POST').length;
    const before = fingerprint(), reply = await hold(url => url.pathname === path, { method: 'POST', drop: f.drop });
    await form.locator('[type="submit"]').click(); await reply.ready(); assert.equal(reply.record.status, 201); assert.notEqual(fingerprint(), before);
    assert.equal(f.get('periods').find(period => period.id === f.period.id).status, 'closed');
    const review = service.db.prepare('SELECT id,reason FROM period_close_reviews WHERE company_id=? AND period_id=?').all(f.c.id, f.period.id); assert.equal(review.length, 1); assert.equal(review[0].reason, reason);
    assert.equal(await form.locator('input,select,textarea,button').evaluateAll(nodes => nodes.every(node => node.disabled)), true); await form.evaluate(node => node.requestSubmit()); assert.equal(requests.filter(r => r.method === 'POST').length, oldPosts + 1);
    const committed = fingerprint(), oldPrompts = prompts; await ui('detail-close').click(); await expect(dialog).not.toBeVisible(); assert.equal(prompts, oldPrompts);
    const current = ui('company-form'); await fill(current, { name: 'Synthetic newer literal company ' + f.variant + ' ' }); await ui('period-activity-' + f.period.id).click(); await expect(dialog).toBeVisible();
    await ui('detail-close').focus(); await expect(ui('detail-close')).toBeFocused();
    const raw = await current.evaluate(node => [...new FormData(node)]), modal = await dialog.textContent(), toast = await page.locator('#toast').textContent(), gets = requests.filter(r => r.method === 'GET').length;
    reply.release(); await reply.settled(); await page.evaluate(() => new Promise(done => requestAnimationFrame(() => requestAnimationFrame(done))));
    await expect(dialog).toBeVisible(); assert.deepEqual(await current.evaluate(node => [...new FormData(node)]), raw); assert.equal(await dialog.textContent(), modal); assert.equal(await page.locator('#toast').textContent(), toast); await expect(ui('detail-close')).toBeFocused();
    assert.equal(fingerprint(), committed); assert.equal(requests.filter(r => r.method === 'POST').length, oldPosts + 1); assert.equal(requests.filter(r => r.method === 'GET').length, gets); assert.equal(f.get('periods').find(period => period.id === f.period.id).status, 'closed');
    await reply.dispose(); mark(f.variant + '/closed-reopened-' + (f.drop ? 'lost-reply' : 'late-201') + '-keeps-new-company-draft-and-period-read', { actualHttpStatus: 201, closureReviews: 1, noAutomaticPostOrRead: true, financialSnapshotUnchangedAfterReply: true });
  }
  h.result.fixtureSetupUsesProductionCommands = true; h.result.realFiscalClosingOrRollover = false; h.result.policyChanged = false;
});
