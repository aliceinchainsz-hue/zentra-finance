import {fixtureRootProof} from './support/fixture-paths.mjs';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { Worker } from 'node:worker_threads';
import { postStockDocument, expectDomain, journalIsBalanced } from './stock-helpers.mjs';
import { stockReceipt } from './returns-helpers.mjs';

export function persisted(value) {
  if (Array.isArray(value)) return value.map(persisted);
  if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value)
    .filter(([key]) => key !== 'generatedAt').map(([key, item]) => [key, persisted(item)]));
  return value;
}
export function ordersProduct(f, suffix) {
  return f.command('product.create', { code: `ORD-${suffix}`, name: `Synthetic order ${suffix}`, unit: 'adet' });
}
export function createOrder(f, product, { kind = 'sale', number = randomUUID(), quantity = '2', unitPrice = '10',
  taxRate = '20', date = '2026-10-01', expectedDate = '2026-10-31', partyId, lines } = {}, key) {
  const source = f.command('order.create', { kind, number, date, expectedDate,
    partyId: partyId ?? (kind === 'purchase' ? 'demo-supplier' : 'demo-customer'),
    lines: lines ?? [{ productId: product.id, description: `Synthetic ${number}`, quantity, unitPrice, taxRate }],
  }, key);
  return f.read('order', { id: source.id });
}
export function quantities(order, quantity) { return [{ orderLineId: order.lines[0].id, quantity }]; }
export function reserveOrder(f, order, quantity, date = '2026-10-03', key) {
  return f.command('order.reserve', { id: order.id, date, reason: 'Synthetic manual reservation', lines: quantities(order, quantity) }, key);
}
export function releaseOrder(f, order, quantity, date = '2026-10-03', key) {
  return f.command('order.release', { id: order.id, date, reason: 'Synthetic manual release', lines: quantities(order, quantity) }, key);
}
export function fulfillmentInput(order, quantity, number, date = '2026-10-04') {
  return { id: order.id, date, dueDate: '2026-10-31', documentNumber: number + '-INV', stockNumber: number + '-STOCK',
    lines: quantities(order, quantity) };
}
export function fulfillOrder(f, order, quantity, number, date = '2026-10-04', key) {
  return f.command('order.fulfill', fulfillmentInput(order, quantity, number, date), key);
}
export function reverseFulfillment(f, event, date = '2026-10-10') {
  return f.command('order.fulfillment.reverse', { id: event.id, date, reason: 'Synthetic atomic fulfillment reversal' });
}
export function supply(f, product, quantity = '2', unitPrice = '5', date = '2026-10-02', suffix = randomUUID()) {
  const document = postStockDocument(f, { number: `ORD-SUPPLY-${suffix}`, productId: product.id, quantity, unitPrice, taxRate: '0', date });
  const receipt = stockReceipt(f, document, quantity, date, `ORD-SUPPLY-RECEIPT-${suffix}`);
  return { document, receipt };
}
export function availability(f, product, asOf) {
  const report = f.read('order-availability', asOf ? { asOf } : {});
  assert.ok(report.snapshotId); assert.equal(report.currency, 'TRY');
  const row = report.rows.find(item => item.productId === product.id); assert.ok(row); return row;
}
export function counts(f) {
  return Object.fromEntries(['orders', 'order_lines', 'order_events', 'order_event_lines', 'documents', 'document_lines',
    'stock_movements', 'stock_lines', 'payments', 'refunds', 'journals', 'journal_lines', 'audit', 'outbox', 'idempotency']
    .map(table => [table, f.service.db.prepare(`SELECT COUNT(*) AS count FROM ${table}`).get().count]));
}
export function rejectedUnchanged(f, call, code, status = 409) {
  const before = counts(f), reports = persisted({ inventory: f.read('inventory-overview'), trial: f.read('trial-balance'),
    cash: f.read('overview').cashBalance, availability: f.read('order-availability'), orders: f.read('orders') });
  assert.throws(call, expectDomain(code, status)); assert.deepEqual(counts(f), before);
  assert.deepEqual(persisted({ inventory: f.read('inventory-overview'), trial: f.read('trial-balance'),
    cash: f.read('overview').cashBalance, availability: f.read('order-availability'), orders: f.read('orders') }), reports);
}
export function sourceChain(f, event, { quantity, net, tax, total, stockKind, cost }) {
  const detail = f.read('order-event', { id: event.id });
  const invoice = f.read('document', { id: detail.documentId }), stock = f.read('stock-movement', { id: detail.stockMovementId });
  assert.equal(invoice.status, 'posted'); assert.equal(stock.status, 'posted'); assert.equal(stock.kind, stockKind);
  assert.deepEqual([invoice.net, invoice.tax, invoice.total, invoice.lines[0].quantity], [net, tax, total, quantity]);
  assert.equal(stock.lines[0].documentLineId, invoice.lines[0].id); assert.equal(stock.documentId, invoice.id);
  assert.equal(stock.sourceJournalId, invoice.journalId); if (cost !== undefined) assert.equal(stock.cost, cost);
  assert.equal(detail.lines[0].documentLineId, invoice.lines[0].id); assert.equal(detail.lines[0].stockLineId, stock.lines[0].id);
  assert.equal(detail.lines[0].quantityDelta, quantity);
  assert.equal(invoice.lines[0].fulfilledQuantity, quantity);
  journalIsBalanced(f.read('journal', { id: invoice.journalId }));
  if (stock.journalId) journalIsBalanced(f.read('journal', { id: stock.journalId }));
  return { detail, invoice, stock };
}

