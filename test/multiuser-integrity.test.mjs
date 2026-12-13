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
import { createBackup, restoreBackup } from '../scripts/storage.mjs';

const COMPANY = 'demo-company', SECOND = 'demo-company-2';
const DATE = '2026-10-03', PASSWORD = 'Demo-2026!';
const WORKER_TIMEOUT_MS = 15000;
const quote = identifier => '"' + identifier.replaceAll('"', '""') + '"';
const hash = value => createHash('sha256').update(value).digest('hex');
const encodeCell = value => value === null ? ['null'] : typeof value === 'bigint' ? ['integer', value.toString()]
  : value instanceof Uint8Array ? ['blob', Buffer.from(value).toString('hex')] : [typeof value, value];

// Compare every table, original SQL field and duplicate row, including the audit
// AUTOINCREMENT state. A zero-effect refusal cannot pass by checking only totals.
function allTablesFingerprint(service) {
  const tables = service.db.prepare("SELECT name FROM sqlite_schema WHERE type='table' ORDER BY name").all();
  const content = tables.map(({ name }) => {
    const statement = service.db.prepare(`SELECT * FROM ${quote(name)}`); statement.setReadBigInts(true);
    const columns = statement.columns().map(column => column.name);
    const rows = statement.all().map(row => JSON.stringify(columns.map(column => encodeCell(row[column])))).sort();
    return { name, columns, rows };
  });
  return { schemaVersion: service.db.prepare('PRAGMA user_version').get().user_version,
    sha256: hash(JSON.stringify(content)), counts: Object.fromEntries(content.map(table => [table.name, table.rows.length])), content };
}

function assertRowDelta(before, after, expected) {
  assert.deepEqual(Object.keys(after.counts), Object.keys(before.counts));
  for (const table of Object.keys(before.counts)) assert.equal(after.counts[table] - before.counts[table], expected[table] ?? 0,
    `Unexpected committed row-count delta in ${table}`);
}

const PAYMENT_DELTA = { payments: 1, journals: 1, journal_lines: 2, audit: 1, outbox: 1, idempotency: 1 };
const DOCUMENT_DELTA = { documents: 1, document_lines: 1, journals: 1, journal_lines: 3, audit: 1, outbox: 1, idempotency: 1 };
const normalized = value => Array.isArray(value) ? value.map(normalized) : value && typeof value === 'object'
  ? Object.fromEntries(Object.entries(value).filter(([key]) => key !== 'generatedAt').map(([key, item]) => [key, normalized(item)])) : value;

function cents(value) {
  assert.equal(typeof value, 'string'); assert.match(value, /^(?:0|[1-9]\d*)\.\d{2}$|^-(?:0|[1-9]\d*)\.\d{2}$/u);
  assert.notEqual(value, '-0.00'); return BigInt(value.replace('.', ''));
}

async function fixture(t) {
  const prefix = 'zentra-multiuser-', directory = await mkdtemp(join(tmpdir(), prefix)), opened = new Set();
  const dbPath = join(directory, 'synthetic.sqlite');
  const open = file => { const service = new FinanceService(file ?? dbPath); opened.add(service); return service; };
  const close = service => { if (opened.delete(service)) service.close(); };
  const service = open(); service.seedDemo();
  t.after(async () => {
    try { for (const item of opened) item.close(); } finally {
      assert.equal(dirname(resolve(directory)), resolve(tmpdir())); assert.ok(basename(directory).startsWith(prefix));
      await rm(directory, { recursive: true, force: true });
    }
  });
  const actor = id => service.getUser(id ?? 'admin-user');
  const command = (action, body, key, companyId = COMPANY, user = actor()) => service.command(user, companyId, action, body, key);
  const saleBody = (number, extra = {}) => ({ kind: 'sale', number, partyId: 'demo-customer', date: DATE, dueDate: '2026-10-31',
    lines: [{ description: 'Synthetic independent-writer acceptance', quantity: '1', unitPrice: '100', taxRate: '20' }], ...extra });
  const sale = (number, extra = {}) => command('document.post', saleBody(number, extra), `sale-${number}`);
  return { service, directory, dbPath, open, close, actor, command, saleBody, sale };
}

function payment(document, number, amount = '30.00', extra = {}) {
  return { documentId: document.id, cashAccountId: 'demo-bank', date: DATE, amount, number, ...extra };
}

