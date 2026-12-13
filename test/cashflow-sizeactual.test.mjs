import test from 'node:test';
import assert from 'node:assert/strict';
import { FinanceService } from './support/fixture-service.mjs';
import { expectDomain, COMPANY } from './cashflow-helpers.mjs';

test('a real oversized registered SQLite value hits the unchanged byte cap before financial source replay or report materialization', t => {
  const service = new FinanceService(':memory:'); t.after(() => service.close()); service.seedDemo();
  const admin = service.getUser('admin-user'), response = JSON.stringify({ deliberatelyOversizedSyntheticReceipt: 'X'.repeat(16 * 1024 * 1024) });
  assert.ok(Buffer.byteLength(response, 'utf8') > 16777216);
  // This row is intentionally not a source-valid financial receipt. The test
  // proves the earlier real byte budget, not acceptance of an invented source.
  service.db.prepare('INSERT INTO idempotency(tenant_id,company_id,user_id,action,key,payload_hash,response,created_at) VALUES(?,?,?,?,?,?,?,?)')
    .run(admin.tenantId, COMPANY, admin.id, 'payment.post', 'flow-real-byte-fixture', 'a'.repeat(64), response, '2026-10-03T00:00:00.000Z');
  const realBytes = service.db.prepare('SELECT length(CAST(response AS BLOB)) AS bytes FROM idempotency WHERE key=?').get('flow-real-byte-fixture').bytes;
  assert.equal(realBytes, Buffer.byteLength(response, 'utf8')); assert.ok(realBytes > 16777216);
  const originalAll = service._all, originalIntegrity = service._cashflowIntegrity; let materialized = 0, integrityCalls = 0;
  service._all = function(sql, ...args) { if (/^SELECT d\.\*,p\.name AS party_name FROM documents d /u.test(sql)) materialized++; return originalAll.call(this, sql, ...args); };
  service._cashflowIntegrity = function(...args) { integrityCalls++; return originalIntegrity.apply(this, args); };
  try {
    for (const [resource, params] of [['settlement-list', { asOf: '1900-01-01' }],
      ['cash-flow', { asOf: '1900-01-01', horizonEnd: '1900-01-01' }], ['settlement-preview', { documentId: 'not-materialized' }]]) {
      assert.throws(() => service.read(admin, COMPANY, resource, params), expectDomain('CASHFLOW_SOURCE_TOO_LARGE', 413));
    }
    assert.equal(materialized, 0); assert.equal(integrityCalls, 0);
    assert.equal(service.db.prepare('SELECT COUNT(*) AS n FROM documents').get().n, 0);
    assert.equal(service.db.prepare('SELECT COUNT(*) AS n FROM payments').get().n, 0);
    assert.equal(service.db.prepare('SELECT COUNT(*) AS n FROM idempotency').get().n, 1);
    assert.equal(service.db.prepare('SELECT length(CAST(response AS BLOB)) AS bytes FROM idempotency WHERE key=?').get('flow-real-byte-fixture').bytes, realBytes);
  } finally { service._all = originalAll; service._cashflowIntegrity = originalIntegrity; }
});
