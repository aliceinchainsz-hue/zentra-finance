import {mkdtemp} from './support/fixture-paths.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import {readFile, writeFile} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { createHash } from 'node:crypto';
import { FinanceService } from './support/fixture-service.mjs';
import { createApp } from './support/fixture-server.mjs';
import { allTablesFingerprint } from '../scripts/scale-acceptance.mjs';

const COMPANY = 'demo-company', DATE = '2026-10-03';
const PAYMENT_DELTA = { payments: 1, journals: 1, journal_lines: 2, audit: 1, outbox: 1, idempotency: 1 };
const sha = bytes => createHash('sha256').update(bytes).digest('hex');
const sourceFiles = ['src/core/service.mjs', 'src/core/access.mjs', 'src/server.mjs'];

// These hooks are explicitly driver-level injected errors. They do not claim
// a native VFS failure, max_page_count FULL, power loss, or a process crash.
function driverFault(point) {
  return Object.assign(new Error(`Owned DRIVER-INJECTED IOERR at ${point}`), {
    code: 'ERR_SQLITE_ERROR', errcode: 778, errstr: 'disk I/O error', point, driverInjected: true,
  });
}

function interceptExec(service, hook) {
  const original = service.db.exec;
  service.db.exec = function (sql) {
    return hook(String(sql).trim().toUpperCase(), () => original.call(this, sql));
  };
  return { native: sql => original.call(service.db, sql), restore: () => { service.db.exec = original; } };
}

function captureError(fn) {
  let observed;
  try { fn(); } catch (error) { observed = error; }
  assert.ok(observed, 'The selected owned fault point must actually throw');
  return observed;
}

async function fileIdentity(path) {
  try { const bytes = await readFile(path); return { path, bytes: bytes.length, sha256: sha(bytes) }; }
  catch (error) { if (error.code === 'ENOENT') return { path, exists: false }; throw error; }
}

async function fixture(t, label, { http = false } = {}) {
  const prefix = 'zentra-transaction-recovery-', directory = await mkdtemp(join(tmpdir(), prefix));
  assert.equal(dirname(resolve(directory)), resolve(tmpdir()));
  assert.ok(basename(directory).startsWith(prefix));
  const dbPath = join(directory, 'synthetic.sqlite'), opened = new Set();
  const record = { label, startedAt: new Date().toISOString(), driverInjected: true,
    actualNativeIOERR: false, actualOSDiskFailure: false, actualProcessCrash: false,
    syntheticOnly: true, ownedTempDirectory: directory, manualRemovedFiles: 0, checks: [], completed: false };
  let app, origin, csrfToken, cookie;
  const f = { directory, dbPath, record, service: null, actor: null };

  // Keep each owned fixture and its final files for inspection. No rm, cleanup
  // of old artifacts, customer data, or personal application operation is used.
  t.after(async () => {
    const closeFailures = [];
    if (app) {
      try { app.server.closeAllConnections(); await app.close(); assert.equal(app.service.db.isOpen, false); opened.delete(app.service); }
      catch (error) { closeFailures.push({ code: error.code, message: error.message }); }
    }
    for (const service of opened) {
      try { service.close(); assert.equal(service.db.isOpen, false); } catch (error) { closeFailures.push({ code: error.code, message: error.message }); }
    }
    record.finishedAt = new Date().toISOString();
    record.closeFailures = closeFailures;
    record.databaseFilesAfterClose = await Promise.all([dbPath, dbPath + '-wal', dbPath + '-shm'].map(fileIdentity));
    record.sourceFiles = await Promise.all(sourceFiles.map(async path => ({ ...(await fileIdentity(new URL('../' + path, import.meta.url))), path })));
    record.testFile = await fileIdentity(new URL(import.meta.url));
    await writeFile(join(directory, 'transaction-recovery-record.json'), JSON.stringify(record, null, 2) + '\n', { flag: 'wx' });
    t.diagnostic(`Owned synthetic fixture retained: ${directory}`);
    assert.deepEqual(closeFailures, [], 'Every owned connection and server must close');
  });

  f.open = () => { const service = new FinanceService(dbPath); opened.add(service); return service; };
  f.close = service => { service.close(); opened.delete(service); };
  f.stopHTTP = async () => {
    if (!app) return;
    app.server.closeAllConnections(); await app.close(); opened.delete(app.service); app = null;
  };
  f.startHTTP = async ({ seed = true } = {}) => {
    app = createApp({ dbPath, seed, logPath: join(directory, 'requests.log') }); opened.add(app.service);
    await new Promise((done, reject) => {
      const failed = error => reject(error); app.server.once('error', failed);
      app.server.listen(0, '127.0.0.1', () => { app.server.off('error', failed); done(); });
    });
    origin = 'http://127.0.0.1:' + app.server.address().port;
    const login = await fetch(origin + '/api/login', { method: 'POST', headers: { Origin: origin, 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: 'admin@demo.local', password: 'Demo-2026!' }), signal: AbortSignal.timeout(20_000) });
    assert.equal(login.status, 200); csrfToken = (await login.json()).csrfToken; cookie = login.headers.get('set-cookie').split(';')[0];
    f.service = app.service; f.actor = f.service.getUser('admin-user'); return app;
  };
  f.request = async (path, { body, key } = {}) => {
    const response = await fetch(origin + path, { method: body === undefined ? 'GET' : 'POST',
      headers: { Cookie: cookie, ...(body === undefined ? {} : { Origin: origin, 'Content-Type': 'application/json',
        'X-CSRF-Token': csrfToken, 'Idempotency-Key': key }) },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }), signal: AbortSignal.timeout(20_000) });
    const text = await response.text(); return { status: response.status, text, body: JSON.parse(text), headers: response.headers };
  };
  if (http) await f.startHTTP();
  else { f.service = f.open(); f.service.seedDemo(); f.actor = f.service.getUser('admin-user'); }
  f.sale = f.service.command(f.actor, COMPANY, 'document.post', {
    kind: 'sale', number: 'TX-RECOVERY-' + label, partyId: 'demo-customer', date: DATE, dueDate: '2026-10-31',
    lines: [{ description: 'Owned synthetic transaction recovery', quantity: '1', unitPrice: '100.00', taxRate: '20' }],
  }, 'sale-' + label);
  assert.equal(f.sale.total, '120.00');
  f.payment = { documentId: f.sale.id, cashAccountId: 'demo-bank', date: DATE, amount: '30.00', number: 'PAY-' + label };
  f.pay = (key, service = f.service) => service.command(service.getUser('admin-user'), COMPANY, 'payment.post', f.payment, key);
  f.check = (id, evidence = {}) => record.checks.push({ id, ok: true, ...evidence });
  f.complete = () => { record.completed = true; };
  return f;
}

