import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createContext, runInContext } from 'node:vm';

// Execute the actual submit controller; synthetic DOM and deferred transport.
// No accounts, persisted records or credentials are used by this unit harness.
const source = readFileSync(new URL('../public/app.mjs', import.meta.url), 'utf8');
function harness() {
  const context = { companyId: 'synthetic-company', epoch: 1 };
  const state = { session: { user: { id: 'synthetic-user' } }, page: 'payments', data: { documents: [{ id: 'synthetic-document' }] } };
  const calls = [], effects = [], attributes = new Map();
  const controls = Object.entries({ documentId: 'synthetic-document', cashAccountId: 'synthetic-cash', date: '2026-10-10', amount: '60', number: 'SYNTHETIC-RECEIPT' })
    .map(([name, value]) => ({ name, value, disabled: false, isConnected: true }));
  const submit = { disabled: false, isConnected: true, innerHTML: 'Save' };
  const error = { textContent: '', isConnected: true, scrollIntoView() {} };
  const form = { dataset: { form: 'payment' }, isConnected: true, getAttribute: key => attributes.get(key),
    setAttribute: (key, value) => attributes.set(key, value), removeAttribute: key => attributes.delete(key) };
  const vm = createContext({ state, orderState: {}, accessState: {}, reconciliationState: {}, cashflowState: {},
    FormData: class { *[Symbol.iterator]() { for (const control of controls) if (!control.disabled) yield [control.name, control.value]; } },
    viewContext: () => ({ ...context }), sameView: old => old.epoch === context.epoch,
    sameBoundary: () => true, payableDocument: () => true, base: () => '/api/companies/' + context.companyId,
    $: selector => selector === '[type="submit"]' ? submit : error,
    $$: () => controls,
    command: (...args) => new Promise((resolve, reject) => calls.push({ args, resolve, reject })),
    navigate: async page => { effects.push('navigate:' + page); return true; },
    toast: value => effects.push('toast:' + value), showPayment: async id => effects.push('payment:' + id),
  });
  runInContext(source.slice(source.indexOf('async function submitForm('), source.indexOf('async function logout(')) + '\nglobalThis.submitForm=submitForm;', vm);
  return { context, state, controls, submit, error, form, calls, effects, send: vm.submitForm };
}
test('pending payment locks every source and value after capturing the complete command', async () => {
  const h = harness(), pending = h.send(h.form);
  try {
    assert.equal(h.calls.length, 1); assert.equal(h.calls[0].args[2].amount, '60');
    assert.equal(Object.keys(h.calls[0].args[2]).length, 5);
    assert.ok(h.controls.every(control => control.disabled)); assert.equal(h.submit.disabled, true);
    assert.equal(h.form.getAttribute('aria-busy'), 'true');
  } finally { h.calls[0].resolve({ id: 'synthetic-payment' }); await pending; }
});
test('a second submit while payment is pending sends no additional command', async () => {
  const h = harness(), pending = h.send(h.form); await h.send(h.form);
  assert.equal(h.calls.length, 1); h.calls[0].resolve({ id: 'synthetic-payment' }); await pending;
});
test('ambiguous reply unlocks the original values and explicit retry submits the identical body', async () => {
  const h = harness(), before = h.controls.map(control => control.value), first = h.send(h.form);
  h.calls[0].reject(Object.assign(new Error('Synthetic lost reply'), { code: 'AMBIGUOUS_RESPONSE' })); await first;
  assert.match(h.error.textContent, /AMBIGUOUS_RESPONSE/); assert.equal(h.submit.disabled, false);
  assert.ok(h.controls.every(control => !control.disabled)); assert.deepEqual(h.controls.map(control => control.value), before);
  assert.equal(h.form.getAttribute('aria-busy'), undefined); assert.equal(h.calls.length, 1);
  const retry = h.send(h.form); assert.equal(h.calls.length, 2);
  assert.equal(JSON.stringify(h.calls[0].args), JSON.stringify(h.calls[1].args));
  h.calls[1].resolve({ id: 'synthetic-payment' }); await retry;
  assert.deepEqual(h.effects.filter(value => value.startsWith('payment:')), ['payment:synthetic-payment']);
});
test('an originally disabled field keeps its disabled state after a rejected payment', async () => {
  const h = harness(); h.controls[1].disabled = true;
  const pending = h.send(h.form); h.calls[0].reject(new Error('Synthetic validation rejection')); await pending;
  assert.equal(h.controls[1].disabled, true); assert.ok(h.controls.filter((_, i) => i !== 1).every(control => !control.disabled));
});
test('late reply after navigation cannot restore or publish into a replacement form', async () => {
  const h = harness(), pending = h.send(h.form);
  h.context.epoch++; h.form.isConnected = false; h.submit.isConnected = false; h.error.isConnected = false;
  for (const control of h.controls) control.isConnected = false;
  h.calls[0].resolve({ id: 'synthetic-payment' }); await pending;
  assert.deepEqual(h.effects, []); assert.ok(h.controls.every(control => control.disabled));
});
test('owned successful payment still opens its validated source exactly once', async () => {
  const h = harness(), pending = h.send(h.form); h.calls[0].resolve({ id: 'synthetic-payment' }); await pending;
  assert.equal(h.effects.filter(value => value === 'navigate:payments').length, 1);
  assert.equal(h.effects.filter(value => value === 'payment:synthetic-payment').length, 1);
  assert.ok(h.controls.every(control => !control.disabled));
});
