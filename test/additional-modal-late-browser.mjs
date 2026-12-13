import assert from 'node:assert/strict';
import { runMatrix } from './support/matrix-browser.mjs';

// These real variants were absent from the retained payment-sale/cash-confirm
// late-modal driver. Normal financial replay and controller evidence stay separate.
await runMatrix('additional-modal-late-variants', async h => {
  const { page, ui, dialog, expect, nav, loaded, fill, select, login, company, command, read, hold, requests, fingerprint, mark, setStage } = h;
  const cases = [
    { type: 'reverse', kind: 'document', direction: 'sale', variant: 'document-sale' },
    { type: 'reverse', kind: 'document', direction: 'purchase', variant: 'document-purchase' },
    { type: 'reverse', kind: 'payment', direction: 'purchase', variant: 'payment-purchase' },
    { type: 'settlement-payment', direction: 'purchase', variant: 'purchase-outflow' },
    { type: 'reconciliation-confirm', variant: 'party' },
  ];
  const fixtures = cases.flatMap(item => [false, true].map(drop => {
    const c = company(item.type + '-' + item.variant), cmd = (action, input) => command(c, action, input), get = (resource, params = {}) => read(c, resource, params);
    const customer = cmd('party.create', { code: 'C', name: 'Synthetic additional modal customer', kind: 'customer' }), supplier = cmd('party.create', { code: 'S', name: 'Synthetic additional modal supplier', kind: 'supplier' }), bank = cmd('cash-account.create', { name: 'Synthetic additional modal bank', kind: 'bank' });
    const doc = (direction, number, price = '10') => { const source = cmd('document.post', { kind: direction, number, partyId: (direction === 'sale' ? customer : supplier).id, date: '2026-10-01', dueDate: '2026-10-31', lines: [{ description: 'Synthetic existing source', quantity: '1', unitPrice: price, taxRate: '0' }] }); return get('document', { id: source.id }); };
    const pay = (source, number, amount = '10') => { const p = cmd('payment.post', { documentId: source.id, cashAccountId: bank.id, amount, date: '2026-10-02', number }); return get('payment', { id: p.id }); };
    pay(doc('sale', 'SETUP-FUND', '100'), 'SETUP-FUND-PAY', '100');
    const f = { ...item, drop, c, cmd, get, bank };
    if (item.type === 'reconciliation-confirm') { const preview = get('reconciliation-preview', { kind: 'party', targetId: customer.id, asOf: '2026-10-05' }); f.source = cmd('reconciliation.create', { kind: 'party', targetId: customer.id, asOf: '2026-10-05', declaredBalance: preview.balance, expectedSnapshot: preview.sourceDigest, reason: 'Synthetic existing party comparison' }); }
    else { f.document = doc(item.direction, 'SETUP-SUBJECT'); f.nextDocument = doc(item.direction, 'SETUP-NEXT'); f.source = item.kind === 'payment' ? pay(f.document, 'SETUP-SUBJECT-PAY') : f.document; f.nextSource = item.kind === 'payment' ? pay(f.nextDocument, 'SETUP-NEXT-PAY', '5') : f.nextDocument; }
    return f;
  }));
  await login(); page.on('dialog', prompt => prompt.accept());
  const reverse = async (f, source) => { await ui('source-link-' + source.id).first().click(); await dialog.locator('[data-action="reverse-confirm"][data-kind="' + f.kind + '"][data-id="' + source.id + '"]').click(); await expect(ui('reverse-form')).toBeVisible(); return ui('reverse-form'); };
  const journal = (f, source) => { const j = f.get('journal', { id: source.reversalJournalId || source.journalId }); const cents = value => BigInt(value.replace('.', '')); assert.equal(j.lines.reduce((sum, line) => sum + cents(line.debit), 0n), j.lines.reduce((sum, line) => sum + cents(line.credit), 0n)); return j; };
  for (const f of fixtures) {
    setStage(f.type + '/' + f.variant + '/' + (f.drop ? 'lost-reply' : 'late-201')); await nav('overview'); await select(f.c); let form, path;
    if (f.type === 'reverse') { await nav(f.kind === 'document' ? 'documents' : 'payments'); if (f.kind === 'document') { await ui('documents-list-tab').click(); await loaded(); } form = await reverse(f, f.source); path = '/api/companies/' + f.c.id + '/' + (f.kind === 'document' ? 'documents' : 'payments') + '/' + f.source.id + '/reverse'; }
    else if (f.type === 'settlement-payment') { await nav('cashflow'); await ui('settlement-pay-' + f.source.id).click(); form = ui('settlement-payment-form'); await expect(form).toBeVisible(); path = '/api/companies/' + f.c.id + '/payments'; }
    else { await nav('reconciliations'); await ui('reconciliation-detail-' + f.source.id).click(); await ui('reconciliation-confirm').click(); form = ui('reconciliation-confirm-form'); await expect(form).toBeVisible(); path = '/api/companies/' + f.c.id + '/reconciliations/' + f.source.id + '/confirm'; }
    await fill(form, f.type === 'settlement-payment' ? { cashAccountId: f.bank.id, date: '2026-10-05', amount: '1', number: 'SUBJECT-SETTLEMENT' } : { reason: 'Synthetic additional modal subject', ...(f.type === 'reverse' ? { date: '2026-10-05' } : {}) });
    assert.equal(await form.evaluate(node => [...node.elements].every(control => !control.willValidate || control.validity.valid)), true);
    const oldPosts = requests.filter(r => r.method === 'POST').length, before = fingerprint(), reply = await hold(url => url.pathname === path, { method: 'POST', drop: f.drop });
    await form.locator('[type="submit"]').click(); await reply.ready(); assert.equal(reply.record.status, 201); assert.equal(reply.record.entered, true); assert.equal(reply.record.phase, 'real-response-ready'); assert.notEqual(fingerprint(), before);
    if (f.type === 'reverse') { const source = f.get(f.kind, { id: f.source.id }); assert.equal(source.status, 'reversed'); assert.equal(journal(f, source).reversalOf, f.source.journalId); if (f.kind === 'payment') assert.equal(f.get('document', { id: f.document.id }).outstanding, '10.00'); }
    else if (f.type === 'settlement-payment') { const matches = f.get('payments').filter(payment => payment.number === 'SUBJECT-SETTLEMENT'); assert.equal(matches.length, 1); assert.equal(matches[0].documentId, f.source.id); assert.equal(matches[0].amount, '1.00'); journal(f, matches[0]); assert.equal(f.get('document', { id: f.source.id }).outstanding, '9.00'); assert.equal(f.get('overview').cashBalance, '99.00'); }
    else assert.equal(f.get('reconciliation', { id: f.source.id }).status, 'confirmed');
    assert.equal(await form.locator('input,select,textarea,button').evaluateAll(nodes => nodes.every(node => node.disabled)), true); await form.evaluate(node => node.requestSubmit()); assert.equal(requests.filter(r => r.method === 'POST').length, oldPosts + 1);
    const committed = fingerprint(); await ui('detail-close').click(); await expect(dialog).not.toBeVisible(); let current;
    if (f.type === 'reverse') { current = await reverse(f, f.nextSource); await fill(current, { reason: 'Synthetic newer literal reverse reason ' }); }
    else if (f.type === 'settlement-payment') { await ui('settlement-pay-' + f.nextSource.id).click(); current = ui('settlement-payment-form'); await expect(current).toBeVisible(); await fill(current, { number: 'Synthetic newer literal purchase payment ' }); }
    else { await ui('reconciliation-detail-' + f.source.id).click(); await ui('reconciliation-void').click(); current = ui('reconciliation-void-form'); await expect(current).toBeVisible(); await fill(current, { reason: 'Synthetic newer literal party void ' }); }
    const focus = current.locator('input,textarea').first(); await focus.focus(); await expect(focus).toBeFocused(); const raw = await current.evaluate(node => [...new FormData(node)]), text = await dialog.textContent(), toast = await page.locator('#toast').textContent(), gets = requests.filter(r => r.method === 'GET').length;
    reply.release(); await reply.settled(); await page.evaluate(() => new Promise(done => requestAnimationFrame(() => requestAnimationFrame(done))));
    await expect(current).toBeVisible(); assert.deepEqual(await current.evaluate(node => [...new FormData(node)]), raw); assert.equal(await dialog.textContent(), text); assert.equal(await page.locator('#toast').textContent(), toast); await expect(focus).toBeFocused(); assert.equal(fingerprint(), committed); assert.equal(requests.filter(r => r.method === 'GET').length, gets); assert.equal(requests.filter(r => r.method === 'POST').length, oldPosts + 1); await reply.dispose();
    mark(f.type + '/' + f.variant + '/closed-reopened-' + (f.drop ? 'lost-reply' : 'late-201') + '-keeps-new-literal-modal', { actualHttpStatus: 201, oneSubjectPost: true, finalBusinessSnapshotUnchangedAfterReply: true, noLateReadOrToast: true });
  }
});
