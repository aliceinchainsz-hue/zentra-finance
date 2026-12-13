import {mkdtemp} from './support/fixture-paths.mjs';
import {EXPECTED_SCHEMA_VERSION} from './support/schema-version.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import {rm, readFile, writeFile, readdir} from 'node:fs/promises';
import { createHash, randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import {mkdirSync} from 'node:fs';
import { FinanceService } from './support/fixture-service.mjs';
import { FinanceService as Version070Service } from './artifacts/cashflow-baseline-v070-20261003/src/core/service.mjs';
import { SCHEMA_VERSION } from '../src/core/schema.mjs';
import { restoreBackup } from '../scripts/storage.mjs';
import { cashflowDocument, cashflowPayment, partialCashflowSources, financialFingerprint, assertReportHash, COMPANY } from './cashflow-helpers.mjs';
import { customerScenario, refundInput } from './returns-helpers.mjs';

const hash = value => createHash('sha256').update(value).digest('hex');
const stringify = value => JSON.stringify(value, (_, item) => typeof item === 'bigint' ? { integer: item.toString() } : item);
// Schema7 adds a pool and a migration receipt; every legacy row remains exact.
const projection = service => Object.fromEntries(service.db.prepare("SELECT name FROM sqlite_schema WHERE type='table' AND name NOT IN ('proof_objects','document_invoice_refs','document_files') ORDER BY name").all()
  .map(table => { const statement = service.db.prepare(`SELECT * FROM "${table.name}"${table.name==='schema_migrations'?' WHERE version<=6':''} ORDER BY rowid`);
    statement.setReadBigInts(true); return [table.name, statement.all().map(row => { if (table.name === 'products' && row.barcode === null) delete row.barcode; return stringify(row); })]; })); // v10 adds a NULL barcode column to legacy products
const stable = report => { const { generatedAt, ...snapshot } = report; return snapshot; };
async function owned(t) {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'finance-cashflow-compat-')), opened = new Set();
  const open = (filename, Service = FinanceService) => { const service = new Service(filename); opened.add(service); return service; };
  const close = service => { service.close(); opened.delete(service); };
  t.after(async () => {
    try { for (const service of opened) service.close(); }
    finally { assert.equal(path.dirname(path.resolve(directory)), path.resolve(os.tmpdir())); assert.ok(path.basename(directory).startsWith('finance-cashflow-compat-')); await rm(directory, { recursive: true, force: true }); }
  });
  return { directory, open, close };
}
function fixture(service) {
  const admin = service.getUser('admin-user');
  return { service, admin, command: (action, input, key = randomUUID()) => service.command(admin, COMPANY, action, input, key),
    read: (resource, params = {}) => service.read(admin, COMPANY, resource, params) };
}
function backupCli(sourcePath, directory) {
  mkdirSync(directory, { recursive: true });
  const result = spawnSync(process.execPath, [fileURLToPath(new URL('../scripts/backup.mjs', import.meta.url))], {
    cwd: directory, env: { ...process.env, FINANCE_DB: sourcePath }, windowsHide: true, timeout: 30000, encoding: 'utf8', maxBuffer: 4 * 1024 * 1024,
  });
  assert.equal(result.error, undefined); assert.equal(result.status, 0, result.stderr); return JSON.parse(result.stdout);
}

