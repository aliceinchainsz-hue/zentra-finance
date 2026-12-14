import {mkdtemp} from './support/fixture-paths.mjs';
import {deferCleanup} from './support/test-cleanup.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync, writeFileSync, existsSync, readdirSync, statSync, rmSync} from 'node:fs';
import {spawnSync} from 'node:child_process';
import os from 'node:os';
import path from 'node:path';
import {FinanceService} from './support/fixture-service.mjs';
import {SCHEMA_VERSION} from '../src/core/schema.mjs';
import {createBackup, restoreBackup} from '../scripts/storage.mjs';
import {decryptBackup, ENCRYPTED_BACKUP_FORMAT} from '../scripts/backup-crypto.mjs';

const PASSWORD = 'sentetik-yedek-parolası-2026';
async function fixture(t) {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'finance-backup-enc-'));
  deferCleanup(t, () => rmSync(directory, {recursive: true, force: true}));
  const service = new FinanceService(path.join(directory, 'finance.sqlite')); service.seedDemo();
  return {directory, service};
}
const counts = s => ({journal: s._get('SELECT COUNT(*) AS c FROM journals').c, audit: s._get('SELECT COUNT(*) AS c FROM audit').c, products: s._get('SELECT COUNT(*) AS c FROM products').c});

test('opt-in encrypted backup: one sealed file, no plaintext, restores verified records; the password is not stored', async t => {
  const {directory, service} = await fixture(t);
  const before = counts(service);
  const backup = createBackup(service, {directory: path.join(directory, 'backups'), password: PASSWORD}); service.close();
  assert.equal(backup.encrypted.format, ENCRYPTED_BACKUP_FORMAT); assert.equal(backup.manifestPath, null); assert.match(backup.backupPath, /\.sqlite\.zfenc$/);
  assert.deepEqual(readdirSync(path.join(directory, 'backups')), [path.basename(backup.backupPath)]);
  if (process.platform !== 'win32') assert.equal(statSync(backup.backupPath).mode & 0o777, 0o600);
  const bytes = readFileSync(backup.backupPath);
  assert.equal(bytes.includes(Buffer.from('SQLite format 3')), false); assert.equal(bytes.includes(Buffer.from(PASSWORD)), false);
  assert.equal(JSON.stringify(backup).includes(PASSWORD), false);
  const target = path.join(directory, 'restored', 'finance.sqlite');
  const result = restoreBackup({backupPath: backup.backupPath, targetPath: target, password: PASSWORD});
  assert.equal(result.ok, true); assert.equal(result.encrypted, true); assert.equal(JSON.stringify(result).includes(PASSWORD), false);
  assert.deepEqual(readdirSync(path.dirname(target)), ['finance.sqlite']);
  const restored = new FinanceService(target); deferCleanup(t, () => restored.close());
  assert.deepEqual(counts(restored), before); assert.equal(restored.verifyAll().ok, true);
});

test('wrong or missing password is reported clearly and creates no target; weak password writes nothing', async t => {
  const {directory, service} = await fixture(t);
  assert.throws(() => createBackup(service, {directory: path.join(directory, 'weak'), password: 'short'}), e => e.code === 'BACKUP_PASSWORD_WEAK');
  assert.equal(existsSync(path.join(directory, 'weak')) && readdirSync(path.join(directory, 'weak')).length > 0, false);
  const backup = createBackup(service, {directory: path.join(directory, 'backups'), password: PASSWORD}); service.close();
  const target = path.join(directory, 'restored.sqlite');
  assert.throws(() => restoreBackup({backupPath: backup.backupPath, targetPath: target, password: PASSWORD + 'x'}), e => e.code === 'BACKUP_PASSWORD_INVALID' && /parolası yanlış/.test(e.message));
  assert.throws(() => restoreBackup({backupPath: backup.backupPath, targetPath: target}), e => e.code === 'BACKUP_PASSWORD_REQUIRED');
  assert.equal(existsSync(target), false); assert.deepEqual(readdirSync(directory).filter(n => n.startsWith('finance-decrypt-stage-')), []);
});

