import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { COMPANY } from './stock-helpers.mjs';

// Compatibility setup for existing closed-period restriction tests. Financial
// amount oracles stay in their original tests; this helper supplies manual
// synthetic statements through the same authenticated HTTP routes as the app.
export async function reviewedHttpClose(f, session, period, companyId = COMPANY) {
  const base = '/api/companies/' + encodeURIComponent(companyId);
  const accepted = (response, status) => {
    assert.equal(response.status, status, JSON.stringify(response.data));
    assert.ok(response.data && typeof response.data === 'object');
    return response.data;
  };
  const read = async resource => accepted(await f.request(base + '/' + resource, { session }), 200);
  const post = async (resource, body) => accepted(await f.request(base + '/' + resource, {
    method: 'POST', session, body, key: randomUUID(),
  }), 201);

  assert.ok(period?.id && period.end);
  assert.equal(period.status, 'open');
  const parties = await read('parties'), cashAccounts = await read('cash-accounts');
  assert.ok(Array.isArray(parties)); assert.ok(Array.isArray(cashAccounts));
  for (const [kind, targets] of [['party', parties], ['cash', cashAccounts]]) {
    for (const target of targets) {
      const query = new URLSearchParams({ kind, targetId: target.id, asOf: period.end });
      const preview = await read('reconciliation-preview?' + query);
      assert.ok(Array.isArray(preview.rows));
      if (preview.rows.length === 0) continue;
      const record = await post('reconciliations', {
        kind, targetId: target.id, asOf: period.end, declaredBalance: preview.balance,
        reason: 'Synthetic HTTP statement for existing closed-period restriction test',
        expectedSnapshot: preview.sourceDigest,
      });
      assert.equal(record.status, 'created'); assert.equal(record.companyId, companyId);
      assert.equal(record.asOf, period.end); assert.equal(record.targetId, target.id);
      assert.equal(record.sourceDigest, preview.sourceDigest); assert.equal(record.difference, '0.00');
      const confirmed = await post('reconciliations/' + encodeURIComponent(record.id) + '/confirm', {
        reason: 'Synthetic HTTP zero-difference confirmation', expectedSnapshot: record.sourceDigest,
      });
      assert.equal(confirmed.reconciliation.id, record.id);
      assert.equal(confirmed.reconciliation.status, 'confirmed');
      assert.equal(confirmed.reconciliation.freshness.isCurrent, true);
    }
  }
  const readiness = await read('periods/' + encodeURIComponent(period.id) + '/readiness');
  assert.equal(readiness.ready, true); assert.deepEqual(readiness.blockers, []);
  assert.equal(readiness.integrityOk, true); assert.equal(readiness.trialBalanceDifference, '0.00');
  const closed = await post('periods/' + encodeURIComponent(period.id) + '/review-close', {
    reason: 'Synthetic HTTP reviewed close for existing closed-period restriction test',
    expectedSnapshot: readiness.snapshotId,
  });
  assert.equal(closed.id, period.id); assert.equal(closed.status, 'closed');
  assert.equal(closed.review.periodId, period.id); assert.equal(closed.review.readinessDigest, readiness.snapshotId);
  return closed;
}
