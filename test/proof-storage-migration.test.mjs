import {mkdtempSync} from './support/fixture-paths.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import {readFileSync, copyFileSync, rmSync, existsSync, writeFileSync} from 'node:fs';
import { resolve, dirname, basename, join } from 'node:path';
import { tmpdir } from 'node:os';
import { createHash } from 'node:crypto';
import { FinanceService as VersionSixService } from './artifacts/proof-baseline-v0102-20261004/src/core/service.mjs';
import { schemaDefinition as versionSixDefinition } from './artifacts/proof-baseline-v0102-20261004/src/core/schema.mjs';
import { FinanceService } from './support/fixture-service.mjs';
import { FinanceService as VersionSevenService } from './artifacts/closure-baseline-v0110-20261004/src/core/service.mjs';
import { schemaDefinition, verifySchema, SCHEMA_VERSION } from '../src/core/schema.mjs';
import { proofReference, readProof } from '../src/core/proof-storage.mjs';
import { createBackup, createBackupFromPath, restoreBackup } from '../scripts/storage.mjs';
import { preparePeriodReview } from './reconciliation-helpers.mjs';

const hashFile = file => createHash('sha256').update(readFileSync(file)).digest('hex');
const COMPANY = 'demo-company';
function owned(t) {
  const directory = mkdtempSync(resolve(tmpdir(), 'finance-proof-migration-'));
  t.after(() => {
    const target = resolve(directory);
    assert.equal(dirname(target), resolve(tmpdir())); assert.ok(basename(target).startsWith('finance-proof-migration-'));
    rmSync(target, { recursive: true, force: true });
  });
  return directory;
}
function columns(db) {
  return new Map(db.prepare("SELECT name FROM sqlite_schema WHERE type='table' ORDER BY name").all().map(({ name }) => [name, db.prepare(`PRAGMA table_info("${name}")`).all().map(row => row.name)]));
}
function projection(db, selected) {
  return Object.fromEntries([...selected].map(([table, fields]) => {
    const statement = db.prepare(`SELECT ${fields.map(field => `"${field}"`).join(',')} FROM "${table}"${table === 'schema_migrations' ? ' WHERE version<=6' : ''} ORDER BY ${table === 'sqlite_sequence' ? 'name' : 'rowid'}`); statement.setReadBigInts(true);
    return [table, statement.all()];
  }));
}
function legacyFixture(file) {
  const service = new VersionSixService(file); service.seedDemo(); const admin = service.getUser('admin-user');
  const period = service.read(admin, COMPANY, 'periods')[0], date = `${period.start.slice(0, 4)}-10-01`;
  const input = { number: 'PROOF-LEGACY-SALE', kind: 'sale', partyId: 'demo-customer', date, dueDate: date,
    lines: [{ description: 'Synthetic legacy migration sale', quantity: '1', unitPrice: '1000.00', taxRate: '20' }] };
  const sale = service.command(admin, COMPANY, 'document.post', input, 'proof-legacy-sale');
  service.command(admin, COMPANY, 'payment.post', { number: 'PROOF-LEGACY-RECEIPT', kind: 'receipt', documentId: sale.id, cashAccountId: 'demo-bank', date, amount: '300.00' }, 'proof-legacy-receipt');
  assert.equal(service.read(admin, COMPANY, 'overview', { asOf: period.end }).receivables, '900.00');
  const closeInput = preparePeriodReview(service, admin, COMPANY, period), close = service.command(admin, COMPANY, 'period.review-close', closeInput, 'proof-legacy-close');
  assert.equal(service.verifyAll().ok, true); assert.equal(verifySchema(service.db, { version: 6 }).ok, true);
  return { service, admin, sale, input, closeInput, close, period };
}
function guardedMutation(db, name, fn) {
  const guard = db.prepare('SELECT sql FROM sqlite_schema WHERE type=? AND name=?').get('trigger', name).sql;
  db.exec(`DROP TRIGGER "${name}";`); try { fn(); } finally { db.exec(guard); }
}