function assertDelta(before, after, expected) {
  assert.deepEqual(Object.keys(after.counts), Object.keys(before.counts));
  for (const name of Object.keys(before.counts)) assert.equal(after.counts[name] - before.counts[name], expected[name] ?? 0,
    `Unexpected row delta in ${name}`);
}

function assertOnePayment(service, result, key) {
  const receipt = service.db.prepare("SELECT response FROM idempotency WHERE company_id=? AND action='payment.post' AND key=?").all(COMPANY, key);
  assert.equal(receipt.length, 1); assert.equal(receipt[0].response, JSON.stringify(result));
  const payment = service.db.prepare('SELECT * FROM payments WHERE id=? AND company_id=?').get(result.id, COMPANY);
  assert.equal(payment.journal_id, result.journalId); assert.equal(payment.created_by, 'admin-user');
  const journal = service.db.prepare('SELECT * FROM journals WHERE id=?').get(result.journalId);
  assert.equal(journal.source_type, 'payment'); assert.equal(journal.source_id, result.id); assert.equal(journal.status, 'posted');
  const lines = service.db.prepare('SELECT debit,credit FROM journal_lines WHERE journal_id=? ORDER BY line_no'); lines.setReadBigInts(true);
  const rows = lines.all(result.journalId); assert.equal(rows.length, 2);
  assert.equal(rows.reduce((sum, row) => sum + row.debit, 0n), 3000n);
  assert.equal(rows.reduce((sum, row) => sum + row.credit, 0n), 3000n);
  const audit = service.db.prepare("SELECT * FROM audit WHERE action='payment.post' AND entity_id=?").all(result.id);
  const outbox = service.db.prepare("SELECT * FROM outbox WHERE event_type='payment.posted' AND entity_id=?").all(result.id);
  assert.equal(audit.length, 1); assert.equal(outbox.length, 1);
  assert.equal(JSON.parse(audit[0].payload).journalId, result.journalId); assert.equal(JSON.parse(outbox[0].payload).journalId, result.journalId);
  const user = service.getUser('admin-user'), overview = service.read(user, COMPANY, 'overview');
  assert.equal(overview.cashBalance, '20030.00'); assert.equal(overview.receivables, '90.00');
  assert.equal(overview.netSales, '100.00'); assert.equal(overview.trialBalanceDifference, '0.00');
  const trial = service.read(user, COMPANY, 'trial-balance'); assert.equal(trial.totalDebit, trial.totalCredit); assert.equal(trial.difference, '0.00');
  assert.equal(service.verifyAll().ok, true);
  return receipt[0].response;
}