function rejected(code, status = 409) {
  return error => { assert.equal(error.code, code); assert.equal(error.status, status); return true; };
}

// These are independent SQLite connections and independently captured actors.
// No service/SQL/authorization result is mocked. Only an explicit scheduling
// barrier starts both actual synchronous commands at the same boundary.
async function independentWriters(f, commands, { beforeWriterLock } = {}) {
  assert.ok(commands.length >= 1 && commands.length <= 2, 'At most two owned local writers');
  const signal = new SharedArrayBuffer(4), gate = new Int32Array(signal);
  const pauseSignal = new SharedArrayBuffer(4), pauseGate = new Int32Array(pauseSignal);
  const source = `const {parentPort,workerData}=require('node:worker_threads');
    (async()=>{let service,output;try{const {FinanceService,adoptFixtureRootProof}=await import(workerData.url);
      adoptFixtureRootProof(workerData.fixtureRoot);
      service=new FinanceService(workerData.dbPath);const actor=service.getUser(workerData.actorId);
      if(workerData.pauseBeforeWriter){const transaction=service._transaction;
        service._transaction=function(fn){parentPort.postMessage({phase:'preauthorized'});
          if(Atomics.wait(new Int32Array(workerData.pauseSignal),0,0,10000)==='timed-out')throw new Error('Owned writer pause timed out');
          return transaction.call(this,fn);};}
      parentPort.postMessage({ready:true,actorId:actor?.id});
      if(Atomics.wait(new Int32Array(workerData.signal),0,0,10000)==='timed-out')throw new Error('Owned writer start timed out');
      try{output={result:service.command(actor,workerData.companyId,workerData.action,workerData.input,workerData.key)};}
      catch(error){output={error:{code:error.code,status:error.status,message:error.message}};}
    }catch(error){output={fatal:error.stack};}finally{try{service?.close();}catch(error){output={fatal:error.stack};}}
    parentPort.postMessage(output);parentPort.close();})();`;
  const workers = [], readiness = [], outcomes = [], exits = [];
  let timer, pauseCalled = false;
  try {
    for (const input of commands) {
      const worker = new Worker(source, { eval: true, workerData: { actorId: 'admin-user', companyId: COMPANY, ...input,
        pauseBeforeWriter: Boolean(beforeWriterLock), signal, pauseSignal, dbPath: f.dbPath, fixtureRoot: fixtureRootProof(f.dbPath),
        url: new URL('./support/fixture-service.mjs', import.meta.url).href } }); workers.push(worker);
      let ready, readyFail, finish, fail;
      readiness.push(new Promise((yes, no) => { ready = yes; readyFail = no; }));
      outcomes.push(new Promise((yes, no) => { finish = yes; fail = no; }));
      // The timeout is also applied to natural worker shutdown. The normal
      // success path waits for connection.close(), rather than terminating it.
      exits.push(new Promise((yes, no) => { worker.once('exit', code => code === 0 ? yes() : no(new Error(`Owned writer exited ${code}`))); }));
      worker.on('message', message => {
        if (message.ready) { assert.equal(typeof message.actorId, 'string'); ready(); }
        else if (message.phase === 'preauthorized') {
          try {
            assert.equal(pauseCalled, false, 'Freshness probe uses one explicitly paused writer'); pauseCalled = true;
            beforeWriterLock(); Atomics.store(pauseGate, 0, 1); Atomics.notify(pauseGate, 0);
          } catch (error) { readyFail(error); fail(error); }
        } else if (message.fatal) { const error = new Error(message.fatal); readyFail(error); fail(error); }
        else finish(message);
      });
      worker.on('error', error => { readyFail(error); fail(error); });
      worker.once('exit', code => { if (code !== 0) { const error = new Error(`Owned writer exited ${code}`); readyFail(error); fail(error); } });
    }
    // Attach rejection handlers before the readiness barrier, including fatal
    // initialization, so an early exit cannot produce an unhandled rejection.
    const allOutcomes = Promise.all(outcomes), allExits = Promise.all(exits); allOutcomes.catch(() => {}); allExits.catch(() => {});
    const timeout = new Promise((_, no) => { timer = setTimeout(() => no(new Error('Independent writer acceptance timed out')), WORKER_TIMEOUT_MS); });
    await Promise.race([Promise.all(readiness), timeout]); Atomics.store(gate, 0, 1); Atomics.notify(gate, 0);
    const result = await Promise.race([allOutcomes, timeout]); await Promise.race([allExits, timeout]);
    if (beforeWriterLock) assert.equal(pauseCalled, true);
    return result;
  } finally {
    clearTimeout(timer); Atomics.store(gate, 0, 1); Atomics.notify(gate, 0); Atomics.store(pauseGate, 0, 1); Atomics.notify(pauseGate, 0);
    await Promise.all(workers.map(worker => worker.terminate()));
  }
}

