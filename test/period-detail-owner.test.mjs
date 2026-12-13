import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createContext, runInContext } from 'node:vm';

// Execute the actual read controller and shared detail ownership helpers.
// Synthetic DOM/transport only; no accounts, service or financial writes.
const source = readFileSync(new URL('../public/app.mjs', import.meta.url), 'utf8');
const period = { id: 'synthetic-period', start: '2026-01-01', end: '2026-12-31' };
function harness() {
  const state = { companyId: 'synthetic-company', epoch: 1, detailReadEpoch: 0, data: { periods: [period] } };
  const reconciliationState = { dialogEpoch: 0 }, reads = [], effects = [];
  const vm = createContext({ state, reconciliationState, structuredClone,
    viewContext: () => ({ companyId: state.companyId, epoch: state.epoch }),
    sameView: context => context.companyId === state.companyId && context.epoch === state.epoch,
    base: () => '/api/companies/' + state.companyId,
    api: url => new Promise((resolve, reject) => reads.push({ url, resolve, reject })),
    openDialog: (...args) => { effects.push(args); vm.invalidate(); },
    readinessBody: (readiness, selected) => JSON.stringify({ readiness, period: selected }), reconciliationHelpers: () => ({}),
  });
  const owners = source.slice(source.indexOf('const invalidateDetailRead ='), source.indexOf('async function detailApi('));
  const controller = source.slice(source.indexOf('async function periodDialog('), source.indexOf('async function submitForm('));
  runInContext(owners + controller + '\nglobalThis.periodDialog=periodDialog; globalThis.invalidate=invalidateDetailRead;', vm);
  return { state, reconciliationState, reads, effects, open: vm.periodDialog, invalidate: vm.invalidate };
}
const readiness = { ready: true, companyId: 'synthetic-company', periodId: period.id, snapshotId: 'synthetic-snapshot' };
for (const newer of ['period activity', 'correction request', 'closed detail']) {
  test('late period readiness cannot replace ' + newer, async () => {
    const h = harness(), pending = h.open(period.id); assert.equal(h.reads.length, 1);
    h.invalidate(); h.effects.push([newer]); h.reads[0].resolve(readiness); await pending;
    assert.deepEqual(h.effects, [[newer]]); assert.equal(h.reconciliationState.readiness, undefined);
  });
  test('old readiness error stays silent after ' + newer, async () => {
    const h = harness(), pending = h.open(period.id); h.invalidate();
    h.reads[0].reject(new Error('Synthetic old read error')); await pending;
    assert.deepEqual(h.effects, []); assert.equal(h.reconciliationState.readiness, undefined);
  });
}
test('the latest readiness read can still open its selected closure review', async () => {
  const h = harness(), pending = h.open(period.id); h.reads[0].resolve(readiness); await pending;
  assert.equal(h.effects.length, 1); assert.equal(h.effects[0][0], 'Dönem kapanışını inceleyin');
  assert.deepEqual(h.reconciliationState.readiness, readiness); assert.equal(h.reconciliationState.period.id, period.id);
});
test('an owned read error is still reported for an explicit retry', async () => {
  const h = harness(), pending = h.open(period.id); h.reads[0].reject(new Error('Synthetic current read error'));
  await assert.rejects(pending, /Synthetic current read error/); assert.deepEqual(h.effects, []);
});
test('switching company discards old readiness and its error', async () => {
  for (const fail of [false, true]) {
    const h = harness(), pending = h.open(period.id); h.state.companyId = 'synthetic-other-company';
    if (fail) h.reads[0].reject(new Error('Synthetic old company error')); else h.reads[0].resolve(readiness);
    await pending; assert.deepEqual(h.effects, []);
  }
});
test('a second period review wins regardless of response order', async () => {
  const h = harness(), old = h.open(period.id), current = h.open(period.id);
  h.reads[1].resolve(readiness); await current; h.reads[0].resolve(readiness); await old;
  assert.equal(h.effects.length, 1);
});
