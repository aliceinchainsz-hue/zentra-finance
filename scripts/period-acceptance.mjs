import {mkdtempSync} from '../test/support/fixture-paths.mjs';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import {cpSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync} from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, isAbsolute, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { FinanceService } from '../test/support/fixture-service.mjs';
import { createBackup, restoreBackup } from './storage.mjs';
import { checkResources } from './resources.mjs';

const COMPANY = 'demo-company';
const END = '2026-12-31';
const PREFIX = 'finance-period-acceptance-';
const hash = value => createHash('sha256').update(value).digest('hex');
const json = value => JSON.stringify(value, (_key, item) => typeof item === 'bigint' ? { integer: item.toString() } : item);
const fileHash = file => hash(readFileSync(file));
const stable = rows => rows.map(json).sort();
const line = (accountCode, debit, credit, partyId = null, cashAccountId = null) => ({ accountCode, debit, credit, partyId, cashAccountId });

/** These literal expectations are independent of FinanceService report values. */
export const PERIOD_ORACLE = Object.freeze({
  companyId: COMPANY, end: END, currency: 'TRY',
  history: Object.freeze([
    Object.freeze({ asOf: '2026-10-03', receivables: '788.00', payables: '354.00', bank: '20162.00', cash: '0.00', inventoryValue: '10.00', netSales: '1010.00' }),
    Object.freeze({ asOf: '2026-10-04', receivables: '800.00', payables: '360.00', bank: '20156.00', cash: '0.00', inventoryValue: '10.00', netSales: '1010.00' }),
    Object.freeze({ asOf: '2026-10-05', receivables: '1200.00', payables: '360.00', bank: '19756.00', cash: '0.00', inventoryValue: '10.00', netSales: '1010.00' }),
    Object.freeze({ asOf: '2026-10-06', receivables: '900.00', payables: '360.00', bank: '20056.00', cash: '0.00', inventoryValue: '10.00', netSales: '1010.00' }),
  ]),
  beforeAdjustment: Object.freeze({ receivables: '900.00', payables: '360.00', bank: '20056.00', cash: '0.00', inventoryValue: '10.00', netSales: '1010.00' }),
  final: Object.freeze({ receivables: '901.23', payables: '360.00', bank: '20056.00', cash: '0.00', inventoryValue: '10.00', netSales: '1011.23' }),
});

export function exactPeriodCents(value) {
  assert.equal(typeof value, 'string');
  assert.match(value, /^-?(?:0|[1-9]\d*)\.\d{2}$/u);
  assert.notEqual(value, '-0.00');
  return BigInt(value.replace('.', ''));
}

export function formatPeriodCents(value) {
  assert.equal(typeof value, 'bigint');
  const sign = value < 0n ? '-' : '', magnitude = value < 0n ? -value : value;
  return `${sign}${magnitude / 100n}.${(magnitude % 100n).toString().padStart(2, '0')}`;
}

const ORIGIN_TYPES = Object.freeze({
  document: { action: 'document.post', entityType: 'document', journalField: 'journalId' },
  'document-reversal': { action: 'document.reverse', entityType: 'document', journalField: 'reversalJournalId' },
  payment: { action: 'payment.post', entityType: 'payment', journalField: 'journalId' },
  'payment-reversal': { action: 'payment.reverse', entityType: 'payment', journalField: 'reversalJournalId' },
  transfer: { action: 'transfer.post', entityType: 'transfer', journalField: 'journalId' },
  refund: { action: 'refund.post', entityType: 'refund', journalField: 'journalId' },
});
const STOCK_ORIGIN_ACTIONS = Object.freeze({
  supplierStockReceipt: 'stock.receipt.post', customerStockReceipt: 'stock.receipt.post',
  supplierReturn: 'stock.supplier-return.post', customerDelivery: 'stock.delivery.post', customerReturn: 'stock.return.post',
});

/** Original and inverse DTOs retain both IDs; only the typed creation claim is an origin. */
export function selectPeriodAuditOrigin(vector, audit) {
  if (vector.sourceType === 'opening') return null; // Explicit seeded foundation.
  assert.ok(vector.origin && typeof vector.origin.action === 'string' && typeof vector.origin.entityType === 'string');
  assert.ok(['journalId', 'reversalJournalId'].includes(vector.origin.journalField));
  const matches = audit.filter(row => row.action === vector.origin.action && row.entityType === vector.origin.entityType &&
    row.entityId === vector.sourceId && row.payload?.id === vector.sourceId && row.payload?.[vector.origin.journalField] === vector.journalId);
  assert.equal(matches.length, 1, `One exact typed audit origin: ${vector.key}`);
  return matches[0];
}

