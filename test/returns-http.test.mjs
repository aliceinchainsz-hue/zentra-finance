import test from 'node:test';
import assert from 'node:assert/strict';
import { stockHttpFixture, journalIsBalanced, COMPANY } from './stock-helpers.mjs';
import { parseCsvBytes, csvObjects, sha256Bytes } from './csv-helpers.mjs';
import { reviewedHttpClose } from './reconciliation-http-close-helpers.mjs';

// All monetary oracles below are literal synthetic business outcomes. These
// tests do not import the return/refund calculator or a production CSV formatter.
const BASE = '/api/companies/' + COMPANY;
const decimal = value => value.replace(/^\t/u, '').replace(',', '.');
const sorted = rows => rows.map(row => JSON.stringify(row)).sort();
function accepted(response, status = 201) {
  assert.equal(response.status, status, JSON.stringify(response.data));
  assert.ok(response.data && typeof response.data === 'object');
  return response.data;
}
function denied(response, status, code) {
  assert.equal(response.status, status, JSON.stringify(response.data));
  assert.equal(response.data?.error?.code, code);
  assert.match(response.headers.get('content-type'), /^application\/json/u);
  for (const header of ['content-disposition', 'x-csv-bytes', 'x-csv-sha256', 'x-csv-snapshot']) {
    assert.equal(response.headers.get(header), null, 'Rejected requests cannot advertise a financial attachment');
  }
}
const read = async (f, session, resource) => accepted(await f.request(BASE + '/' + resource, { session }), 200);
const post = async (f, session, route, body, key) => accepted(await f.request(BASE + route, {
  method: 'POST', session, body, ...(key ? { key } : {}),
}));
async function effects(f, session) {
  const refunds = await read(f, session, 'refunds');
  return {
    counts: Object.fromEntries(['stock_movements', 'stock_lines', 'payments', 'journals', 'journal_lines', 'audit', 'outbox', 'idempotency']
      .map(table => [table, f.service._get('SELECT COUNT(*) AS count FROM ' + table).count.toString()])),
    auditHead: f.service._get('SELECT hash FROM audit ORDER BY id DESC LIMIT 1')?.hash ?? null,
    refunds: refunds.map(r => [r.id, r.status, r.amount, r.journalId, r.reversalJournalId ?? null]),
  };
}
async function actors(f, session, label, { weighted = false } = {}) {
  const supplier = await post(f, session, '/parties', { code: label + '-SUP', name: 'Synthetic supplier ' + label, kind: 'supplier' });
  const customer = await post(f, session, '/parties', { code: label + '-CUS', name: 'Synthetic customer ' + label, kind: 'customer' });
  const bank = await post(f, session, '/cash-accounts', { name: 'Synthetic refund bank ' + label, kind: 'bank' });
  const product = await post(f, session, '/products', { code: label + '-ITEM', name: 'Synthetic return item ' + label, unit: 'adet' });
  await post(f, session, '/transfers', { fromCashAccountId: 'demo-bank', toCashAccountId: bank.id,
    date: '2026-10-01', amount: '50.00', reference: 'Owned synthetic test funding ' + label });
  const purchase = await invoice(f, session, { kind: 'purchase', number: label + '-BUY', partyId: supplier.id,
    productId: product.id, quantity: '2', unitPrice: '5' });
  const receipt = await post(f, session, '/stock-receipts', { documentId: purchase.id, number: label + '-RECEIPT', date: '2026-10-02',
    lines: [{ documentLineId: purchase.lines[0].id, quantity: '2' }] });
  if (weighted) {
    const secondSupplier = await post(f, session, '/parties', { code: label + '-SUP2', name: 'Synthetic second supplier', kind: 'supplier' });
    const secondPurchase = await invoice(f, session, { kind: 'purchase', number: label + '-BUY2', partyId: secondSupplier.id,
      productId: product.id, quantity: '2', unitPrice: '7' });
    await post(f, session, '/stock-receipts', { documentId: secondPurchase.id, number: label + '-RECEIPT2', date: '2026-10-02',
      lines: [{ documentLineId: secondPurchase.lines[0].id, quantity: '2' }] });
  }
  return { supplier, customer, bank, product, purchase, receipt };
}
async function invoice(f, session, { kind, number, partyId, productId, quantity, unitPrice }) {
  const source = await post(f, session, '/documents', { kind, number, partyId, date: '2026-10-01', dueDate: '2026-10-31',
    lines: [{ productId, description: 'Synthetic ' + number, quantity, unitPrice, taxRate: '20' }] });
  return read(f, session, 'documents/' + source.id);
}
async function purchasePayment(f, session, a, amount = '12.00') {
  return post(f, session, '/payments', { documentId: a.purchase.id, cashAccountId: a.bank.id, number: a.purchase.number + '-PAID',
    date: '2026-10-03', amount });
}
async function paidSale(f, session, a, label) {
  const sale = await invoice(f, session, { kind: 'sale', number: label + '-SALE', partyId: a.customer.id,
    productId: a.product.id, quantity: '2', unitPrice: '10' });
  const delivery = await post(f, session, '/stock-deliveries', { documentId: sale.id, number: label + '-DELIVERY', date: '2026-10-03',
    lines: [{ documentLineId: sale.lines[0].id, quantity: '2' }] });
  const payment = await post(f, session, '/payments', { documentId: sale.id, cashAccountId: a.bank.id, number: label + '-RECEIVED',
    date: '2026-10-03', amount: '24.00' });
  return { sale, delivery, payment };
}
function supplierBody(a, number, quantity = '1') {
  return { receiptId: a.receipt.id, number, date: '2026-10-04', reason: 'Synthetic supplier return',
    lines: [{ receiptLineId: a.receipt.lines[0].id, quantity }] };
}
function refundBody(documentId, returnId, bankId, number, amount, date = '2026-10-05') {
  return { documentId, returnId, cashAccountId: bankId, number, date, amount, reason: 'Synthetic source-bound cash record' };
}
function exportPath(resource, report, dimension = {}) {
  const query = new URLSearchParams({ ...dimension, snapshot: report.snapshotId });
  if (report.asOf) query.set('asOf', report.asOf);
  return BASE + '/' + resource + '/export.csv?' + query;
}
async function financialCsv(f, session, resource, dimension = {}, asOf) {
  const query = new URLSearchParams({ ...dimension, ...(asOf ? { asOf } : {}) });
  const report = await read(f, session, resource + (query.size ? '?' + query : ''));
  const response = await f.request(exportPath(resource, report, dimension), { session });
  assert.equal(response.status, 200, JSON.stringify(response.data));
  assert.match(response.headers.get('content-type'), /^text\/csv\s*;\s*charset=utf-8$/iu);
  assert.equal(response.headers.get('x-csv-profile'), 'FA-CSV-1');
  assert.equal(response.headers.get('x-csv-report'), resource);
  assert.equal(response.headers.get('x-csv-company'), COMPANY);
  assert.equal(response.headers.get('x-csv-as-of'), asOf ?? 'all');
  assert.equal(response.headers.get('x-csv-snapshot'), report.snapshotId);
  assert.equal(response.headers.get('x-csv-bytes'), String(response.bytes.length));
  assert.equal(response.headers.get('content-length'), String(response.bytes.length));
  assert.equal(response.headers.get('x-csv-sha256'), sha256Bytes(response.bytes));
  const records = parseCsvBytes(response.bytes);
  assert.equal(records[0].length, resource === 'trial-balance' ? 30 : 29);
  const rows = csvObjects(records);
  for (const row of rows) {
    assert.equal(row['Şirket Kimliği'], COMPANY);
    assert.equal(row['Rapor Anlık Görüntüsü'], report.snapshotId);
    assert.equal(row['Finans Tarihi Kesiti'], asOf ?? 'all');
  }
  return { report, rows };
}
function csvSources(rows, sourceId) {
  return rows.filter(row => ['HAREKET', 'KAYNAK HAREKETİ'].includes(row['Kayıt Türü']) && row['Kaynak Kimliği'] === sourceId)
    .map(row => [row['Kaynak Türü'], row['Fiş Kimliği'], row['Hesap Kodu'],
      decimal(row['Hareket Borç']), decimal(row['Hareket Alacak']), row['İşlem Tarihi']]);
}
function journalRows(journal) {
  journalIsBalanced(journal);
  return sorted(journal.lines.map(line => [line.accountCode, line.debit, line.credit, line.partyId, line.cashAccountId]));
}

