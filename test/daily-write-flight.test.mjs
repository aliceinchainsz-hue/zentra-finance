import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createContext, runInContext } from 'node:vm';

// Actual submit controller with owned in-memory form/transport doubles.
// This tests intent/response ownership, not fabricated financial acceptance.
const source = readFileSync(new URL('../public/app.mjs', import.meta.url), 'utf8');
export const dailyTypes = ['company', 'party', 'cash-account', 'product', 'transfer', 'refund', 'reverse',
  'stock-fulfillment', 'stock-return', 'stock-supplier-return', 'stock-reverse', 'refund-reverse',
  'order', 'order-action', 'order-event-reverse', 'settlement-payment', 'reconciliation-create',
  'reconciliation-confirm', 'reconciliation-void', 'period-review-close', 'correction-request', 'period-create'];
const dialogTypes = ['reverse', 'stock-reverse', 'refund-reverse', 'order-action', 'order-event-reverse',
  'settlement-payment', 'reconciliation-confirm', 'reconciliation-void', 'period-review-close', 'correction-request'];
const cases = dailyTypes.flatMap(type => type === 'order-action' ? ['reserve', 'release', 'fulfill', 'cancel'].map(kind => ({ type, kind }))
  : type === 'stock-fulfillment' ? ['receipt', 'delivery'].map(kind => ({ type, kind }))
  : type === 'reverse' ? ['document', 'payment'].map(kind => ({ type, kind })) : [{ type }]);
