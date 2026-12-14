import {mkdtemp} from './support/fixture-paths.mjs';
import {deferCleanup} from './support/test-cleanup.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import {rm} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import {FinanceService} from './support/fixture-service.mjs';
import {capacityStatus, CAPACITY_WARNING_PERCENT} from '../src/core/capacity-status.mjs';
import {PROFILE_CAPACITY_BYTES, PROFILE_CAPACITY_ROWS, resolveCapacityMiB, CAPACITY_MAX_MIB} from '../src/core/capacity-limits.mjs';
import {CapacityFastPath, changedKeys, capacityFastPathEnabled, CAPACITY_FAST_PATH_FLAG} from '../src/core/capacity-fast-path.mjs';

const C = 'demo-company', DATE = '2026-10-03';
async function service(t, fullScanEvery = 7) {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'finance-capfast-')); deferCleanup(t, () => rm(directory, {recursive: true, force: true}));
  const file = path.join(directory, 'finance.sqlite'), s = new FinanceService(file); deferCleanup(t, () => s.close()); s.seedDemo();
  assert.ok(s._capacityFast, 'fast path is on by default since round 5');
  s._capacityFast = new CapacityFastPath(s, {fullScanEvery});
  return {s, file, admin: s.getUser('admin-user')};
}
// Deterministic PRNG so failures are reproducible.
const rng = seed => () => { seed = (seed * 1103515245 + 12345) % 2147483648; return seed / 2147483648; };
const TEXTS = ['Hizmet', 'Çğıöşü İŞĞ', 'emoji 😀 line', 'quote " and \\ back', 'tab\tnew\nline', 'x'.repeat(190)];
function assertCountersEqualFullScan(s, label) {
  const fast = s._capacityFast; fast.afterCommit();
  if (!fast.baseline) { fast.rebuild(); }
  assert.ok(fast.baseline, label + ': baseline exists (' + fast.stats.lastDecline + ')');
  const totals = fast._totals(fast.baseline, fast.baseline.since), full = s._cashflowVerificationBudget();
  assert.equal(totals.rows, full.registeredRows, label + ': rows');
  assert.equal(totals.raw, full.rawBytes, label + ': raw bytes');
  assert.ok(totals.upper >= full.normalizedBytes, label + ': upper bound covers the lossless envelope');
  assert.ok(totals.inline >= full.normalizedBytes, label + ': dictionary-free bound covers the envelope');
  return {totals, full};
  assert.equal(totals.logical, full.proofWork.logicalBytes, label + ': proof logical bytes');
  assert.equal(fast.stats.mismatches, 0, label + ': no mismatch');
}

test('flag parsing: default on, ZENTRA_CAPACITY_FAST_PATH=0 turns it off', () => {
  const saved = process.env[CAPACITY_FAST_PATH_FLAG];
  try {
    delete process.env[CAPACITY_FAST_PATH_FLAG]; assert.equal(capacityFastPathEnabled(), true);
    process.env[CAPACITY_FAST_PATH_FLAG] = '0'; assert.equal(capacityFastPathEnabled(), false);
    process.env[CAPACITY_FAST_PATH_FLAG] = '1'; assert.equal(capacityFastPathEnabled(), true);
    process.env[CAPACITY_FAST_PATH_FLAG] = 'yes'; assert.throws(() => capacityFastPathEnabled(), RangeError);
    assert.equal(capacityFastPathEnabled(false), false); assert.throws(() => capacityFastPathEnabled('yes'), TypeError);
  } finally { if (saved === undefined) delete process.env[CAPACITY_FAST_PATH_FLAG]; else process.env[CAPACITY_FAST_PATH_FLAG] = saved; }
});

test('changeset parser returns touched primary keys for insert, update and delete', () => {
  const db = new DatabaseSync(':memory:');
  db.exec('CREATE TABLE a(id TEXT PRIMARY KEY NOT NULL, v); CREATE TABLE b(x INTEGER, y BLOB, z, PRIMARY KEY(x,y)); INSERT INTO a VALUES(\'k0\',1)');
  const session = db.createSession();
  db.exec("INSERT INTO a VALUES('k1','çğ'); UPDATE a SET v=2 WHERE id='k0'; INSERT INTO b VALUES(-5,x'00ff',1.5); DELETE FROM a WHERE id='k1'; UPDATE a SET id='k2' WHERE id='k0'");
  const keys = changedKeys(session.changeset());
  // k1 was inserted and deleted inside the session, so SQLite nets it out (no change to count).
  assert.deepEqual([...keys.get('a').keys.values()].map(v => v[0]).sort(), ['k0', 'k2']);
  const [bk] = [...keys.get('b').keys.values()]; assert.equal(bk[0], -5n); assert.deepEqual([...bk[1]], [0, 255]);
  session.close(); db.close();
});

