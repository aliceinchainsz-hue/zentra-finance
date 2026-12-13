import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
// This file pins the original v1 normalized SQL contract, including its exact
// SQL aggregate boundary probes. The new schema8 lossless contract has its own
// independent codec/current-service tests; legacy expectations stay unchanged.
import { FinanceService } from './artifacts/closure-baseline-v0110-20261004/src/core/service.mjs';
import { CASHFLOW_MAX_BYTES, CASHFLOW_MAX_SOURCE_ROWS } from '../src/core/cashflow.mjs';
import { VERIFICATION_BUDGET_FORMAT, VERIFICATION_MAX_BYTES, VERIFICATION_MAX_SOURCE_ROWS,
  VERIFICATION_JSON_COLUMNS, measureVerificationBudget } from '../src/core/verification-budget.mjs';

const COMPANY = 'demo-company', MAX = 16777216;
const bytes = value => BigInt(Buffer.byteLength(value, 'utf8'));
const stringify = value => JSON.stringify(value, (_key, item) => typeof item === 'bigint' ? { integer: item.toString() } : item);
const sha = value => createHash('sha256').update(value).digest('hex');
const table = (measurement, name) => { const found = measurement.tables.find(item => item.name === name); assert.ok(found, `Measured table: ${name}`); return found; };
const asBigInt = value => BigInt(value);

function readers(db) {
  return { all(sql, ...args) { const query = db.prepare(sql); query.setReadBigInts(true); return query.all(...args); },
    get(sql, ...args) { const query = db.prepare(sql); query.setReadBigInts(true); return query.get(...args); } };
}
function measured(db) { return measureVerificationBudget(readers(db)); }
function tablesFingerprint(db) {
  const read = readers(db), catalog = read.all('SELECT type,name,tbl_name,sql FROM sqlite_schema ORDER BY type,name');
  const state = Object.fromEntries(catalog.filter(row => row.type === 'table').map(({ name }) => [name,
    read.all(`SELECT * FROM "${name.replaceAll('"', '""')}"`).map(stringify).sort()]));
  return sha(stringify({ catalog, userVersion: read.get('PRAGMA user_version').user_version, state }));
}
function fixture(t) {
  const service = new FinanceService(':memory:'); t.after(() => service.close()); service.seedDemo();
  const admin = service.getUser('admin-user');
  const read = (resource, params = {}, actor = admin) => service.read(actor, COMPANY, resource, params);
  const command = (action, input, key) => service.command(admin, COMPANY, action, input, key);
  return { service, admin, read, command };
}
function expectedDomain(code, status) { return error => { assert.equal(error.code, code, error.message); assert.equal(error.status, status); return true; }; }
function loadProbe(service, replacement) {
  const saved = { get: service._get, all: service._all, integrity: service._cashflowIntegrity, budget: service._cashflowVerificationBudget };
  const observed = { globalBudgetCalls: 0, projectedAggregates: 0, sourceLoads: 0, integrityCalls: 0, realQueries: [], budgetStages: [] };
  service._get = function(sql, ...args) {
    const value = saved.get.call(this, sql, ...args), projected = replacement(sql, value, args);
    if (projected) { observed.projectedAggregates++; observed.realQueries.push(sql); return { ...value, ...projected }; }
    return value;
  };
  service._all = function(sql, ...args) { if (/^SELECT d\.\*,p\.name AS party_name FROM documents d /u.test(sql)) observed.sourceLoads++; return saved.all.call(this, sql, ...args); };
  service._cashflowIntegrity = function(...args) { observed.integrityCalls++; return saved.integrity.apply(this, args); };
  service._cashflowVerificationBudget = function(...args) {
    observed.globalBudgetCalls++;
    try { return saved.budget.apply(this, args); }
    catch (error) { if (error.budget?.stage) observed.budgetStages.push(error.budget.stage); throw error; }
  };
  return { observed, restore() { service._get = saved.get; service._all = saved.all; service._cashflowIntegrity = saved.integrity; service._cashflowVerificationBudget = saved.budget; } };
}

