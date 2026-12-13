import test from 'node:test';
import assert from 'node:assert/strict';
import { stockHttpFixture, journalIsBalanced, COMPANY } from './stock-helpers.mjs';
import { renderStockCsv } from '../src/core/stock-csv.mjs';
import { readStockCsvResponse } from '../public/stock-csv-download.mjs';
import { assertStockCsv } from './stock-csv-helpers.mjs';

const BASE = `/api/companies/${COMPANY}`;
const DATE = '2026-10-03';
function success(result, status = 201) {
  assert.equal(result.status, status, JSON.stringify(result.data));
  assert.ok(result.data && typeof result.data === 'object');
  return result.data;
}
function rejected(result, status, code) {
  assert.equal(result.status, status, JSON.stringify(result.data));
  assert.equal(result.data?.error?.code, code);
  assert.match(result.headers.get('content-type'), /^application\/json/);
  assert.equal(result.headers.get('content-disposition'), null);
  for (const header of ['x-csv-bytes', 'x-csv-sha256', 'x-csv-profile', 'x-csv-snapshot']) {
    assert.equal(result.headers.get(header), null, 'A rejected request must not advertise a downloadable CSV');
  }
  return result;
}

function exportUrl(report) {
  const params = new URLSearchParams({ productId: report.productId, snapshot: report.snapshotId });
  if (report.asOf) params.set('asOf', report.asOf);
  return `${BASE}/stock-ledger/export.csv?${params}`;
}

function persistedEffects(service) {
  const counts = Object.fromEntries(['products', 'stock_movements', 'stock_lines', 'journals', 'journal_lines', 'audit', 'outbox', 'idempotency']
    .map(table => [table, service._get(`SELECT COUNT(*) AS count FROM ${table}`).count.toString()]));
  return { counts, auditHead: service._get('SELECT hash FROM audit ORDER BY id DESC LIMIT 1')?.hash ?? null };
}
async function setup(f, session, company = COMPANY, suffix = '') {
  const base = `/api/companies/${company}`;
  const product = success(await f.request(`${base}/products`, { method: 'POST', session,
    body: { code: `HTTP-STOCK${suffix}`, name: 'Synthetic HTTP stock', unit: 'adet' } }));
  const purchase = success(await f.request(`${base}/documents`, { method: 'POST', session, body: {
    kind: 'purchase', number: `HTTP-STOCK-BUY${suffix}`, partyId: 'demo-supplier', date: DATE, dueDate: '2026-10-31',
    lines: [{ productId: product.id, description: 'Synthetic stock buy', quantity: '2', unitPrice: '5', taxRate: '0' }],
  } }));
  const purchaseDetail = success(await f.request(`${base}/documents/${purchase.id}`, { session }), 200);
  const sale = success(await f.request(`${base}/documents`, { method: 'POST', session, body: {
    kind: 'sale', number: `HTTP-STOCK-SALE${suffix}`, partyId: 'demo-customer', date: DATE, dueDate: '2026-10-31',
    lines: [{ productId: product.id, description: 'Synthetic stock sale', quantity: '3', unitPrice: '10', taxRate: '0' }],
  } }));
  const saleDetail = success(await f.request(`${base}/documents/${sale.id}`, { session }), 200);
  return { product, purchase: purchaseDetail, sale: saleDetail };
}