function assertReadyAfterFailure(service, before) {
  assert.equal(service.db.isTransaction, false); assert.equal(service.db.isOpen, true);
  assert.equal(service._storageFault, undefined); assert.equal(service._sourceReadPass ?? null, null);
  assert.deepEqual(allTablesFingerprint(service), before);
}

function assertSafe503(response) {
  assert.equal(response.status, 503); assert.equal(response.body.error.code, 'STORAGE_UNAVAILABLE');
  assert.match(response.body.error.message, /aynı işlem anahtarıyla/u);
  assert.doesNotMatch(response.text, /DRIVER-INJECTED|IOERR|ERR_SQLITE_ERROR|ROLLBACK|journal_lines|\.sqlite|stack|C:\\/iu);
  assert.equal(typeof response.body.error.requestId, 'string');
  assert.equal(response.headers.get('x-content-type-options'), 'nosniff');
  assert.equal(response.headers.get('x-frame-options'), 'DENY'); assert.equal(response.headers.get('cache-control'), 'no-store');
}

const readers = [
  ['financial-read', (service, actor) => service.read(actor, COMPANY, 'overview')],
  ['companies-read', (service, actor) => service.companies(actor)],
  ['access-read', (service, actor) => service.accessRead(actor)],
  ['account-read', (service, actor) => service.accountRead(actor)],
  ['source-pass', service => service.verifyAll()],
];

for (const [label, read] of readers) test(`driver-injected ${label} COMMIT failure rolls back and permits one subsequent financial write`, async t => {
  const f = await fixture(t, label), service = f.service, before = allTablesFingerprint(service), primary = driverFault(label + '-before-commit');
  let commitFaults = 0, rollbacks = 0;
  const interception = interceptExec(service, (sql, native) => {
    if (sql === 'COMMIT' && commitFaults++ === 0) throw primary;
    if (sql === 'ROLLBACK') rollbacks++;
    return native();
  });
  try { assert.equal(captureError(() => read(service, f.actor)), primary); }
  finally { interception.restore(); }
  assert.equal(commitFaults, 1); assert.equal(rollbacks, 1); assertReadyAfterFailure(service, before);
  f.check('commit-fault-observed-and-owned-transaction-released', { before, commitFaults, rollbacks });
  const key = 'retry-' + label, accepted = f.pay(key), committed = allTablesFingerprint(service);
  assertDelta(before, committed, PAYMENT_DELTA); assertOnePayment(service, accepted, key);
  assert.deepEqual(f.pay(key), accepted); assert.deepEqual(allTablesFingerprint(service), committed);
  f.check('subsequent-write-and-identical-replay-have-one-financial-effect', { committed }); f.complete();
});