test('malformed registered proof text stays in the measured witness and still fails untouched source integrity before report loading', t => {
  const f = fixture(t), invalid = '{"unfinished": ';
  f.service.db.prepare('INSERT INTO idempotency(tenant_id,company_id,user_id,action,key,payload_hash,response,created_at) VALUES(?,?,?,?,?,?,?,?)')
    .run(f.admin.tenantId, COMPANY, f.admin.id, 'reconciliation.create', 'normalized-invalid-proof', 'a'.repeat(64), invalid, '2026-10-04T00:00:00.000Z');
  const before = tablesFingerprint(f.service.db), measurement = measureVerificationBudget({ all: f.service._all.bind(f.service), get: f.service._get.bind(f.service) });
  const receipt = table(measurement, 'idempotency'); assert.equal(asBigInt(receipt.invalidJSONCells), 1n);
  assert.ok(asBigInt(receipt.rowVectorBytes) >= bytes(JSON.stringify(invalid)));
  const probe = loadProbe(f.service, () => null);
  try {
    assert.throws(() => f.read('settlement-list', { asOf: '2026-10-03' }), expectedDomain('INTEGRITY_FAILED', 409));
    assert.equal(probe.observed.globalBudgetCalls, 1); assert.equal(probe.observed.integrityCalls, 1); assert.equal(probe.observed.sourceLoads, 0);
  } finally { probe.restore(); }
  assert.equal(tablesFingerprint(f.service.db), before);
  assert.equal(f.service.verifyAll().ok, false, 'The normalized measurement is not a financial validity certificate');
});