function assertFinancialWitness(f, { cash, receivables, netSales = '100.00', companyId = COMPANY, partyId = 'demo-customer', cashAccountId = 'demo-bank' }) {
  const user = f.service.getUser('admin-user'), overview = f.service.read(user, companyId, 'overview');
  assert.equal(overview.cashBalance, cash); assert.equal(overview.receivables, receivables);
  assert.equal(overview.netSales, netSales); assert.equal(overview.payables, '0.00'); assert.equal(overview.trialBalanceDifference, '0.00');
  assert.equal(f.service.read(user, companyId, 'party-ledger', { partyId }).balance, receivables);
  assert.equal(f.service.read(user, companyId, 'cash-ledger', { cashAccountId }).balance, cash);
  const trial = f.service.read(user, companyId, 'trial-balance'); assert.equal(trial.difference, '0.00');
  assert.equal(cents(trial.totalDebit), cents(trial.totalCredit));
  assert.equal(trial.rows.reduce((sum, row) => sum + cents(row.debit), 0n), cents(trial.totalDebit));
  assert.equal(trial.rows.reduce((sum, row) => sum + cents(row.credit), 0n), cents(trial.totalCredit));
  const statement = f.service.db.prepare('SELECT j.id,j.source_type,j.source_id,l.debit,l.credit FROM journals j JOIN journal_lines l ON l.journal_id=j.id WHERE j.company_id=? ORDER BY j.id,l.line_no');
  statement.setReadBigInts(true); const journals = new Map();
  for (const row of statement.all(companyId)) { const lines = journals.get(row.id) ?? []; lines.push(row); journals.set(row.id, lines); }
  for (const lines of journals.values()) {
    assert.ok(lines.length >= 2); assert.equal(lines.reduce((sum, row) => sum + row.debit - row.credit, 0n), 0n);
    assert.ok(lines.reduce((sum, row) => sum + row.debit, 0n) > 0n);
  }
  const integrity = f.service.verifyAll(); assert.equal(integrity.ok, true, JSON.stringify(integrity));
}

function assertOnePaymentOrigin(f, result, actorId, key) {
  const db = f.service.db;
  const source = db.prepare('SELECT * FROM payments WHERE id=?').get(result.id);
  assert.equal(source.journal_id, result.journalId); assert.equal(source.created_by, actorId);
  const journal = db.prepare('SELECT * FROM journals WHERE id=?').get(result.journalId);
  assert.equal(journal.source_id, result.id); assert.equal(journal.source_type, 'payment'); assert.equal(journal.created_by, actorId);
  const audit = db.prepare("SELECT * FROM audit WHERE company_id=? AND action='payment.post' AND entity_id=?").all(source.company_id, result.id);
  assert.equal(audit.length, 1); assert.equal(audit[0].actor_id, actorId); assert.equal(JSON.parse(audit[0].payload).journalId, result.journalId);
  const outbox = db.prepare("SELECT * FROM outbox WHERE company_id=? AND event_type='payment.posted' AND entity_id=?").all(source.company_id, result.id);
  assert.equal(outbox.length, 1); assert.equal(JSON.parse(outbox[0].payload).journalId, result.journalId);
  const receipt = db.prepare("SELECT * FROM idempotency WHERE company_id=? AND user_id=? AND action='payment.post' AND key=?").all(source.company_id, actorId, key);
  assert.equal(receipt.length, 1); assert.deepEqual(JSON.parse(receipt[0].response), result);
}