test('genuine v6 financial, closed-period, audit, receipt and sequence rows migrate byte-identically and replay unchanged', t => {
  const directory = owned(t), source = join(directory, 'legacy.sqlite'), fixture = legacyFixture(source);
  const selected = columns(fixture.service.db), before = projection(fixture.service.db, selected), audit = fixture.service.db.prepare('SELECT hash FROM audit ORDER BY id DESC LIMIT 1').get().hash;
  const oldDDL = schemaDefinition(6).ddl; fixture.service.close();
  for(let version=1;version<=6;version++)assert.equal(schemaDefinition(version).ddl,versionSixDefinition(version).ddl);
  const upgraded = new FinanceService(source);
  try {
    assert.equal(upgraded.verifyAll().ok, true); assert.equal(verifySchema(upgraded.db, { version: SCHEMA_VERSION }).ok, true);
    assert.equal(schemaDefinition(6).ddl, oldDDL); assert.deepEqual(projection(upgraded.db, selected), before);
    assert.equal(upgraded.db.prepare('SELECT hash FROM audit ORDER BY id DESC LIMIT 1').get().hash, audit);
    assert.equal(upgraded.db.prepare('SELECT COUNT(*) AS n FROM proof_objects').get().n, 0);
    const admin = upgraded.getUser('admin-user');
    assert.deepEqual(upgraded.command(admin, COMPANY, 'document.post', fixture.input, 'proof-legacy-sale'), fixture.sale);
    assert.deepEqual(upgraded.command(admin, COMPANY, 'period.review-close', fixture.closeInput, 'proof-legacy-close'), fixture.close);
    assert.deepEqual(projection(upgraded.db, selected), before);
  } finally { upgraded.close(); }
});

test('v6 backup source and snapshot remain untouched while verification and restore migrate isolated targets to v7', t => {
  const directory = owned(t), source = join(directory, 'legacy-backup.sqlite'), fixture = legacyFixture(source); fixture.service.close();
  const sourceHash = hashFile(source), backup = createBackupFromPath(source, { directory: join(directory, 'backups') });
  assert.equal(hashFile(source), sourceHash); assert.equal(backup.schemaVersion, 6); assert.equal(backup.verificationSchemaVersion, SCHEMA_VERSION); assert.equal(backup.migratedForVerification, true);
  const probe = new DatabaseSync(backup.backupPath, { readOnly: true });
  const selected = columns(probe), before = projection(probe, selected); assert.equal(verifySchema(probe, { version: 6 }).ok, true); probe.close();
  const backupHash = hashFile(backup.backupPath), target = join(directory, 'restored.sqlite');
  const restored = restoreBackup({ backupPath: backup.backupPath, manifestPath: backup.manifestPath, targetPath: target });
  assert.equal(restored.ok, true); assert.equal(restored.sourceSchemaVersion, 6); assert.equal(restored.restoredSchemaVersion, SCHEMA_VERSION); assert.equal(restored.migrated, true);
  assert.equal(hashFile(source), sourceHash); assert.equal(hashFile(backup.backupPath), backupHash);
  const checked = new FinanceService(target);
  try { assert.deepEqual(projection(checked.db, selected), before); assert.equal(checked.verifyAll().ok, true); }
  finally { checked.close(); }
  assert.throws(() => restoreBackup({ backupPath: backup.backupPath, manifestPath: backup.manifestPath, targetPath: target }), /already|zaten/u);
});

