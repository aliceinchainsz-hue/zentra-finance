import {mkdtemp} from './support/fixture-paths.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import {rm} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve, dirname, basename } from 'node:path';
import { createHash } from 'node:crypto';
import { Worker } from 'node:worker_threads';
import { FinanceService, fixtureRootProof } from './support/fixture-service.mjs';
import { SCHEMA_VERSION } from '../src/core/schema.mjs';

// The fingerprint distinguishes INTEGER, TEXT, BLOB and NULL values, retains
// every original column and duplicate row, and includes sqlite_sequence.
function allTypedTables(db) {
  const tables = db.prepare("SELECT name FROM sqlite_schema WHERE type='table' ORDER BY name").all();
  const content = tables.map(({ name }) => {
    const quote = identifier => '"' + identifier.replaceAll('"', '""') + '"';
    const statement = db.prepare(`SELECT * FROM ${quote(name)}`); statement.setReadBigInts(true);
    const columns = statement.columns().map(column => column.name);
    const cell = value => value === null ? ['null'] : typeof value === 'bigint' ? ['integer', value.toString()]
      : value instanceof Uint8Array ? ['blob', Buffer.from(value).toString('hex')] : [typeof value, value];
    const rows = statement.all().map(row => JSON.stringify(columns.map(column => cell(row[column])))).sort();
    return { name, columns, rows };
  });
  return { schemaVersion: Number(db.prepare('PRAGMA user_version').get().user_version),
    sha256: createHash('sha256').update(JSON.stringify(content)).digest('hex'),
    counts: Object.fromEntries(content.map(table => [table.name, table.rows.length])), content };
}

async function twoActualFirstSeeds(dbPath) {
  const signal = new SharedArrayBuffer(8), gate = new Int32Array(signal);
  const workers = [], ready = [], outcomes = [], exits = [], exited = new Set();
  const source = `const { parentPort, workerData } = require('node:worker_threads');
    const { createHash } = require('node:crypto');
    const allTypedTables = ${allTypedTables.toString()};
    (async () => { let service, output; try {
      const { FinanceService, adoptFixtureRootProof } = await import(workerData.serviceURL);
      adoptFixtureRootProof(workerData.fixtureRoot);
      // This test exercises two real fixture seeds, not concurrent migration.
      // Open the two connections serially; both seed prechecks and transactions
      // still race below, with no SQL or seed result replaced.
      const construction = new Int32Array(workerData.signal);
      while (Atomics.compareExchange(construction, 1, 0, 1) !== 0) {
        if (Atomics.wait(construction, 1, 1, 10000) === 'timed-out') throw new Error('Owned fixture connection setup timed out');
      }
      try { service = new FinanceService(workerData.dbPath); }
      finally { Atomics.store(construction, 1, 0); Atomics.notify(construction, 1, 1); }
      const get = service._get, transaction = service._transaction;
      let observedEmptyPrecheck = false, intercepted = false;
      service._get = function (sql, ...args) {
        const result = get.call(this, sql, ...args);
        if (!intercepted && sql === 'SELECT id FROM tenants LIMIT 1' && !result) observedEmptyPrecheck = true;
        return result;
      };
      service._transaction = function (fn) {
        if (intercepted) throw new Error('Only one owned seed transaction may be scheduled');
        intercepted = true;
        if (!observedEmptyPrecheck) throw new Error('Actual outer seed precheck did not observe the empty database');
        parentPort.postMessage({ phase: 'empty-precheck-passed', observedEmptyPrecheck });
        if (Atomics.wait(new Int32Array(workerData.signal), 0, 0, 10000) === 'timed-out') throw new Error('Owned seed barrier timed out');
        return transaction.call(this, fn);
      };
      try { service.seedDemo(); output = { ok: true }; }
      catch (error) { output = { ok: false, error: { code: error.code, status: error.status, message: error.message } }; }
      output.observedEmptyPrecheck = observedEmptyPrecheck;
      output.snapshot = allTypedTables(service.db);
      output.transactionOpen = service.db.isTransaction;
      output.integrityOK = service.verifyAll().ok;
    } catch (error) { output = { fatal: error.stack }; }
    finally { try { service?.close(); } catch (error) { output = { fatal: error.stack }; } }
    parentPort.postMessage(output); parentPort.close(); })();`;
  let timer;
  try {
    for (let index = 0; index < 2; index++) {
      const worker = new Worker(source, { eval: true, workerData: { dbPath, signal, fixtureRoot: fixtureRootProof(dbPath),
        serviceURL: new URL('./support/fixture-service.mjs', import.meta.url).href } }); workers.push(worker);
      let acceptReady, rejectReady, acceptOutcome, rejectOutcome, acceptExit, rejectExit;
      ready.push(new Promise((yes, no) => { acceptReady = yes; rejectReady = no; }));
      outcomes.push(new Promise((yes, no) => { acceptOutcome = yes; rejectOutcome = no; }));
      exits.push(new Promise((yes, no) => { acceptExit = yes; rejectExit = no; }));
      const failed = error => { rejectReady(error); rejectOutcome(error); rejectExit(error); };
      worker.on('message', message => {
        if (message.phase === 'empty-precheck-passed') {
          if (message.observedEmptyPrecheck !== true) failed(new Error('Worker did not pass the actual empty precheck'));
          else acceptReady();
        } else if (message.fatal) failed(new Error(message.fatal));
        else acceptOutcome(message);
      });
      worker.once('error', failed);
      worker.once('exit', code => {
        exited.add(worker);
        if (code === 0) acceptExit(); else failed(new Error(`Owned seed Worker exited ${code}`));
      });
    }
    const allReady = Promise.all(ready), allOutcomes = Promise.all(outcomes), allExits = Promise.all(exits);
    allReady.catch(() => {}); allOutcomes.catch(() => {}); allExits.catch(() => {});
    const timeout = new Promise((_, no) => { timer = setTimeout(() => no(new Error('Two owned seed Workers timed out')), 20000); });
    await Promise.race([allReady, timeout]);
    // Both actual outer queries have returned empty before either original
    // BEGIN IMMEDIATE is allowed to run. No SQL/seed result is mocked.
    Atomics.store(gate, 0, 1); Atomics.notify(gate, 0, 2);
    const result = await Promise.race([allOutcomes, timeout]);
    await Promise.race([allExits, timeout]);
    return result;
  } finally {
    clearTimeout(timer); Atomics.store(gate, 0, 1); Atomics.notify(gate, 0, 2);
    await Promise.allSettled(workers.filter(worker => !exited.has(worker)).map(worker => worker.terminate()));
  }
}