test('supplier HTTP return preserves current MWA, original receipt cost and literal variance/refund/reversal CSV sources', async t => {
  const f = await stockHttpFixture(t); const session = await f.login();
  const a = await actors(f, session, 'RET-HTTP-FLOW', { weighted: true });
  await purchasePayment(f, session, a);
  const staleStock = await read(f, session, 'stock-ledger?productId=' + a.product.id);
  const staleTrial = await read(f, session, 'trial-balance');
  const supplierReturn = await post(f, session, '/supplier-returns', supplierBody(a, 'RET-HTTP-FLOW-SUP'));
  assert.deepEqual([supplierReturn.kind, supplierReturn.receiptId, supplierReturn.cost, supplierReturn.originalReceiptCost,
    supplierReturn.netCredit, supplierReturn.taxCredit, supplierReturn.creditTotal, supplierReturn.valuationVariance, supplierReturn.allocationResidual],
  ['supplier-return', a.receipt.id, '6.00', '5.00', '5.00', '1.00', '6.00', '1.00', '0.00']);
  assert.equal(supplierReturn.lines[0].receiptLineId, a.receipt.lines[0].id);
  assert.equal((await read(f, session, 'documents/' + a.purchase.id)).supplierCredit, '6.00');
  denied(await f.request(exportPath('stock-ledger', staleStock, { productId: a.product.id }), { session }), 409, 'REPORT_CHANGED');
  denied(await f.request(exportPath('trial-balance', staleTrial), { session }), 409, 'REPORT_CHANGED');
  const returnJournal = await read(f, session, 'journals/' + supplierReturn.journalId);
  assert.deepEqual(journalRows(returnJournal), sorted([
    ['320', '6.00', '0.00', a.supplier.id, null], ['191', '0.00', '1.00', null, null],
    ['153', '0.00', '6.00', null, null], ['689', '1.00', '0.00', null, null],
  ]));
  const stock = await read(f, session, 'stock-ledger?productId=' + a.product.id);
  assert.deepEqual([stock.quantity, stock.value], ['3.000', '18.00']);
  const stockFile = await f.request(exportPath('stock-ledger', stock, { productId: a.product.id }), { session });
  assert.equal(stockFile.status, 200, JSON.stringify(stockFile.data));
  assert.equal(stockFile.headers.get('x-csv-profile'), 'FA-STOCK-CSV-2');
  assert.equal(stockFile.headers.get('x-csv-sha256'), sha256Bytes(stockFile.bytes));
  const stockRecords = parseCsvBytes(stockFile.bytes); assert.equal(stockRecords[0].length, 44);
  const stockRow = csvObjects(stockRecords).find(row => row['Stok Hareket Kimliği'] === supplierReturn.id);
  assert.ok(stockRow); assert.equal(stockRow['Hareket Türü'], 'supplier-return');
  assert.equal(stockRow['Kaynak Alış Kabul Kimliği'], a.receipt.id);
  assert.equal(stockRow['Kaynak Alış Kabul Satırı'], a.receipt.lines[0].id);
  assert.deepEqual(['Stok Değeri Değişimi', 'Özgün Alış Kabul Maliyet Payı', 'İade Değerleme Farkı', 'İade Tahsis Kalıntısı']
    .map(name => decimal(stockRow[name])), ['-6.00', '5.00', '1.00', '0.00']);
  const refund = await post(f, session, '/refunds', refundBody(a.purchase.id, supplierReturn.id, a.bank.id, 'RET-HTTP-FLOW-IN', '3.00'));
  assert.equal(refund.kind, 'supplier-refund');
  assert.equal(refund.sourceJournalId, a.purchase.journalId);
  assert.equal(refund.sourceReturnJournalId, supplierReturn.journalId);
  assert.deepEqual(journalRows(await read(f, session, 'journals/' + refund.journalId)), sorted([
    ['102', '3.00', '0.00', null, a.bank.id], ['320', '0.00', '3.00', a.supplier.id, null],
  ]));
  const reverse = await post(f, session, '/refunds/' + refund.id + '/reverse', { date: '2026-10-06', reason: 'Synthetic exact cash reversal' });
  assert.equal(reverse.status, 'reversed');
  const reverseJournal = await read(f, session, 'journals/' + reverse.reversalJournalId);
  assert.equal(reverseJournal.sourceType, 'refund-reversal');
  assert.equal(reverseJournal.sourceId, refund.id);
  assert.equal(reverseJournal.reversalOf, refund.journalId);
  assert.deepEqual(journalRows(reverseJournal), sorted([
    ['102', '0.00', '3.00', null, a.bank.id], ['320', '3.00', '0.00', a.supplier.id, null],
  ]));
  const beforeReadOnly = await effects(f, session);
  for (const [asOf, credit, cash, refundCount] of [
    ['2026-10-04', '6.00', '38.00', 0], ['2026-10-05', '3.00', '41.00', 1], ['2026-10-06', '6.00', '38.00', 2],
  ]) {
    const doc = await read(f, session, 'documents/' + a.purchase.id + '?asOf=' + asOf);
    assert.equal(doc.supplierCredit, credit); assert.equal(doc.outstanding, '-' + credit);
    const trial = await financialCsv(f, session, 'trial-balance', {}, asOf);
    assert.equal(trial.report.difference, '0.00');
    assert.deepEqual(sorted(csvSources(trial.rows, supplierReturn.id)), sorted([
      ['stock-movement', supplierReturn.journalId, '320', '6.00', '0.00', '2026-10-04'],
      ['stock-movement', supplierReturn.journalId, '191', '0.00', '1.00', '2026-10-04'],
      ['stock-movement', supplierReturn.journalId, '153', '0.00', '6.00', '2026-10-04'],
      ['stock-movement', supplierReturn.journalId, '689', '1.00', '0.00', '2026-10-04'],
    ]));
    const party = await financialCsv(f, session, 'party-ledger', { partyId: a.supplier.id }, asOf);
    assert.equal(party.report.balance, credit);
    const bank = await financialCsv(f, session, 'cash-ledger', { cashAccountId: a.bank.id }, asOf);
    assert.equal(bank.report.balance, cash);
    const expected = [
      ...(refundCount >= 1 ? [['refund', refund.journalId, '102', '3.00', '0.00', '2026-10-05']] : []),
      ...(refundCount === 2 ? [['refund-reversal', reverse.reversalJournalId, '102', '0.00', '3.00', '2026-10-06']] : []),
    ];
    assert.deepEqual(sorted(csvSources(bank.rows, refund.id)), sorted(expected));
    assert.deepEqual(sorted(csvSources(party.rows, refund.id)), sorted([
      ...(refundCount >= 1 ? [['refund', refund.journalId, '320', '0.00', '3.00', '2026-10-05']] : []),
      ...(refundCount === 2 ? [['refund-reversal', reverse.reversalJournalId, '320', '3.00', '0.00', '2026-10-06']] : []),
    ]));
  }
  assert.deepEqual(await effects(f, session), beforeReadOnly, 'Actual CSV exports and cutoff reads cannot write economic effects');
  assert.equal(f.service.verifyAll().ok, true);
});