function harness({ type, kind }) {
  const context = { companyId: 'synthetic-company', epoch: 1 }, calls = [], effects = [], attributes = new Map();
  const doc = { id: 'synthetic-document' }, stock = { id: 'synthetic-stock' };
  const state = { session: { user: { id: 'synthetic-user', role: 'admin' } }, companyId: context.companyId, page: 'synthetic-page', data: { documents: [doc], 'stock-movements': [stock], 'cash-accounts': [{ id: 'synthetic-cash' }] } };
  const orderState = { dialogEpoch: 1, order: { id: 'synthetic-source', companyId: context.companyId }, event: { id: 'synthetic-source', orderId: 'synthetic-order', companyId: context.companyId, kind: 'fulfill', currentStatus: 'posted' } };
  const preview = { companyId: context.companyId, kind: 'party', targetId: 'synthetic-target', asOf: '2026-10-10', sourceDigest: 'synthetic-digest' };
  const reconciliationState = { dialogEpoch: 1, selectionEpoch: 1, preview,
    record: { id: 'synthetic-source', companyId: context.companyId, asOf: preview.asOf, sourceDigest: preview.sourceDigest, status: 'created', difference: '0.00', freshness: { isCurrent: true } },
    readiness: { ready: true, snapshotId: 'synthetic-digest' }, period: { id: 'synthetic-source' } };
  const cashflowState = { dialogEpoch: 1, selectionEpoch: 1, documentId: doc.id,
    preview: { companyId: context.companyId, canPostPayment: true, document: { documentId: doc.id }, snapshotId: 'synthetic-digest' }, previewSources: { companyId: context.companyId } };
  const dated = { date: '2026-10-10' }, reasoned = { reason: 'Synthetic original reason' };
  const inputsByType = {
    company: { name: 'Synthetic original name' }, party: { code: 'SYNTHETIC-NEW', name: 'Synthetic original name', kind: 'customer' },
    'cash-account': { name: 'Synthetic original name', kind: 'bank' }, product: { code: 'SYNTHETIC-NEW', name: 'Synthetic original name', unit: 'adet' },
    transfer: { fromCashAccountId: 'synthetic-cash', toCashAccountId: 'synthetic-other-cash', ...dated, amount: '10', reference: 'SYNTHETIC-TRANSFER' },
    refund: { documentId: doc.id, returnId: stock.id, cashAccountId: 'synthetic-cash', ...dated, amount: '10', number: 'SYNTHETIC-REF', ...reasoned },
    reverse: { ...dated, ...reasoned }, 'stock-reverse': { ...dated, ...reasoned }, 'refund-reverse': { ...dated, ...reasoned },
    order: { kind: 'purchase', number: 'SYNTHETIC-ORDER', partyId: 'synthetic-party', ...dated, expectedDate: '2026-10-31' },
    'order-action': kind === 'fulfill' ? { ...dated, documentNumber: 'SYNTHETIC-INVOICE', stockNumber: 'SYNTHETIC-STOCK', dueDate: '2026-10-31' } : { ...dated, ...reasoned },
    'order-event-reverse': { ...dated, ...reasoned }, 'settlement-payment': { cashAccountId: 'synthetic-cash', ...dated, amount: '10', number: 'SYNTHETIC-REF' },
    'reconciliation-create': { declaredBalance: '0.00', ...reasoned }, 'reconciliation-confirm': reasoned, 'reconciliation-void': reasoned,
    'period-review-close': reasoned, 'correction-request': reasoned, 'period-create': { start: '2027-01-01', end: '2027-12-31', ...reasoned },
    'stock-fulfillment': { kind, documentId: doc.id, ...dated, number: 'SYNTHETIC-STOCK' },
    'stock-return': { deliveryId: stock.id, ...dated, number: 'SYNTHETIC-RETURN', ...reasoned },
    'stock-supplier-return': { receiptId: stock.id, ...dated, number: 'SYNTHETIC-SUPPLIER-RETURN', ...reasoned },
  };
  const inputs = inputsByType[type];
  const controls = Object.entries(inputs).map(([name, value]) => ({ name, value, disabled: false, isConnected: true }));
  const rowInputs = type === 'order' ? Object.entries({ productId: 'synthetic-product', description: 'Synthetic row', quantity: '1', unitPrice: '10', taxRate: '0' })
    : [['quantity', '1']];
  const row = { dataset: { id: 'synthetic-line' }, controls: rowInputs.map(([name, value]) => ({ name, value, disabled: false, isConnected: true })) };
  if (['order', 'order-action', 'stock-fulfillment', 'stock-return', 'stock-supplier-return'].includes(type)) controls.push(...row.controls);
  const rowButton = { disabled: false, isConnected: true }, alreadyDisabled = { disabled: true, isConnected: true };
  controls.push(rowButton, alreadyDisabled);
  const submit = { disabled: false, isConnected: true, innerHTML: 'Save' }, error = { textContent: '', isConnected: true, scrollIntoView() {} };
  const dialog = { open: true, contains: candidate => candidate === form };
  const form = { dataset: { form: type, id: 'synthetic-source', kind, orderId: 'synthetic-order', documentId: doc.id,
    snapshot: 'synthetic-digest', targetId: preview.targetId, asOf: preview.asOf, selection: '1' },
    isConnected: true, correctionPreview: { companyId: context.companyId, sourceJournalId: 'synthetic-journal', periodId: 'synthetic-period', sourceDigest: 'synthetic-digest', closureAuditHash: 'synthetic-closure' },
    getAttribute: key => attributes.get(key), setAttribute: (key, value) => attributes.set(key, value), removeAttribute: key => attributes.delete(key),
    closest: () => dialogTypes.includes(type) ? dialog : null };
  if (type === 'reconciliation-create') form.dataset.kind = 'party';
  if (!['reverse', 'stock-reverse', 'refund-reverse', 'order-action', 'order-event-reverse', 'reconciliation-confirm', 'reconciliation-void', 'period-review-close'].includes(type)) delete form.dataset.id;
  const vm = createContext({ state, orderState, accessState: {}, reconciliationState, cashflowState, structuredClone,
    FormData: class { *[Symbol.iterator]() { for (const control of controls) if (control.name && !control.disabled) yield [control.name, control.value]; } },
    viewContext: () => ({ ...context }), sameView: old => old.epoch === context.epoch && old.companyId === context.companyId,
    sameBoundary: () => true, sameSession: () => true, editable: () => true, admin: () => true,
    refundTargetAvailable: () => true, orderOpen: () => true, canReconcile: () => true,
    normalizeDeclaredBalance: value => value, base: () => '/api/companies/' + context.companyId,
    $: (selector, root) => selector === '[type="submit"]' ? submit : selector === '[name="quantity"]' ? root.controls.find(input => input.name === 'quantity') : error,
    $$: (selector, root) => selector.startsWith('[data-') ? [row] : root === row ? row.controls : controls,
    command: (...args) => new Promise((resolve, reject) => calls.push({ args, resolve, reject })), api: async () => [],
    closeDetailDialog: () => { dialog.open = false; effects.push('close'); },
    navigate: async page => { if(state.formLeave && !state.formLeave.allowLeave())return false;effects.push('navigate:' + page); return true; }, toast: message => effects.push('toast:' + message),
    showOrder: async id => effects.push('order:' + id), showOrderEvent: async id => effects.push('order-event:' + id),
    showRefund: async id => effects.push('refund:' + id), showStockSource: async id => effects.push('stock:' + id),
    showJournal: async id => effects.push('journal:' + id), showPayment: async id => effects.push('payment:' + id),
    showReconciliation: async id => effects.push('reconciliation:' + id), showCorrectionRequest: async id => effects.push('correction:' + id),
    showPeriodActivity: async id => effects.push('period:' + id), clearStockSelection() {}, clearReconciliation() {}, clearCashflow() {}, clearComparison() {},
  });
  runInContext(source.slice(source.indexOf('async function submitForm('), source.indexOf('async function logout(')) + '\nglobalThis.submitForm=submitForm;', vm);
  const receipt = { id: 'synthetic-result', journalId: 'synthetic-journal', reversalJournalId: 'synthetic-reversal', reversalMovementId: 'synthetic-stock-reversal', orderId: 'synthetic-source', reconciliation: { id: 'synthetic-result' }, start: '2027-01-01' };
  return { state, vm, controls, rowButton, submit, error, form, dialog, calls, effects, context, reconciliationState, orderState, cashflowState, receipt, send: vm.submitForm };
}
for (const item of cases) {
  const label = item.type + (item.kind ? ':' + item.kind : '');
  test(label + ' captures its command and freezes fields/row actions until reply', async () => {
    const h = harness(item), before = h.controls.filter(input => input.name).map(input => input.value), pending = h.send(h.form);
    try {
      assert.equal(h.calls.length, 1, 'Actual branch must reach the command, not merely fail local validation');
      assert.ok(h.controls.every(control => control.disabled), 'Editable fields/buttons can change newer intent while old command is pending');
      await h.send(h.form); assert.equal(h.calls.length, 1); assert.equal(h.form.getAttribute('aria-busy'), 'true');
      assert.deepEqual(h.controls.filter(input => input.name).map(input => input.value), before);
    } finally { h.calls[0]?.resolve(h.receipt); await pending; }
  });
  test(label + ' retains values after ambiguous reply and only explicitly retries identical command', async () => {
    const h = harness(item), before = h.controls.map(control => ({ value: control.value, disabled: control.disabled })), first = h.send(h.form);
    assert.equal(h.calls.length, 1); h.calls[0].reject(Object.assign(new Error('Synthetic ambiguous reply'), { code: 'AMBIGUOUS_RESPONSE' })); await first;
    assert.match(h.error.textContent, /AMBIGUOUS_RESPONSE/); assert.equal(h.calls.length, 1);
    assert.deepEqual(h.controls.map(control => ({ value: control.value, disabled: control.disabled })), before);
    const retry = h.send(h.form); assert.equal(h.calls.length, 2); assert.equal(JSON.stringify(h.calls[0].args), JSON.stringify(h.calls[1].args));
    h.calls[1].resolve(h.receipt); await retry; assert.equal(h.effects.filter(effect => effect.startsWith('navigate:')).length, 1);
  });
  test(label + ' cannot publish late success or error after navigation', async () => {
    for (const failed of [false, true]) {
      const h = harness(item), pending = h.send(h.form); assert.equal(h.calls.length, 1);
      h.context.epoch++; h.form.isConnected = false; h.error.isConnected = false; h.submit.isConnected = false;
      for (const control of h.controls) control.isConnected = false;
      if (failed) h.calls[0].reject(new Error('Synthetic old error')); else h.calls[0].resolve(h.receipt);
      await pending; assert.deepEqual(h.effects, []); assert.equal(h.error.textContent, '');
    }
  });
}
for (const type of dialogTypes) for (const failed of [false, true]) {
  test(type + ' closed/reopened window keeps newer form after late ' + (failed ? 'error' : 'success'), async () => {
    const h = harness({ type, kind: type === 'order-action' ? 'cancel' : type === 'reverse' ? 'payment' : undefined });
    const pending = h.send(h.form); assert.equal(h.calls.length, 1);
    h.form.isConnected = false; h.error.isConnected = false; h.submit.isConnected = false; h.dialog.open = true;
    h.orderState.dialogEpoch++; h.reconciliationState.dialogEpoch++; h.cashflowState.dialogEpoch++;
    if (failed) h.calls[0].reject(new Error('Synthetic closed-window error')); else h.calls[0].resolve(h.receipt);
    await pending; assert.deepEqual(h.effects, []);
  });
}
for (const failed of [false, true]) {
  test('reconciliation-create retains newer external account/date selection after late ' + (failed ? 'error' : 'success'), async () => {
    const h = harness({ type: 'reconciliation-create' }), pending = h.send(h.form); assert.equal(h.calls.length, 1);
    h.reconciliationState.selectionEpoch++; h.submit.disabled = true;
    const newerGuidance = 'Synthetic newer selection requires fresh comparison'; h.error.textContent = newerGuidance;
    if (failed) h.calls[0].reject(new Error('Synthetic old comparison error')); else h.calls[0].resolve(h.receipt);
    await pending; assert.deepEqual(h.effects, []); assert.equal(h.error.textContent, newerGuidance); assert.equal(h.submit.disabled, true);
  });
}