test('parallel stock HTTP requests serialize one receipt retry and protect the last delivery and return quantities', async t => {
  const f = await stockHttpFixture(t);
  const session = await f.login();
  const { product, purchase, sale } = await setup(f, session);
  const receiptBody = { documentId: purchase.id, number: 'HTTP-STOCK-RECEIPT', date: DATE,
    lines: [{ documentLineId: purchase.lines[0].id, quantity: '2' }] };
  const sameKeyReceipts = await Promise.all([0, 1].map(() => f.request(`${BASE}/stock-receipts`, {
    method: 'POST', session, body: receiptBody, key: 'http-stock-shared-receipt',
  })));
  const receipt = success(sameKeyReceipts[0]);
  assert.deepEqual(success(sameKeyReceipts[1]), receipt);
  assert.equal(receipt.cost, '10.00');
  const deliveries = await Promise.all(['A', 'B'].map(suffix => f.request(`${BASE}/stock-deliveries`, {
    method: 'POST', session, key: `http-stock-delivery-${suffix}`, body: {
      documentId: sale.id, number: `HTTP-STOCK-DELIVERY-${suffix}`, date: DATE,
      lines: [{ documentLineId: sale.lines[0].id, quantity: '1.001' }],
    },
  })));
  assert.deepEqual(deliveries.map(result => result.status).sort(), [201, 409]);
  rejected(deliveries.find(result => result.status === 409), 409, 'INSUFFICIENT_STOCK');
  const delivery = success(deliveries.find(result => result.status === 201));
  assert.equal(delivery.cost, '5.01');
  const returns = await Promise.all(['A', 'B'].map(suffix => f.request(`${BASE}/stock-returns`, {
    method: 'POST', session, key: `http-stock-return-${suffix}`, body: {
      deliveryId: delivery.id, number: `HTTP-STOCK-RETURN-${suffix}`, date: DATE, reason: 'Synthetic concurrent return',
      lines: [{ deliveryLineId: delivery.lines[0].id, quantity: '0.501' }],
    },
  })));
  assert.deepEqual(returns.map(result => result.status).sort(), [201, 409]);
  rejected(returns.find(result => result.status === 409), 409, 'QUANTITY_EXCEEDED');
  const customerReturn = success(returns.find(result => result.status === 201));
  assert.equal(customerReturn.cost, '2.51');
  assert.equal(customerReturn.netCredit, '5.01');
  const state = success(await f.request(`${BASE}/stock-ledger?productId=${product.id}`, { session }), 200);
  assert.equal(state.quantity, '1.500'); assert.equal(state.value, '7.50');
  const actualMovements = success(await f.request(`${BASE}/stock-movements`, { session }), 200);
  assert.equal(actualMovements.length, 3, 'One receipt, one accepted delivery and one accepted return');
  const admin = f.service.getUser('admin-user');
  for (const source of [receipt, delivery, customerReturn]) {
    const journal = f.service.read(admin, COMPANY, 'journal', { id: source.journalId });
    assert.equal(journal.sourceId, source.id); journalIsBalanced(journal);
    assert.equal(f.service.read(admin, COMPANY, 'audit').filter(event => event.entityId === source.id).length, 1);
  }
  const returnedDelivery = success(await f.request(`${BASE}/stock-movements/${delivery.id}`, { session }), 200);
  assert.equal(returnedDelivery.lines[0].returnedQuantity, '0.501');
  assert.equal(returnedDelivery.lines[0].returnableQuantity, '0.500');
  assert.equal(f.service.verifyAll().ok, true);
});