// Independent SQLite connections enter their synchronous command at one shared
// barrier. This is a real writer race, rather than two sequential service calls.
export async function concurrentCommands(f, commands) {
  const signal = new SharedArrayBuffer(Int32Array.BYTES_PER_ELEMENT), gate = new Int32Array(signal);
  const workers = [], pending = [], ready = [];
  const source = `const {parentPort,workerData}=require('node:worker_threads');
    (async()=>{let service;try{const {FinanceService,adoptFixtureRootProof}=await import(workerData.serviceUrl);
      adoptFixtureRootProof(workerData.rootProof);service=new FinanceService(workerData.dbPath);parentPort.postMessage({ready:true});
      Atomics.wait(new Int32Array(workerData.signal),0,0,10000);
      const user=service.getUser(workerData.userId);
      try{parentPort.postMessage({result:service.command(user,workerData.companyId,workerData.action,workerData.input,workerData.key)});}
      catch(error){parentPort.postMessage({error:{code:error.code,status:error.status,message:error.message}});}
    }catch(error){parentPort.postMessage({fatal:{message:error.message,stack:error.stack}});}
    finally{service?.close();}})();`;
  try {
    for (const command of commands) {
      const worker = new Worker(source, { eval: true, workerData: { ...command, signal, rootProof: fixtureRootProof(f.dbPath), dbPath: f.dbPath,
        serviceUrl: new URL('./support/fixture-service.mjs', import.meta.url).href, companyId: 'demo-company', userId: f.admin.id } });
      workers.push(worker);
      let resolveReady, rejectReady, resolveResult, rejectResult;
      ready.push(new Promise((resolve, reject) => { resolveReady = resolve; rejectReady = reject; }));
      pending.push(new Promise((resolve, reject) => { resolveResult = resolve; rejectResult = reject; }));
      worker.on('message', message => {
        if (message.ready) resolveReady();
        else if (message.fatal) { const error = new Error(message.fatal.stack ?? message.fatal.message); rejectReady(error); rejectResult(error); }
        else resolveResult(message);
      });
      worker.on('error', error => { rejectReady(error); rejectResult(error); });
      worker.on('exit', code => { if (code !== 0) { const error = new Error(`Owned order worker exited ${code}`); rejectReady(error); rejectResult(error); } });
    }
    let timer;
    const timeout = new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('Owned order worker barrier timed out')), 15000); });
    try { await Promise.race([Promise.all(ready), timeout]); Atomics.store(gate, 0, 1); Atomics.notify(gate, 0);
      return await Promise.race([Promise.all(pending), timeout]); }
    finally { clearTimeout(timer); }
  } finally { await Promise.all(workers.map(worker => worker.terminate())); }
}