test('public financial commands produce encoded v7 proofs, original audit hashes and exact receipt replay across reopen and backup restore', t => {
  const directory = owned(t), file = join(directory, 'encoded.sqlite'); let service = new VersionSevenService(file);
  let receipt, input;
  try {
    service.seedDemo(); const admin = service.getUser('admin-user'), period = service.read(admin, COMPANY, 'periods')[0], date = `${period.start.slice(0, 4)}-10-01`;
    for (let i = 0; i < 32; i++) service.command(admin, COMPANY, 'document.post', { number: `PROOF-SALE-${i}`, kind: 'sale', partyId: 'demo-customer', date, dueDate: date,
      lines: [{ description: 'Synthetic source ledger for preserved proof bytes', quantity: '1', unitPrice: '10.00', taxRate: '0' }] }, `proof-sale-${i}`);
    const preview = service.read(admin, COMPANY, 'reconciliation-preview', { kind: 'party', targetId: 'demo-customer', asOf: period.end }); assert.equal(preview.balance, '320.00');
    input = { kind: 'party', targetId: 'demo-customer', asOf: period.end, declaredBalance: '320.00', expectedSnapshot: preview.sourceDigest, reason: 'Synthetic exact original proof' };
    receipt = service.command(admin, COMPANY, 'reconciliation.create', input, 'proof-large-reconciliation');
    const raw = service.db.prepare('SELECT * FROM idempotency WHERE key=?').get('proof-large-reconciliation'); assert.ok(proofReference(raw.response));
    assert.equal(readProof(service.db, raw.response, { tenantId: raw.tenant_id, companyId: raw.company_id }), JSON.stringify(receipt));
    assert.ok(service.db.prepare('SELECT COUNT(*) AS n FROM proof_objects').get().n >= 2);
    assert.equal(service.verifyAll().ok, true);
    const alias = service._get('SELECT tenant_id,company_id,payload AS evidence FROM audit WHERE entity_id=?', receipt.id);
    assert.deepEqual(JSON.parse(alias.evidence), receipt);
    assert.deepEqual(service._sourceTimeline(COMPANY).find(row=>row.action==='reconciliation.create'&&row.entity_id===receipt.id).payload,receipt);
    service.close(); service = new FinanceService(file); assert.equal(service.verifyAll().ok, true);
    assert.deepEqual(service.command(service.getUser('admin-user'), COMPANY, 'reconciliation.create', input, 'proof-large-reconciliation'), receipt);
    const before = projection(service.db, columns(service.db)), backup = createBackup(service, { directory: join(directory, 'backups') }), target = join(directory, 'restore.sqlite');
    const result = restoreBackup({ backupPath: backup.backupPath, manifestPath: backup.manifestPath, targetPath: target }); assert.equal(result.migrated, false); assert.equal(result.restoredSchemaVersion, SCHEMA_VERSION);
    const restored = new FinanceService(target);
    try { assert.equal(restored.verifyAll().ok, true); assert.deepEqual(projection(restored.db, columns(restored.db)), before); assert.deepEqual(restored.command(restored.getUser('admin-user'), COMPANY, 'reconciliation.create', input, 'proof-large-reconciliation'), receipt); }
    finally { restored.close(); }
    // A coherent file SHA manifest cannot authorize a corrupted proof stream.
    const corrupted = join(directory, 'corrupted.sqlite'); copyFileSync(backup.backupPath, corrupted);
    const db = new DatabaseSync(corrupted);
    try { guardedMutation(db, 'proof_object_no_update', () => db.prepare('UPDATE proof_objects SET encoded=?,encoded_bytes=?').run('AA==', 4)); }
    finally { db.close(); }
    assert.throws(() => new FinanceService(corrupted), error => error.code === 'INTEGRITY_FAILED' && error.status === 409);
    const manifest = JSON.parse(readFileSync(backup.manifestPath, 'utf8')); manifest.file = basename(corrupted); manifest.sha256 = hashFile(corrupted);
    const manifestPath = corrupted + '.manifest.json'; writeFileSync(manifestPath, JSON.stringify(manifest)); const rejectedTarget = join(directory, 'refused.sqlite');
    assert.throws(() => restoreBackup({ backupPath: corrupted, manifestPath, targetPath: rejectedTarget }), /proof|kan.t|integrity/u);
    assert.equal(existsSync(rejectedTarget), false); assert.equal(existsSync(rejectedTarget + '-wal'), false); assert.equal(existsSync(rejectedTarget + '-shm'), false);
  } finally { service.close(); }
});