test('two test-only fixture seed calls that both observed an empty database commit one original balanced installation', async t => {
  const prefix = 'zentra-seed-race-', directory = await mkdtemp(join(tmpdir(), prefix)), dbPath = join(directory, 'owned-empty.sqlite');
  let opened;
  t.after(async () => {
    try { opened?.close(); } finally {
      assert.equal(dirname(resolve(directory)), resolve(tmpdir())); assert.ok(basename(directory).startsWith(prefix));
      await rm(directory, { recursive: true, force: true });
    }
  });
  opened = new FinanceService(dbPath);
  const empty = allTypedTables(opened.db);
  assert.equal(empty.schemaVersion, SCHEMA_VERSION);
  assert.equal(empty.counts.tenants, 0); assert.equal(empty.counts.journals, 0);
  opened.close(); opened = null;

  const results = await twoActualFirstSeeds(dbPath);
  assert.deepEqual(results.map(result => result.observedEmptyPrecheck), [true, true]);
  assert.deepEqual(results.map(result => result.ok), [true, true],
    `Both actual first-start seed calls must succeed: ${JSON.stringify(results.map(({ ok, error }) => ({ ok, error })))}`);
  assert.deepEqual(results.map(result => result.transactionOpen), [false, false]);
  assert.deepEqual(results.map(result => result.integrityOK), [true, true]);
  assert.deepEqual(results[0].snapshot, results[1].snapshot, 'The second serialized seed must preserve every committed SQL field and sequence');

  opened = new FinanceService(dbPath);
  const persisted = allTypedTables(opened.db);
  assert.deepEqual(persisted, results[0].snapshot, 'Ordinary reopen must preserve both Workers\' exact final installation');
  const nonempty = { tenants: 2, users: 4, companies: 3, memberships: 5, accounts: 39, periods: 3,
    parties: 2, cash_accounts: 2, journals: 1, journal_lines: 2, audit: 1, outbox: 1,
    access_security: 4, access_baselines: 2, reconciliation_baselines: 3, schema_migrations: SCHEMA_VERSION - 1, sqlite_sequence: 1 };
  for (const [table, count] of Object.entries(persisted.counts)) assert.equal(count, nonempty[table] ?? 0,
    `${table}: only the literal original synthetic seed may exist`);
  for (const table of Object.keys(nonempty)) assert.ok(Object.hasOwn(persisted.counts, table), `Required original seed table ${table}`);
  const sequence = opened.db.prepare("SELECT seq FROM sqlite_sequence WHERE name='audit'"); sequence.setReadBigInts(true);
  assert.equal(sequence.get().seq, 1n);
  const original = opened.db.prepare('SELECT id,company_id,source_type,source_id,status,created_by FROM journals').get();
  assert.deepEqual({ ...original }, { id: 'demo-opening-journal', company_id: 'demo-company', source_type: 'opening',
    source_id: 'demo-bank', status: 'posted', created_by: 'admin-user' });
  const lines = opened.db.prepare('SELECT account_code,cash_account_id,debit,credit FROM journal_lines ORDER BY line_no'); lines.setReadBigInts(true);
  assert.deepEqual(lines.all().map(row => ({ ...row })), [
    { account_code: '102', cash_account_id: 'demo-bank', debit: 2000000n, credit: 0n },
    { account_code: '500', cash_account_id: null, debit: 0n, credit: 2000000n },
  ]);
  const actor = opened.getUser('admin-user'), overview = opened.read(actor, 'demo-company', 'overview');
  assert.equal(overview.cashBalance, '20000.00'); assert.equal(overview.receivables, '0.00');
  assert.equal(overview.payables, '0.00'); assert.equal(overview.trialBalanceDifference, '0.00');
  assert.equal(opened.verifyAll().ok, true);
  opened.seedDemo(); assert.deepEqual(allTypedTables(opened.db), persisted, 'Ordinary repeated seed must also have no SQL effect');
});
