import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createContext, runInContext } from 'node:vm';

// Run the actual submission handler with in-memory DOM/transport doubles.
// No accounts, service, database or financial command are created here.
const source = readFileSync(new URL('../public/app.mjs', import.meta.url), 'utf8');
const deferred = () => {
  let resolve, reject;
  const promise = new Promise((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
};
function harness(type) {
  const context = { companyId: 'synthetic-company', epoch: 1 };
  const state = { session: { user: { id: 'synthetic-user' } }, companyId: context.companyId, page: type === 'stock-reverse' ? 'stock' : 'payments' };
  const calls = [], effects = [], dialog = { open: true, form: null, contains(form) { return this.form === form; } };
  function form(id = 'synthetic-source') {
    const attributes = new Map(), submit = { disabled: false, innerHTML: 'Save', isConnected: true };
    const error = { textContent: '', isConnected: true, scrollIntoView() {} };
    return { dataset: { form: type, id }, isConnected: true, submit, error, reason: 'Synthetic reason',
      getAttribute: name => attributes.get(name), setAttribute: (name, value) => attributes.set(name, value), removeAttribute: name => attributes.delete(name),
      closest: () => dialog };
  }
  dialog.form = form();
  const vm = createContext({ state, orderState: {}, accessState: {}, reconciliationState: {}, cashflowState: {},
    FormData: class { constructor(form) { this.form = form; } *[Symbol.iterator]() { yield ['date', '2026-10-08']; yield ['reason', this.form.reason]; } },
    viewContext: () => ({ ...context }), sameView: old => old.epoch === context.epoch && old.companyId === context.companyId,
    sameBoundary: () => true, editable: () => true, base: () => '/api/companies/' + context.companyId,
    $: (selector, value) => selector === '[type="submit"]' ? value.submit : value.error,
    // This focused ownership double does not model the named field collection.
    $$: () => [],
    command: async (...args) => { const pending = deferred(); calls.push({ args, pending }); return pending.promise; },
    closeDetailDialog: () => { dialog.open = false; effects.push('close'); },
    navigate: async page => { effects.push('navigate:' + page); return true; },
    toast: message => effects.push('toast:' + message),
    showRefund: async id => effects.push('refund:' + id), showStockSource: async id => effects.push('stock:' + id),
  });
  runInContext(source.slice(source.indexOf('async function submitForm('), source.indexOf('async function logout(')) + '\nglobalThis.submitForm=submitForm;', vm);
  return { state, context, calls, effects, dialog, form, submit: vm.submitForm };
}
const receipt = { id: 'synthetic-source', reversalMovementId: 'synthetic-countermovement' };
for (const type of ['stock-reverse', 'refund-reverse']) {
  test(type + ': closing a pending form discards its late successful UI effects', async () => {
    const h = harness(type), original = h.dialog.form, pending = h.submit(original);
    assert.equal(h.calls.length, 1); h.dialog.open = false;
    h.calls[0].pending.resolve(receipt); await pending;
    assert.deepEqual(h.effects, []); assert.equal(h.dialog.open, false);
  });
  test(type + ': a same-source reopened form keeps its new unsaved reason after old success', async () => {
    const h = harness(type), original = h.dialog.form, pending = h.submit(original);
    original.isConnected = false; original.submit.isConnected = false; original.error.isConnected = false;
    h.dialog.form = h.form(); h.dialog.form.reason = 'Synthetic new unsaved reason';
    h.calls[0].pending.resolve(receipt); await pending;
    assert.deepEqual(h.effects, []); assert.equal(h.dialog.open, true);
    assert.equal(h.dialog.form.reason, 'Synthetic new unsaved reason'); assert.equal(h.dialog.form.submit.disabled, false);
  });
  test(type + ': closing a pending form suppresses its old error even while its DOM remains connected', async () => {
    const h = harness(type), original = h.dialog.form, pending = h.submit(original);
    h.dialog.open = false; h.calls[0].pending.reject(new Error('Synthetic old rejection')); await pending;
    assert.equal(original.error.textContent, ''); assert.deepEqual(h.effects, []);
  });
  test(type + ': the owned success still navigates to its validated reversal source once', async () => {
    const h = harness(type), original = h.dialog.form, pending = h.submit(original);
    await h.submit(original); assert.equal(h.calls.length, 1);
    h.calls[0].pending.resolve(receipt); await pending;
    assert.equal(h.effects.filter(x => x === 'close').length, 1);
    assert.equal(h.effects.filter(x => x.startsWith('navigate:')).length, 1);
    assert.ok(h.effects.includes(type === 'stock-reverse' ? 'stock:synthetic-countermovement' : 'refund:synthetic-source'));
  });
  test(type + ': an owned failure preserves the form and permits only an explicit retry', async () => {
    const h = harness(type), original = h.dialog.form, first = h.submit(original);
    h.calls[0].pending.reject(Object.assign(new Error('Synthetic ambiguous result'), { code: 'AMBIGUOUS_RESPONSE' })); await first;
    assert.match(original.error.textContent, /AMBIGUOUS_RESPONSE/); assert.equal(original.submit.disabled, false);
    assert.equal(h.calls.length, 1); assert.equal(original.reason, 'Synthetic reason');
    const retry = h.submit(original); assert.equal(h.calls.length, 2);
    assert.equal(JSON.stringify(h.calls[0].args), JSON.stringify(h.calls[1].args));
    h.calls[1].pending.resolve(receipt); await retry;
    assert.equal(h.effects.filter(x => x.startsWith('navigate:')).length, 1);
  });
  test(type + ': a view or company change also discards the old success', async () => {
    const h = harness(type), pending = h.submit(h.dialog.form);
    h.context.companyId = 'synthetic-other-company'; h.calls[0].pending.resolve(receipt); await pending;
    assert.deepEqual(h.effects, []);
  });
}
