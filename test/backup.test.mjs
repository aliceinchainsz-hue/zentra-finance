import {mkdtemp} from './support/fixture-paths.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import {rm, readFile, writeFile, copyFile, access} from 'node:fs/promises';
import {readFileSync} from 'node:fs';
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import os from 'node:os';
import path from 'node:path';
import { FinanceService } from './support/fixture-service.mjs';
import { SCHEMA_VERSION } from '../src/core/schema.mjs';
import { createBackup, restoreBackup } from '../scripts/storage.mjs';

const COMPANY = 'demo-company';
const PASSWORD = 'Demo-2026!';

async function fixture(t) {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'finance-backup-test-'));
  const services = [];
  const open = file => { const service = new FinanceService(file); services.push(service); return service; };
  const service = open(path.join(directory, 'source.sqlite'));
  service.seedDemo();
  t.after(async () => {
    for (const item of services) item.close();
    await rm(directory, { recursive: true, force: true });
  });
  const admin = service.authenticate('admin@demo.local', PASSWORD);
  const party = service.read(admin, COMPANY, 'parties').find(p => p.kind === 'customer');
  const bank = service.read(admin, COMPANY, 'cash-accounts').find(a => a.kind === 'bank');
  const document = service.command(admin, COMPANY, 'document.post', {
    kind: 'sale', number: 'BACKUP-SALE', partyId: party.id, date: '2026-10-03', dueDate: '2026-10-31',
    lines: [{ description: 'Synthetic backup acceptance', quantity: '1', unitPrice: '1000', taxRate: '20' }],
  }, 'backup-sale');
  service.command(admin, COMPANY, 'payment.post', {
    documentId: document.id, cashAccountId: bank.id, date: '2026-10-03', amount: '400', number: 'BACKUP-RECEIPT',
  }, 'backup-receipt');
  return { directory, service, admin, document, open };
}

async function assertMissing(file) {
  await assert.rejects(access(file), error => error.code === 'ENOENT');
}

function reportAmounts(overview) {
  return Object.fromEntries(['currency', 'ruleVersion', 'cashBalance', 'receivables', 'payables', 'netSales', 'expenses', 'trialBalanceDifference']
    .map(key => [key, overview[key]]));
}

test('snapshot and isolated restore reproduce records, exact balances, audit chain and all installation tenants', async t => {
  const f = await fixture(t);
  const backup = createBackup(f.service, { directory: path.join(f.directory, 'backups') });
  assert.equal(backup.format, 'finance-workbench-backup-v1');
  assert.equal(backup.scope, 'entire-local-installation');
  assert.equal(backup.schemaVersion, SCHEMA_VERSION);
  assert.match(backup.sha256, /^[a-f0-9]{64}$/);
  assert.equal(createHash('sha256').update(await readFile(backup.backupPath)).digest('hex'), backup.sha256);
  assert.equal(backup.integrity.ok, true);
  const targetPath = path.join(f.directory, 'restore', 'isolated.sqlite');
  const result = restoreBackup({ backupPath: backup.backupPath, manifestPath: backup.manifestPath, targetPath });
  assert.equal(result.ok, true);
  assert.equal(result.sourceId, backup.id);
  const restored = f.open(targetPath);
  const admin = restored.authenticate('admin@demo.local', PASSWORD);
  assert.deepEqual(reportAmounts(restored.read(admin, COMPANY, 'overview')), reportAmounts(f.service.read(f.admin, COMPANY, 'overview')));
  for (const resource of ['documents', 'payments', 'journals', 'audit', 'trial-balance']) {
    const source = f.service.read(f.admin, COMPANY, resource);
    const restoredValue = restored.read(admin, COMPANY, resource);
    if (resource === 'trial-balance') {
      assert.deepEqual(restoredValue.rows, source.rows);
      assert.equal(restoredValue.totalDebit, source.totalDebit);
      assert.equal(restoredValue.totalCredit, source.totalCredit);
    } else assert.deepEqual(restoredValue, source);
  }
  assert.equal(restored.verifyAll().ok, true);
  const outsider = restored.authenticate('outsider@demo.local', PASSWORD);
  assert.deepEqual(restored.companies(outsider).map(c => c.id), ['other-company']);
  assert.equal(restored.read(outsider, 'other-company', 'overview').cashBalance, '0.00');
  assert.equal(restored.db.prepare("SELECT COUNT(*) AS count FROM sqlite_master WHERE type='table' AND name IN ('session','sessions')").get().count, 0,
    'authentication sessions must not be persisted into the backup');
});