test('driver-injected ledger and rollback faults quarantine HTTP reads writes and health; reopen restores all fields and one exact retry', async t => {
  const f = await fixture(t, 'write-quarantine', { http: true }), service = f.service, before = allTablesFingerprint(service);
  const primary = driverFault('after-first-real-ledger-line'), secondary = driverFault('before-real-rollback');
  const originalRun = service._run; let partial, ledgerFaults = 0, rollbackFaults = 0;
  service._run = function (sql, ...args) {
    const result = originalRun.call(this, sql, ...args);
    if (sql.startsWith('INSERT INTO journal_lines(') && ledgerFaults++ === 0) { partial = allTablesFingerprint(this); throw primary; }
    return result;
  };
  const interception = interceptExec(service, (sql, native) => { if (sql === 'ROLLBACK') { rollbackFaults++; throw secondary; } return native(); });
  const key = 'quarantined-payment-original-key';
  try { assertSafe503(await f.request('/api/companies/' + COMPANY + '/payments', { body: f.payment, key })); }
  finally { service._run = originalRun; interception.restore(); }
  assert.equal(ledgerFaults, 1); assert.equal(rollbackFaults, 1);
  assert.equal(partial.counts.journals, before.counts.journals + 1); assert.equal(partial.counts.journal_lines, before.counts.journal_lines + 1);
  assert.equal(service._storageFault.originalError, primary); assert.equal(service._storageFault.cleanupError, secondary);
  assert.equal(service.db.isOpen, false); assert.equal(service._proofStorageWritten, false);
  assert.equal(service._sourceContractWritten, false); assert.equal(service._sourceProofTemplates, null);
  service.close(); service.close();
  for (const path of ['/health', '/api/companies', '/api/access', '/api/account', '/api/companies/' + COMPANY + '/overview']) assertSafe503(await f.request(path));
  assertSafe503(await f.request('/api/companies/' + COMPANY + '/payments', { body: f.payment, key }));
  assert.equal(service._storageFault.originalError, primary); assert.equal(service._storageFault.cleanupError, secondary);
  f.check('actual-partial-ledger-insert-followed-by-sticky-safe-quarantine', { before, partial, ledgerFaults, rollbackFaults });
  await f.stopHTTP(); await f.startHTTP({ seed: false }); assert.deepEqual(allTablesFingerprint(f.service), before);
  assert.equal(f.service.verifyAll().ok, true);
  const accepted = await f.request('/api/companies/' + COMPANY + '/payments', { body: f.payment, key }); assert.equal(accepted.status, 201);
  const committed = allTablesFingerprint(f.service); assertDelta(before, committed, PAYMENT_DELTA);
  assert.equal(assertOnePayment(f.service, accepted.body, key), accepted.text);
  const replay = await f.request('/api/companies/' + COMPANY + '/payments', { body: f.payment, key });
  assert.equal(replay.status, 201); assert.equal(replay.text, accepted.text); assert.deepEqual(allTablesFingerprint(f.service), committed);
  f.check('fresh-connection-restores-every-field-and-returns-one-exact-receipt', { committed, receiptSha256: sha(accepted.text) }); f.complete();
});

test('source-pass COMMIT plus rollback faults preserve both causes and reject every service entry until a fresh reopen', async t => {
  const f = await fixture(t, 'source-quarantine'), service = f.service, before = allTablesFingerprint(service);
  const primary = driverFault('source-pass-before-commit'), secondary = driverFault('source-pass-before-rollback');
  let commits = 0, rollbacks = 0;
  const interception = interceptExec(service, (sql, native) => {
    if (sql === 'COMMIT') { commits++; throw primary; }
    if (sql === 'ROLLBACK') { rollbacks++; throw secondary; }
    return native();
  });
  try { const error = captureError(() => service.verifyAll()); assert.equal(error.code, 'STORAGE_UNAVAILABLE'); assert.equal(error.status, 503); }
  finally { interception.restore(); }
  assert.equal(commits, 1); assert.equal(rollbacks, 1); assert.equal(service._sourceReadPass, null);
  assert.equal(service.db.isOpen, false); assert.equal(service._storageFault.originalError, primary); assert.equal(service._storageFault.cleanupError, secondary);
  const entries = [() => service.read(f.actor, COMPANY, 'overview'), () => service.companies(f.actor),
    () => service.accessRead(f.actor), () => service.accountRead(f.actor), () => service.verifyAll(),
    () => service.getUser('admin-user'), () => service._statement('SELECT 1'),
    () => service.command(f.actor, COMPANY, 'payment.post', f.payment, 'source-quarantine-key')];
  for (const entry of entries) { const error = captureError(entry); assert.equal(error.code, 'STORAGE_UNAVAILABLE'); assert.equal(error.status, 503); }
  assert.equal(service._storageFault.originalError, primary); assert.equal(service._storageFault.cleanupError, secondary);
  f.close(service); const reopened = f.open(); assert.deepEqual(allTablesFingerprint(reopened), before);
  const accepted = f.pay('source-quarantine-key', reopened), committed = allTablesFingerprint(reopened);
  assertDelta(before, committed, PAYMENT_DELTA); assertOnePayment(reopened, accepted, 'source-quarantine-key');
  assert.deepEqual(f.pay('source-quarantine-key', reopened), accepted); assert.deepEqual(allTablesFingerprint(reopened), committed);
  f.check('source-pass-cleanup-quarantines-with-original-causes-and-fresh-retry', { before, committed, commits, rollbacks, refusedEntries: entries.length }); f.complete();
});