test('independent SQLite writers replay one identical payment receipt and one financial effect', async t => {
  const f = await fixture(t), sale = f.sale('PARALLEL-REPLAY'); assert.equal(sale.total, '120.00');
  const body = payment(sale, 'PARALLEL-REPLAY-PAY'), key = 'parallel-payment-same-key', before = allTablesFingerprint(f.service);
  const responses = await independentWriters(f, [1, 2].map(() => ({ action: 'payment.post', input: body, key })));
  for (const response of responses) assert.ok(response.result, JSON.stringify(response));
  assert.deepEqual(responses[0].result, responses[1].result); assert.equal(responses[0].result.amount, '30.00');
  assertRowDelta(before, allTablesFingerprint(f.service), PAYMENT_DELTA);
  assertOnePaymentOrigin(f, responses[0].result, 'admin-user', key);
  const committed = allTablesFingerprint(f.service);
  assert.deepEqual(f.command('payment.post', body, key), responses[0].result); assert.deepEqual(allTablesFingerprint(f.service), committed);
  assertFinancialWitness(f, { cash: '20030.00', receivables: '90.00' });
});

test('two independently authorized users cannot over-settle the same document', async t => {
  const f = await fixture(t), sale = f.sale('PARALLEL-OVERPAY'), before = allTablesFingerprint(f.service);
  const commands = ['admin-user', 'accountant-user'].map((actorId, index) => ({ actorId, action: 'payment.post',
    input: payment(sale, `PARALLEL-FULL-${index}`, '120.00'), key: `parallel-full-${index}` }));
  const responses = await independentWriters(f, commands), accepted = responses.findIndex(response => response.result);
  assert.equal(responses.filter(response => response.result).length, 1); assert.equal(responses.filter(response => response.error?.code === 'OVERPAYMENT' && response.error.status === 409).length, 1);
  assertRowDelta(before, allTablesFingerprint(f.service), PAYMENT_DELTA);
  assert.equal(f.service.read(f.actor(), COMPANY, 'document', { id: sale.id }).outstanding, '0.00');
  assertOnePaymentOrigin(f, responses[accepted].result, commands[accepted].actorId, commands[accepted].key);
  const refused = commands[1 - accepted];
  assert.equal(f.service.db.prepare('SELECT COUNT(*) AS n FROM idempotency WHERE key=?').get(refused.key).n, 0);
  assertFinancialWitness(f, { cash: '20120.00', receivables: '0.00' });
});

test('parallel reuse of one key with different financial payloads commits one original payload', async t => {
  const f = await fixture(t), sale = f.sale('PARALLEL-CONFLICT'), before = allTablesFingerprint(f.service), key = 'parallel-altered-key';
  const commands = ['30.00', '40.00'].map((amount, index) => ({ action: 'payment.post', input: payment(sale, `PARALLEL-ALTERED-${index}`, amount), key }));
  const responses = await independentWriters(f, commands), accepted = responses.findIndex(response => response.result);
  assert.equal(responses.filter(response => response.result).length, 1); assert.equal(responses.filter(response => response.error?.code === 'IDEMPOTENCY_CONFLICT' && response.error.status === 409).length, 1);
  assertRowDelta(before, allTablesFingerprint(f.service), PAYMENT_DELTA);
  assertOnePaymentOrigin(f, responses[accepted].result, 'admin-user', key);
  const expected = accepted === 0 ? { cash: '20030.00', receivables: '90.00' } : { cash: '20040.00', receivables: '80.00' };
  assert.equal(responses[accepted].result.amount, commands[accepted].input.amount);
  const committed = allTablesFingerprint(f.service);
  assert.throws(() => f.command('payment.post', commands[1 - accepted].input, key), rejected('IDEMPOTENCY_CONFLICT'));
  assert.deepEqual(allTablesFingerprint(f.service), committed); assertFinancialWitness(f, expected);
});

