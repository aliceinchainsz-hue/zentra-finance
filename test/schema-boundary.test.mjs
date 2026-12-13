import {mkdtemp} from './support/fixture-paths.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import {readFile, writeFile, copyFile, readdir, rm} from 'node:fs/promises';
import {existsSync} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve, dirname, basename } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { DatabaseSync } from 'node:sqlite';
import { FinanceService, DomainError } from './support/fixture-service.mjs';
import { verifySchema, assertSchema, SCHEMA_VERSION } from '../src/core/schema.mjs';
import { createBackup, restoreBackup } from '../scripts/storage.mjs';

const COMPANY = 'demo-company';
const GUARD = 'journal_post_valid';
const IMMUTABLE_GUARD = 'posted_journal_immutable';
const NOOP_GUARD = `CREATE TRIGGER journal_post_valid BEFORE UPDATE OF status ON journals
  WHEN NEW.status='posted' BEGIN SELECT 1; END`;
const NOOP_IMMUTABLE_GUARD = `CREATE TRIGGER posted_journal_immutable BEFORE UPDATE ON journals
  WHEN OLD.status='posted' BEGIN SELECT 1; END`;
const hash = bytes => createHash('sha256').update(bytes).digest('hex');

async function temporaryDirectory(t) {
  const directory = await mkdtemp(join(tmpdir(), 'finance-schema-boundary-'));
  t.after(async () => {
    assert.equal(dirname(resolve(directory)), resolve(tmpdir()));
    assert.ok(basename(directory).startsWith('finance-schema-boundary-'));
    await rm(directory, { recursive: true, force: true });
  });
  return directory;
}

function schemaError(error) {
  assert.ok(error instanceof Error);
  assert.equal(error.code, 'SCHEMA_INVALID');
  assert.equal(error.status, 409);
  return true;
}

function replaceTrigger(db, name, sql) {
  // Identifiers and SQL are fixed test fixtures, never caller input.
  assert.ok(/^[a-z_]+$/.test(name));
  db.exec(`DROP TRIGGER ${name}`);
  if (sql) db.exec(sql);
}

function removeGuard(db, kind, guard = GUARD) {
  const noop = guard === GUARD ? NOOP_GUARD : NOOP_IMMUTABLE_GUARD;
  replaceTrigger(db, guard, kind === 'noop' ? noop : null);
}

async function assertNoTarget(path) {
  for (const candidate of [path, path + '-wal', path + '-shm']) {
    assert.equal(existsSync(candidate), false, `Unexpected rejected-target artifact: ${candidate}`);
  }
}

test('canonical schema inspection rejects missing or ineffective safeguards and semantic catalog changes', () => {
  const scenarios = [
    ['missing balancing trigger', GUARD, db => removeGuard(db, 'missing')],
    ['same-name no-op balancing trigger', GUARD, db => removeGuard(db, 'noop')],
    ['missing original posted-journal immutability trigger', IMMUTABLE_GUARD, db => removeGuard(db, 'missing', IMMUTABLE_GUARD)],
    ['same-name no-op posted-journal immutability trigger', IMMUTABLE_GUARD, db => removeGuard(db, 'noop', IMMUTABLE_GUARD)],
    ['weakened company currency constraint', 'companies', db => {
      const sql = db.prepare("SELECT sql FROM sqlite_schema WHERE type='table' AND name='companies'").get().sql;
      assert.ok(sql.includes("CHECK(currency='TRY')"));
      db.exec('DROP TABLE companies');
      db.exec(sql.replace("CHECK(currency='TRY')", "CHECK(currency IN ('TRY','USD'))"));
    }],
    ['unexpected persisted view', 'unapproved_companies', db => db.exec('CREATE VIEW unapproved_companies AS SELECT id,currency FROM companies')],
    ['changed SQL literal case disables posted-state comparison', 'posted_journal_immutable', db => {
      const sql = db.prepare("SELECT sql FROM sqlite_schema WHERE type='trigger' AND name='posted_journal_immutable'").get().sql;
      assert.ok(sql.includes("OLD.status='posted'"));
      replaceTrigger(db, 'posted_journal_immutable', sql.replace("OLD.status='posted'", "OLD.status='POSTED'"));
    }],
    ['unexpected temporary view', 'unapproved_temp', db => db.exec('CREATE TEMP VIEW unapproved_temp AS SELECT id FROM companies')],
  ];
  for (const [label, objectName, tamper] of scenarios) {
    const service = new FinanceService(':memory:');
    try {
      assert.equal(verifySchema(service.db).ok, true, label);
      tamper(service.db);
      assert.equal(service.db.prepare('PRAGMA user_version').get().user_version, SCHEMA_VERSION, 'Claimed version remains valid');
      const catalogBefore = service.db.prepare('SELECT type,name,tbl_name,sql FROM sqlite_schema ORDER BY type,name').all();
      const result = verifySchema(service.db);
      assert.equal(result.ok, false, label);
      assert.equal(result.schemaVersion, SCHEMA_VERSION);
      assert.ok(result.errors.some(error => error.includes(objectName)), `${label}: ${JSON.stringify(result.errors)}`);
      assert.throws(() => assertSchema(service.db), schemaError);
      const integrity = service.verifyAll();
      assert.equal(integrity.ok, false, label);
      assert.equal(integrity.schema.ok, false, label);
      assert.deepEqual(service.db.prepare('SELECT type,name,tbl_name,sql FROM sqlite_schema ORDER BY type,name').all(), catalogBefore,
        'Verification must not repair or rewrite an untrusted schema');
    } finally { service.close(); }
  }
});