test('every stock HTTP mutation enforces roles, CSRF and company-scoped product, document and movement identifiers', async t => {
  const f = await stockHttpFixture(t);
  const admin = await f.login();
  const viewer = await f.login('viewer@demo.local');
  const outsider = await f.login('outsider@demo.local');
  const { product, purchase, sale } = await setup(f, admin, COMPANY, '-SCOPE');
  const receiptBody = { documentId: purchase.id, number: 'HTTP-STOCK-SCOPE-RECEIPT', date: DATE,
    lines: [{ documentLineId: purchase.lines[0].id, quantity: '2' }] };
  const receipt = success(await f.request(`${BASE}/stock-receipts`, { method: 'POST', session: admin, body: receiptBody }));
  const deliveryBody = { documentId: sale.id, number: 'HTTP-STOCK-SCOPE-DELIVERY', date: DATE,
    lines: [{ documentLineId: sale.lines[0].id, quantity: '1' }] };
  const delivery = success(await f.request(`${BASE}/stock-deliveries`, { method: 'POST', session: admin, body: deliveryBody }));
  const returnBody = { deliveryId: delivery.id, number: 'HTTP-STOCK-SCOPE-RETURN', date: DATE, reason: 'Synthetic return',
    lines: [{ deliveryLineId: delivery.lines[0].id, quantity: '0.500' }] };
  const before = f.service.read(f.service.getUser('admin-user'), COMPANY, 'stock-movements');
  for (const [route, body] of [
    ['/products', { code: 'VIEWER-STOCK', name: 'Blocked', unit: 'adet' }],
    ['/stock-receipts', receiptBody], ['/stock-deliveries', deliveryBody], ['/stock-returns', returnBody],
    [`/stock-movements/${delivery.id}/reverse`, { date: DATE, reason: 'Blocked viewer' }],
  ]) rejected(await f.request(BASE + route, { method: 'POST', session: viewer, body }), 403, 'FORBIDDEN');
  rejected(await f.request(`${BASE}/stock-returns`, { method: 'POST', session: admin, body: returnBody, csrf: 'invalid-csrf' }), 403, 'CSRF_REJECTED');
  rejected(await f.request(`${BASE}/stock-returns`, { method: 'POST', session: admin, body: returnBody, origin: 'https://foreign.invalid' }), 403, 'ORIGIN_REJECTED');
  for (const resource of ['products', 'stock-movements', 'inventory-overview', `stock-ledger?productId=${product.id}`]) {
    success(await f.request(`${BASE}/${resource}`, { session: viewer }), 200);
    rejected(await f.request(`${BASE}/${resource}`, { session: outsider }), 403, 'COMPANY_FORBIDDEN');
  }
  const otherBase = '/api/companies/demo-company-2';
  rejected(await f.request(`${otherBase}/stock-movements/${delivery.id}`, { session: admin }), 404, 'NOT_FOUND');
  rejected(await f.request(`${otherBase}/stock-ledger?productId=${product.id}`, { session: admin }), 404, 'NOT_FOUND');
  const foreignProduct = success(await f.request(`${otherBase}/products`, { method: 'POST', session: admin,
    body: { code: 'FOREIGN-PRODUCT', name: 'Other company stock', unit: 'adet' } }));
  rejected(await f.request(`${BASE}/documents`, { method: 'POST', session: admin, body: {
    kind: 'purchase', number: 'FOREIGN-PRODUCT-BUY', partyId: 'demo-supplier', date: DATE, dueDate: '2026-10-31',
    lines: [{ productId: foreignProduct.id, description: 'Must reject other company product', quantity: '1', unitPrice: '1', taxRate: '0' }],
  } }), 404, 'NOT_FOUND');
  rejected(await f.request(`${otherBase}/stock-receipts`, { method: 'POST', session: admin, body: receiptBody }), 404, 'NOT_FOUND');
  rejected(await f.request(`${BASE}/stock-returns`, { method: 'POST', session: admin, body: {
    ...returnBody, lines: [{ deliveryLineId: receipt.lines[0].id, quantity: '0.500' }],
  } }), 404, 'NOT_FOUND');
  assert.deepEqual(f.service.read(f.service.getUser('admin-user'), COMPANY, 'stock-movements'), before);
  assert.equal(f.service.verifyAll().ok, true);
});