test('failed nested read and writer BEGIN preserve caller transaction and proof state; shared source pass does not commit it', async t => {
  const f = await fixture(t, 'caller-owned'), service = f.service, before = allTablesFingerprint(service);
  const prior = { proof: service._proofStorageWritten, source: service._sourceContractWritten, templates: service._sourceProofTemplates };
  const callerTemplates = new WeakMap(); service.db.exec('BEGIN IMMEDIATE');
  service._proofStorageWritten = true; service._sourceContractWritten = true; service._sourceProofTemplates = callerTemplates;
  try {
    const entries = [() => service.command(f.actor, COMPANY, 'payment.post', f.payment, 'caller-owned-key'),
      () => service.read(f.actor, COMPANY, 'overview'), () => service.companies(f.actor),
      () => service.accessRead(f.actor), () => service.accountRead(f.actor)];
    for (const entry of entries) {
      const error = captureError(entry); assert.equal(error.code, 'ERR_SQLITE_ERROR'); assert.equal(error.errcode, 1);
      assert.equal(service.db.isTransaction, true); assert.equal(service._storageFault, undefined);
      assert.equal(service._proofStorageWritten, true); assert.equal(service._sourceContractWritten, true); assert.equal(service._sourceProofTemplates, callerTemplates);
      assert.deepEqual(allTablesFingerprint(service), before);
    }
    assert.equal(service._withSourceReadPass(() => service._get('SELECT COUNT(*) AS n FROM companies').n), 3n);
    assert.equal(service.db.isTransaction, true); assert.equal(service._sourceReadPass, null);
    assert.equal(service._proofStorageWritten, true); assert.equal(service._sourceContractWritten, true); assert.equal(service._sourceProofTemplates, callerTemplates);
  } finally {
    if (service.db.isTransaction) service.db.exec('ROLLBACK');
    service._proofStorageWritten = prior.proof; service._sourceContractWritten = prior.source; service._sourceProofTemplates = prior.templates;
  }
  assertReadyAfterFailure(service, before);
  const accepted = f.pay('caller-owned-key'); assertDelta(before, allTablesFingerprint(service), PAYMENT_DELTA); assertOnePayment(service, accepted, 'caller-owned-key');
  f.check('caller-owned-lock-and-proof-state-remain-owned-by-caller', { before, rejectedBegins: 5 }); f.complete();
});

test('an error injected AFTER genuine COMMIT loses the HTTP acknowledgement but reopens with one byte-exact original receipt', async t => {
  const f = await fixture(t, 'commit-lost-ack', { http: true }), service = f.service, before = allTablesFingerprint(service);
  const primary = driverFault('after-real-commit-before-http-reply'), key = 'committed-lost-ack-key';
  let committed, originalReceipt, commitFaults = 0, rollbacks = 0, writerDepth = 0, targetedWriterDepth, readCommitsPassed = 0;
  const originalTransaction = service._transaction;
  // Authorization can own a separate read transaction before the writer begins.
  // Leave its COMMIT intact: this case specifically loses a committed write ACK.
  service._transaction = function (fn) {
    writerDepth++;
    try { return originalTransaction.call(this, fn); } finally { writerDepth--; }
  };
  const interception = interceptExec(service, (sql, native) => {
    if (sql === 'ROLLBACK') rollbacks++;
    if (sql === 'COMMIT' && writerDepth === 0) readCommitsPassed++;
    if (sql === 'COMMIT' && writerDepth > 0 && commitFaults++ === 0) {
      targetedWriterDepth = writerDepth;
      native(); assert.equal(service.db.isTransaction, false); committed = allTablesFingerprint(service);
      originalReceipt = service.db.prepare("SELECT response FROM idempotency WHERE action='payment.post' AND key=?").get(key).response;
      throw primary;
    }
    return native();
  });
  try {
    const lost = await f.request('/api/companies/' + COMPANY + '/payments', { body: f.payment, key });
    assert.equal(lost.status, 500); assert.equal(lost.body.error.code, 'INTERNAL_ERROR');
    assert.doesNotMatch(lost.text, /DRIVER-INJECTED|IOERR|ERR_SQLITE_ERROR|\.sqlite|stack/iu);
  } finally { interception.restore(); service._transaction = originalTransaction; }
  assert.equal(writerDepth, 0); assert.ok(targetedWriterDepth > 0); assert.ok(readCommitsPassed > 0);
  assert.equal(commitFaults, 1); assert.equal(rollbacks, 0); assert.equal(service._storageFault, undefined);
  assert.equal(service.db.isTransaction, false); assertDelta(before, committed, PAYMENT_DELTA);
  assert.equal(service._proofStorageWritten, false); assert.equal(service._sourceContractWritten, false); assert.equal(service._sourceProofTemplates, null);
  await f.stopHTTP(); await f.startHTTP({ seed: false }); assert.deepEqual(allTablesFingerprint(f.service), committed);
  for (let i = 0; i < 2; i++) {
    const replay = await f.request('/api/companies/' + COMPANY + '/payments', { body: f.payment, key });
    assert.equal(replay.status, 201); assert.equal(replay.text, originalReceipt); assert.deepEqual(allTablesFingerprint(f.service), committed);
    assertOnePayment(f.service, replay.body, key);
  }
  const conflict = await f.request('/api/companies/' + COMPANY + '/payments', { body: { ...f.payment, amount: '31.00' }, key });
  assert.equal(conflict.status, 409); assert.equal(conflict.body.error.code, 'IDEMPOTENCY_CONFLICT'); assert.deepEqual(allTablesFingerprint(f.service), committed);
  f.check('commit-returned-before-fault-and-reopen-replays-original-with-zero-additional-effects', {
    before, committed, commitFaults, rollbacks, targetedWriterDepth, readCommitsPassed,
    originalReceiptSha256: sha(originalReceipt), exactReplays: 2 }); f.complete();
});