test('new HTTP commands enforce roles, CSRF, company cash/source boundaries and fresh authorization before cached receipts', async t => {
  const f = await stockHttpFixture(t); const admin = await f.login();
  const accountant = await f.login('accountant@demo.local'); const viewer = await f.login('viewer@demo.local');
  const outsider = await f.login('outsider@demo.local');
  const a = await actors(f, admin, 'RET-HTTP-AUTH'); await purchasePayment(f, admin, a);
  const { sale, delivery } = await paidSale(f, admin, a, 'RET-HTTP-AUTH');
  const customerReturn = await post(f, admin, '/stock-returns', { deliveryId: delivery.id, number: 'RET-HTTP-AUTH-CUS',
    date: '2026-10-04', reason: 'Synthetic authorization source', lines: [{ deliveryLineId: delivery.lines[0].id, quantity: '1' }] });
  const supplierInput = supplierBody(a, 'RET-HTTP-AUTH-SUP', '0.500');
  const supplierReturn = await post(f, accountant, '/supplier-returns', supplierInput, 'ret-http-auth-supplier-cached');
  const refundInput = refundBody(a.purchase.id, supplierReturn.id, a.bank.id, 'RET-HTTP-AUTH-IN', '1.00');
  const refund = await post(f, accountant, '/refunds', refundInput, 'ret-http-auth-refund-cached');
  const otherBase = '/api/companies/demo-company-2';
  const foreignBank = accepted(await f.request(otherBase + '/cash-accounts', { method: 'POST', session: admin,
    body: { name: 'Synthetic other company cash', kind: 'cash' } }));
  const before = await effects(f, admin);
  for (const [route, body] of [
    ['/supplier-returns', supplierInput], ['/refunds', refundInput],
    ['/refunds/' + refund.id + '/reverse', { date: '2026-10-05', reason: 'Blocked authorization reversal' }],
  ]) {
    denied(await f.request(BASE + route, { method: 'POST', session: viewer, body }), 403, 'FORBIDDEN');
    denied(await f.request(BASE + route, { method: 'POST', session: admin, body, csrf: 'wrong-csrf' }), 403, 'CSRF_REJECTED');
    denied(await f.request(BASE + route, { method: 'POST', session: admin, body, origin: 'https://foreign.invalid' }), 403, 'ORIGIN_REJECTED');
  }
  denied(await f.request(BASE + '/refunds', { session: outsider }), 403, 'COMPANY_FORBIDDEN');
  denied(await f.request(otherBase + '/supplier-returns', { method: 'POST', session: admin, body: supplierInput }), 404, 'NOT_FOUND');
  denied(await f.request(otherBase + '/refunds', { method: 'POST', session: admin, body: refundInput }), 404, 'NOT_FOUND');
  denied(await f.request(otherBase + '/refunds/' + refund.id, { session: admin }), 404, 'NOT_FOUND');
  denied(await f.request(BASE + '/refunds', { method: 'POST', session: admin,
    body: { ...refundInput, number: 'RET-HTTP-AUTH-FOREIGN-CASH', cashAccountId: foreignBank.id } }), 404, 'NOT_FOUND');
  // Keep the date after the existing refund so the malformed receipt-line
  // boundary is reached, rather than an unrelated chronological guard.
  denied(await f.request(BASE + '/supplier-returns', { method: 'POST', session: admin,
    body: { ...supplierInput, number: 'RET-HTTP-AUTH-WRONG-LINE', date: '2026-10-06',
      lines: [{ receiptLineId: delivery.lines[0].id, quantity: '0.100' }] } }), 404, 'NOT_FOUND');
  denied(await f.request(BASE + '/refunds', { method: 'POST', session: admin,
    body: refundBody(sale.id, supplierReturn.id, a.bank.id, 'RET-HTTP-AUTH-MISMATCH', '1.00') }), 400, 'REFUND_SOURCE_MISMATCH');
  denied(await f.request(BASE + '/refunds', { method: 'POST', session: admin,
    body: refundBody(a.purchase.id, a.receipt.id, a.bank.id, 'RET-HTTP-AUTH-RECEIPT-SOURCE', '1.00') }), 400, 'REFUND_SOURCE_KIND');
  assert.equal((await read(f, admin, 'stock-movements/' + customerReturn.id)).creditTotal, '12.00');
  const target=()=>f.service._safeAccessUser(f.service._get('SELECT * FROM users WHERE id=?',accountant.user.id));
  const update=patch=>{
    const user=target();return f.service.accessCommand(f.service.getUser(admin.user.id),'user.update',{id:user.id,name:user.name,role:user.role,active:user.active,
      expectedRevision:user.revision,reason:'Synthetic refund authority change',...patch},'returns-http-update-'+user.revision);
  };
  const membership=granted=>{
    const user=target();return f.service.accessCommand(f.service.getUser(admin.user.id),'membership.set',{id:user.id,companyId:COMPANY,granted,
      expectedRevision:user.revision,reason:'Synthetic refund company access change'},'returns-http-membership-'+user.revision);
  };
  const cached=[['/supplier-returns',supplierInput,'ret-http-auth-supplier-cached'],['/refunds',refundInput,'ret-http-auth-refund-cached']];
  update({role:'viewer'});
  let afterAccess=await effects(f,admin);
  for(const [route,body,key] of cached)denied(await f.request(BASE+route,{method:'POST',session:accountant,body,key}),401,'AUTH_REQUIRED');
  const freshViewer=await f.login('accountant@demo.local');
  for(const [route,body,key] of cached)denied(await f.request(BASE+route,{method:'POST',session:freshViewer,body,key}),403,'FORBIDDEN');
  assert.deepEqual(await effects(f,admin),afterAccess,'Role denials add no financial or replay sources');
  update({role:'accountant'});
  const restored=await f.login('accountant@demo.local');membership(false);
  afterAccess=await effects(f,admin);
  for(const [route,body,key] of cached)denied(await f.request(BASE+route,{method:'POST',session:restored,body,key}),401,'AUTH_REQUIRED');
  const withoutCompany=await f.login('accountant@demo.local');
  for(const [route,body,key] of cached)denied(await f.request(BASE+route,{method:'POST',session:withoutCompany,body,key}),403,'COMPANY_FORBIDDEN');
  assert.deepEqual(await effects(f,admin),afterAccess,'Fresh scoped denials add no financial or replay sources');
  membership(true);const beforeInactive=await f.login('accountant@demo.local');update({active:false});
  afterAccess=await effects(f,admin);
  denied(await f.request(BASE+'/refunds/'+refund.id,{session:beforeInactive}),401,'AUTH_REQUIRED');
  assert.deepEqual(await effects(f,admin),afterAccess);
  update({active:true});afterAccess=await effects(f,admin);
  for(const [route,body,key] of cached)denied(await f.request(BASE+route,{method:'POST',session:beforeInactive,body,key}),401,'AUTH_REQUIRED');
  const freshRestored=await f.login('accountant@demo.local');
  assert.equal(accepted(await f.request(BASE+'/refunds',{method:'POST',session:freshRestored,body:refundInput,key:'ret-http-auth-refund-cached'})).id,refund.id);
  assert.deepEqual(await effects(f,admin),afterAccess,'Reactivation cannot revive old sessions, and a fresh authorized replay adds no new source');
  for(const table of Object.keys(before.counts).filter(name=>!['audit','outbox','idempotency'].includes(name)))assert.equal(afterAccess.counts[table],before.counts[table]);
  assert.deepEqual(afterAccess.refunds,before.refunds);
  for(const table of ['audit','outbox','idempotency'])assert.equal(afterAccess.counts[table],(BigInt(before.counts[table])+6n).toString(),`Exactly six authorized access events affect ${table}`);
  assert.equal(f.service.verifyAll().ok, true);
});