test('HTTP returns and ordered reversals retain exact source journals, retry receipts and strict downloadable CSV bytes', async t => {
  const f = await stockHttpFixture(t);
  const session = await f.login();
  const { product, purchase, sale } = await setup(f, session, COMPANY, '-REVERSE');
  const receiptBody = { documentId: purchase.id, number: 'HTTP-STOCK-REVERSE-RECEIPT', date: DATE,
    lines: [{ documentLineId: purchase.lines[0].id, quantity: '2' }] };
  const receipt = success(await f.request(`${BASE}/stock-receipts`, {
    method: 'POST', session, body: receiptBody, key: 'http-stock-reverse-receipt',
  }));
  const receiptEffects = persistedEffects(f.service);
  assert.deepEqual(success(await f.request(`${BASE}/stock-receipts`, {
    method: 'POST', session, body: receiptBody, key: 'http-stock-reverse-receipt',
  })), receipt);
  rejected(await f.request(`${BASE}/stock-receipts`, {
    method: 'POST', session, body: { ...receiptBody, number: 'HTTP-STOCK-CHANGED-RECEIPT' }, key: 'http-stock-reverse-receipt',
  }), 409, 'IDEMPOTENCY_CONFLICT');
  assert.deepEqual(persistedEffects(f.service), receiptEffects, 'Retries and a conflicting payload must not add audit, journals, stock or cached receipts');

  const delivery = success(await f.request(`${BASE}/stock-deliveries`, { method: 'POST', session, body: {
    documentId: sale.id, number: 'HTTP-STOCK-REVERSE-DELIVERY', date: DATE,
    lines: [{ documentLineId: sale.lines[0].id, quantity: '1' }],
  } }));
  const customerReturn = success(await f.request(`${BASE}/stock-returns`, { method: 'POST', session, body: {
    deliveryId: delivery.id, number: 'HTTP-STOCK-REVERSE-RETURN', date: DATE, reason: 'Synthetic HTTP return',
    lines: [{ deliveryLineId: delivery.lines[0].id, quantity: '0.500' }],
  } }));
  assert.equal(customerReturn.cost, '2.50'); assert.equal(customerReturn.netCredit, '5.00');
  assert.equal(success(await f.request(`${BASE}/documents/${sale.id}`, { session }), 200).outstanding, '25.00');
  const linkedEffects = persistedEffects(f.service);
  rejected(await f.request(`${BASE}/stock-movements/${delivery.id}/reverse`, {
    method: 'POST', session, body: { date: DATE, reason: 'Must first reverse the linked return' },
  }), 409, 'STOCK_DEPENDENCY');
  assert.deepEqual(persistedEffects(f.service), linkedEffects);

  const stale = success(await f.request(`${BASE}/stock-ledger?productId=${product.id}`, { session }), 200);
  const reverseBody = { date: DATE, reason: 'Synthetic exact return reversal' };
  const reversedReturn = success(await f.request(`${BASE}/stock-movements/${customerReturn.id}/reverse`, {
    method: 'POST', session, body: reverseBody, key: 'http-stock-return-reverse-retry',
  }));
  assert.equal(reversedReturn.status, 'reversed');
  assert.equal(reversedReturn.reversalMovement.kind, 'reversal');
  assert.equal(reversedReturn.reversalMovement.netCredit, '-5.00');
  assert.equal(reversedReturn.reversalMovement.lines[0].quantityDelta, '-0.500');
  assert.equal(reversedReturn.reversalMovement.lines[0].valueDelta, '-2.50');
  const reverseEffects = persistedEffects(f.service);
  assert.deepEqual(success(await f.request(`${BASE}/stock-movements/${customerReturn.id}/reverse`, {
    method: 'POST', session, body: reverseBody, key: 'http-stock-return-reverse-retry',
  })), reversedReturn);
  rejected(await f.request(`${BASE}/stock-movements/${customerReturn.id}/reverse`, {
    method: 'POST', session, body: reverseBody,
  }), 409, 'ALREADY_REVERSED');
  assert.deepEqual(persistedEffects(f.service), reverseEffects);
  rejected(await f.request(exportUrl(stale), { session }), 409, 'REPORT_CHANGED');

  const current = success(await f.request(`${BASE}/stock-ledger?productId=${product.id}`, { session }), 200);
  assert.equal(current.quantity, '1.000'); assert.equal(current.value, '5.00');
  assert.deepEqual(current.rows.map(row => row.kind), ['receipt', 'delivery', 'customer-return', 'reversal']);
  assert.equal(success(await f.request(`${BASE}/documents/${sale.id}`, { session }), 200).outstanding, '30.00');
  for (const source of [receipt, delivery, customerReturn, reversedReturn.reversalMovement]) {
    const journal = success(await f.request(`${BASE}/journals/${source.journalId}`, { session }), 200);
    assert.equal(journal.sourceType, 'stock-movement'); assert.equal(journal.sourceId, source.id);
    journalIsBalanced(journal);
  }
  const reverseJournal = success(await f.request(`${BASE}/journals/${reversedReturn.reversalMovement.journalId}`, { session }), 200);
  assert.equal(reverseJournal.reversalOf, customerReturn.journalId);

  // Capture the actual authorized export snapshot, including its production time.
  // The independent literal wire oracle and strict client then check these real HTTP bytes.
  const actualRead = f.service.read;
  let exportedReport; let authorizedExportReads = 0;
  f.service.read = function(user, companyId, resource, params, options) {
    const report = actualRead.call(this, user, companyId, resource, params, options);
    if (resource === 'stock-ledger' && options?.maxSourceRows === 100000) {
      ++authorizedExportReads; exportedReport = report;
    }
    return report;
  };
  let downloaded; let exportHeaders;
  try {
    const response = await fetch(f.origin + exportUrl(current), { headers: { Cookie: session.cookie }, redirect: 'manual' });
    exportHeaders = response.headers;
    downloaded = await readStockCsvResponse(response, {
      companyId: COMPANY, snapshotId: current.snapshotId, dimensionId: product.id, asOf: current.asOf,
      companyName: current.companyName, scope: current.scope, ruleVersion: current.ruleVersion,
      costRuleVersion: current.costRuleVersion, productCode: current.productCode, productName: current.name, unit: current.unit,
    });
  } finally { f.service.read = actualRead; }
  assert.equal(authorizedExportReads, 1);
  assert.deepEqual(Buffer.from(downloaded.bytes), Buffer.concat(renderStockCsv(exportedReport).chunks),
    'The formatter snapshot must survive real HTTP headers/body and strict client decoding byte for byte');
  assertStockCsv(Buffer.from(downloaded.bytes), exportedReport);
  assert.equal(exportHeaders.get('x-csv-snapshot'), current.snapshotId);
  assert.deepEqual(persistedEffects(f.service), reverseEffects, 'Report and export reads are effect-free');

  const reversedDelivery = success(await f.request(`${BASE}/stock-movements/${delivery.id}/reverse`, {
    method: 'POST', session, body: { date: DATE, reason: 'Synthetic delivery reversal after return reversal' },
  }));
  const reversedReceipt = success(await f.request(`${BASE}/stock-movements/${receipt.id}/reverse`, {
    method: 'POST', session, body: { date: DATE, reason: 'Synthetic receipt reversal after delivery reversal' },
  }));
  assert.equal(reversedDelivery.status, 'reversed'); assert.equal(reversedReceipt.status, 'reversed');
  const finalLedger = success(await f.request(`${BASE}/stock-ledger?productId=${product.id}`, { session }), 200);
  assert.equal(finalLedger.quantity, '0.000'); assert.equal(finalLedger.value, '0.00');
  const inventory = success(await f.request(`${BASE}/inventory-overview`, { session }), 200);
  const inventoryProduct = inventory.rows.find(row => row.productId === product.id);
  assert.equal(inventoryProduct.pendingReceiptQuantity, '2.000');
  assert.equal(inventoryProduct.pendingDeliveryQuantity, '3.000');
  assert.equal(inventoryProduct.returnedQuantity, '0.000');
  assert.equal(f.service.verifyAll().ok, true);
});