test('same numbers and idempotency key remain isolated across two authorized companies', async t => {
  const f = await fixture(t), secondParty = f.command('party.create', { code: 'C001', name: 'Synthetic second-company customer', kind: 'customer' }, 'second-party', SECOND);
  const secondBank = f.command('cash-account.create', { name: 'Synthetic second-company bank', kind: 'bank' }, 'second-bank', SECOND);
  const common = 'TWO-COMPANY-SAME-NUMBER', key = 'two-company-same-key', before = allTablesFingerprint(f.service);
  const responses = await independentWriters(f, [
    { action: 'document.post', input: f.saleBody(common), key, companyId: COMPANY },
    { action: 'document.post', input: f.saleBody(common, { partyId: secondParty.id }), key, companyId: SECOND },
  ]);
  for (const response of responses) { assert.ok(response.result, JSON.stringify(response)); assert.equal(response.result.total, '120.00'); }
  assert.notEqual(responses[0].result.id, responses[1].result.id);
  assertRowDelta(before, allTablesFingerprint(f.service), Object.fromEntries(Object.entries(DOCUMENT_DELTA).map(([table, count]) => [table, count * 2])));
  const beforePayments = allTablesFingerprint(f.service), payKey = 'two-company-payment-same-key';
  const paid = await independentWriters(f, [
    { action: 'payment.post', input: payment(responses[0].result, common, '1.23'), key: payKey, companyId: COMPANY },
    { action: 'payment.post', input: payment(responses[1].result, common, '1.23', { cashAccountId: secondBank.id }), key: payKey, companyId: SECOND },
  ]);
  for (const response of paid) assert.ok(response.result, JSON.stringify(response));
  assertRowDelta(beforePayments, allTablesFingerprint(f.service), Object.fromEntries(Object.entries(PAYMENT_DELTA).map(([table, count]) => [table, count * 2])));
  for (const response of paid) assertOnePaymentOrigin(f, response.result, 'admin-user', payKey);
  const committed = allTablesFingerprint(f.service);
  assert.throws(() => f.command('payment.post', payment(responses[0].result, 'FOREIGN-DOCUMENT', '1.00', { cashAccountId: secondBank.id }), 'foreign-doc', SECOND), rejected('NOT_FOUND', 404));
  assert.throws(() => f.service.read(f.actor('accountant-user'), SECOND, 'documents'), rejected('FORBIDDEN', 403));
  assert.throws(() => f.service.read(f.actor('outsider-user'), COMPANY, 'documents'), rejected('FORBIDDEN', 403));
  assert.throws(() => f.command('payment.post', payment(responses[0].result, 'OUTSIDER-POST'), 'outsider-post', COMPANY, f.actor('outsider-user')), rejected('FORBIDDEN', 403));
  assert.deepEqual(allTablesFingerprint(f.service), committed);
  assert.deepEqual(f.service.read(f.actor(), COMPANY, 'documents').map(document => document.id), [responses[0].result.id]);
  assert.deepEqual(f.service.read(f.actor(), SECOND, 'documents').map(document => document.id), [responses[1].result.id]);
  assertFinancialWitness(f, { cash: '20001.23', receivables: '118.77' });
  assertFinancialWitness(f, { cash: '1.23', receivables: '118.77', companyId: SECOND, partyId: secondParty.id, cashAccountId: secondBank.id });
});

test('a fault after actual journal/audit/outbox writes rolls back every field and sequence before a clean retry', async t => {
  const f = await fixture(t), sale = f.sale('ATOMIC-FAILURE'), before = allTablesFingerprint(f.service);
  const body = payment(sale, 'ATOMIC-FAILURE-PAY', '0.01'), key = 'atomic-failure-payment', run = f.service._run;
  let observed;
  f.service._run = function(sql, ...args) {
    if (sql.startsWith('INSERT INTO idempotency(')) {
      observed = allTablesFingerprint(this);
      assertRowDelta(before, observed, { ...PAYMENT_DELTA, idempotency: 0 });
      throw Object.assign(new Error('Owned acceptance fault after actual financial writes'), { code: 'OWNED_ACCEPTANCE_FAULT' });
    }
    return run.call(this, sql, ...args);
  };
  try { assert.throws(() => f.command('payment.post', body, key), error => error.code === 'OWNED_ACCEPTANCE_FAULT'); }
  finally { f.service._run = run; }
  assert.ok(observed, 'The fault occurs after payment, posted journal, audit and outbox exist inside the actual transaction');
  assert.deepEqual(allTablesFingerprint(f.service), before); assert.equal(f.service.db.isTransaction, false);
  assert.equal(f.service.verifyAll().ok, true);
  const clean = f.command('payment.post', body, key); assert.equal(clean.amount, '0.01'); assertOnePaymentOrigin(f, clean, 'admin-user', key);
  assertRowDelta(before, allTablesFingerprint(f.service), PAYMENT_DELTA);
  assertFinancialWitness(f, { cash: '20000.01', receivables: '119.99' });
});

