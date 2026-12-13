import {fixtureRootProof} from './support/fixture-paths.mjs';
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { Worker } from 'node:worker_threads';
import { stockFixture, stockHttpFixture, expectDomain, COMPANY } from './stock-helpers.mjs';

export { stockHttpFixture as cashflowHttpFixture, expectDomain, COMPANY };

export async function cashflowFixture(t) {
  const fixture = await stockFixture(t);
  return { ...fixture, viewer: fixture.service.getUser('viewer-user'),
    accountant: fixture.service.getUser('accountant-user'), outsider: fixture.service.getUser('outsider-user') };
}

// These inputs describe pre-existing finance commands, not draft report DTOs.
// Every new report expectation will be independently fixed by its test case.
export function cashflowDocument(f, { kind = 'sale', number = randomUUID(), net = '1000', taxRate = '20',
  date = '2026-10-01', dueDate = '2026-10-03', partyId, productId, quantity = '1', ...extra } = {}) {
  const posted = f.command('document.post', {
    kind, number, date, dueDate, partyId: partyId ?? (kind === 'sale' ? 'demo-customer' : 'demo-supplier'),
    lines: [{ description: `Synthetic cashflow source ${number}`, quantity, unitPrice: net, taxRate,
      ...(productId ? { productId } : {}) }], ...extra,
  });
  return f.read('document', { id: posted.id });
}

export function cashflowPayment(f, document, { amount, date = '2026-10-02', number = randomUUID(),
  cashAccountId = 'demo-bank', key = randomUUID(), ...extra } = {}) {
  return f.command('payment.post', { documentId: document.id, cashAccountId, date, amount, number, ...extra }, key);
}

export function partialCashflowSources(f) {
  const sale = cashflowDocument(f, { number: 'FLOW-SALE-PARTIAL', net: '1000' });
  const purchase = cashflowDocument(f, { kind: 'purchase', number: 'FLOW-BUY-PARTIAL', net: '500' });
  const receipt = cashflowPayment(f, sale, { amount: '400', number: 'FLOW-RECEIPT-PARTIAL' });
  const payment = cashflowPayment(f, purchase, { amount: '250', number: 'FLOW-PAYMENT-PARTIAL' });
  assert.equal(f.read('overview').cashBalance, '20150.00');
  assert.equal(f.read('document', { id: sale.id }).outstanding, '800.00');
  assert.equal(f.read('document', { id: purchase.id }).outstanding, '350.00');
  return { sale, purchase, receipt, payment };
}

export function cashflowCounts(service) {
  const tables = ['documents', 'document_lines', 'payments', 'refunds', 'transfers', 'stock_movements',
    'stock_lines', 'journals', 'journal_lines', 'audit', 'outbox', 'idempotency'];
  return Object.fromEntries(tables.map(table => [table, service.db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get().n]));
}

export function financialFingerprint(service) {
  // Hash complete persisted financial source rows so read-only report checks do
  // not merely count records. Credential/session tables are deliberately absent.
  const tables = ['documents', 'document_lines', 'payments', 'refunds', 'transfers', 'journals', 'journal_lines', 'audit', 'outbox', 'idempotency'];
  const contents = Object.fromEntries(tables.map(table => {
    const statement = service.db.prepare(`SELECT * FROM ${table} ORDER BY rowid`);
    statement.setReadBigInts(true); return [table, statement.all()];
  }));
  return createHash('sha256').update(JSON.stringify(contents, (_, value) => typeof value === 'bigint' ? value.toString() : value)).digest('hex');
}

export function independentCents(value) {
  assert.equal(typeof value, 'string');
  assert.match(value, /^-?(?:0|[1-9]\d*)\.\d{2}$/);
  assert.notEqual(value, '-0.00');
  return BigInt(value.replace('.', ''));
}

export function errorEnvelope(result, status, code) {
  assert.equal(result.status, status, JSON.stringify(result.data));
  assert.ok(result.data?.error && typeof result.data.error.message === 'string');
  assert.equal(result.data.error.code, code);
  assert.equal(result.headers.get('content-type')?.includes('application/json'), true);
  return result.data.error;
}

export const canonicalJson = value => value === null || typeof value !== 'object' ? JSON.stringify(value)
  : Array.isArray(value) ? '[' + value.map(canonicalJson).join(',') + ']'
    : '{' + Object.keys(value).sort().map(key => JSON.stringify(key) + ':' + canonicalJson(value[key])).join(',') + '}';

export function assertReportHash(report) {
  assert.match(report.snapshotId, /^[a-f0-9]{64}$/);
  const { generatedAt, snapshotId, ...snapshot } = report;
  assert.equal(createHash('sha256').update(canonicalJson(snapshot)).digest('hex'), snapshotId);
  assert.equal(typeof generatedAt, 'string');
  assert.ok(Number.isFinite(Date.parse(generatedAt)));
}

export async function concurrentCashflowPayments(f, commands) {
  // Independent SQLite handles race after both have captured real authority.
  const signal = new SharedArrayBuffer(4), gate = new Int32Array(signal), workers = [], ready = [], results = [];
  const source = `const {parentPort,workerData}=require('node:worker_threads');
    (async()=>{let service;try{const {FinanceService,adoptFixtureRootProof}=await import(workerData.url);adoptFixtureRootProof(workerData.rootProof);service=new FinanceService(workerData.dbPath);
      const actor=service.getUser(workerData.actorId);parentPort.postMessage({ready:true});
      Atomics.wait(new Int32Array(workerData.signal),0,0,10000);
      try{parentPort.postMessage({result:service.command(actor,workerData.companyId,'payment.post',workerData.input,workerData.key)});}
      catch(error){parentPort.postMessage({error:{code:error.code,status:error.status}});}
    }catch(error){parentPort.postMessage({fatal:error.stack});}finally{service?.close();}})();`;
  let timer;
  try {
    for (const command of commands) {
      const worker = new Worker(source, { eval: true, workerData: { ...command, signal, rootProof: fixtureRootProof(f.dbPath), dbPath: f.dbPath,
        companyId: command.companyId ?? COMPANY, actorId: command.actorId ?? 'admin-user',
        url: new URL('./support/fixture-service.mjs', import.meta.url).href } });
      workers.push(worker);
      let readyResolve, readyReject, resultResolve, resultReject;
      ready.push(new Promise((resolve, reject) => { readyResolve = resolve; readyReject = reject; }));
      results.push(new Promise((resolve, reject) => { resultResolve = resolve; resultReject = reject; }));
      worker.on('message', message => {
        if (message.ready) readyResolve();
        else if (message.fatal) { const error = new Error(message.fatal); readyReject(error); resultReject(error); }
        else resultResolve(message);
      });
      worker.on('error', error => { readyReject(error); resultReject(error); });
      worker.on('exit', code => { if (code !== 0) { const error = new Error(`Owned cashflow writer exited ${code}`); readyReject(error); resultReject(error); } });
    }
    const timeout = new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('Cashflow writer barrier timed out')), 15000); });
    await Promise.race([Promise.all(ready), timeout]); Atomics.store(gate, 0, 1); Atomics.notify(gate, 0);
    return await Promise.race([Promise.all(results), timeout]);
  } finally { clearTimeout(timer); await Promise.all(workers.map(worker => worker.terminate())); }
}