test('stock HTTP requests refresh revoked membership, downgraded roles and inactive sessions before exports or cached mutation replies', async t => {
  const f = await stockHttpFixture(t);
  const admin = await f.login(); const viewer = await f.login('viewer@demo.local');
  const { product, purchase } = await setup(f, admin, COMPANY, '-REVOKE');
  const receiptBody = { documentId: purchase.id, number: 'HTTP-STOCK-REVOKED-RECEIPT', date: DATE,
    lines: [{ documentLineId: purchase.lines[0].id, quantity: '2' }] };
  success(await f.request(`${BASE}/stock-receipts`, {
    method: 'POST', session: admin, body: receiptBody, key: 'http-stock-revoked-cached-receipt',
  }));
  const report = success(await f.request(`${BASE}/stock-ledger?productId=${product.id}`, { session: admin }), 200);
  const before = persistedEffects(f.service);
  const guardianId=f.service.accessCommand(f.service.getUser(admin.user.id),'user.create',{username:'stock-http-guardian@synthetic.local',name:'Synthetic second administrator',role:'admin',
    password:'Synthetic-Guardian-2026',companyIds:[COMPANY],reason:'Preserve an administrator while revoking old stock sessions'},'stock-http-create-guardian').event.targetUserId;
  const target=id=>f.service._safeAccessUser(f.service._get('SELECT * FROM users WHERE id=?',id));
  const update=(id,patch)=>{
    const user=target(id);return f.service.accessCommand(f.service.getUser(guardianId),'user.update',{id,name:user.name,role:user.role,active:user.active,
      expectedRevision:user.revision,reason:'Synthetic stock authority change',...patch},'stock-http-update-'+id+'-'+user.revision);
  };
  const membership=granted=>{
    const user=target(viewer.user.id);return f.service.accessCommand(f.service.getUser(guardianId),'membership.set',{id:user.id,companyId:COMPANY,granted,
      expectedRevision:user.revision,reason:'Synthetic stock company access change'},'stock-http-membership-'+user.revision);
  };
  membership(false);let afterAccess=persistedEffects(f.service);
  rejected(await f.request(`${BASE}/stock-ledger?productId=${product.id}`, { session: viewer }), 401, 'AUTH_REQUIRED');
  rejected(await f.request(exportUrl(report), { session: viewer }), 401, 'AUTH_REQUIRED');
  const withoutCompany=await f.login('viewer@demo.local');
  rejected(await f.request(`${BASE}/stock-ledger?productId=${product.id}`, { session: withoutCompany }), 403, 'COMPANY_FORBIDDEN');
  rejected(await f.request(exportUrl(report), { session: withoutCompany }), 403, 'FORBIDDEN');
  assert.deepEqual(persistedEffects(f.service),afterAccess);
  update(admin.user.id,{role:'viewer'});afterAccess=persistedEffects(f.service);
  rejected(await f.request(`${BASE}/stock-receipts`,{method:'POST',session:admin,body:receiptBody,key:'http-stock-revoked-cached-receipt'}),401,'AUTH_REQUIRED');
  const downgraded=await f.login();
  rejected(await f.request(`${BASE}/stock-receipts`,{method:'POST',session:downgraded,body:receiptBody,key:'http-stock-revoked-cached-receipt'}),403,'FORBIDDEN');
  rejected(await f.request(`${BASE}/products`,{method:'POST',session:downgraded,body:{code:'REVOKED-ROLE-PRODUCT',name:'Must not be created',unit:'adet'}}),403,'FORBIDDEN');
  assert.deepEqual(persistedEffects(f.service),afterAccess);
  update(admin.user.id,{active:false});afterAccess=persistedEffects(f.service);
  rejected(await f.request(exportUrl(report),{session:downgraded}),401,'AUTH_REQUIRED');
  assert.deepEqual(persistedEffects(f.service),afterAccess);
  update(admin.user.id,{active:true,role:'admin'});afterAccess=persistedEffects(f.service);
  for(const oldSession of [admin,downgraded]) {
    rejected(await f.request(`${BASE}/stock-movements`,{session:oldSession}),401,'AUTH_REQUIRED');
    rejected(await f.request(`${BASE}/stock-receipts`,{method:'POST',session:oldSession,body:receiptBody,key:'http-stock-revoked-cached-receipt'}),401,'AUTH_REQUIRED');
  }
  const freshAdmin=await f.login();
  assert.equal(success(await f.request(`${BASE}/stock-receipts`,{method:'POST',session:freshAdmin,body:receiptBody,key:'http-stock-revoked-cached-receipt'})).documentId,purchase.id);
  assert.deepEqual(persistedEffects(f.service),afterAccess,'Fresh authorized replay adds no source after old epochs were revoked');
  membership(true);afterAccess=persistedEffects(f.service);
  rejected(await f.request(exportUrl(report),{session:withoutCompany}),401,'AUTH_REQUIRED');
  success(await f.request(`${BASE}/stock-ledger?productId=${product.id}`,{session:await f.login('viewer@demo.local')}),200);
  assert.deepEqual(persistedEffects(f.service),afterAccess);
  for(const table of Object.keys(before.counts).filter(name=>!['audit','outbox','idempotency'].includes(name)))assert.equal(afterAccess.counts[table],before.counts[table]);
  for(const table of ['audit','outbox'])assert.equal(afterAccess.counts[table],(BigInt(before.counts[table])+6n).toString(),`Exactly six authorized access events affect ${table}`);
  assert.equal(afterAccess.counts.idempotency,(BigInt(before.counts.idempotency)+5n).toString());
  assert.equal(f.service.verifyAll().ok, true);
});

