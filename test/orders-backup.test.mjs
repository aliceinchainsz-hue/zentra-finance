import {mkdtemp} from './support/fixture-paths.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import {readFile, rm} from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import os from 'node:os';
import path from 'node:path';
import { FinanceService } from './support/fixture-service.mjs';
import { SCHEMA_VERSION } from '../src/core/schema.mjs';
import { createOrder, reserveOrder, releaseOrder, fulfillOrder, fulfillmentInput, reverseFulfillment, persisted } from './orders-helpers.mjs';
import { refundInput, supplierReturn } from './returns-helpers.mjs';

const COMPANY = 'demo-company', hash = bytes => createHash('sha256').update(bytes).digest('hex');
function cli(name, args, directory, env = {}) {
  const result = spawnSync(process.execPath, [fileURLToPath(new URL(`../scripts/${name}.mjs`, import.meta.url)), ...args], {
    cwd: directory, env: { ...process.env, ...env }, encoding: 'utf8', timeout: 20000, windowsHide: true, maxBuffer: 2 * 1024 * 1024,
  });
  assert.equal(result.error, undefined, `${name} CLI failed to complete`); assert.equal(result.status, 0, `${name} CLI failed: ${result.stderr}\n${result.stdout}`);
  return JSON.parse(result.stdout);
}