for (const mode of ['writer', 'public-read', 'source-pass']) test(`driver-simulated automatic rollback state in ${mode} preserves the first IOERR without another ROLLBACK`, async t => {
  const f = await fixture(t, 'auto-' + mode), service = f.service, before = allTablesFingerprint(service), primary = driverFault(mode + '-after-real-rollback');
  let cleanupRollbacks = 0, nativeRollbacks = 0, partial;
  const interception = interceptExec(service, (sql, native) => { if (sql === 'ROLLBACK') cleanupRollbacks++; return native(); });
  const originalRun = service._run, originalAuthorize = service._authorize;
  // A real rollback establishes the engine's inactive-TX state, then the driver
  // hook throws. This is a simulated auto-rollback branch, not an engine IOERR.
  const rollbackThenFail = () => { interception.native('ROLLBACK'); nativeRollbacks++; assert.equal(service.db.isTransaction, false); throw primary; };
  try {
    if (mode === 'writer') {
      service._run = function (sql, ...args) {
        const result = originalRun.call(this, sql, ...args);
        if (sql.startsWith('INSERT INTO journal_lines(')) { partial = allTablesFingerprint(this); rollbackThenFail(); }
        return result;
      };
      assert.equal(captureError(() => f.pay('auto-' + mode + '-key')), primary);
    } else if (mode === 'public-read') {
      service._authorize = function (...args) { const actor = originalAuthorize.apply(this, args);
        if (this.db.isTransaction) rollbackThenFail(); return actor; };
      assert.equal(captureError(() => service.read(f.actor, COMPANY, 'overview')), primary);
    } else {
      assert.equal(captureError(() => service._withSourceReadPass(() => { service._get('SELECT COUNT(*) AS n FROM journals'); rollbackThenFail(); })), primary);
    }
  } finally { service._run = originalRun; service._authorize = originalAuthorize; interception.restore(); }
  assert.equal(nativeRollbacks, 1); assert.equal(cleanupRollbacks, 0); assertReadyAfterFailure(service, before);
  if (mode === 'writer') { assert.equal(partial.counts.journals, before.counts.journals + 1); assert.equal(partial.counts.journal_lines, before.counts.journal_lines + 1); }
  const accepted = f.pay('auto-' + mode + '-key'), committed = allTablesFingerprint(service);
  assertDelta(before, committed, PAYMENT_DELTA); assertOnePayment(service, accepted, 'auto-' + mode + '-key');
  assert.deepEqual(f.pay('auto-' + mode + '-key'), accepted); assert.deepEqual(allTablesFingerprint(service), committed);
  f.check('driver-simulated-auto-rollback-does-not-mask-cause-or-add-cleanup-rollback', { before, committed,
    simulatedEngineAutoRollback: true, nativeRollbacks, cleanupRollbacks, ...(partial ? { partial } : {}) }); f.complete();
});