test('tampered ciphertext, header, tag or truncated file is rejected by the authentication tag', async t => {
  const {directory, service} = await fixture(t);
  const backup = createBackup(service, {directory: path.join(directory, 'backups'), password: PASSWORD}); service.close();
  const bytes = readFileSync(backup.backupPath), headerEnd = 12 + bytes.readUInt32BE(8);
  const variant = (name, mutate) => { const copy = Buffer.from(bytes); const out = mutate(copy) ?? copy; const file = path.join(directory, name + '.sqlite.zfenc'); writeFileSync(file, out); return file; };
  const cases = {
    body: variant('body', b => { b[headerEnd + 100] ^= 1; }),
    tag: variant('tag', b => { b[b.length - 1] ^= 1; }),
    header: variant('header', b => Buffer.from(b.toString('latin1').replace('"schemaVersion":' + SCHEMA_VERSION, '"schemaVersion":' + (SCHEMA_VERSION + 1)), 'latin1')),
  };
  for (const [name, file] of Object.entries(cases)) assert.throws(() => restoreBackup({backupPath: file, targetPath: path.join(directory, name + '.sqlite'), password: PASSWORD}), e => e.code === 'BACKUP_TAMPERED', name);
  assert.throws(() => decryptBackup(bytes.subarray(0, 40), PASSWORD), e => e.code === 'BACKUP_ENCRYPTED_INVALID');
  assert.throws(() => decryptBackup(Buffer.from('ZFBKENC1\0\0\0\x50' + '{}'.padEnd(80) + 'x'.repeat(20), 'latin1'), PASSWORD), e => e.code === 'BACKUP_ENCRYPTED_INVALID');
  for (const name of Object.keys(cases)) assert.equal(existsSync(path.join(directory, name + '.sqlite')), false);
});

test('default backups are unchanged: plain snapshot plus manifest, restorable without a password', async t => {
  const {directory, service} = await fixture(t);
  const backup = createBackup(service, {directory: path.join(directory, 'backups')}); service.close();
  assert.equal(backup.format, 'finance-workbench-backup-v1'); assert.equal(backup.encrypted, undefined); assert.ok(existsSync(backup.manifestPath));
  assert.equal(readFileSync(backup.backupPath).subarray(0, 15).toString(), 'SQLite format 3');
  assert.equal(restoreBackup({backupPath: backup.backupPath, manifestPath: backup.manifestPath, targetPath: path.join(directory, 'r.sqlite')}).ok, true);
});

test('CLI: npm run backup -- --password-stdin and restore with --password-stdin never print the password', async t => {
  const {directory, service} = await fixture(t); service.close();
  const run = (script, args, input) => spawnSync(process.execPath, [path.join(import.meta.dirname, '..', 'scripts', script), ...args], {input, encoding: 'utf8', env: {...process.env, FINANCE_DB: path.join(directory, 'finance.sqlite')}, timeout: 120000});
  const made = run('backup.mjs', ['--encrypt', '--password-stdin'], PASSWORD + '\n');
  assert.equal(made.status, 0, made.stderr); assert.equal((made.stdout + made.stderr).includes(PASSWORD), false);
  const file = JSON.parse(made.stdout).backupPath; assert.match(file, /\.zfenc$/);
  const wrong = run('restore.mjs', [file, path.join(directory, 'w.sqlite'), '--password-stdin'], 'yanlış-parola-123456\n');
  assert.equal(wrong.status, 1); assert.match(wrong.stderr, /parolası yanlış/); assert.equal(wrong.stderr.includes('yanlış-parola-123456'), false);
  const ok = run('restore.mjs', [file, path.join(directory, 'ok.sqlite'), '--password-stdin'], PASSWORD + '\n');
  assert.equal(ok.status, 0, ok.stderr); assert.equal(JSON.parse(ok.stdout).encrypted, true); assert.equal((ok.stdout + ok.stderr).includes(PASSWORD), false);
});