for(const type of ['company','period-create','stock-fulfillment','stock-return','stock-supplier-return','refund','reconciliation-create'])for(const failed of [false,true])test(type+' replaced binding rejects old response even within same view epoch',async()=>{
  const h=harness({type,kind:type==='stock-fulfillment'?'receipt':undefined});let owner=true;h.state.formLeave={owns:()=>owner,saved:()=>{throw Error('old owner saved')},allowLeave:()=>true};const pending=h.send(h.form);assert.equal(h.calls.length,1);owner=false;if(failed)h.calls[0].reject(new Error('Synthetic old error'));else h.calls[0].resolve(h.receipt);await pending;assert.deepEqual(h.effects,[]);assert.equal(h.error.textContent,'');
});
for(const type of ['company','period-create'])test(type+' validated success saves only its form before another draft blocks departure',async()=>{
  const h=harness({type}),saved=[];h.state.formLeave={owns:()=>true,saved:form=>saved.push(form),allowLeave:()=>false};const pending=h.send(h.form);h.calls[0].resolve(h.receipt);await pending;assert.deepEqual(saved,[h.form]);assert.equal(h.state.companyId,'synthetic-company');assert.equal(h.effects.filter(e=>e.startsWith('navigate:')).length,0);assert.equal(h.effects.filter(e=>e.startsWith('toast:')).length,1);
});
for(const type of ['stock-reverse','order-action','order-event-reverse'])test(type+' reports its validated saved command when another draft declines refresh',async()=>{
  const h=harness({type,kind:type==='order-action'?'reserve':undefined});h.state.formLeave={owns:()=>true,allowLeave:()=>false};const pending=h.send(h.form);assert.equal(h.calls.length,1);h.calls[0].resolve(h.receipt);await pending;
  assert.deepEqual(h.effects,['close','toast:İşlem kaydedildi. Diğer formdaki bilgileri koruduğunuz için görünüm yenilenmedi.']);assert.equal(h.calls.length,1);
});
test('cancelled date scope leaves the previous financial scope and form owner unchanged',async()=>{
  const h=harness({type:'company'});h.form.dataset.form='scope';h.controls.push({name:'asOf',value:'2027-01-01',disabled:false,isConnected:true});h.vm.validFinancialDate=()=>true;h.state.asOf='2026-10-10';h.state.formLeave={allowLeave:()=>false};await h.send(h.form);assert.equal(h.state.asOf,'2026-10-10');assert.equal(h.calls.length,0);assert.deepEqual(h.effects,[]);
});