test('restore cannot overwrite an existing database or any operator-owned target file', async t => {
  const f = await fixture(t);
  const backup = createBackup(f.service, { directory: path.join(f.directory, 'backups') });
  const existing = path.join(f.directory, 'existing.sqlite');
  const sentinel = Buffer.from('Existing operator-owned content must survive');
  await writeFile(existing, sentinel);
  assert.throws(() => restoreBackup({ backupPath: backup.backupPath, manifestPath: backup.manifestPath, targetPath: existing }), /already|zaten|izole|exist/i);
  assert.deepEqual(await readFile(existing), sentinel);
  const originalAmounts = reportAmounts(f.service.read(f.admin, COMPANY, 'overview'));
  assert.throws(() => restoreBackup({ backupPath: backup.backupPath, manifestPath: backup.manifestPath,
    targetPath: path.join(f.directory, 'source.sqlite') }), /already|zaten|izole|exist/i);
  assert.deepEqual(reportAmounts(f.service.read(f.admin, COMPANY, 'overview')), originalAmounts);
});

test('corrupt snapshot bytes fail SHA256 validation before creating a restore target', async t => {
  const f = await fixture(t);
  const backup = createBackup(f.service, { directory: path.join(f.directory, 'backups') });
  const content = await readFile(backup.backupPath);
  content[content.length - 1] ^= 0xff;
  await writeFile(backup.backupPath, content);
  const targetPath = path.join(f.directory, 'corrupt-target.sqlite');
  assert.throws(() => restoreBackup({ backupPath: backup.backupPath, manifestPath: backup.manifestPath, targetPath }), /SHA256/i);
  await assertMissing(targetPath);
});

test('mismatched manifest filename and unsupported schema reject without creating a target', async t => {
  const f = await fixture(t);
  const backup = createBackup(f.service, { directory: path.join(f.directory, 'backups') });
  const manifest = JSON.parse(await readFile(backup.manifestPath, 'utf8'));
  const targetPath = path.join(f.directory, 'manifest-target.sqlite');
  for (const modified of [{ ...manifest, file: 'different.sqlite' }, { ...manifest, schemaVersion: 99 }]) {
    await writeFile(backup.manifestPath, JSON.stringify(modified));
    assert.throws(() => restoreBackup({ backupPath: backup.backupPath, manifestPath: backup.manifestPath, targetPath }), /manifest/i);
    await assertMissing(targetPath);
  }
});

test('recomputed file checksum does not conceal a damaged audit chain and failed restore cleans isolated artifacts', async t => {
  const f = await fixture(t);
  const backup = createBackup(f.service, { directory: path.join(f.directory, 'backups') });
  const tamperedPath = path.join(f.directory, 'tampered.sqlite');
  const manifestPath = tamperedPath + '.manifest.json';
  await copyFile(backup.backupPath, tamperedPath);
  const tampered = new DatabaseSync(tamperedPath);
  try {
    const auditGuard = tampered.prepare("SELECT sql FROM sqlite_schema WHERE type='trigger' AND name='audit_no_update'").get().sql;
    tampered.exec("PRAGMA journal_mode=DELETE; DROP TRIGGER audit_no_update; UPDATE audit SET payload='{}' WHERE id=(SELECT MAX(id) FROM audit);");
    tampered.exec(auditGuard);
  } finally { tampered.close(); }
  const manifest = JSON.parse(await readFile(backup.manifestPath, 'utf8'));
  manifest.file = path.basename(tamperedPath);
  manifest.sha256 = createHash('sha256').update(readFileSync(tamperedPath)).digest('hex');
  await writeFile(manifestPath, JSON.stringify(manifest));
  const targetPath = path.join(f.directory, 'audit-damaged-target.sqlite');
  assert.throws(() => restoreBackup({ backupPath: tamperedPath, manifestPath, targetPath }), /audit|b.t.nl.k|integrity/i);
  for (const candidate of [targetPath, targetPath + '-wal', targetPath + '-shm']) await assertMissing(candidate);
  assert.equal(f.service.verifyAll().ok, true, 'source installation stays intact');
});

