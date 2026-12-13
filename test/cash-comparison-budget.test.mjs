import test from 'node:test';
import assert from 'node:assert/strict';
import { FinanceService } from './support/fixture-service.mjs';
import { cashComparisonMethods } from '../src/core/cash-comparison.mjs';
import { COMPANY, compareParams } from './cash-comparison-helpers.mjs';

test('real registered byte limits and combined nested output limits reject before source replay or hashing without reducing the 16 MiB cap', t => {
  const service=new FinanceService(':memory:');t.after(()=>service.close());service.seedDemo();
  const actor=service.getUser('admin-user'), response=JSON.stringify({deliberatelyOversizedSyntheticReceipt:'X'.repeat(16*1024*1024)});
  // Deliberately source-invalid but FK-legal registered data proves the earlier
  // real SQLite byte guard; it is not claimed as a valid invented receipt.
  service.db.prepare('INSERT INTO idempotency(tenant_id,company_id,user_id,action,key,payload_hash,response,created_at) VALUES(?,?,?,?,?,?,?,?)')
    .run(actor.tenantId,COMPANY,actor.id,'payment.post','compare-real-byte-cap','a'.repeat(64),response,'2026-10-03T00:00:00.000Z');
  const bytes=service.db.prepare('SELECT length(CAST(response AS BLOB)) AS bytes FROM idempotency WHERE key=?').get('compare-real-byte-cap').bytes;
  assert.equal(bytes,Buffer.byteLength(response));assert.ok(bytes>16777216);
  const originalAll=service._all,originalIntegrity=service._cashflowIntegrity;let sourceLoads=0,integrityLoads=0;
  service._all=function(sql,...args){if(/^SELECT d\.\*,p\.name AS party_name FROM documents d /u.test(sql))sourceLoads++;return originalAll.call(this,sql,...args);};
  service._cashflowIntegrity=function(...args){integrityLoads++;return originalIntegrity.apply(this,args);};
  try {
    for(const params of [compareParams,{asOf:'1900-01-01',actualAsOf:'1900-01-01',horizonEnd:'1900-01-02'}])
      assert.throws(()=>service.read(actor,COMPANY,'cash-comparison',params),error=>{assert.equal(error.code,'CASHFLOW_SOURCE_TOO_LARGE');assert.equal(error.status,413);return true;});
    assert.equal(sourceLoads,0);assert.equal(integrityLoads,0);assert.equal(service.db.prepare('SELECT COUNT(*) AS n FROM documents').get().n,0);
    assert.equal(service.db.prepare('SELECT length(CAST(response AS BLOB)) AS bytes FROM idempotency WHERE key=?').get('compare-real-byte-cap').bytes,bytes);
  } finally {service._all=originalAll;service._cashflowIntegrity=originalIntegrity;}
  // Independent transport-shaped values show that individually bounded nested
  // reports cannot evade the unchanged combined output cap. No DB row-count or
  // source-validity claim is made for these intentionally synthetic payloads.
  const nested=()=>({generatedAt:'2026-10-03T00:00:00.000Z',snapshotId:'b'.repeat(64),syntheticPayload:'Y'.repeat(8*1024*1024-256)}), plan=nested(),actual=nested();
  assert.ok(Buffer.byteLength(JSON.stringify(plan))<16777216);assert.ok(Buffer.byteLength(JSON.stringify(actual))<16777216);
  let digestCalls=0;const methods=cashComparisonMethods({canonical(){digestCalls++;return '{}';}});
  const combined={plan,actual,events:[{syntheticPayload:'Z'.repeat(2048)}],generatedAt:'2026-10-03T00:00:00.000Z'};
  assert.ok(Buffer.byteLength(JSON.stringify(combined))>16777216);
  assert.throws(()=>methods._cashComparisonSnapshot.call(service,combined),error=>{assert.equal(error.code,'CASHFLOW_SOURCE_TOO_LARGE');assert.equal(error.status,413);return true;});
  assert.equal(digestCalls,0,'The final compound budget precedes hash computation');
});