test('unchanged global row/raw/normalized caps reject genuine SQL aggregate projections before integrity or source loading', t => {
  const f = fixture(t), before = tablesFingerprint(f.service.db);
  assert.equal(CASHFLOW_MAX_BYTES, MAX); assert.equal(VERIFICATION_MAX_BYTES, MAX);
  assert.equal(CASHFLOW_MAX_SOURCE_ROWS, 100000); assert.equal(VERIFICATION_MAX_SOURCE_ROWS, 100000);
  // These projections test boundary branches after executing the real SQL.
  // They do not claim a small fixture contains 100001 sources or 16 MiB.
  for (const [stage, replacement] of [
    ['rows', sql => /^SELECT COUNT\(\*\) AS count,COALESCE\(SUM\(/u.test(sql) && / FROM "documents"$/u.test(sql) ? { count: 100001n } : null],
    ['raw', sql => /^SELECT COUNT\(\*\) AS count,COALESCE\(SUM\(/u.test(sql) && / FROM "documents"$/u.test(sql) ? { bytes: 16777217n } : null],
    ['normalized', sql => /^SELECT COALESCE\(SUM\(length\(CAST\(json_array\(/u.test(sql) && / FROM "documents"$/u.test(sql) ? { bytes: 16777217n } : null],
  ]) {
    const probe = loadProbe(f.service, replacement);
    try {
      for (const [resource, params] of [['settlement-list', { asOf: '1900-01-01' }], ['cash-flow', { asOf: '1900-01-01', horizonEnd: '1900-01-01' }], ['cash-comparison', { asOf: '1900-01-01', actualAsOf: '1900-01-01', horizonEnd: '1900-01-02' }], ['settlement-preview', { documentId: 'never-materialized' }]]) {
        assert.throws(() => f.read(resource, params), expectedDomain('CASHFLOW_SOURCE_TOO_LARGE', 413));
      }
      assert.equal(probe.observed.projectedAggregates, 4); assert.equal(probe.observed.integrityCalls, 0); assert.equal(probe.observed.sourceLoads, 0);
      assert.deepEqual(probe.observed.budgetStages, [stage, stage, stage, stage], 'Internal measurement stage remains checked independently of the public DomainError envelope');
    } finally { probe.restore(); }
  }
  assert.equal(tablesFingerprint(f.service.db), before);
});

test('scoped source and repeated display byte caps remain independent after global vector normalization', t => {
  const f = fixture(t), before = tablesFingerprint(f.service.db);
  for (const [label, replacement] of [
    ['scoped source', sql => /^SELECT COUNT\(\*\) AS count,COALESCE\(SUM\(length\(CAST\(json_object\(/u.test(sql) && / FROM documents d WHERE d\.company_id=\?/u.test(sql) ? { bytes: 16777217n } : null],
    ['repeated display', sql => /3\*\(length\(CAST\(json_quote\(p\.name\)/u.test(sql) && /FROM documents d JOIN parties p/u.test(sql) ? { bytes: 16777217n } : null],
  ]) {
    const probe = loadProbe(f.service, replacement);
    try {
      assert.throws(() => f.read('cash-flow', { asOf: '2026-10-03', horizonEnd: '2026-10-10' }), expectedDomain('CASHFLOW_SOURCE_TOO_LARGE', 413));
      assert.equal(probe.observed.projectedAggregates, 1, `${label} reaches its actual aggregate guard`);
      assert.equal(probe.observed.integrityCalls, 0); assert.equal(probe.observed.sourceLoads, 0);
    } finally { probe.restore(); }
  }
  assert.equal(tablesFingerprint(f.service.db), before);
});

test('final canonical JSON output still accepts exactly 16 MiB and rejects one extra byte', t => {
  const f = fixture(t), empty = { syntheticTransportText: '' }, overhead = Buffer.byteLength(JSON.stringify(empty)), before = tablesFingerprint(f.service.db);
  // This transport-shaped boundary value is deliberately not a financial
  // source fixture, and no 512/2048-command scenario is repeated here.
  const atLimit = { syntheticTransportText: 'x'.repeat(MAX - overhead) };
  assert.equal(Buffer.byteLength(JSON.stringify(atLimit)), MAX);
  assert.equal(f.service._cashflowSize(atLimit), atLimit);
  assert.throws(() => f.service._cashflowSize({ syntheticTransportText: atLimit.syntheticTransportText + 'x' }), expectedDomain('CASHFLOW_SOURCE_TOO_LARGE', 413));
  assert.equal(tablesFingerprint(f.service.db), before);
});

test('fresh revoked and foreign authority rejects before any global evidence budget or financial source materialization', t => {
  const f = fixture(t), viewer = f.service.getUser('viewer-user'), outsider = f.service.getUser('outsider-user');
  f.service.accessCommand(f.admin, 'membership.set', { id: viewer.id, companyId: COMPANY, granted: false, expectedRevision: viewer.revision, reason: 'Synthetic normalized-budget authorization boundary' }, 'normalization-withdraw-viewer');
  const before = tablesFingerprint(f.service.db), probe = loadProbe(f.service, sql => /^SELECT COUNT\(\*\) AS count,COALESCE\(SUM\(/u.test(sql) && / FROM "idempotency"$/u.test(sql) ? { count: 100001n, bytes: 16777217n } : null);
  try {
    assert.throws(() => f.read('settlement-list', { asOf: '1900-01-01' }, viewer), expectedDomain('UNAUTHENTICATED', 401));
    assert.throws(() => f.read('settlement-list', { asOf: '1900-01-01' }, f.service.getUser(viewer.id)), expectedDomain('FORBIDDEN', 403));
    assert.throws(() => f.read('cash-flow', { asOf: '1900-01-01', horizonEnd: '1900-01-01' }, outsider), expectedDomain('FORBIDDEN', 403));
    assert.equal(probe.observed.globalBudgetCalls, 0); assert.equal(probe.observed.projectedAggregates, 0); assert.equal(probe.observed.integrityCalls, 0); assert.equal(probe.observed.sourceLoads, 0);
  } finally { probe.restore(); }
  assert.equal(tablesFingerprint(f.service.db), before); assert.equal(f.service.verifyAll().ok, true);
});

test('valid small public sources retain literal report balances, complete native source references and historic receipt replay without table mutation', t => {
  const f = fixture(t);
  const document = f.command('document.post', { kind: 'sale', number: 'NORMALIZATION-VALID-SALE', partyId: 'demo-customer', date: '2026-10-01', dueDate: '2026-10-03',
    lines: [{ description: 'Synthetic normalized verifier acceptance', quantity: '1', unitPrice: '1000', taxRate: '20' }] }, 'normalization-sale');
  const input = { documentId: document.id, cashAccountId: 'demo-bank', amount: '400', date: '2026-10-02', number: 'NORMALIZATION-VALID-RECEIPT' };
  const receipt = f.command('payment.post', input, 'normalization-receipt'), before = tablesFingerprint(f.service.db);
  const measurement = measureVerificationBudget({ all: f.service._all.bind(f.service), get: f.service._get.bind(f.service) });
  const registered = f.service.db.prepare("SELECT name FROM sqlite_schema WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name").all().map(row => row.name);
  assert.deepEqual(measurement.tables.map(item => item.name), registered);
  for (const item of measurement.tables) assert.deepEqual(item.columns, f.service.db.prepare(`PRAGMA table_info("${item.name}")`).all().map(row => row.name));
  assert.ok(asBigInt(measurement.rawBytes) < BigInt(MAX)); assert.ok(asBigInt(measurement.normalizedBytes) < BigInt(MAX));
  const listed = f.read('settlement-list', { asOf: '2026-10-03' }), flow = f.read('cash-flow', { asOf: '2026-10-03', horizonEnd: '2026-10-10' });
  assert.equal(listed.rows.length, 1); assert.equal(listed.rows[0].documentId, document.id); assert.equal(listed.rows[0].outstanding, '800.00');
  assert.equal(flow.openingBalance, '20400.00'); assert.equal(flow.forecastInflow, '800.00'); assert.equal(flow.forecastOutflow, '0.00');
  const preview = f.read('settlement-preview', { documentId: document.id });
  assert.equal(preview.document.outstanding, '800.00');
  const sourceIds = preview.document.sourceRefs.map(row => row.sourceId); assert.ok(sourceIds.includes(document.id)); assert.ok(sourceIds.includes(receipt.id));
  assert.deepEqual(f.command('payment.post', input, 'normalization-receipt'), receipt);
  assert.equal(f.service.verifyAll().ok, true); assert.equal(tablesFingerprint(f.service.db), before);
});