test('whitespace-equivalent SQL passes canonical verification through a read-only connection without rewriting bytes', async t => {
  const directory = await temporaryDirectory(t);
  const path = join(directory, 'whitespace.sqlite');
  const installed = new FinanceService(path);
  installed.close();
  const editor = new DatabaseSync(path);
  try {
    editor.exec('PRAGMA journal_mode=DELETE');
    const sql = editor.prepare("SELECT sql FROM sqlite_schema WHERE type='trigger' AND name='posted_journal_immutable'").get().sql;
    replaceTrigger(editor, 'posted_journal_immutable', sql.replace('BEFORE UPDATE ON', 'BEFORE\n\tUPDATE   ON').replace(' BEGIN ', '\nBEGIN\n'));
  } finally { editor.close(); }
  const originalBytes = await readFile(path);
  const filesBefore = (await readdir(directory)).sort();
  const probe = new DatabaseSync(path, { readOnly: true });
  try {
    const result = verifySchema(probe);
    assert.equal(result.ok, true, JSON.stringify(result.errors));
    assert.equal(result.schemaVersion, SCHEMA_VERSION);
    assert.deepEqual(result.errors, []);
    assert.equal(assertSchema(probe).ok, true);
    assert.doesNotThrow(() => JSON.stringify(result));
  } finally { probe.close(); }
  assert.deepEqual(await readFile(path), originalBytes);
  assert.deepEqual((await readdir(directory)).sort(), filesBefore);
});

test('a recomputed backup checksum cannot conceal a missing or same-name no-op safeguard during restore', async t => {
  const directory = await temporaryDirectory(t);
  const service = new FinanceService(join(directory, 'canonical.sqlite'));
  try {
    service.seedDemo();
    const admin = service.getUser('admin-user');
    service.command(admin, COMPANY, 'document.post', {
      kind: 'sale', number: 'SCHEMA-SYNTHETIC-001', partyId: 'demo-customer',
      date: '2026-10-03', dueDate: '2026-10-31',
      lines: [{ description: 'Synthetic schema regression', quantity: '1', unitPrice: '1000', taxRate: '20' }],
    }, 'schema-synthetic-document');
    const backup = createBackup(service, { directory: join(directory, 'backups') });
    const baseManifest = JSON.parse(await readFile(backup.manifestPath, 'utf8'));
    for (const guard of [GUARD, IMMUTABLE_GUARD]) for (const kind of ['missing', 'noop']) {
      const sourcePath = join(directory, `${guard}-${kind}-guard.sqlite`);
      const manifestPath = sourcePath + '.manifest.json';
      const targetPath = join(directory, `${guard}-${kind}-restore.sqlite`);
      await copyFile(backup.backupPath, sourcePath);
      const editor = new DatabaseSync(sourcePath);
      try {
        editor.exec('PRAGMA journal_mode=DELETE');
        removeGuard(editor, kind, guard);
      } finally { editor.close(); }
      const originalBytes = await readFile(sourcePath);
      await writeFile(manifestPath, JSON.stringify({ ...baseManifest,
        file: basename(sourcePath), sha256: hash(originalBytes) }));
      assert.throws(() => restoreBackup({ backupPath: sourcePath, manifestPath, targetPath }), schemaError);
      await assertNoTarget(targetPath);
      assert.deepEqual(await readFile(sourcePath), originalBytes, 'Restore must preserve the rejected source bytes');
      assert.equal(existsSync(sourcePath + '-wal'), false);
      assert.equal(existsSync(sourcePath + '-shm'), false);
    }
    assert.equal(service.verifyAll().ok, true, 'Canonical installation remains intact');
    assert.equal(service.read(admin, COMPANY, 'overview').receivables, '1200.00');
  } finally { service.close(); }
});

