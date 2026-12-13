import test from 'node:test';
import assert from 'node:assert/strict';
import { cashflowFixture, cashflowHttpFixture, cashflowDocument, cashflowCounts, financialFingerprint, errorEnvelope, expectDomain, COMPANY } from './cashflow-helpers.mjs';

function projectedBudget(service, replacement) {
  const originalGet = service._get, originalAll = service._all, originalIntegrity = service._cashflowIntegrity;
  const observed = { genuineAggregates: 0, injected: false, fullSourceLoads: 0, integrityLoads: 0 };
  service._get = function(sql, ...args) {
    const result = originalGet.call(this, sql, ...args);
    if (/^SELECT COUNT\(\*\) AS count,COALESCE\(SUM\(/u.test(sql) && / FROM "documents"$/u.test(sql)) {
      observed.genuineAggregates++; observed.injected = true;
      return { ...result, ...replacement };
    }
    return result;
  };
  service._all = function(sql, ...args) {
    if (/^SELECT d\.\*,p\.name AS party_name FROM documents d /u.test(sql)) observed.fullSourceLoads++;
    return originalAll.call(this, sql, ...args);
  };
  service._cashflowIntegrity = function(...args) { observed.integrityLoads++; return originalIntegrity.apply(this, args); };
  return { observed, restore() { service._get = originalGet; service._all = originalAll; service._cashflowIntegrity = originalIntegrity; } };
}

test('authorized count and UTF-8 aggregate budgets reject before materialization or integrity replay, including narrow historical and single-document scopes', async t => {
  const f = await cashflowFixture(t), document = cashflowDocument(f, { number: 'FLOW-BUDGET' });
  const before = cashflowCounts(f.service), fingerprint = financialFingerprint(f.service);
  // Controlled aggregate projections exercise the actual SQL preflight without
  // claiming this small synthetic fixture contains 100001 records or 16 MiB.
  for (const replacement of [{ count: 100001n }, { bytes: 16777217n }]) {
    const probe = projectedBudget(f.service, replacement);
    try {
      for (const [resource, params] of [['settlement-list', { asOf: '1900-01-01' }],
        ['cash-flow', { asOf: '1900-01-01', horizonEnd: '1900-01-01' }], ['settlement-preview', { documentId: document.id }]]) {
        assert.throws(() => f.read(resource, params), expectDomain('CASHFLOW_SOURCE_TOO_LARGE', 413));
      }
      assert.equal(probe.observed.genuineAggregates, 3); assert.equal(probe.observed.injected, true);
      assert.equal(probe.observed.fullSourceLoads, 0); assert.equal(probe.observed.integrityLoads, 0);
      const attempts = probe.observed.genuineAggregates;
      assert.throws(() => f.service.read(f.outsider, COMPANY, 'settlement-list', { asOf: '2026-10-03' }), expectDomain('FORBIDDEN', 403));
      assert.equal(probe.observed.genuineAggregates, attempts, 'Fresh authorization precedes any budget or financial source read');
    } finally { probe.restore(); }
  }
  assert.deepEqual(cashflowCounts(f.service), before); assert.equal(financialFingerprint(f.service), fingerprint);
  assert.equal(f.read('settlement-preview', { documentId: document.id }).document.outstanding, '1200.00'); assert.equal(f.service.verifyAll().ok, true);
});

test('actual HTTP budget failures return one complete typed JSON error without a partial successful report or financial side effects', async t => {
  const f = await cashflowHttpFixture(t), admin = await f.login(), before = cashflowCounts(f.service), fingerprint = financialFingerprint(f.service);
  const probe = projectedBudget(f.service, { bytes: 16777217n });
  try {
    const result = await f.request(`/api/companies/${COMPANY}/cash-flow?asOf=2026-10-03&horizonEnd=2026-10-03`, { session: admin });
    errorEnvelope(result, 413, 'CASHFLOW_SOURCE_TOO_LARGE'); assert.equal(result.data.rows, undefined); assert.equal(result.data.sourceSnapshot, undefined);
    assert.deepEqual(JSON.parse(result.bytes.toString('utf8')), result.data); assert.ok(result.bytes.length < 4096);
    assert.equal(probe.observed.genuineAggregates, 1); assert.equal(probe.observed.fullSourceLoads, 0); assert.equal(probe.observed.integrityLoads, 0);
  } finally { probe.restore(); }
  assert.deepEqual(cashflowCounts(f.service), before); assert.equal(financialFingerprint(f.service), fingerprint); assert.equal(f.service.verifyAll().ok, true);
});