test('forged supported-version manifests cannot cause empty or unversioned SQLite sources to be migrated during restore', async t => {
  const f = await fixture(t);
  const backup = createBackup(f.service, { directory: path.join(f.directory, 'backups') });
  const baseManifest = JSON.parse(await readFile(backup.manifestPath, 'utf8'));
  for (const kind of ['empty', 'unversioned']) {
    const sourcePath = path.join(f.directory, `${kind}.sqlite`);
    await writeFile(sourcePath, Buffer.alloc(0));
    if (kind === 'unversioned') {
      const source = new DatabaseSync(sourcePath);
      try { source.exec("CREATE TABLE operator_data(id INTEGER PRIMARY KEY, note TEXT); INSERT INTO operator_data(note) VALUES('Preserve this independent source');"); }
      finally { source.close(); }
    }
    const originalBytes = await readFile(sourcePath);
    const originalHash = createHash('sha256').update(originalBytes).digest('hex');
    const manifestPath = sourcePath + '.manifest.json';
    await writeFile(manifestPath, JSON.stringify({ ...baseManifest, file: path.basename(sourcePath), sha256: originalHash, schemaVersion: SCHEMA_VERSION }));
    const targetPath = path.join(f.directory, `${kind}-restore.sqlite`);
    assert.throws(() => restoreBackup({ backupPath: sourcePath, manifestPath, targetPath }), /schema|.ema|desteklenen|database/i);
    for (const candidate of [targetPath, targetPath + '-wal', targetPath + '-shm']) await assertMissing(candidate);
    assert.equal(createHash('sha256').update(await readFile(sourcePath)).digest('hex'), originalHash);
    assert.deepEqual(await readFile(sourcePath), originalBytes, 'restore must not migrate or rewrite an untrusted source');
  }
});

test('backup CLI rejects an unversioned FINANCE_DB without modifying or migrating the operator source', async t => {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'finance-cli-source-test-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const sourcePath = path.join(directory, 'operator.sqlite');
  const source = new DatabaseSync(sourcePath);
  try { source.exec("CREATE TABLE operator_data(note TEXT); INSERT INTO operator_data VALUES('Unrelated existing database');"); }
  finally { source.close(); }
  const originalBytes = await readFile(sourcePath);
  const originalHash = createHash('sha256').update(originalBytes).digest('hex');
  const result = spawnSync(process.execPath, [fileURLToPath(new URL('../scripts/backup.mjs', import.meta.url))], {
    cwd: directory, env: { ...process.env, FINANCE_DB: sourcePath }, encoding: 'utf8', timeout: 10000, maxBuffer: 1024 * 1024,
  });
  assert.equal(result.error, undefined);
  assert.notEqual(result.status, 0, 'CLI must refuse an unsupported existing source');
  assert.match(result.stderr, /schema|.ema|desteklenen|database/i);
  assert.equal(result.stdout.trim(), '', 'CLI must not print successful backup metadata');
  assert.deepEqual(await readFile(sourcePath), originalBytes);
  assert.equal(createHash('sha256').update(await readFile(sourcePath)).digest('hex'), originalHash);
  await assertMissing(path.join(directory, 'data', 'backups'));
  const unchanged = new DatabaseSync(sourcePath, { readOnly: true });
  try {
    assert.equal(unchanged.prepare('PRAGMA user_version').get().user_version, 0);
    assert.deepEqual(unchanged.prepare("SELECT name FROM sqlite_schema WHERE type='table'").all().map(row => row.name), ['operator_data']);
  } finally { unchanged.close(); }
});