test('a genuine 0.7 schema6 database migrates with exact legacy rows, retains old payment replay and produces equivalent reports after operator backup/restore', async t => {
  const owner = await owned(t), originalPath = path.join(owner.directory, 'version070.sqlite'), old = owner.open(originalPath, Version070Service);
  old.seedDemo(); const legacy = fixture(old), sources = partialCashflowSources(legacy);
  const cachedInput = { documentId: sources.sale.id, cashAccountId: 'demo-bank', date: '2026-10-02', amount: '1', number: 'FLOW-LEGACY-REPLAY' }, key = 'flow-legacy-payment-key';
  const originalReceipt = legacy.command('payment.post', cachedInput, key);
  const customer = customerScenario(legacy, 'FLOW-LEGACY-RETURN'), returned = customer.returned('1');
  const refunded = legacy.command('refund.post', refundInput(customer.sale, returned, '5', '2026-10-04', 'FLOW-LEGACY-REFUND'));
  legacy.command('refund.reverse', { id: refunded.id, date: '2026-10-05', reason: 'Synthetic original 0.7 refund reversal' });
  assert.equal(old.verifyAll().ok, true); assert.equal(Number(old.db.prepare('PRAGMA user_version').get().user_version), 6);
  const storedBefore = hash(stringify(projection(old))), fingerprint = financialFingerprint(old); owner.close(old);
  const current = owner.open(originalPath), f = fixture(current);
  assert.equal(Number(current.db.prepare('PRAGMA user_version').get().user_version), SCHEMA_VERSION); assert.equal(SCHEMA_VERSION, EXPECTED_SCHEMA_VERSION);
  for(const table of ['document_invoice_refs','document_files'])assert.equal(current.db.prepare('SELECT count(*) AS n FROM '+table).get().n,0);
  assert.equal(hash(stringify(projection(current))), storedBefore); assert.equal(financialFingerprint(current), fingerprint);
  const reports = [f.read('settlement-list', { asOf: '2026-10-05', referenceDate: '2026-10-05' }),
    f.read('cash-flow', { asOf: '2026-10-05', referenceDate: '2026-10-05', horizonEnd: '2026-10-31' }), f.read('settlement-preview', { documentId: sources.sale.id })];
  reports.forEach(assertReportHash); assert.equal(reports[0].totals.receivables, '799.00'); assert.equal(reports[0].totals.payables, '360.00'); assert.equal(reports[0].totals.customerCredits, '12.00');
  assert.equal(reports[1].openingBalance, '20175.00'); assert.deepEqual(f.command('payment.post', cachedInput, key), originalReceipt);
  assert.equal(hash(stringify(projection(current))), storedBefore, 'Neither new report reads nor old cached replay rewrite source rows');
  owner.close(current); const sourceHash = hash(await readFile(originalPath)), backup = backupCli(originalPath, path.join(owner.directory, 'backup'));
  assert.equal(backup.schemaVersion, SCHEMA_VERSION); assert.equal(backup.migratedForVerification, false); assert.equal(hash(await readFile(originalPath)), sourceHash);
  const targetPath = path.join(owner.directory, 'restored.sqlite'), restored = restoreBackup({ backupPath: backup.backupPath, manifestPath: backup.manifestPath, targetPath });
  assert.equal(restored.ok, true); assert.equal(restored.migrated, false); const restarted = owner.open(targetPath), restoredFixture = fixture(restarted);
  const restoredReports = [restoredFixture.read('settlement-list', { asOf: '2026-10-05', referenceDate: '2026-10-05' }),
    restoredFixture.read('cash-flow', { asOf: '2026-10-05', referenceDate: '2026-10-05', horizonEnd: '2026-10-31' }), restoredFixture.read('settlement-preview', { documentId: sources.sale.id })];
  assert.deepEqual(restoredReports.map(stable), reports.map(stable)); assert.equal(hash(stringify(projection(restarted))), storedBefore);
  const guarded = restoredFixture.command('payment.post', { documentId: sources.sale.id, cashAccountId: 'demo-bank', date: '2026-10-06', amount: '1', number: 'FLOW-NEW-GUARDED', expectedSnapshot: restoredReports[2].snapshotId });
  assert.equal(guarded.amount, '1.00'); assert.equal(restoredFixture.read('document', { id: sources.sale.id }).outstanding, '798.00'); assert.equal(restarted.verifyAll().ok, true);
  assert.equal(hash(await readFile(originalPath)), sourceHash, 'Restored commands never mutate the preserved operator source');
});

test('a valid-catalog invoice due-date taint is rejected on reports, verification, startup and recomputed-checksum restore without repairing its source', async t => {
  const owner = await owned(t), filename = path.join(owner.directory, 'due-tamper.sqlite'), service = owner.open(filename); service.seedDemo();
  const f = fixture(service), document = cashflowDocument(f, { number: 'FLOW-DUE-TAMPER', dueDate: '2026-10-03' });
  cashflowPayment(f, document, { amount: '400', number: 'FLOW-DUE-TAMPER-IN' }); assert.equal(service.verifyAll().ok, true); owner.close(service);
  const backup = backupCli(filename, path.join(owner.directory, 'taint-backup'));
  const taintedService = owner.open(backup.backupPath), db = taintedService.db;
  try {
    const guards = db.prepare("SELECT name,sql FROM sqlite_schema WHERE type='trigger' AND tbl_name='documents'").all();
    db.exec('BEGIN IMMEDIATE'); for (const guard of guards) db.exec(`DROP TRIGGER "${guard.name}"`);
    db.prepare('UPDATE documents SET due_date=? WHERE id=?').run('2026-10-10', document.id);
    for (const guard of guards) db.exec(guard.sql); db.exec('COMMIT');
    const actor = taintedService.getUser('admin-user');
    for (const [resource, params] of [['settlement-list', { asOf: '2026-10-03' }],
      ['cash-flow', { asOf: '2026-10-03', horizonEnd: '2026-10-31' }], ['settlement-preview', { documentId: document.id }]]) {
      assert.throws(() => taintedService.read(actor, COMPANY, resource, params), error => { assert.equal(error.code, 'INTEGRITY_FAILED'); assert.equal(error.status, 409); return true; });
    }
    assert.equal(taintedService.verifyAll().ok, false, 'Original due-date audit binding must fail despite unchanged invoice totals and canonical DDL');
  } finally { owner.close(taintedService); }
  const bytes = await readFile(backup.backupPath), taintedHash = hash(bytes), manifest = JSON.parse(await readFile(backup.manifestPath, 'utf8'));
  manifest.sha256 = taintedHash; await writeFile(backup.manifestPath, JSON.stringify(manifest));
  const target = path.join(owner.directory, 'rejected-restore.sqlite');
  assert.throws(() => restoreBackup({ backupPath: backup.backupPath, manifestPath: backup.manifestPath, targetPath: target }), /bütünlük|integrity|source|kaynak|SOURCE/i);
  const names = await readdir(owner.directory); assert.equal(names.some(name => name.startsWith('rejected-restore.sqlite')), false);
  assert.throws(() => owner.open(backup.backupPath), /integrity|source|kaynak|SOURCE|bütünlük/i);
  assert.equal(hash(await readFile(backup.backupPath)), taintedHash, 'Startup and restore reject before changing the malformed source');
});
