import {mkdtemp} from './support/fixture-paths.mjs';
import {MIGRATION_PAIRS} from './support/schema-version.mjs';
import assert from 'node:assert/strict';
import test from 'node:test';
import { createHash, randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import {copyFileSync, existsSync, readFileSync} from 'node:fs';
import {readdir, rm} from 'node:fs/promises';
import { basename, dirname, join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { FinanceService as VersionFiveService } from './artifacts/reconciliation-baseline-v061-20261003/src/core/service.mjs';
import { schemaDefinition as versionFiveDefinition } from './artifacts/reconciliation-baseline-v061-20261003/src/core/schema.mjs';
import { FinanceService } from './support/fixture-service.mjs';
import { migrate, schemaDefinition, verifySchema, SCHEMA_VERSION } from '../src/core/schema.mjs';
import { expectDomain, independentLedgerBalance } from './reconciliation-helpers.mjs';

const COMPANY = 'demo-company';
const YEAR = new Date().getUTCFullYear();
const AS_OF = `${YEAR}-10-03`;
const PERIOD = `${COMPANY}-${YEAR}`;
const ARCHIVE = fileURLToPath(new URL('./artifacts/reconciliation-baseline-v061-20261003/', import.meta.url));
const hash = bytes => createHash('sha256').update(bytes).digest('hex');
const fileHash = path => hash(readFileSync(path));
const stringify = value => JSON.stringify(value, (_key, item) => typeof item === 'bigint' ? { integer: item.toString() } : item);
const canonical = value => value === null || typeof value !== 'object' ? JSON.stringify(value)
  : Array.isArray(value) ? `[${value.map(canonical).join(',')}]`
    : `{${Object.keys(value).sort().map(key => `${JSON.stringify(key)}:${canonical(value[key])}`).join(',')}}`;
const quoted = value => `"${value.replaceAll('"', '""')}"`;

async function owned(t) {
  const directory = await mkdtemp(join(tmpdir(), 'finance-reconciliation-migration-'));
  t.after(async () => {
    const target = resolve(directory);
    assert.equal(dirname(target), resolve(tmpdir()));
    assert.ok(basename(target).startsWith('finance-reconciliation-migration-'));
    await rm(target, { recursive: true, force: true });
  });
  return directory;
}

function statement(db, sql) {
  const result = db.prepare(sql);
  result.setReadBigInts(true);
  return result;
}
function catalog(db) { return db.prepare('SELECT type,name,tbl_name,sql FROM sqlite_schema ORDER BY type,name').all(); }
function stateFor(db, columns, { sourceVersion = null } = {}) {
  return Object.fromEntries([...columns].map(([table, names]) => {
    const filter = table === 'schema_migrations' && sourceVersion !== null ? ` WHERE version<=${sourceVersion}` : '';
    return [table, statement(db, `SELECT ${names.map(quoted).join(',')} FROM ${quoted(table)}${filter}`).all().map(stringify).sort()];
  }));
}
function originalState(db) {
  const columns = new Map(db.prepare("SELECT name FROM sqlite_schema WHERE type='table' ORDER BY name").all()
    .map(row => [row.name, db.prepare(`PRAGMA table_info(${quoted(row.name)})`).all().map(column => column.name)]));
  return { columns, rows: stateFor(db, columns) };
}
function mutate(path, fn) {
  const db = new DatabaseSync(path);
  try { fn(db); } finally { db.close(); }
}
function deleteMode(path) { mutate(path, db => db.exec('PRAGMA journal_mode=DELETE;')); }
function guardedMutation(db, trigger, fn) {
  const row = db.prepare("SELECT sql FROM sqlite_schema WHERE type='trigger' AND name=?").get(trigger);
  assert.ok(row?.sql, `Fixture trigger must exist: ${trigger}`);
  db.exec(`DROP TRIGGER ${quoted(trigger)};`);
  try { fn(); } finally { db.exec(row.sql + ';'); }
}

function archivedFixture(path, { closed = false, journalMode = 'DELETE' } = {}) {
  // This archived implementation actually installs registered v5 and produces
  // old sources/receipts. No current file is relabelled via user_version.
  const old = new VersionFiveService(path);
  let result;
  try {
    old.seedDemo();
    const admin = old.getUser('admin-user');
    const command = (action, input, key = randomUUID()) => old.command(admin, COMPANY, action, input, key);
    const document = (kind, number, unitPrice) => command('document.post', {
      kind, number, partyId: kind === 'sale' ? 'demo-customer' : 'demo-supplier',
      date: `${YEAR}-10-01`, dueDate: `${YEAR}-10-31`,
      lines: [{ description: 'Synthetic preserved service', quantity: '1', unitPrice, taxRate: '20' }],
    });
    const sale = document('sale', 'RECON-V5-SALE', '1000.00');
    const purchase = document('purchase', 'RECON-V5-PURCHASE', '500.00');
    command('payment.post', { documentId: sale.id, cashAccountId: 'demo-bank', date: `${YEAR}-10-02`, amount: '400.00', number: 'RECON-V5-RECEIPT' });
    command('payment.post', { documentId: purchase.id, cashAccountId: 'demo-bank', date: `${YEAR}-10-02`, amount: '250.00', number: 'RECON-V5-PAYMENT' });
    command('transfer.post', { fromCashAccountId: 'demo-bank', toCashAccountId: 'demo-cash', date: AS_OF, amount: '0.01', reference: 'Synthetic preserved cent transfer' });
    const viewer = old.getUser('viewer-user');
    old.accessCommand(admin, 'user.update', { id: viewer.id, name: 'Synthetic preserved viewer', role: 'viewer', active: true,
      expectedRevision: viewer.revision, reason: 'Synthetic pre-migration identity change' }, randomUUID());
    const closeInput = { id: PERIOD }, closeKey = 'reconciliation-v5-genuine-close';
    const closeReceipt = closed ? command('period.close', closeInput, closeKey) : null;
    assert.equal(versionFiveDefinition().version, 5);
    assert.equal(verifySchema(old.db, { version: 5 }).ok, true);
    assert.equal(old.verifyAll().ok, true);
    const companies = old._all('SELECT id FROM companies ORDER BY id').map(company => company.id);
    const foundations = Object.fromEntries(companies.map(companyId => [companyId, {
      companyId,
      journalIds: old._all('SELECT id FROM journals WHERE company_id=? ORDER BY id', companyId).map(row => row.id),
      partyIds: old._all('SELECT id FROM parties WHERE company_id=? ORDER BY id', companyId).map(row => row.id),
      cashAccountIds: old._all('SELECT id FROM cash_accounts WHERE company_id=? ORDER BY id', companyId).map(row => row.id),
      closedPeriods: old._all("SELECT * FROM periods WHERE company_id=? AND status='closed' ORDER BY id", companyId)
        .map(row => ({ id: row.id, start: row.start_date, end: row.end_date, closedAt: row.closed_at, closedBy: row.closed_by })),
    }]));
    result = { oldState: originalState(old.db), oldCatalog: catalog(old.db), companies, foundations,
      auditAnchor: old._get('SELECT COALESCE(MAX(id),0) AS id FROM audit').id,
      sale, purchase, closeInput, closeKey, closeReceipt };
  } finally { old.close(); }
  if (journalMode === 'DELETE') deleteMode(path);
  else assert.equal(journalMode, 'WAL');
  assert.equal(existsSync(path + '-wal'), false);
  assert.equal(existsSync(path + '-shm'), false);
  return result;
}

async function prewriteRejected(path, directory, code) {
  const before = fileHash(path), entries = (await readdir(directory)).sort();
  const readOnly = new DatabaseSync(path, { readOnly: true });
  let beforeCatalog, beforeState;
  try {
    assert.equal(verifySchema(readOnly, { version: 5 }).ok, true);
    assert.equal(readOnly.prepare('PRAGMA user_version').get().user_version, 5);
    assert.equal(readOnly.prepare('PRAGMA journal_mode').get().journal_mode, 'delete');
    assert.deepEqual(readOnly.prepare('PRAGMA foreign_key_check').all(), []);
    beforeCatalog = catalog(readOnly); beforeState = originalState(readOnly);
  } finally { readOnly.close(); }
  assert.equal(fileHash(path), before);
  assert.throws(() => new FinanceService(path), error => error.code === code);
  assert.equal(fileHash(path), before, 'Rejected source bytes must remain unchanged');
  assert.deepEqual((await readdir(directory)).sort(), entries, 'Preflight may not leave WAL, SHM, journals or new files');
  assert.equal(existsSync(path + '-wal'), false); assert.equal(existsSync(path + '-shm'), false);
  const after = new DatabaseSync(path, { readOnly: true });
  try {
    assert.equal(after.prepare('PRAGMA user_version').get().user_version, 5);
    assert.equal(after.prepare('PRAGMA journal_mode').get().journal_mode, 'delete');
    assert.deepEqual(catalog(after), beforeCatalog);
    assert.deepEqual(stateFor(after, beforeState.columns), beforeState.rows);
  } finally { after.close(); }
  assert.equal(fileHash(path), before);
}

test('real archived v5 migrates to v6 preserving every original row, sequence and registered definition while adding exact per-company foundations', async t => {
  const manifest = JSON.parse(readFileSync(join(ARCHIVE, 'manifest.json'), 'utf8'));
  assert.equal(manifest.schemaVersion, 5); assert.equal(manifest.version, '0.6.1');
  assert.equal(manifest.provenanceSHA256, '8b13ed680645706ac3e575b0f2548ae4bae8540233b5788147a65e9af8ad78ce');
  assert.equal(manifest.files.length, 7);
  for (const entry of manifest.files) {
    const bytes = readFileSync(join(ARCHIVE, entry.path));
    assert.equal(bytes.length, entry.bytes); assert.equal(hash(bytes), entry.sha256);
  }
  const directory = await owned(t), path = join(directory, 'genuine-v5.sqlite'), old = archivedFixture(path);
  const began = new Date().toISOString(), current = new FinanceService(path), finished = new Date().toISOString();
  try {
    assert.equal(verifySchema(current.db, { version: SCHEMA_VERSION }).ok, true);
    assert.equal(current.db.prepare('PRAGMA user_version').get().user_version, SCHEMA_VERSION);
    for (let version = 1; version <= 5; version++) assert.equal(schemaDefinition(version).sha256, versionFiveDefinition(version).sha256);
    assert.ok(old.oldState.columns.has('sqlite_sequence'));
    assert.deepEqual(stateFor(current.db, old.oldState.columns, { sourceVersion: 5 }), old.oldState.rows);
    assert.deepEqual(current._all('SELECT version,from_version FROM schema_migrations ORDER BY version').map(row => [row.version, row.from_version]),
      MIGRATION_PAIRS);
    assert.deepEqual(current.db.prepare('PRAGMA foreign_key_check').all(), []);
    assert.deepEqual(current.db.prepare('SELECT * FROM sqlite_temp_schema').all(), []);
    const baselines = current._all('SELECT * FROM reconciliation_baselines ORDER BY company_id');
    assert.deepEqual(baselines.map(row => row.company_id), old.companies);
    for (const baseline of baselines) {
      assert.equal(baseline.audit_anchor_id, old.auditAnchor);
      assert.equal(baseline.snapshot, canonical(old.foundations[baseline.company_id]));
      assert.match(baseline.created_at, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/u);
      assert.ok(baseline.created_at >= began && baseline.created_at <= finished);
    }
    for (const table of ['reconciliations', 'reconciliation_events', 'period_close_reviews']) {
      assert.equal(current._get(`SELECT COUNT(*) AS n FROM ${quoted(table)}`).n, 0n);
    }
    const admin = current.getUser('admin-user');
    const literalBalances = [['party','demo-customer','800.00',80000n], ['party','demo-supplier','-350.00',-35000n],
      ['cash','demo-bank','20149.99',2014999n], ['cash','demo-cash','0.01',1n]];
    for (const [kind, targetId, balance, cents] of literalBalances) {
      const preview = current.read(admin, COMPANY, 'reconciliation-preview', { kind, targetId, asOf: AS_OF });
      assert.equal(preview.balance, balance); assert.equal(independentLedgerBalance(preview.rows), cents);
      assert.equal(preview.sourceDigest, hash(canonical(preview.sourceSnapshot)));
      assert.ok(preview.rows.every(row => row.sourceAuditId === null));
      assert.deepEqual([...new Set(preview.rows.map(row => row.journalId))].sort(),
        [...new Set(current._all(`SELECT j.id FROM journals j JOIN journal_lines l ON l.journal_id=j.id WHERE j.company_id=? AND j.date<=? AND l.${kind === 'party' ? 'party_id' : 'cash_account_id'}=?`, COMPANY, AS_OF, targetId).map(row => row.id))].sort());
    }
    assert.throws(() => current.db.exec("UPDATE reconciliation_baselines SET snapshot='{}' WHERE company_id='demo-company'"), /RECONCILIATION_SOURCE_IMMUTABLE/u);
    assert.throws(() => current.db.exec("DELETE FROM reconciliation_baselines WHERE company_id='demo-company'"), /RECONCILIATION_SOURCE_IMMUTABLE/u);
    assert.throws(() => current.db.prepare('UPDATE journal_lines SET debit=debit+1 WHERE journal_id=? AND line_no=1').run(old.sale.journalId), /POSTED_JOURNAL_IMMUTABLE/u);
    assert.deepEqual(stateFor(current.db, old.oldState.columns, { sourceVersion: 5 }), old.oldState.rows);
    assert.equal(current.verifyAll().ok, true);
  } finally { current.close(); }
});

test('a genuinely v5-closed period retains its historical cached receipt across v6 and restart while fresh legacy closes and unauthorized replay are refused', async t => {
  const directory = await owned(t), path = join(directory, 'closed-v5.sqlite'), old = archivedFixture(path, { closed: true });
  const current = new FinanceService(path);
  try {
    assert.deepEqual(JSON.parse(current._get('SELECT snapshot FROM reconciliation_baselines WHERE company_id=?', COMPANY).snapshot), old.foundations[COMPANY]);
    assert.equal(current._get('SELECT COUNT(*) AS n FROM period_close_reviews').n, 0n);
    const admin = current.getUser('admin-user'), before = stateFor(current.db, old.oldState.columns);
    assert.deepEqual(current.command(admin, COMPANY, 'period.close', old.closeInput, old.closeKey), old.closeReceipt);
    assert.throws(() => current.command(admin, COMPANY, 'period.close', old.closeInput, 'new-key-cannot-reclose'), expectDomain('REVIEW_REQUIRED'));
    assert.throws(() => current.command(admin, 'demo-company-2', 'period.close', { id: `demo-company-2-${YEAR}` }, 'new-key-cannot-bypass-review'), expectDomain('REVIEW_REQUIRED'));
    assert.throws(() => current.command(admin, COMPANY, 'period.close', { id: `demo-company-2-${YEAR}` }, old.closeKey), expectDomain('IDEMPOTENCY_CONFLICT'));
    for (const actor of ['viewer-user', 'accountant-user', 'outsider-user']) {
      assert.throws(() => current.command(current.getUser(actor), COMPANY, 'period.close', old.closeInput, old.closeKey), expectDomain('FORBIDDEN', 403));
    }
    assert.deepEqual(stateFor(current.db, old.oldState.columns), before);
    assert.equal(current.verifyAll().ok, true);
  } finally { current.close(); }
  const restarted = new FinanceService(path);
  try {
    const admin = restarted.getUser('admin-user');
    assert.deepEqual(restarted.command(admin, COMPANY, 'period.close', old.closeInput, old.closeKey), old.closeReceipt);
    // Make the original closer a current viewer using genuine access events.
    // Historical closure integrity must survive; today's replay authority must not.
    const accountant = restarted.getUser('accountant-user');
    restarted.accessCommand(admin, 'user.update', { id: accountant.id, name: accountant.name, role: 'admin', active: true,
      expectedRevision: accountant.revision, reason: 'Synthetic second administrator' }, randomUUID());
    restarted.accessCommand(admin, 'user.update', { id: admin.id, name: admin.name, role: 'viewer', active: true,
      expectedRevision: admin.revision, reason: 'Synthetic historical closer role change' }, randomUUID());
    const before = originalState(restarted.db);
    assert.throws(() => restarted.command(admin, COMPANY, 'period.close', old.closeInput, old.closeKey), expectDomain('UNAUTHENTICATED', 401));
    assert.throws(() => restarted.command(restarted.getUser(admin.id), COMPANY, 'period.close', old.closeInput, old.closeKey), expectDomain('FORBIDDEN', 403));
    assert.deepEqual(stateFor(restarted.db, before.columns), before.rows);
    assert.equal(restarted._get("SELECT COUNT(*) AS n FROM idempotency WHERE company_id=? AND action='period.close'", COMPANY).n, 1n);
    assert.equal(restarted._get('SELECT COUNT(*) AS n FROM period_close_reviews').n, 0n);
    assert.equal(restarted.verifyAll().ok, true);
  } finally { restarted.close(); }
});

test('actual v5 to current7 post-upgrade callback rejection rolls back DDL, foundations, manifest and user_version with exact old data, catalog and main-file bytes', async t => {
  const directory = await owned(t), path = join(directory, 'atomic-v5.sqlite');
  // Baseline WAL mode is intentional: a successful journal-mode PRAGMA is
  // outside the migration transaction and must not be confused with DDL rollback.
  const old = archivedFixture(path, { closed: true, journalMode: 'WAL' }), before = fileHash(path), calls = [];
  const db = new DatabaseSync(path), rejection = new Error('Synthetic current-source validation rejection');
  try {
    assert.equal(db.prepare('PRAGMA journal_mode').get().journal_mode, 'wal');
    assert.throws(() => migrate(db, { validateLegacy: version => {
      calls.push(version);
      if (version !== SCHEMA_VERSION) return;
      assert.equal(db.prepare('PRAGMA user_version').get().user_version, SCHEMA_VERSION);
      assert.equal(verifySchema(db, { version: SCHEMA_VERSION }).ok, true);
      assert.equal(db.prepare('SELECT COUNT(*) AS n FROM reconciliation_baselines').get().n, old.companies.length);
      assert.deepEqual(stateFor(db, old.oldState.columns, { sourceVersion: 5 }), old.oldState.rows);
      throw rejection;
    } }), error => error === rejection);
    assert.deepEqual(calls, [5, 5, SCHEMA_VERSION]);
    assert.equal(db.prepare('PRAGMA user_version').get().user_version, 5);
    assert.equal(verifySchema(db, { version: 5 }).ok, true);
    assert.deepEqual(catalog(db), old.oldCatalog);
    assert.deepEqual(stateFor(db, old.oldState.columns), old.oldState.rows);
    assert.deepEqual(db.prepare('SELECT * FROM sqlite_temp_schema').all(), []);
    assert.equal(db.prepare("SELECT COUNT(*) AS n FROM sqlite_schema WHERE name IN ('reconciliation_baselines','reconciliations','reconciliation_events','period_close_reviews')").get().n, 0);
  } finally { db.close(); }
  assert.equal(fileHash(path), before);
  assert.equal(existsSync(path + '-wal'), false); assert.equal(existsSync(path + '-shm'), false);
});

test('a structurally valid and balanced v5 file with a corrupted source calculation is refused before migration, writing PRAGMAs or sidecars', async t => {
  const directory = await owned(t), path = join(directory, 'bad-source-v5.sqlite'), old = archivedFixture(path);
  mutate(path, db => {
    guardedMutation(db, 'document_line_no_update', () => db.prepare('UPDATE document_lines SET unit_price=? WHERE document_id=?').run('1000.01', old.sale.id));
    assert.equal(verifySchema(db, { version: 5 }).ok, true);
    assert.deepEqual(db.prepare('PRAGMA integrity_check').all().map(row => row.integrity_check), ['ok']);
    assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(), []);
    for (const row of statement(db, 'SELECT journal_id,SUM(debit) AS debit,SUM(credit) AS credit FROM journal_lines GROUP BY journal_id').all()) assert.equal(row.debit, row.credit);
  });
  await prewriteRejected(path, directory, 'INTEGRITY_FAILED');
});

test('a canonical v5 catalog with an unbalanced posted journal is refused before any v6 baseline or source-byte change', async t => {
  const directory = await owned(t), path = join(directory, 'bad-ledger-v5.sqlite'), old = archivedFixture(path);
  mutate(path, db => guardedMutation(db, 'posted_line_no_update', () => db.prepare('UPDATE journal_lines SET debit=debit+1 WHERE journal_id=? AND line_no=1').run(old.sale.journalId)));
  await prewriteRejected(path, directory, 'MIGRATION_DATA_INVALID');
});

test('v5 preflight rejects fake closure metadata and severed genuine close evidence without blessing it into a reconciliation foundation', async t => {
  const directory = await owned(t), openPath = join(directory, 'genuine-open.sqlite'), closedPath = join(directory, 'genuine-closed.sqlite');
  archivedFixture(openPath); const old = archivedFixture(closedPath, { closed: true });
  const variants = [
    ['invented-closed-period', openPath, db => db.prepare("UPDATE periods SET status='closed',closed_at=?,closed_by='admin-user' WHERE id=?").run(`${YEAR}-10-03T12:00:00.000Z`, PERIOD)],
    ['open-with-close-metadata', openPath, db => db.prepare('UPDATE periods SET closed_at=?,closed_by=? WHERE id=?').run(`${YEAR}-10-03T12:00:00.000Z`, 'admin-user', PERIOD)],
    ['genuine-close-wrong-actor', closedPath, db => guardedMutation(db, 'period_closed_immutable', () => db.prepare('UPDATE periods SET closed_by=? WHERE id=?').run('accountant-user', PERIOD))],
    ['genuine-close-invalid-time', closedPath, db => guardedMutation(db, 'period_closed_immutable', () => db.prepare('UPDATE periods SET closed_at=? WHERE id=?').run('not-an-iso-instant', PERIOD))],
    ['genuine-close-missing-outbox', closedPath, db => guardedMutation(db, 'outbox_no_delete', () => db.prepare("DELETE FROM outbox WHERE company_id=? AND event_type='period.closed' AND entity_id=?").run(COMPANY, PERIOD))],
    ['genuine-close-tainted-receipt', closedPath, db => guardedMutation(db, 'idempotency_no_update', () => db.prepare("UPDATE idempotency SET response=? WHERE company_id=? AND action='period.close' AND key=?")
      .run(JSON.stringify({ ...old.closeReceipt, end: `${YEAR}-12-30` }), COMPANY, old.closeKey))],
  ];
  for (const [name, source, corrupt] of variants) {
    const path = join(directory, name + '.sqlite'); copyFileSync(source, path);
    // Raw SQL is limited to intentional corruption. Every legitimate closed
    // source above came from the archived v5 period.close command and receipt.
    mutate(path, db => { corrupt(db); assert.equal(verifySchema(db, { version: 5 }).ok, true); });
    await prewriteRejected(path, directory, 'INTEGRITY_FAILED');
  }
});