test('a role change after outer authorization is rejected by the fresh check inside an independent writer transaction', async t => {
  const f = await fixture(t), sale = f.sale('FRESH-ACTOR'), body = payment(sale, 'FRESH-ACTOR-PAY'), key = 'fresh-actor-payment';
  let changed, stateAfterChange;
  const responses = await independentWriters(f, [{ actorId: 'accountant-user', action: 'payment.post', input: body, key }], {
    beforeWriterLock() {
      const target = f.service.accessRead(f.actor()).users.find(user => user.id === 'accountant-user');
      changed = f.service.accessCommand(f.actor(), 'user.update', { id: target.id, name: target.name, role: 'viewer', active: true,
        expectedRevision: target.revision, reason: 'Synthetic concurrent role revocation' }, 'concurrent-revoke-accountant');
      stateAfterChange = allTablesFingerprint(f.service);
    },
  });
  assert.equal(changed.event.after.role, 'viewer'); assert.deepEqual(responses.map(response => response.error?.code), ['UNAUTHENTICATED']);
  assert.equal(responses[0].error.status, 401); assert.deepEqual(allTablesFingerprint(f.service), stateAfterChange);
  assert.throws(() => f.command('payment.post', body, key, COMPANY, f.actor('accountant-user')), rejected('FORBIDDEN', 403));
  assert.deepEqual(allTablesFingerprint(f.service), stateAfterChange);
  assertFinancialWitness(f, { cash: '20000.00', receivables: '120.00' });
});