test('parallel supplier HTTP quantities and refund credit serialize one economic result with independent retry receipts', async t => {
  const f = await stockHttpFixture(t); const session = await f.login();
  const a = await actors(f, session, 'RET-HTTP-RACE'); await purchasePayment(f, session, a, '10.50');
  const requests = ['A', 'B'].map(suffix => ({
    key: 'ret-http-race-supplier-' + suffix, body: supplierBody(a, 'RET-HTTP-RACE-SUP-' + suffix, '1.001'),
  }));
  const returns = await Promise.all(requests.map(input => f.request(BASE + '/supplier-returns', { method: 'POST', session, ...input })));
  assert.deepEqual(returns.map(r => r.status).sort(), [201, 409]);
  denied(returns.find(r => r.status === 409), 409, 'QUANTITY_EXCEEDED');
  const supplierReturn = accepted(returns.find(r => r.status === 201));
  const winner = requests[returns.findIndex(r => r.status === 201)];
  assert.deepEqual([supplierReturn.cost, supplierReturn.netCredit, supplierReturn.taxCredit, supplierReturn.creditTotal],
    ['5.01', '5.01', '1.00', '6.01']);
  const stock = await read(f, session, 'stock-ledger?productId=' + a.product.id);
  assert.deepEqual([stock.quantity, stock.value], ['0.999', '4.99']);
  assert.equal((await read(f, session, 'documents/' + a.purchase.id)).supplierCredit, '4.51');
  const beforeReturnRetries = await effects(f, session);
  const duplicateReturns = await Promise.all([0, 1].map(() => f.request(BASE + '/supplier-returns', { method: 'POST', session, ...winner })));
  for (const response of duplicateReturns) assert.deepEqual(accepted(response), supplierReturn);
  denied(await f.request(BASE + '/supplier-returns', { method: 'POST', session, key: winner.key,
    body: { ...winner.body, number: 'RET-HTTP-RACE-CONFLICT' } }), 409, 'IDEMPOTENCY_CONFLICT');
  assert.deepEqual(await effects(f, session), beforeReturnRetries);
  const refundRequests = ['A', 'B'].map(suffix => ({
    key: 'ret-http-race-refund-' + suffix,
    body: refundBody(a.purchase.id, supplierReturn.id, a.bank.id, 'RET-HTTP-RACE-IN-' + suffix, '2.26'),
  }));
  const refunds = await Promise.all(refundRequests.map(input => f.request(BASE + '/refunds', { method: 'POST', session, ...input })));
  assert.deepEqual(refunds.map(r => r.status).sort(), [201, 409]);
  denied(refunds.find(r => r.status === 409), 409, 'REFUND_EXCEEDS_CREDIT');
  const refund = accepted(refunds.find(r => r.status === 201));
  const refundWinner = refundRequests[refunds.findIndex(r => r.status === 201)];
  assert.equal(refund.kind, 'supplier-refund'); assert.equal(refund.amount, '2.26');
  const doc = await read(f, session, 'documents/' + a.purchase.id);
  assert.deepEqual([doc.supplierCredit, doc.refundedAmount, doc.refundableAmount], ['2.25', '2.26', '2.25']);
  assert.equal((await read(f, session, 'cash-ledger?cashAccountId=' + a.bank.id)).balance, '41.76');
  assert.equal((await read(f, session, 'stock-movements')).length, 2);
  assert.equal((await read(f, session, 'refunds')).length, 1);
  const beforeRefundRetries = await effects(f, session);
  const repeatedRefunds = await Promise.all([0, 1].map(() => f.request(BASE + '/refunds', { method: 'POST', session, ...refundWinner })));
  for (const response of repeatedRefunds) assert.deepEqual(accepted(response), refund);
  denied(await f.request(BASE + '/refunds', { method: 'POST', session, key: refundWinner.key,
    body: { ...refundWinner.body, amount: '2.25' } }), 409, 'IDEMPOTENCY_CONFLICT');
  denied(await f.request(BASE + '/refunds', { method: 'POST', session,
    body: refundBody(a.purchase.id, supplierReturn.id, a.bank.id, 'RET-HTTP-RACE-SOURCE-CAP', '3.76') }), 409, 'REFUND_EXCEEDS_SOURCE');
  assert.deepEqual(await effects(f, session), beforeRefundRetries);
  assert.equal(f.service.verifyAll().ok, true);
});