// Command amounts, not output amounts, define each journal movement. Bindings
// supply opaque IDs only. No monetary field in a returned receipt is an oracle.
export function buildExpectedPeriodJournalVectors(bindings, { transfers = true, adjustment = false } = {}) {
  const descriptors = [
    ['opening', '2026-01-01', 'opening', [line('102', '20000.00', '0.00', null, 'demo-bank'), line('500', '0.00', '20000.00')]],
    ['sale', '2026-10-01', 'document', [line('120', '1200.00', '0.00', 'demo-customer'), line('600', '0.00', '1000.00'), line('391', '0.00', '200.00')]],
    ['purchase', '2026-10-01', 'document', [line('740', '500.00', '0.00'), line('191', '100.00', '0.00'), line('320', '0.00', '600.00', 'demo-supplier')]],
    ['receipt', '2026-10-02', 'payment', [line('102', '400.00', '0.00', null, 'demo-bank'), line('120', '0.00', '400.00', 'demo-customer')]],
    ['supplierPayment', '2026-10-02', 'payment', [line('320', '250.00', '0.00', 'demo-supplier'), line('102', '0.00', '250.00', null, 'demo-bank')]],
    ['supplierStockPurchase', '2026-10-01', 'document', [line('159', '10.00', '0.00'), line('191', '2.00', '0.00'), line('320', '0.00', '12.00', 'demo-supplier')]],
    ['supplierStockReceipt', '2026-10-02', 'stock-movement', [line('153', '10.00', '0.00'), line('159', '0.00', '10.00')]],
    ['supplierStockPayment', '2026-10-02', 'payment', [line('320', '12.00', '0.00', 'demo-supplier'), line('102', '0.00', '12.00', null, 'demo-bank')]],
    ['supplierReturn', '2026-10-03', 'stock-movement', [line('320', '6.00', '0.00', 'demo-supplier'), line('191', '0.00', '1.00'), line('153', '0.00', '5.00')]],
    ['supplierRefund', '2026-10-04', 'refund', [line('102', '6.00', '0.00', null, 'demo-bank'), line('320', '0.00', '6.00', 'demo-supplier')]],
    ['customerStockPurchase', '2026-10-01', 'document', [line('159', '10.00', '0.00'), line('320', '0.00', '10.00', 'demo-supplier')]],
    ['customerStockReceipt', '2026-10-01', 'stock-movement', [line('153', '10.00', '0.00'), line('159', '0.00', '10.00')]],
    ['customerSale', '2026-10-01', 'document', [line('120', '24.00', '0.00', 'demo-customer'), line('600', '0.00', '20.00'), line('391', '0.00', '4.00')]],
    ['customerReceipt', '2026-10-02', 'payment', [line('102', '24.00', '0.00', null, 'demo-bank'), line('120', '0.00', '24.00', 'demo-customer')]],
    ['customerDelivery', '2026-10-02', 'stock-movement', [line('621', '10.00', '0.00'), line('153', '0.00', '10.00')]],
    ['customerReturn', '2026-10-03', 'stock-movement', [line('153', '5.00', '0.00'), line('621', '0.00', '5.00'), line('600', '10.00', '0.00'), line('391', '2.00', '0.00'), line('120', '0.00', '12.00', 'demo-customer')]],
    ['customerRefund', '2026-10-04', 'refund', [line('120', '12.00', '0.00', 'demo-customer'), line('102', '0.00', '12.00', null, 'demo-bank')]],
    ['receiptInverse', '2026-10-05', 'payment-reversal', [line('102', '0.00', '400.00', null, 'demo-bank'), line('120', '400.00', '0.00', 'demo-customer')], 'receipt'],
    ['replacementReceipt', '2026-10-06', 'payment', [line('102', '300.00', '0.00', null, 'demo-bank'), line('120', '0.00', '300.00', 'demo-customer')]],
    ['cancelledSale', '2026-10-07', 'document', [line('120', '7.00', '0.00', 'demo-customer'), line('600', '0.00', '7.00')]],
    ['cancelledSaleInverse', '2026-10-08', 'document-reversal', [line('120', '0.00', '7.00', 'demo-customer'), line('600', '7.00', '0.00')], 'cancelledSale'],
  ];
  if (transfers) descriptors.push(
    ['transferOut', '2026-12-30', 'transfer', [line('100', '7.00', '0.00', null, 'demo-cash'), line('102', '0.00', '7.00', null, 'demo-bank')]],
    ['transferBack', '2026-12-30', 'transfer', [line('102', '7.00', '0.00', null, 'demo-bank'), line('100', '0.00', '7.00', null, 'demo-cash')]],
  );
  if (adjustment) descriptors.push(['adjustmentSale', '2026-12-30', 'document', [line('120', '1.23', '0.00', 'demo-customer'), line('600', '0.00', '1.23')]]);
  const seen = new Set();
  return descriptors.map(([key, date, sourceType, lines, inverseOf]) => {
    const binding = bindings[key];
    assert.ok(binding && typeof binding.id === 'string' && binding.id.length && typeof binding.journalId === 'string' && binding.journalId.length, `Missing opaque source binding: ${key}`);
    assert.equal(seen.has(binding.journalId), false, `Duplicate journal binding: ${key}`); seen.add(binding.journalId);
    const debit = lines.reduce((sum, row) => sum + exactPeriodCents(row.debit), 0n);
    assert.equal(debit, lines.reduce((sum, row) => sum + exactPeriodCents(row.credit), 0n)); assert.ok(debit > 0n);
    const origin = sourceType === 'opening' ? null : sourceType === 'stock-movement' ?
      { action: STOCK_ORIGIN_ACTIONS[key], entityType: 'stock-movement', journalField: 'journalId' } : ORIGIN_TYPES[sourceType];
    if (origin) assert.equal(typeof origin.action, 'string', `A literal source creation action is required: ${key}`);
    return { key, companyId: COMPANY, journalId: binding.journalId, date, sourceType, sourceId: binding.id,
      reversalOf: inverseOf ? bindings[inverseOf].journalId : null,
      origin: origin ? { ...origin } : null,
      lines: lines.map((row, index) => ({ lineNo: index + 1, ...row })) };
  });
}

export function expectedPeriodAccountBalances(vectors, asOf) {
  const totals = new Map();
  for (const vector of vectors) if (vector.date <= asOf) for (const row of vector.lines) {
    const key = `${row.accountCode}|${row.partyId ?? ''}|${row.cashAccountId ?? ''}`;
    totals.set(key, (totals.get(key) ?? 0n) + exactPeriodCents(row.debit) - exactPeriodCents(row.credit));
  }
  return Object.fromEntries([...totals].sort(([a], [b]) => a.localeCompare(b)).map(([key, value]) => [key, formatPeriodCents(value)]));
}

export function normalizePeriodAcceptanceArguments(args) {
  if (!Array.isArray(args) || args.length !== 2 || args[0] !== '--out' || typeof args[1] !== 'string' || !args[1].length || args[1] !== args[1].trim()) {
    throw new Error('Usage: node scripts/period-acceptance.mjs --out NEW_DIRECTORY');
  }
  return { out: resolve(args[1]) };
}