test('reviewed year-end preserves exact sources through restart and restore and refuses undefined next-year writes without inventing a devir', async t => {
  const f = await fixture(t), period = f.service.read(f.actor(), COMPANY, 'periods').find(item => item.start === '2026-01-01' && item.end === '2026-12-31');
  assert.ok(period, 'This fixture deliberately tests the existing 2026 synthetic year');
  const saleBody = f.saleBody('YEAR-END-SALE', { date: period.end, dueDate: period.end });
  const sale = f.command('document.post', saleBody, 'year-end-sale');
  const paymentBody = payment(sale, 'YEAR-END-PAY', '40.00', { date: period.end });
  const receipt = f.command('payment.post', paymentBody, 'year-end-payment');
  const expectedTargets = [{ kind: 'party', targetId: 'demo-customer', declaredBalance: '80.00' },
    { kind: 'cash', targetId: 'demo-bank', declaredBalance: '20040.00' }];
  for (const [index, target] of expectedTargets.entries()) {
    const preview = f.service.read(f.actor(), COMPANY, 'reconciliation-preview', { kind: target.kind, targetId: target.targetId, asOf: period.end });
    assert.equal(preview.balance, target.declaredBalance, 'Declared synthetic statement is a separately specified literal, not copied from the preview');
    const created = f.command('reconciliation.create', { ...target, asOf: period.end, expectedSnapshot: preview.sourceDigest,
      reason: 'Synthetic literal year-end statement' }, `year-end-reconciliation-${index}`);
    assert.equal(created.difference, '0.00');
    f.command('reconciliation.confirm', { id: created.id, expectedSnapshot: created.sourceDigest, reason: 'Synthetic year-end statement review' }, `year-end-confirm-${index}`);
  }
  const readiness = f.service.read(f.actor(), COMPANY, 'period-readiness', { id: period.id });
  assert.equal(readiness.ready, true); assert.deepEqual(readiness.blockers, []); assert.equal(readiness.requirements.length, 2);
  assert.equal(readiness.trialBalanceDifference, '0.00'); assert.equal(readiness.information.openDocumentCount, 1);
  const closeInput = { id: period.id, expectedSnapshot: readiness.snapshotId, reason: 'Synthetic explicit 2026 year-end review' };
  const closed = f.command('period.review-close', closeInput, 'year-end-close'); assert.equal(closed.status, 'closed');
  assertFinancialWitness(f, { cash: '20040.00', receivables: '80.00' });
  const finalState = allTablesFingerprint(f.service), finalReports = normalized(Object.fromEntries(['overview', 'trial-balance', 'documents', 'payments', 'journals', 'audit', 'periods']
    .map(resource => [resource, f.service.read(f.actor(), COMPANY, resource)])));
  const openingCount = f.service.db.prepare("SELECT COUNT(*) AS n FROM journals WHERE company_id=? AND source_type='opening'").get(COMPANY).n;
  assert.equal(openingCount, 1, 'Only the existing synthetic initial-bank opening exists');
  assert.equal(f.service.db.prepare('SELECT COUNT(*) AS n FROM periods WHERE company_id=?').get(COMPANY).n, 1);
  const nextYear = '2027-01-01';
  for (const [action, input, key] of [
    ['document.post', { ...saleBody, number: 'UNDEFINED-2027', date: nextYear, dueDate: nextYear }, 'undefined-next-year-document'],
    ['payment.post', { ...paymentBody, number: 'UNDEFINED-2027-PAY', date: nextYear, amount: '1.00' }, 'undefined-next-year-payment'],
    ['payment.reverse', { id: receipt.id, date: nextYear, reason: 'Synthetic undefined-year inverse' }, 'undefined-next-year-inverse'],
    ['transfer.post', { fromCashAccountId: 'demo-bank', toCashAccountId: 'demo-cash', date: nextYear, amount: '1.00', reference: 'Synthetic undefined-year transfer' }, 'undefined-next-year-transfer'],
    ['document.post', { ...saleBody, number: 'CLOSED-2026' }, 'closed-original-year-document'],
  ]) {
    assert.throws(() => f.command(action, input, key), rejected('PERIOD_CLOSED'));
    assert.deepEqual(allTablesFingerprint(f.service), finalState, `${action}: no automatic period, journal, source, sequence or control writes`);
  }
  for (const asOf of [period.end, nextYear]) {
    const overview = f.service.read(f.actor(), COMPANY, 'overview', { asOf });
    assert.equal(overview.cashBalance, '20040.00'); assert.equal(overview.receivables, '80.00'); assert.equal(overview.netSales, '100.00');
    assert.equal(f.service.read(f.actor(), COMPANY, 'trial-balance', { asOf }).difference, '0.00');
  }
  f.close(f.service); const reopened = f.open();
  assert.deepEqual(allTablesFingerprint(reopened), finalState, 'Opening the same database does not duplicate or rewrite financial/control rows');
  const reopenedAdmin = reopened.authenticate('admin@demo.local', PASSWORD); assert.ok(reopenedAdmin);
  assert.deepEqual(reopened.command(reopenedAdmin, COMPANY, 'document.post', saleBody, 'year-end-sale'), sale);
  assert.deepEqual(reopened.command(reopenedAdmin, COMPANY, 'payment.post', paymentBody, 'year-end-payment'), receipt);
  assert.deepEqual(reopened.command(reopenedAdmin, COMPANY, 'period.review-close', closeInput, 'year-end-close'), closed);
  assert.deepEqual(allTablesFingerprint(reopened), finalState);
  const backup = createBackup(reopened, { directory: join(f.directory, 'backups') }), targetPath = join(f.directory, 'restore', 'isolated.sqlite');
  const restoredResult = restoreBackup({ backupPath: backup.backupPath, manifestPath: backup.manifestPath, targetPath });
  assert.equal(restoredResult.ok, true); assert.equal(restoredResult.restoredSchemaVersion, SCHEMA_VERSION);
  const restored = f.open(targetPath), restoredAdmin = restored.authenticate('admin@demo.local', PASSWORD); assert.ok(restoredAdmin);
  assert.deepEqual(allTablesFingerprint(restored), finalState, 'Backup/restore preserves every raw SQL field, every company and sqlite_sequence');
  const restoredReports = normalized(Object.fromEntries(['overview', 'trial-balance', 'documents', 'payments', 'journals', 'audit', 'periods']
    .map(resource => [resource, restored.read(restoredAdmin, COMPANY, resource)])));
  assert.deepEqual(restoredReports, finalReports);
  assert.deepEqual(restored.command(restoredAdmin, COMPANY, 'period.review-close', closeInput, 'year-end-close'), closed);
  assert.deepEqual(allTablesFingerprint(restored), finalState); assert.equal(restored.verifyAll().ok, true);
});