test('stock HTTP CSV source faults and source-count budgets fail before attachment headers and leave the database unchanged', async t => {
  const f = await stockHttpFixture(t);
  const session = await f.login();
  const { product, purchase } = await setup(f, session, COMPANY, '-FAIL-CLOSED');
  success(await f.request(`${BASE}/stock-receipts`, { method: 'POST', session, body: {
    documentId: purchase.id, number: 'HTTP-STOCK-FAIL-CLOSED-RECEIPT', date: DATE,
    lines: [{ documentLineId: purchase.lines[0].id, quantity: '2' }],
  } }));
  const report = success(await f.request(`${BASE}/stock-ledger?productId=${product.id}`, { session }), 200);
  const before = persistedEffects(f.service);
  const actualGet = f.service._get; const actualRows = f.service._stockRows; const actualBudget = f.service._stockBudget;
  let materialized = 0; let sourceLimit; let countArgs;
  f.service._stockBudget = function(companyId, asOf, productId, limit) {
    sourceLimit = limit;
    return actualBudget.call(this, companyId, asOf, productId, limit);
  };
  f.service._get = function(sql, ...args) {
    // Project an oversized count only at the stock-source query. This is a small
    // injected transport boundary, not a claim that 100001 DB rows were loaded.
    if (/^SELECT COUNT\(\*\) AS count FROM stock_lines l JOIN stock_movements s /u.test(sql)) {
      countArgs = args; return { count: 100001n };
    }
    return actualGet.call(this, sql, ...args);
  };
  f.service._stockRows = function(...args) { ++materialized; return actualRows.apply(this, args); };
  try {
    rejected(await f.request(exportUrl(report), { session }), 413, 'CSV_EXPORT_TOO_LARGE');
    assert.equal(sourceLimit, 100000); assert.deepEqual(countArgs, [COMPANY, product.id]);
    assert.equal(materialized, 0, 'The authorized snapshot must count/reject sources before loading report rows');
  } finally {
    f.service._get = actualGet; f.service._stockRows = actualRows; f.service._stockBudget = actualBudget;
  }

  const actualLedger = f.service._stockLedger;
  try {
    for (const corrupt of [
      actual => ({ ...actual, rows: [{ ...actual.rows[0], productId: 'foreign-product' }] }),
      actual => ({ ...actual, rows: [{ ...actual.rows[0], journalId: null }] }),
      actual => ({ ...actual, rows: [{ ...actual.rows[0], quantityDelta: 2 }] }),
    ]) {
      f.service._stockLedger = function(...args) { return corrupt(actualLedger.apply(this, args)); };
      rejected(await f.request(exportUrl(report), { session }), 400, 'CSV_INVALID_INPUT');
    }
    f.service._stockLedger = function(...args) {
      actualLedger.apply(this, args);
      throw new Error('SYNTHETIC_SOURCE_FAILURE_DO_NOT_EXPOSE');
    };
    const failure = rejected(await f.request(exportUrl(report), { session }), 500, 'INTERNAL_ERROR');
    assert.doesNotMatch(failure.bytes.toString('utf8'), /SYNTHETIC_SOURCE_FAILURE_DO_NOT_EXPOSE|stock_lines|SELECT|Error:/u);
  } finally { f.service._stockLedger = actualLedger; }

  const response = await fetch(f.origin + exportUrl(report), { headers: { Cookie: session.cookie }, redirect: 'manual' });
  const announcedBytes = Number(response.headers.get('x-csv-bytes'));
  assert.ok(Number.isSafeInteger(announcedBytes) && announcedBytes > 1);
  await assert.rejects(readStockCsvResponse(response, {
    companyId: COMPANY, snapshotId: report.snapshotId, dimensionId: product.id, asOf: report.asOf, maxBytes: announcedBytes - 1,
  }), error => error.code === 'CSV_TOO_LARGE');
  const recovered = await f.request(exportUrl(report), { session });
  assert.equal(recovered.status, 200, JSON.stringify(recovered.data));
  assertStockCsv(recovered.bytes, report);
  assert.deepEqual(persistedEffects(f.service), before);
  assert.equal(f.service.verifyAll().ok, true);
});