test('customer HTTP refunds obey source and cash caps, exact cutoff CSVs, ordered reversal and period closure without partial effects', async t => {
  const f = await stockHttpFixture(t); const session = await f.login();
  const a = await actors(f, session, 'RET-HTTP-OUT'); await purchasePayment(f, session, a);
  const { sale, delivery, payment } = await paidSale(f, session, a, 'RET-HTTP-OUT');
  const customerReturn = async suffix => post(f, session, '/stock-returns', { deliveryId: delivery.id, number: 'RET-HTTP-OUT-RETURN-' + suffix,
    date: '2026-10-04', reason: 'Synthetic split return', lines: [{ deliveryLineId: delivery.lines[0].id, quantity: '0.500' }] });
  const returnB = await customerReturn('B'); const returnA = await customerReturn('A');
  assert.deepEqual([returnA.creditTotal, returnB.creditTotal], ['6.00', '6.00']);
  const emptyBank = await post(f, session, '/cash-accounts', { name: 'Synthetic unfunded refund account', kind: 'bank' });
  const sourceInput = refundBody(sale.id, returnA.id, a.bank.id, 'RET-HTTP-OUT-A', '6.00');
  const beforeInvalid = await effects(f, session);
  denied(await f.request(BASE + '/refunds', { method: 'POST', session,
    body: { ...sourceInput, number: 'RET-HTTP-OUT-OTHER-CREDIT', amount: '6.01' } }), 409, 'REFUND_EXCEEDS_SOURCE');
  denied(await f.request(BASE + '/refunds', { method: 'POST', session,
    body: { ...sourceInput, number: 'RET-HTTP-OUT-NO-CASH', cashAccountId: emptyBank.id, amount: '1.00' } }), 409, 'INSUFFICIENT_CASH');
  denied(await f.request(BASE + '/refunds', { method: 'POST', session,
    body: { ...sourceInput, number: 'RET-HTTP-OUT-EARLY', date: '2026-10-03', amount: '1.00' } }), 409, 'REFUND_DATE_ORDER');
  assert.deepEqual(await effects(f, session), beforeInvalid);
  const staleCash = await read(f, session, 'cash-ledger?cashAccountId=' + a.bank.id);
  const staleParty = await read(f, session, 'party-ledger?partyId=' + a.customer.id);
  const refundA = await post(f, session, '/refunds', { ...sourceInput, kind: 'supplier-refund' });
  assert.equal(refundA.kind, 'customer-refund', 'Caller input cannot choose the money direction');
  assert.deepEqual(journalRows(await read(f, session, 'journals/' + refundA.journalId)), sorted([
    ['120', '6.00', '0.00', a.customer.id, null], ['102', '0.00', '6.00', null, a.bank.id],
  ]));
  const linkedEffects = await effects(f, session);
  denied(await f.request(BASE + '/stock-movements/' + returnA.id + '/reverse', { method: 'POST', session,
    body: { date: '2026-10-05', reason: 'Refund still funds this source' } }), 409, 'ACTIVE_REFUNDS');
  denied(await f.request(BASE + '/payments/' + payment.id + '/reverse', { method: 'POST', session,
    body: { date: '2026-10-05', reason: 'Must retain cash credit funding' } }), 409, 'ACTIVE_REFUNDS');
  denied(await f.request(BASE + '/refunds', { method: 'POST', session,
    body: { ...sourceInput, number: 'RET-HTTP-OUT-A-AGAIN', amount: '0.01' } }), 409, 'REFUND_EXCEEDS_SOURCE');
  denied(await f.request(exportPath('cash-ledger', staleCash, { cashAccountId: a.bank.id }), { session }), 409, 'REPORT_CHANGED');
  denied(await f.request(exportPath('party-ledger', staleParty, { partyId: a.customer.id }), { session }), 409, 'REPORT_CHANGED');
  assert.deepEqual(await effects(f, session), linkedEffects);
  assert.equal((await read(f, session, 'stock-movements/' + returnA.id)).refundableAmount, '0.00');
  assert.equal((await read(f, session, 'stock-movements/' + returnB.id)).refundableAmount, '6.00');
  for (const [asOf, credit, cash] of [['2026-10-04', '12.00', '62.00'], ['2026-10-05', '6.00', '56.00']]) {
    assert.equal((await read(f, session, 'documents/' + sale.id + '?asOf=' + asOf)).customerCredit, credit);
    const bank = await financialCsv(f, session, 'cash-ledger', { cashAccountId: a.bank.id }, asOf);
    assert.equal(bank.report.balance, cash);
    assert.deepEqual(csvSources(bank.rows, refundA.id), asOf === '2026-10-04' ? [] :
      [['refund', refundA.journalId, '102', '0.00', '6.00', '2026-10-05']]);
  }
  const refundB = await post(f, session, '/refunds', refundBody(sale.id, returnB.id, a.bank.id, 'RET-HTTP-OUT-B', '2.00', '2026-10-06'));
  const beforeOldReverse = await effects(f, session);
  denied(await f.request(BASE + '/refunds/' + refundA.id + '/reverse', { method: 'POST', session,
    body: { date: '2026-10-07', reason: 'Later active refund prevents this inverse' } }), 409, 'REFUND_NOT_LATEST');
  assert.deepEqual(await effects(f, session), beforeOldReverse);
  await post(f, session, '/refunds/' + refundB.id + '/reverse', { date: '2026-10-07', reason: 'Reverse latest cash record first' });
  await post(f, session, '/refunds/' + refundA.id + '/reverse', { date: '2026-10-07', reason: 'Restore source A cash budget' });
  assert.equal((await read(f, session, 'documents/' + sale.id)).customerCredit, '12.00');
  assert.equal((await read(f, session, 'cash-ledger?cashAccountId=' + a.bank.id)).balance, '62.00');
  await post(f, session, '/stock-movements/' + returnA.id + '/reverse', { date: '2026-10-07', reason: 'Source may reverse after cash inverses' });
  assert.deepEqual([(await read(f, session, 'stock-ledger?productId=' + a.product.id)).quantity,
    (await read(f, session, 'stock-ledger?productId=' + a.product.id)).value], ['0.500', '2.50']);
  assert.equal((await read(f, session, 'documents/' + sale.id)).customerCredit, '6.00');
  assert.equal((await read(f, session, 'payments')).find(p => p.id === payment.id).amount, '24.00');
  const period = (await read(f, session, 'periods')).find(p => p.status === 'open' && p.start <= '2026-10-07' && p.end >= '2026-10-07');
  assert.ok(period); await reviewedHttpClose(f, session, period);
  const closedEffects = await effects(f, session);
  denied(await f.request(BASE + '/refunds', { method: 'POST', session,
    body: refundBody(sale.id, returnB.id, a.bank.id, 'RET-HTTP-OUT-CLOSED', '1.00', '2026-10-07') }), 409, 'PERIOD_CLOSED');
  denied(await f.request(BASE + '/stock-movements/' + returnB.id + '/reverse', { method: 'POST', session,
    body: { date: '2026-10-07', reason: 'Closed period blocks physical inverse too' } }), 409, 'PERIOD_CLOSED');
  assert.deepEqual(await effects(f, session), closedEffects);
  assert.equal(f.service.verifyAll().ok, true);
});