export function periodTableHashes(service) {
  const tables = service.db.prepare("SELECT name FROM sqlite_schema WHERE type='table' ORDER BY name").all().map(row => row.name);
  const values = tables.map(table => {
    const statement = service.db.prepare(`SELECT * FROM "${table.replaceAll('"', '""')}"`); statement.setReadBigInts(true);
    const rows = stable(statement.all());
    return [table, { count: rows.length, sha256: hash(json(rows)) }];
  });
  const schema = { userVersion: service.db.prepare('PRAGMA user_version').get().user_version,
    catalogSha256: hash(json(service.db.prepare('SELECT type,name,tbl_name,sql FROM sqlite_schema ORDER BY type,name,tbl_name').all())) };
  return { schema, tables: Object.fromEntries(values), sha256: hash(json({ schema, values })) };
}

/** A runnable combined acceptance scenario, never a migration or live close. */
export async function runPeriodAcceptance({ out }) {
  assert.ok(typeof out === 'string' && isAbsolute(out), 'An absolute new output directory is required');
  out = resolve(out);
  assert.equal(existsSync(out), false, 'Output must not exist; existing evidence is preserved');
  mkdirSync(dirname(out), { recursive: true });
  mkdirSync(out);
  mkdirSync(join(out, 'proofs'));
  const startedAt = new Date().toISOString(), started = process.hrtime.bigint(), checks = [], failures = [], commands = [], checkpoints = [], proofs = {};
  const runtime = mkdtempSync(join(tmpdir(), PREFIX)), services = new Set();
  let service, currentCheck = 'initialization', cleanupSucceeded = false, archivedRuntime = false, resourcesBefore, resourcesAfter;
  const write = (name, value) => writeFileSync(join(out, name), JSON.stringify(value, null, 2) + '\n', { encoding: 'utf8', flag: 'wx' });
  const open = file => { const app = new FinanceService(file); services.add(app); return app; };
  const close = app => { app.close(); services.delete(app); };
  const check = (name, run) => {
    currentCheck = name; const before = process.hrtime.bigint();
    const evidence = run(); checks.push({ name, ok: true, durationMs: Number(process.hrtime.bigint() - before) / 1e6, evidence: evidence ?? {} });
  };
  try {
    resourcesBefore = await checkResources();
    if (resourcesBefore.freeRAMBytes < 4 * 1024 ** 3 || resourcesBefore.cpuPercent >= 75) {
      throw Object.assign(new Error('Resource gate requires at least 4 GiB free RAM and CPU below 75%; no heavy acceptance work started.'), { code: 'RESOURCE_GATED' });
    }
    service = open(join(runtime, 'source.sqlite')); service.seedDemo();
    const admin = service.getUser('admin-user'), accountant = service.getUser('accountant-user'), viewer = service.getUser('viewer-user'), outsider = service.getUser('outsider-user');
    const read = (resource, params = {}, actor = admin, app = service) => app.read(actor, COMPANY, resource, params);
    let sequence = 0;
    const command = (action, input, key = `period-${++sequence}`, actor = admin, app = service) => {
      const receipt = app.command(actor, COMPANY, action, input, key); commands.push({ action, input, key, actorId: actor.id, receipt }); return receipt;
    };
    const rejection = (name, run, expected) => {
      const before = periodTableHashes(service); let caught;
      try { run(); } catch (error) { caught = error; }
      assert.ok(caught, `${name} must reject`);
      if (typeof expected === 'string') assert.equal(caught.code, expected, caught.message);
      else assert.match(caught.message, expected);
      const after = periodTableHashes(service); assert.deepEqual(after, before, `${name} changed stored tables`);
      checkpoints.push({ name, unchanged: true, before, after, rejection: { name: caught.name, code: caught.code ?? null, message: caught.message } });
      return caught;
    };
    const period = read('periods').find(row => row.id === 'demo-company-2026');
    check('existing 2026 synthetic period and fresh role/tenant authorization', () => {
      assert.deepEqual([period?.start, period?.end, period?.status], ['2026-01-01', END, 'open']);
      rejection('viewer cannot post even with forged admin role', () => command('transfer.post', { fromCashAccountId: 'demo-bank', toCashAccountId: 'demo-cash', amount: '1', reference: 'Synthetic denied transfer', date: '2026-10-01' }, 'period-forged-role', { ...viewer, role: 'admin' }), 'FORBIDDEN');
      rejection('foreign tenant cannot inspect company source', () => read('overview', {}, outsider), 'FORBIDDEN');
      return { periodId: period.id, exactEnd: END, syntheticOnly: true };
    });
    const document = (kind, number, price, taxRate, date = '2026-10-01', productId, quantity = '1') => command('document.post', {
      kind, number, partyId: kind === 'sale' ? 'demo-customer' : 'demo-supplier', date, dueDate: END,
      lines: [{ description: 'Synthetic period acceptance ' + number, quantity, unitPrice: price, taxRate, ...(productId ? { productId } : {}) }],
    });
    const pay = (source, amount, number, date = '2026-10-02', key) => command('payment.post', { documentId: source.id, cashAccountId: 'demo-bank', amount, number, date }, key);
    const stockReceipt = (source, date, number) => command('stock.receipt.post', { documentId: source.id, number, date, lines: [{ documentLineId: source.lines[0].id, quantity: '2' }] });
    const bindings = { opening: { id: 'demo-bank', journalId: 'demo-opening-journal' } };
    let firstReceiptInput, firstReceiptKey;
    check('commanded sales, purchases, stock returns, refunds and exact inverse sources', () => {
      bindings.sale = document('sale', 'PERIOD-SALE', '1000', '20');
      bindings.purchase = document('purchase', 'PERIOD-PURCHASE', '500', '20');
      firstReceiptInput = { documentId: bindings.sale.id, cashAccountId: 'demo-bank', amount: '400', number: 'PERIOD-RECEIPT', date: '2026-10-02' }; firstReceiptKey = 'period-original-receipt';
      bindings.receipt = command('payment.post', firstReceiptInput, firstReceiptKey);
      bindings.supplierPayment = pay(bindings.purchase, '250', 'PERIOD-SUPPLIER-PAYMENT');
      const supplierProduct = command('product.create', { code: 'PERIOD-SUPPLIER-STOCK', name: 'Synthetic supplier period stock', unit: 'adet' });
      bindings.supplierStockPurchase = document('purchase', 'PERIOD-SUPPLIER-STOCK-BUY', '5', '20', '2026-10-01', supplierProduct.id, '2');
      bindings.supplierStockReceipt = stockReceipt(bindings.supplierStockPurchase, '2026-10-02', 'PERIOD-SUPPLIER-STOCK-RECEIPT');
      bindings.supplierStockPayment = pay(bindings.supplierStockPurchase, '12', 'PERIOD-SUPPLIER-STOCK-PAYMENT');
      bindings.supplierReturn = command('stock.supplier-return.post', { receiptId: bindings.supplierStockReceipt.id, number: 'PERIOD-SUPPLIER-RETURN', date: '2026-10-03', reason: 'Synthetic returned supplier unit', lines: [{ receiptLineId: bindings.supplierStockReceipt.lines[0].id, quantity: '1' }] });
      const customerProduct = command('product.create', { code: 'PERIOD-CUSTOMER-STOCK', name: 'Synthetic customer period stock', unit: 'adet' });
      bindings.customerStockPurchase = document('purchase', 'PERIOD-CUSTOMER-STOCK-BUY', '5', '0', '2026-10-01', customerProduct.id, '2');
      bindings.customerStockReceipt = stockReceipt(bindings.customerStockPurchase, '2026-10-01', 'PERIOD-CUSTOMER-STOCK-RECEIPT');
      bindings.customerSale = document('sale', 'PERIOD-CUSTOMER-STOCK-SALE', '10', '20', '2026-10-01', customerProduct.id, '2');
      bindings.customerReceipt = pay(bindings.customerSale, '24', 'PERIOD-CUSTOMER-RECEIPT');
      bindings.customerDelivery = command('stock.delivery.post', { documentId: bindings.customerSale.id, number: 'PERIOD-CUSTOMER-DELIVERY', date: '2026-10-02', lines: [{ documentLineId: bindings.customerSale.lines[0].id, quantity: '2' }] });
      bindings.customerReturn = command('stock.return.post', { deliveryId: bindings.customerDelivery.id, number: 'PERIOD-CUSTOMER-RETURN', date: '2026-10-03', reason: 'Synthetic returned customer unit', lines: [{ deliveryLineId: bindings.customerDelivery.lines[0].id, quantity: '1' }] });
      const refund = (source, returned, amount, number) => command('refund.post', { documentId: source.id, returnId: returned.id, cashAccountId: 'demo-bank', amount, number, date: '2026-10-04', reason: 'Synthetic source-bound refund' });
      bindings.supplierRefund = refund(bindings.supplierStockPurchase, bindings.supplierReturn, '6', 'PERIOD-SUPPLIER-REFUND');
      bindings.customerRefund = refund(bindings.customerSale, bindings.customerReturn, '12', 'PERIOD-CUSTOMER-REFUND');
      const inverse = command('payment.reverse', { id: bindings.receipt.id, date: '2026-10-05', reason: 'Synthetic inverse before replacement' });
      bindings.receiptInverse = { id: bindings.receipt.id, journalId: inverse.reversalJournalId };
      bindings.replacementReceipt = pay(bindings.sale, '300', 'PERIOD-REPLACEMENT-RECEIPT', '2026-10-06');
      bindings.cancelledSale = document('sale', 'PERIOD-CANCELLED-SALE', '7', '0', '2026-10-07');
      const cancelled = command('document.reverse', { id: bindings.cancelledSale.id, date: '2026-10-08', reason: 'Synthetic cancelled invoice source' });
      bindings.cancelledSaleInverse = { id: bindings.cancelledSale.id, journalId: cancelled.reversalJournalId };
      for (const [receipt, source, returned] of [[bindings.supplierRefund, bindings.supplierStockPurchase, bindings.supplierReturn], [bindings.customerRefund, bindings.customerSale, bindings.customerReturn]]) {
        assert.equal(receipt.documentId, source.id); assert.equal(receipt.returnId, returned.id);
        assert.equal(receipt.sourceJournalId, source.journalId); assert.equal(receipt.sourceReturnJournalId, returned.journalId);
      }
      assert.equal(bindings.supplierReturn.receiptId, bindings.supplierStockReceipt.id);
      assert.equal(bindings.supplierReturn.lines[0].receiptLineId, bindings.supplierStockReceipt.lines[0].id);
      assert.equal(bindings.customerReturn.deliveryId, bindings.customerDelivery.id);
      assert.equal(bindings.customerReturn.lines[0].deliveryLineId, bindings.customerDelivery.lines[0].id);
      proofs.products = { supplierProduct, customerProduct };
      return { commandCount: commands.length, customerRefund: '12.00', supplierRefund: '6.00', explicitInverseSources: 2 };
    });
    let vectors = buildExpectedPeriodJournalVectors(bindings, { transfers: false });
    const assertJournals = () => {
      const journals = read('journals'); assert.equal(journals.length, vectors.length);
      for (const vector of vectors) {
        const actual = read('journal', { id: vector.journalId });
        for (const field of ['companyId', 'date', 'sourceType', 'sourceId', 'reversalOf']) assert.equal(actual[field], vector[field], `${vector.key}:${field}`);
        assert.deepEqual(actual.lines.map(row => Object.fromEntries(['lineNo', 'accountCode', 'debit', 'credit', 'partyId', 'cashAccountId'].map(key => [key, row[key]]))), vector.lines, `Literal journal lines: ${vector.key}`);
        assert.equal(new Set(actual.lines.map(row => row.id)).size, actual.lines.length);
      }
    };
    const assertReports = (expected, asOf) => {
      const overview = read('overview', { asOf }), trial = read('trial-balance', { asOf });
      for (const field of ['receivables', 'payables', 'inventoryValue', 'netSales']) assert.equal(overview[field], expected[field], `${asOf}:${field}`);
      assert.equal(overview.cashBalance, formatPeriodCents(exactPeriodCents(expected.bank) + exactPeriodCents(expected.cash)));
      assert.equal(overview.expenses, '500.00'); assert.equal(overview.costOfGoodsSold, '5.00'); assert.equal(overview.purchaseClearing, '0.00'); assert.equal(overview.valuationVariance, '0.00');
      const bank = read('cash-ledger', { cashAccountId: 'demo-bank', asOf }), cash = read('cash-ledger', { cashAccountId: 'demo-cash', asOf });
      assert.equal(bank.balance, expected.bank);
      assert.equal(cash.balance, expected.cash);
      assert.equal(read('party-ledger', { partyId: 'demo-customer', asOf }).balance, expected.receivables);
      assert.equal(read('party-ledger', { partyId: 'demo-supplier', asOf }).balance, formatPeriodCents(-exactPeriodCents(expected.payables)));
      const independent = expectedPeriodAccountBalances(vectors, asOf);
      assert.equal(independent['120|demo-customer|'], expected.receivables);
      assert.equal(independent['320|demo-supplier|'], formatPeriodCents(-exactPeriodCents(expected.payables)));
      assert.equal(independent['102||demo-bank'], expected.bank);
      assert.equal(independent['153||'], expected.inventoryValue);
      assert.equal(formatPeriodCents(-exactPeriodCents(independent['600||'])), expected.netSales);
      const accounts = new Map();
      for (const [key, value] of Object.entries(independent)) accounts.set(key.split('|')[0], (accounts.get(key.split('|')[0]) ?? 0n) + exactPeriodCents(value));
      for (const row of trial.rows) assert.equal(row.balance, formatPeriodCents(accounts.get(row.accountCode) ?? 0n));
      assert.equal(trial.difference, '0.00'); assert.equal(trial.totalDebit, trial.totalCredit);
      assert.equal(trial.totalDebit, formatPeriodCents(vectors.filter(vector => vector.date <= asOf).flatMap(vector => vector.lines).reduce((sum, row) => sum + exactPeriodCents(row.debit), 0n)));
      return { asOf, expected, actual: { receivables: overview.receivables, payables: overview.payables, bank: bank.balance, cash: cash.balance, inventoryValue: overview.inventoryValue, netSales: overview.netSales }, trialDifference: trial.difference };
    };
    check('literal journal vectors and dated historical reports preserve original and inverse sources', () => {
      const before = periodTableHashes(service); assertJournals();
      proofs.history = PERIOD_ORACLE.history.map(expected => assertReports(expected, expected.asOf));
      assertReports(PERIOD_ORACLE.beforeAdjustment, END);
      const historical = read('document', { id: bindings.sale.id, asOf: '2026-10-03' });
      assert.equal(historical.outstanding, '800.00'); assert.equal(historical.payments.length, 1); assert.equal(historical.payments[0].reversalDate, null);
      const current = read('payment', { id: bindings.receipt.id, asOf: END }); assert.equal(current.status, 'reversed');
      assert.deepEqual(periodTableHashes(service), before);
      checkpoints.push({ name: 'all dated journal/report reads', unchanged: true, before, after: periodTableHashes(service) });
      return { journals: vectors.length, historicalCuts: PERIOD_ORACLE.history.length, literalOracle: PERIOD_ORACLE.beforeAdjustment };
    });
    check('historic idempotent receipt replay and changed-body conflict do not repaint inverse state', () => {
      const before = periodTableHashes(service);
      assert.deepEqual(command('payment.post', firstReceiptInput, firstReceiptKey), bindings.receipt);
      assert.equal(read('payment', { id: bindings.receipt.id }).status, 'reversed'); assert.deepEqual(periodTableHashes(service), before);
      rejection('same receipt key with changed amount', () => command('payment.post', { ...firstReceiptInput, amount: '401' }, firstReceiptKey), 'IDEMPOTENCY_CONFLICT');
      return { originalKey: firstReceiptKey, historicStatus: bindings.receipt.status, currentStatus: 'reversed' };
    });
    const preview = (kind, targetId, asOf = END) => {
      const value = read('reconciliation-preview', { kind, targetId, asOf }), expectedRows = [], audit = read('audit');
      for (const vector of vectors) if (vector.date <= asOf) {
        const origin = selectPeriodAuditOrigin(vector, audit);
        const journal = read('journal', { id: vector.journalId, asOf });
        for (const row of vector.lines) if ((kind === 'party' ? row.partyId : row.cashAccountId) === targetId) {
          expectedRows.push({ id: journal.lines.find(item => item.lineNo === row.lineNo).id, journalId: vector.journalId,
            date: vector.date, sourceType: vector.sourceType, sourceId: vector.sourceId, reversalOf: vector.reversalOf,
            sourceAuditId: origin ? origin.id : null, ...row });
        }
      }
      const fields = ['id', 'journalId', 'date', 'sourceType', 'sourceId', 'reversalOf', 'sourceAuditId', 'lineNo', 'accountCode', 'debit', 'credit', 'partyId', 'cashAccountId'];
      assert.deepEqual(stable(value.rows.map(row => Object.fromEntries(fields.map(key => [key, row[key]])))), stable(expectedRows));
      assert.equal(new Set(value.rows.map(row => row.id)).size, expectedRows.length);
      let running = 0n;
      for (const row of value.rows) { running += exactPeriodCents(row.debit) - exactPeriodCents(row.credit); assert.equal(row.balance, formatPeriodCents(running)); }
      assert.equal(value.balance, formatPeriodCents(expectedRows.reduce((sum, row) => sum + exactPeriodCents(row.debit) - exactPeriodCents(row.credit), 0n)));
      return value;
    };
    const create = (kind, targetId, declaredBalance, asOf = END, actor = admin, key) => {
      const snapshot = preview(kind, targetId, asOf);
      return command('reconciliation.create', { kind, targetId, declaredBalance, asOf, expectedSnapshot: snapshot.sourceDigest, reason: 'Synthetic independent declared balance' }, key, actor);
    };
    const confirm = (record, key) => command('reconciliation.confirm', { id: record.id, expectedSnapshot: record.sourceDigest, reason: 'Synthetic exact-source confirmation' }, key);
    const voidRecord = record => command('reconciliation.void', { id: record.id, reason: 'Synthetic stale review withdrawn' });
    const readiness = () => read('period-readiness', { id: period.id });
    let midRecord, midInput, midKey, staleBank;
    check('mid-period review cannot replace exact year end and old closure is rejected', () => {
      const initial = readiness(); assert.equal(initial.ready, false);
      rejection('old close bypass', () => command('period.close', { id: period.id }), 'REVIEW_REQUIRED');
      midKey = 'period-accountant-mid-review';
      const midPreview = preview('cash', 'demo-bank', '2026-12-30');
      midInput = { kind: 'cash', targetId: 'demo-bank', asOf: '2026-12-30', declaredBalance: '20056.00', expectedSnapshot: midPreview.sourceDigest, reason: 'Synthetic mid-period bank declaration' };
      midRecord = command('reconciliation.create', midInput, midKey, accountant); confirm(midRecord);
      assert.equal(readiness().ready, false);
      rejection('close before exact-end confirmations', () => command('period.review-close', { id: period.id, reason: 'Synthetic unready closure attempt', expectedSnapshot: readiness().snapshotId }), 'PERIOD_NOT_READY');
      return { midAsOf: midRecord.asOf, exactEnd: END, midRecordId: midRecord.id, ready: false };
    });
    check('zero-net cash events stale source review without changing its exact balance', () => {
      const before = preview('cash', 'demo-bank'); staleBank = create('cash', 'demo-bank', '20056.00');
      bindings.transferOut = command('transfer.post', { fromCashAccountId: 'demo-bank', toCashAccountId: 'demo-cash', amount: '7', reference: 'Synthetic zero-net outward', date: '2026-12-30' });
      bindings.transferBack = command('transfer.post', { fromCashAccountId: 'demo-cash', toCashAccountId: 'demo-bank', amount: '7', reference: 'Synthetic zero-net return', date: '2026-12-30' });
      vectors = buildExpectedPeriodJournalVectors(bindings);
      const after = preview('cash', 'demo-bank'); assert.equal(before.balance, '20056.00'); assert.equal(after.balance, before.balance); assert.notEqual(after.sourceDigest, before.sourceDigest);
      assert.equal(read('reconciliation', { id: staleBank.id }).freshness.isCurrent, false);
      rejection('equal net still rejects stale confirmation', () => confirm(staleBank), 'RECONCILIATION_STALE');
      assert.deepEqual(read('reconciliation', { id: staleBank.id }).sourceSnapshot.rows, before.rows);
      voidRecord(staleBank);
      return { beforeDigest: before.sourceDigest, afterDigest: after.sourceDigest, unchangedBalance: after.balance, addedSourceRows: after.rows.length - before.rows.length };
    });
    const records = [];
    let readyBeforeAdjustment;
    check('four exact-end declarations include zero-net cash and signed supplier balances', () => {
      const targets = [['cash', 'demo-bank', '20056.00'], ['cash', 'demo-cash', '0.00'], ['party', 'demo-customer', '900.00'], ['party', 'demo-supplier', '-360.00']];
      const required = readiness().requirements.map(row => `${row.kind}:${row.targetId}`).sort();
      assert.deepEqual(required, targets.map(([kind, targetId]) => `${kind}:${targetId}`).sort());
      for (const [kind, targetId, declared] of targets) { const record = create(kind, targetId, declared); assert.equal(record.difference, '0.00'); assert.equal(record.asOf, END); confirm(record); records.push(record); }
      readyBeforeAdjustment = readiness(); assert.equal(readyBeforeAdjustment.ready, true); assert.deepEqual(readyBeforeAdjustment.blockers, []);
      const zero = readyBeforeAdjustment.requirements.find(row => row.targetId === 'demo-cash'); assert.equal(zero.ledgerBalance, '0.00'); assert.equal(zero.sourceRowCount, 2);
      return { requirements: readyBeforeAdjustment.requirements, initialSnapshotId: readyBeforeAdjustment.snapshotId };
    });
    check('later recorded backdated source invalidates readiness until explicit current review', () => {
      bindings.adjustmentSale = document('sale', 'PERIOD-BACKDATED-ADJUSTMENT', '1.23', '0', '2026-12-30');
      vectors = buildExpectedPeriodJournalVectors(bindings, { adjustment: true });
      rejection('old ready view after backdated source', () => command('period.review-close', { id: period.id, reason: 'Synthetic stale ready view', expectedSnapshot: readyBeforeAdjustment.snapshotId }), 'PERIOD_REVIEW_STALE');
      const current = readiness(); assert.equal(current.ready, false); assert.ok(current.blockers.some(row => row.code === 'RECONCILIATION_STALE' && row.targetId === 'demo-customer'));
      const oldCustomer = records.find(row => row.targetId === 'demo-customer'); voidRecord(oldCustomer);
      const replacement = create('party', 'demo-customer', '901.23'); confirm(replacement); records.push(replacement);
      assert.equal(readiness().ready, true);
      proofs.beforeClose = readiness(); proofs.finalReports = assertReports(PERIOD_ORACLE.final, END); assertJournals();
      return { oldSnapshotId: readyBeforeAdjustment.snapshotId, currentSnapshotId: proofs.beforeClose.snapshotId, literalFinalOracle: PERIOD_ORACLE.final };
    });
    let closeInput, closeKey, closed;
    check('administrator closes exact current review with immutable evidence and repeatable receipt', () => {
      closeInput = { id: period.id, reason: 'Synthetic period acceptance completed', expectedSnapshot: readiness().snapshotId }; closeKey = 'period-acceptance-close';
      rejection('accountant cannot close current reviewed period', () => command('period.review-close', closeInput, 'period-accountant-close-denied', accountant), 'FORBIDDEN');
      closed = command('period.review-close', closeInput, closeKey); assert.equal(closed.status, 'closed');
      assert.equal(closed.review.readinessDigest, closeInput.expectedSnapshot); assert.equal(closed.review.readinessSnapshot.ready, true);
      assert.equal(closed.review.readinessSnapshot.requirements.length, 4); assert.equal(closed.review.readinessSnapshot.end, END);
      const before = periodTableHashes(service); assert.deepEqual(command('period.review-close', closeInput, closeKey), closed); assert.deepEqual(periodTableHashes(service), before);
      assert.equal(read('document', { id: bindings.sale.id }).outstanding, '900.00', 'Open receivables remain disclosed; close creates no settlement');
      return { periodId: closed.id, closeReviewId: closed.review.id, finalReadinessDigest: closed.review.readinessDigest, openDocumentInformation: proofs.beforeClose.information };
    });
    check('closed period rejects new financial writes and native immutable proofs remain intact', () => {
      rejection('new financial posting after close', () => document('sale', 'PERIOD-CLOSED-WRITE', '1', '0'), 'PERIOD_CLOSED');
      rejection('payment inverse after close', () => command('payment.reverse', { id: bindings.replacementReceipt.id, date: END, reason: 'Synthetic closed inverse attempt' }), 'PERIOD_CLOSED');
      rejection('new reconciliation after close', () => create('cash', 'demo-bank', '20056.00'), 'PERIOD_CLOSED');
      rejection('closed period cannot reopen', () => service.db.prepare("UPDATE periods SET status='open' WHERE id=?").run(period.id), /PERIOD_CLOSED/u);
      rejection('close review cannot update', () => service.db.prepare('UPDATE period_close_reviews SET reason=? WHERE id=?').run('Synthetic prohibited mutation', closed.review.id), /PERIOD_REVIEW_IMMUTABLE/u);
      rejection('close review cannot delete', () => service.db.prepare('DELETE FROM period_close_reviews WHERE id=?').run(closed.review.id), /PERIOD_REVIEW_IMMUTABLE/u);
      rejection('posted journal line cannot mutate', () => service.db.prepare('UPDATE journal_lines SET debit=debit+1 WHERE journal_id=?').run(bindings.sale.journalId), /POSTED_JOURNAL_IMMUTABLE/u);
      assert.equal(service.db.prepare('SELECT COUNT(*) AS n FROM period_close_reviews WHERE period_id=?').get(period.id).n, 1);
      return { protectedOperations: 7, periodClosed: true, reviewCount: 1 };
    });
    check('fresh authority precedes historical idempotent review replay after membership revocation', () => {
      service.accessCommand(admin, 'membership.set', { id: accountant.id, companyId: COMPANY, granted: false, expectedRevision: accountant.revision, reason: 'Synthetic post-close authorization acceptance' }, 'period-revoke-accountant');
      rejection('stale actor cannot replay old allowed key', () => command('reconciliation.create', midInput, midKey, accountant), 'UNAUTHENTICATED');
      rejection('fresh revoked actor cannot replay old allowed key', () => command('reconciliation.create', midInput, midKey, service.getUser(accountant.id)), 'FORBIDDEN');
      assert.equal(service.verifyAll().ok, true);
      return { actorId: accountant.id, historicReviewId: midRecord.id, currentCompanyAccess: false };
    });
    check('all closed source reads are pure and installation verifier agrees with literal oracle', () => {
      const before = periodTableHashes(service); assertJournals(); assertReports(PERIOD_ORACLE.final, END);
      for (const expected of PERIOD_ORACLE.history) assertReports(expected, expected.asOf);
      for (const record of records) read('reconciliation', { id: record.id });
      const current = readiness(); assert.equal(current.status, 'closed'); assert.ok(current.blockers.some(row => row.code === 'PERIOD_CLOSED'));
      const integrity = service.verifyAll(); assert.equal(integrity.ok, true);
      const after = periodTableHashes(service); assert.deepEqual(after, before);
      checkpoints.push({ name: 'closed records/reports/verifier reads', unchanged: true, before, after }); proofs.integrity = integrity;
      return { allTableHash: after.sha256, tables: Object.keys(after.tables).length, literalFinalOracle: PERIOD_ORACLE.final };
    });
    let backup;
    check('verified synthetic backup restores every table and exact historical/close receipts', () => {
      const before = periodTableHashes(service); backup = createBackup(service, { directory: join(runtime, 'backups') });
      assert.deepEqual(periodTableHashes(service), before); assert.equal(fileHash(backup.backupPath), backup.sha256);
      const manifestHash = fileHash(backup.manifestPath), restoredPath = join(runtime, 'restored.sqlite');
      const result = restoreBackup({ backupPath: backup.backupPath, manifestPath: backup.manifestPath, targetPath: restoredPath }); assert.equal(result.ok, true); assert.equal(result.migrated, false);
      const restored = open(restoredPath), restoredAdmin = restored.getUser('admin-user');
      assert.deepEqual(periodTableHashes(restored), before);
      assert.deepEqual(restored.read(restoredAdmin, COMPANY, 'audit'), read('audit'));
      assert.deepEqual(restored.command(restoredAdmin, COMPANY, 'period.review-close', closeInput, closeKey), closed);
      assert.deepEqual(restored.command(restoredAdmin, COMPANY, 'payment.post', firstReceiptInput, firstReceiptKey), bindings.receipt);
      assert.deepEqual(periodTableHashes(restored), before);
      const final = restored.read(restoredAdmin, COMPANY, 'overview', { asOf: END });
      assert.equal(final.receivables, '901.23'); assert.equal(final.payables, '360.00'); assert.equal(final.cashBalance, '20056.00'); assert.equal(final.inventoryValue, '10.00');
      assert.equal(restored.verifyAll().ok, true); close(restored);
      assert.equal(fileHash(backup.backupPath), backup.sha256); assert.equal(fileHash(backup.manifestPath), manifestHash); assert.deepEqual(periodTableHashes(service), before);
      proofs.backup = { id: backup.id, sha256: backup.sha256, manifestSha256: manifestHash, restoredAllTableHash: before.sha256, sourceSchemaVersion: result.sourceSchemaVersion, restoredSchemaVersion: result.restoredSchemaVersion };
      return proofs.backup;
    });
    check('existing restore target and corrupt snapshot refuse without overwrites or residual targets', () => {
      const sentinelPath = join(runtime, 'operator-owned.sqlite'), sentinel = Buffer.from('Synthetic existing operator target must remain byte identical.');
      writeFileSync(sentinelPath, sentinel, { flag: 'wx' });
      assert.throws(() => restoreBackup({ backupPath: backup.backupPath, manifestPath: backup.manifestPath, targetPath: sentinelPath }), /already|zaten/u);
      assert.deepEqual(readFileSync(sentinelPath), sentinel);
      const damagedDirectory = join(runtime, 'corrupt'); mkdirSync(damagedDirectory);
      const damagedPath = join(damagedDirectory, basename(backup.backupPath)), damagedManifest = damagedPath + '.manifest.json';
      const bytes = Buffer.from(readFileSync(backup.backupPath)); bytes[bytes.length - 1] ^= 0xff;
      writeFileSync(damagedPath, bytes, { flag: 'wx' }); writeFileSync(damagedManifest, readFileSync(backup.manifestPath), { flag: 'wx' });
      const damagedHash = fileHash(damagedPath), rejectedTarget = join(runtime, 'rejected-corrupt.sqlite'), before = periodTableHashes(service);
      assert.throws(() => restoreBackup({ backupPath: damagedPath, manifestPath: damagedManifest, targetPath: rejectedTarget }), /SHA256/u);
      for (const file of [rejectedTarget, rejectedTarget + '-wal', rejectedTarget + '-shm']) assert.equal(existsSync(file), false);
      assert.equal(fileHash(damagedPath), damagedHash); assert.equal(fileHash(backup.backupPath), backup.sha256); assert.deepEqual(periodTableHashes(service), before);
      return { existingSentinelSha256: fileHash(sentinelPath), damagedSourceSha256: damagedHash, survivingRejectedTargetFiles: 0 };
    });
    proofs.oracleJournals = vectors;
    proofs.finalTableHashes = periodTableHashes(service);
    proofs.closeReceipt = closed;
  } catch (error) {
    failures.push({ check: currentCheck, name: error.name, code: error.code ?? null, message: error.message, stack: error.stack });
    checks.push({ name: currentCheck, ok: false });
  } finally {
    for (const app of [...services]) { try { close(app); } catch (error) { failures.push({ check: 'close owned service', message: error.message }); } }
    try {
      cpSync(runtime, join(out, 'runtime'), { recursive: true, force: false, errorOnExist: true }); archivedRuntime = true;
      assert.equal(dirname(resolve(runtime)), resolve(tmpdir())); assert.ok(basename(runtime).startsWith(PREFIX));
      rmSync(runtime, { recursive: true, force: true }); cleanupSucceeded = true;
    } catch (error) { failures.push({ check: 'archive owned synthetic runtime', message: error.message, retainedRuntime: runtime }); }
  }
  write('proofs/commands.json', commands);
  write('proofs/checkpoints.json', checkpoints);
  write('proofs/acceptance.json', proofs);
  resourcesAfter = await checkResources();
  const result = { ok: failures.length === 0 && checks.length === 14 && checks.every(item => item.ok), checks,
    metrics: { durationMs: Number(process.hrtime.bigint() - started) / 1e6, commandedReceiptCount: commands.length, successfulChecks: checks.filter(item => item.ok).length, rejectedWritesOrReadsWithAllTableHashProof: checkpoints.filter(item => item.rejection).length, historicalCuts: PERIOD_ORACLE.history.length, journalCount: proofs.oracleJournals?.length ?? null, tableCount: proofs.finalTableHashes ? Object.keys(proofs.finalTableHashes.tables).length : null, resourcesBefore, resourcesAfter,
      resourceGate: { minimumFreeRAMBytes: 4 * 1024 ** 3, maximumCPUPercentExclusive: 75 } },
    scope: { syntheticOnly: true, companyId: COMPANY, exactPeriodEnd: END, currency: 'TRY', operation: 'isolated synthetic period review and restore acceptance', realData: false, externalServices: false, existingAppPolicyChanged: false, productionCapacityClaim: false },
    startedAt, finishedAt: new Date().toISOString(), failures, runtime: { archivedIn: 'runtime', archived: archivedRuntime, ownedTemporaryDirectoryRemoved: cleanupSucceeded, ...(cleanupSucceeded ? {} : { retainedPath: runtime }) },
    proofFiles: ['proofs/commands.json', 'proofs/checkpoints.json', 'proofs/acceptance.json'] };
  write('result.json', result);
  return result;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const args = normalizePeriodAcceptanceArguments(process.argv.slice(2));
    const result = await runPeriodAcceptance(args);
    console.log(JSON.stringify({ ok: result.ok, out: args.out, checks: result.checks.length, metrics: result.metrics, failures: result.failures.map(({ check, message }) => ({ check, message })) }, null, 2));
    if (!result.ok) process.exitCode = 1;
  } catch (error) { console.error(error.message); process.exitCode = 1; }
}