test('order/reservation CLI backup, isolated restore and restart retain exact planned/actual snapshots, immutable source identities, canceled/inverse history and existing commercial return cash records', async t => {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'finance-orders-backup-')), sourcePath = path.join(directory, 'source.sqlite'), opened = new Set();
  const open = file => { const service = new FinanceService(file); opened.add(service); return service; };
  const close = service => { service.close(); opened.delete(service); };
  t.after(async () => {
    try { for (const service of opened) service.close(); }
    finally { assert.equal(path.dirname(path.resolve(directory)), path.resolve(os.tmpdir())); assert.ok(path.basename(directory).startsWith('finance-orders-backup-')); await rm(directory, { recursive: true, force: true }); }
  });
  const service = open(sourcePath); service.seedDemo(); const admin = service.getUser('admin-user'); let next = 0;
  const f = { service, admin, read: (resource, params = {}) => service.read(admin, COMPANY, resource, params),
    command: (action, input, key = `orders-backup-${++next}`) => service.command(admin, COMPANY, action, input, key) };
  const product = f.command('product.create', { code: 'ORD-BACKUP-ITEM', name: 'Synthetic order backup item', unit: 'adet' });
  const purchase = createOrder(f, product, { kind: 'purchase', number: 'ORD-BACKUP-PURCHASE', quantity: '4', unitPrice: '5' });
  const purchaseA = fulfillOrder(f, purchase, '2', 'ORD-BACKUP-PURCHASE-A', '2026-10-02');
  fulfillOrder(f, purchase, '2', 'ORD-BACKUP-PURCHASE-B', '2026-10-03');
  const sale = createOrder(f, product, { number: 'ORD-BACKUP-SALE', quantity: '3', unitPrice: '10' });
  reserveOrder(f, sale, '3', '2026-10-04'); releaseOrder(f, sale, '1', '2026-10-05');
  const first = fulfillOrder(f, sale, '1', 'ORD-BACKUP-SALE-A', '2026-10-06');
  const retryBody = fulfillmentInput(sale, '1', 'ORD-BACKUP-SALE-B', '2026-10-07'), retryKey = 'orders-backup-committed-fulfillment';
  const second = f.command('order.fulfill', retryBody, retryKey);
  const inverse = reverseFulfillment(f, second, '2026-10-08');
  f.command('payment.post', { documentId: purchaseA.documentId, cashAccountId: 'demo-bank', date: '2026-10-08', amount: '12', number: 'ORD-BACKUP-SUPPLIER-PAID' });
  f.command('payment.post', { documentId: first.documentId, cashAccountId: 'demo-bank', date: '2026-10-08', amount: '12', number: 'ORD-BACKUP-CUSTOMER-PAID' });
  const firstInvoice = f.read('document', { id: first.documentId }), firstStock = f.read('stock-movement', { id: first.stockMovementId });
  const returned = f.command('stock.return.post', { deliveryId: firstStock.id, number: 'ORD-BACKUP-CUSTOMER-RETURN', date: '2026-10-09',
    reason: 'Synthetic order fulfillment commercial return', lines: [{ deliveryLineId: firstStock.lines[0].id, quantity: '0.500' }] });
  const outgoing = f.command('refund.post', refundInput(firstInvoice, returned, '6', '2026-10-10', 'ORD-BACKUP-CUSTOMER-REFUND'));
  const receipt = f.read('stock-movement', { id: purchaseA.stockMovementId }), purchaseInvoice = f.read('document', { id: purchaseA.documentId });
  const supplierReturned = supplierReturn(f, receipt, '0.500', '2026-10-11', 'ORD-BACKUP-SUPPLIER-RETURN');
  const incoming = f.command('refund.post', refundInput(purchaseInvoice, supplierReturned, '1', '2026-10-12', 'ORD-BACKUP-SUPPLIER-REFUND'));
  f.command('order.cancel', { id: sale.id, date: '2026-10-13', reason: 'Synthetic remaining backup work canceled' });
  const current = f.read('order', { id: sale.id }); assert.equal(current.status, 'canceled');
  assert.deepEqual([current.lines[0].fulfilledQuantity, current.lines[0].reservedQuantity, current.lines[0].remainingQuantity, current.lines[0].canceledQuantity], ['1.000', '0.000', '0.000', '2.000']);
  assert.equal(f.read('order', { id: purchase.id }).status, 'fulfilled'); assert.equal(inverse.reversalOf, second.id);
  assert.deepEqual([f.read('stock-ledger', { productId: product.id }).quantity, f.read('stock-ledger', { productId: product.id }).value], ['3.000', '15.00']);
  assert.equal(f.read('overview').cashBalance, '19995.00'); assert.equal(f.read('trial-balance').difference, '0.00'); assert.equal(service.verifyAll().ok, true);
  const capture = app => {
    const user = app.getUser('admin-user'), read = (resource, params = {}) => app.read(user, COMPANY, resource, params);
    const orders = read('orders'), events = orders.flatMap(order => read('order', { id: order.id }).events);
    return persisted({
      orders, orderDetails: orders.map(order => read('order', { id: order.id })), eventDetails: events.map(event => read('order-event', { id: event.id })),
      availability: read('order-availability'), documents: read('documents'), movements: read('stock-movements'), payments: read('payments'), refunds: read('refunds'),
      journals: read('journals'), audit: read('audit'), trial: read('trial-balance'), inventory: read('inventory-overview'), overview: read('overview'),
      ledger: read('stock-ledger', { productId: product.id }), cash: read('cash-ledger', { cashAccountId: 'demo-bank' }),
      history: ['2026-10-02', '2026-10-04', '2026-10-07', '2026-10-08', '2026-10-09', '2026-10-11', '2026-10-12', '2026-10-13'].map(asOf => ({
        asOf, orders: read('orders', { asOf }), orderDetails: orders.map(order => read('order', { id: order.id, asOf })),
        availability: read('order-availability', { asOf }), stock: read('stock-ledger', { productId: product.id, asOf }),
        documents: read('documents', { asOf }), movements: read('stock-movements', { asOf }), refunds: read('refunds', { asOf }),
        trial: read('trial-balance', { asOf }), cash: read('cash-ledger', { cashAccountId: 'demo-bank', asOf }),
      })),
      idempotency: app.db.prepare('SELECT tenant_id,company_id,user_id,action,key,payload_hash,response,created_at FROM idempotency ORDER BY company_id,user_id,action,key').all(),
      outbox: app.db.prepare('SELECT id,tenant_id,company_id,event_type,entity_id,payload,created_at FROM outbox ORDER BY id').all(),
    });
  };
  const expected = capture(service); close(service);
  const sourceBytes = await readFile(sourcePath), sourceHash = hash(sourceBytes);
  const backup = cli('backup', [], directory, { FINANCE_DB: sourcePath });
  assert.equal(backup.schemaVersion, SCHEMA_VERSION); assert.equal(backup.verificationSchemaVersion, SCHEMA_VERSION); assert.equal(backup.migratedForVerification, false); assert.equal(backup.integrity.ok, true);
  const backupBytes = await readFile(backup.backupPath), manifestBytes = await readFile(backup.manifestPath), manifest = JSON.parse(manifestBytes.toString('utf8'));
  assert.equal(manifest.schemaVersion, SCHEMA_VERSION); assert.equal(manifest.sha256, hash(backupBytes)); assert.equal(backup.sha256, hash(backupBytes));
  assert.deepEqual(await readFile(sourcePath), sourceBytes, 'Order backup verification never rewrites the source');
  const targetPath = path.join(directory, 'isolated-restore', 'restored.sqlite'), restored = cli('restore', [backup.backupPath, backup.manifestPath, targetPath], directory);
  assert.equal(restored.ok, true); assert.equal(restored.sourceId, backup.id); assert.equal(restored.sourceSchemaVersion, SCHEMA_VERSION);
  assert.equal(restored.restoredSchemaVersion, SCHEMA_VERSION); assert.equal(restored.migrated, false); assert.equal(restored.integrity.ok, true);
  for (const app of [open(sourcePath), open(targetPath)]) {
    assert.deepEqual(capture(app), expected, 'Restart and new-target restore preserve every source/event/date/amount/snapshot/audit/retry identity');
    const user = app.getUser('admin-user'), audit = app.read(user, COMPANY, 'audit');
    assert.deepEqual(app.command(user, COMPANY, 'order.fulfill', retryBody, retryKey), second, 'Original committed fulfillment retry survives its later technical reversal');
    assert.deepEqual(app.read(user, COMPANY, 'audit'), audit); assert.deepEqual(capture(app), expected);
    for (const refund of [outgoing, incoming]) assert.equal(app.read(user, COMPANY, 'refund', { id: refund.id }).sourceReturnJournalId, refund.sourceReturnJournalId);
    assert.equal(app.verifyAll().ok, true); close(app);
  }
  assert.deepEqual(await readFile(sourcePath), sourceBytes); assert.equal(hash(await readFile(sourcePath)), sourceHash);
  assert.deepEqual(await readFile(backup.backupPath), backupBytes); assert.deepEqual(await readFile(backup.manifestPath), manifestBytes);
});