test('startup CLI rejects a malformed supported schema before enabling WAL or changing the existing file', async t => {
  const directory = await temporaryDirectory(t);
  const entrypoint = fileURLToPath(new URL('../src/server.mjs', import.meta.url));
  for (const kind of ['missing', 'noop']) {
    const sourcePath = join(directory, `${kind}-startup.sqlite`);
    const installed = new FinanceService(sourcePath);
    installed.close();
    const editor = new DatabaseSync(sourcePath);
    try {
      editor.exec('PRAGMA journal_mode=DELETE');
      removeGuard(editor, kind);
    } finally { editor.close(); }
    const originalBytes = await readFile(sourcePath);
    const filesBefore = (await readdir(directory, { recursive: true })).sort();
    const result = spawnSync(process.execPath, [entrypoint], {
      cwd: directory, env: { ...process.env, FINANCE_DB: sourcePath, FINANCE_PORT: '57329' },
      encoding: 'utf8', timeout: 10000, maxBuffer: 1024 * 1024, windowsHide: true,
    });
    assert.equal(result.error, undefined, 'Startup should reject immediately rather than time out');
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /SCHEMA_INVALID/);
    assert.equal(result.stdout.trim(), '', 'Startup must not announce a running server');
    assert.deepEqual(await readFile(sourcePath), originalBytes);
    assert.deepEqual((await readdir(directory, { recursive: true })).sort(), filesBefore,
      'Rejected startup must not create WAL, SHM, logs or another installation');
  }
});

test('read authorization shares the transaction snapshot and sees a revocation committed just before BEGIN', async t => {
  const directory = await temporaryDirectory(t);
  const path = join(directory, 'read-boundary.sqlite');
  const service = new FinanceService(path);
  let writer;
  const originalExec = service.db.exec.bind(service.db);
  const originalAuthorize = service._authorize.bind(service);
  try {
    service.seedDemo();
    const staleAdmin = service.getUser('admin-user');
    writer = new DatabaseSync(path);
    writer.exec('PRAGMA foreign_keys=ON; PRAGMA busy_timeout=1000');
    const cases = [
      ['membership withdrawal', 403, () => writer.prepare('DELETE FROM memberships WHERE user_id=? AND company_id=?').run(staleAdmin.id, COMPANY),
        () => writer.prepare('INSERT INTO memberships(user_id,company_id) VALUES(?,?)').run(staleAdmin.id, COMPANY)],
      ['account deactivation', 401, () => writer.prepare('UPDATE users SET active=0 WHERE id=?').run(staleAdmin.id),
        () => writer.prepare('UPDATE users SET active=1 WHERE id=?').run(staleAdmin.id)],
    ];
    for (const [label, status, revoke, restore] of cases) {
      let armed = true;
      let committed = false;
      let transactionStarted = false;
      const authorizations = [];
      // Controlled boundary instrumentation: this is a second owned connection,
      // not a claim of an unmodified remote administration race reproduction.
      service.db.exec = sql => {
        if (armed && sql.trim() === 'BEGIN') {
          armed = false;
          writer.exec('BEGIN IMMEDIATE');
          try { revoke(); writer.exec('COMMIT'); committed = true; }
          catch (error) { writer.exec('ROLLBACK'); throw error; }
          const result = originalExec(sql);
          transactionStarted = true;
          return result;
        }
        return originalExec(sql);
      };
      service._authorize = (...args) => {
        authorizations.push(transactionStarted);
        return originalAuthorize(...args);
      };
      assert.throws(() => service.read(staleAdmin, COMPANY, 'overview'), error => {
        assert.ok(error instanceof DomainError, label);
        assert.equal(error.status, status, label);
        return true;
      });
      assert.equal(committed, true, `${label}: second connection must really commit`);
      assert.deepEqual(authorizations, [true], `${label}: authorize after BEGIN`);
      service.db.exec = originalExec;
      service._authorize = originalAuthorize;
      // The rejected read must release its transaction so subsequent work works.
      originalExec('BEGIN'); originalExec('ROLLBACK');
      restore();
      assert.equal(service.read(staleAdmin, COMPANY, 'overview').cashBalance, '20000.00');
    }
    assert.equal(service.verifyAll().ok, true);
  } finally {
    service.db.exec = originalExec;
    service._authorize = originalAuthorize;
    writer?.close();
    service.close();
  }
});