test('randomized (220 steps): counters always equal the full scan after every write, reversal and rebuild', async t => {
  const {s, admin} = await service(t, 5), next = rng(20261213), posted = [];
  const cmd = (action, input, key) => s.command(admin, C, action, input, key);
  for (let step = 0; step < 220; step++) {
    const r = next();
    if (r < 0.6 || !posted.length) {
      const lines = Array.from({length: 1 + Math.floor(next() * 3)}, () => ({description: TEXTS[Math.floor(next() * TEXTS.length)], quantity: String(1 + Math.floor(next() * 9)), unitPrice: (next() * 1000).toFixed(2), taxRate: next() < 0.5 ? '20' : '10'})); // money-lint-allow: synthetic test input
      const sale = next() < 0.8, doc = cmd('document.post', {kind: sale ? 'sale' : 'purchase', number: 'CF-' + step, partyId: sale ? 'demo-customer' : 'demo-supplier', date: DATE, dueDate: DATE, lines}, 'cf-' + step);
      posted.push(doc);
    } else if (r < 0.8) {
      const doc = posted.pop();
      try { cmd('document.reverse', {documentId: doc.id ?? doc.documentId, date: DATE, reason: 'property test'}, 'cf-rev-' + step); } catch (error) { assert.ok(error.code, 'domain rejection keeps a code'); }
    } else {
      // A replayed command is idempotent and must not change counters.
      cmd('document.post', {kind: 'sale', number: 'CF-REPLAY', partyId: 'demo-customer', date: DATE, dueDate: DATE, lines: [{description: 'r', quantity: '1', unitPrice: '1', taxRate: '20'}]}, 'cf-replay');
    }
    assertCountersEqualFullScan(s, 'step ' + step);
  }
  assert.ok(s._capacityFast.stats.accepted > 10, 'fast path actually accepted writes');
  assert.ok(s._capacityFast.stats.rebuilds >= 3, 'periodic full rebuilds ran');
});

test('rows changed by another connection are always detected and force the full scan', async t => {
  const {s, file, admin} = await service(t, 1000);
  const post = n => s.command(admin, C, 'document.post', {kind: 'sale', number: 'EXT-' + n, partyId: 'demo-customer', date: DATE, dueDate: DATE, lines: [{description: 'x', quantity: '1', unitPrice: '10', taxRate: '20'}]}, 'ext-' + n);
  post(1); post(2); assert.ok(s._capacityFast.baseline);
  const other = new DatabaseSync(file);
  other.exec("UPDATE parties SET name=name||' (dış değişiklik)' WHERE id='demo-customer'"); other.close();
  const before = s._capacityFast.stats.declined;
  post(3);
  assert.equal(s._capacityFast.stats.declined, before + 1);
  assert.match(s._capacityFast.stats.lastDecline, /another connection/);
  assertCountersEqualFullScan(s, 'after external change');
});

test('same-connection raw change outside the service is captured by the session', async t => {
  const {s, admin} = await service(t, 1000);
  const post = n => s.command(admin, C, 'document.post', {kind: 'sale', number: 'RAW-' + n, partyId: 'demo-customer', date: DATE, dueDate: DATE, lines: [{description: 'x', quantity: '1', unitPrice: '10', taxRate: '20'}]}, 'raw-' + n);
  post(1); post(2);
  s.db.exec("UPDATE parties SET name='Çok uzun dış ad " + 'y'.repeat(500) + "' WHERE id='demo-customer'");
  post(3); assertCountersEqualFullScan(s, 'after raw same-connection change');
});

test('a counter mismatch disables the fast path (fail closed) and keeps full scans', async t => {
  const {s, admin} = await service(t, 1000);
  const post = n => s.command(admin, C, 'document.post', {kind: 'sale', number: 'MM-' + n, partyId: 'demo-customer', date: DATE, dueDate: DATE, lines: [{description: 'x', quantity: '1', unitPrice: '10', taxRate: '20'}]}, 'mm-' + n);
  post(1); post(2);
  const fast = s._capacityFast, sums = fast.baseline.sums.get('documents'); sums.raw += 1; // simulate a drifted counter
  fast.rebuild();
  assert.equal(fast.disabled, true); assert.equal(fast.stats.mismatches, 1); assert.ok(fast.mismatch);
  const accepted = fast.stats.accepted; post(3); assert.equal(fast.stats.accepted, accepted, 'no fast acceptance after mismatch');
  assert.equal(fast.stats.mismatchAudited, true, fast.stats.mismatchAuditError);
  const event = s._get("SELECT * FROM audit WHERE action='capacity.counter-mismatch'");
  assert.ok(event, 'capacity.counter-mismatch audit event written in its own transaction');
  assert.equal(s.verifyAll().ok, true, 'audit chain still verifies');
});

test('large profile: tighter bound stays sound and much closer than the dictionary-free bound', async t => {
  const {s, admin} = await service(t, 200), next = rng(7);
  const post = (n, d = 'Büyük profil satırı') => s.command(admin, C, 'document.post', {kind: 'sale', number: 'BIG-' + n, partyId: 'demo-customer', date: DATE, dueDate: DATE, lines: [{description: d, quantity: '1', unitPrice: '10', taxRate: '20'}]}, 'big-' + n);
  for (let n = 0; n < 1200; n++) post(n);
  let last;
  for (let step = 0; step < 25; step++) {
    post('r' + step, TEXTS[Math.floor(next() * TEXTS.length)] + ' ' + step);
    last = assertCountersEqualFullScan(s, 'large step ' + step);
  }
  assert.ok(last.totals.upper < last.totals.inline, 'tight bound is used');
  assert.ok(last.totals.upper - last.full.normalizedBytes < (last.totals.inline - last.full.normalizedBytes) / 2, 'tight bound is at least twice as close');
});

test('capacity status reports used percent and guidance; capacity setting is validated', async t => {
  const {s, admin} = await service(t);
  const status = capacityStatus(s, admin, C);
  assert.equal(status.warning, status.percent >= CAPACITY_WARNING_PERCENT);
  assert.equal(status.maximumBytes, PROFILE_CAPACITY_BYTES); assert.equal(status.maximumRows, PROFILE_CAPACITY_ROWS);
  assert.ok(status.percent >= 0 && status.percent < CAPACITY_WARNING_PERCENT);
  assert.equal(resolveCapacityMiB(undefined), 16); assert.equal(resolveCapacityMiB('64'), 64);
  for (const bad of ['8', String(CAPACITY_MAX_MIB + 1), '16.5', 'abc']) assert.throws(() => resolveCapacityMiB(bad), RangeError);
});
