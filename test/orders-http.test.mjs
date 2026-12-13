import test from 'node:test';
import assert from 'node:assert/strict';
import { stockHttpFixture, journalIsBalanced, COMPANY } from './stock-helpers.mjs';
import { parseCsvBytes, csvObjects, sha256Bytes } from './csv-helpers.mjs';
import { assertStockCsv } from './stock-csv-helpers.mjs';
import { reviewedHttpClose } from './reconciliation-http-close-helpers.mjs';

const BASE = '/api/companies/' + COMPANY;
const decimal = value => value.replace(/^\t/u, '').replace(',', '.');
function accepted(response, status = 201) {
  assert.equal(response.status, status, JSON.stringify(response.data)); assert.ok(response.data && typeof response.data === 'object'); return response.data;
}
function denied(response, status, code) {
  assert.equal(response.status, status, JSON.stringify(response.data)); assert.equal(response.data?.error?.code, code);
  assert.match(response.headers.get('content-type'), /^application\/json/u);
  for (const name of ['content-disposition', 'x-csv-bytes', 'x-csv-sha256', 'x-csv-snapshot']) assert.equal(response.headers.get(name), null);
}
const read = async (f, session, route) => accepted(await f.request(BASE + '/' + route, { session }), 200);
const post = async (f, session, route, body, key) => accepted(await f.request(BASE + route, { method: 'POST', session, body, ...(key ? { key } : {}) }));
function effects(f) {
  return Object.fromEntries(['orders', 'order_lines', 'order_events', 'order_event_lines', 'documents', 'document_lines', 'stock_movements',
    'stock_lines', 'payments', 'refunds', 'journals', 'journal_lines', 'audit', 'outbox', 'idempotency']
    .map(table => [table, f.service._get('SELECT COUNT(*) AS count FROM ' + table).count.toString()]));
}
function orderBody(product, kind, number, quantity = '2') {
  return { kind, number, date: '2026-10-01', expectedDate: '2026-10-31', partyId: kind === 'sale' ? 'demo-customer' : 'demo-supplier',
    lines: [{ productId: product.id, description: 'Synthetic ' + number, quantity, unitPrice: kind === 'sale' ? '10' : '5', taxRate: '20' }] };
}
const actionBody = (order, quantity, date = '2026-10-03') => ({ date, reason: 'Synthetic HTTP order action', lines: [{ orderLineId: order.lines[0].id, quantity }] });
const fulfillBody = (order, quantity, number, date = '2026-10-04') => ({ ...actionBody(order, quantity, date), dueDate: '2026-10-31', documentNumber: number + '-INV', stockNumber: number + '-STOCK' });
async function actors(f, session, suffix, quantity = '2') {
  const product = await post(f, session, '/products', { code: 'ORD-HTTP-' + suffix, name: 'Synthetic HTTP order ' + suffix, unit: 'adet' });
  const purchase = await post(f, session, '/orders', orderBody(product, 'purchase', 'ORD-HTTP-BUY-' + suffix, quantity));
  const event = await post(f, session, '/orders/' + purchase.id + '/fulfill', fulfillBody(purchase, quantity, 'ORD-HTTP-SUPPLY-' + suffix, '2026-10-02'));
  return { product, purchase, event };
}
async function csv(f, session, resource, dimension, asOf) {
  const query = new URLSearchParams({ ...dimension, ...(asOf ? { asOf } : {}) });
  const report = await read(f, session, resource + '?' + query); query.set('snapshot', report.snapshotId);
  const response = await f.request(BASE + '/' + resource + '/export.csv?' + query, { session });
  assert.equal(response.status, 200, JSON.stringify(response.data)); assert.equal(response.headers.get('x-csv-bytes'), String(response.bytes.length));
  assert.equal(response.headers.get('content-length'), String(response.bytes.length)); assert.equal(response.headers.get('x-csv-sha256'), sha256Bytes(response.bytes));
  assert.equal(response.headers.get('x-csv-company'), COMPANY); assert.equal(response.headers.get('x-csv-as-of'), asOf ?? 'all');
  assert.equal(response.headers.get('x-csv-snapshot'), report.snapshotId);
  if (resource === 'stock-ledger') assertStockCsv(response.bytes, report);
  const rows = csvObjects(parseCsvBytes(response.bytes));
  return { report, rows, bytes: response.bytes };
}

test('order HTTP commands require live session, same origin, CSRF and fresh writer authority; viewers read scoped sources while foreign companies and future events remain hidden', async t => {
  const f = await stockHttpFixture(t), admin = await f.login(), accountant = await f.login('accountant@demo.local'), viewer = await f.login('viewer@demo.local'), outsider = await f.login('outsider@demo.local');
  const a = await actors(f, admin, 'AUTH'); const body = orderBody(a.product, 'sale', 'ORD-HTTP-AUTH'); const before = effects(f);
  denied(await f.request(BASE + '/orders', { method: 'POST', body }), 401, 'AUTH_REQUIRED');
  denied(await f.request(BASE + '/orders', { method: 'POST', session: admin, body, csrf: 'wrong' }), 403, 'CSRF_REJECTED');
  denied(await f.request(BASE + '/orders', { method: 'POST', session: admin, body, origin: 'https://foreign.invalid' }), 403, 'ORIGIN_REJECTED');
  denied(await f.request(BASE + '/orders', { method: 'POST', session: viewer, body }), 403, 'FORBIDDEN');
  denied(await f.request(BASE + '/orders', { session: outsider }), 403, 'COMPANY_FORBIDDEN'); assert.deepEqual(effects(f), before);
  const order = await post(f, accountant, '/orders', body, 'orders-http-create-retry');
  assert.equal(order.status, 'open'); assert.equal(order.plannedTotal, '24.00');
  const reserved = await post(f, accountant, '/orders/' + order.id + '/reserve', actionBody(order, '1', '2026-10-03'), 'orders-http-reserve-retry');
  assert.equal(reserved.kind, 'reserve'); assert.equal(reserved.orderId, order.id);
  assert.equal((await read(f, viewer, 'orders/' + order.id)).lines[0].reservedQuantity, '1.000');
  assert.equal((await read(f, viewer, 'order-events/' + reserved.id)).id, reserved.id);
  denied(await f.request('/api/companies/demo-company-2/orders/' + order.id, { session: admin }), 404, 'NOT_FOUND');
  denied(await f.request('/api/companies/demo-company-2/order-events/' + reserved.id, { session: admin }), 404, 'NOT_FOUND');
  denied(await f.request(BASE + '/order-events/' + reserved.id + '?asOf=2026-10-02', { session: viewer }), 404, 'OUTSIDE_DATE_SCOPE');
  const history = await read(f, viewer, 'orders/' + order.id + '?asOf=2026-10-02'); assert.equal(history.events.length, 0); assert.equal(history.lines[0].reservedQuantity, '0.000');
  const completed = effects(f); const retry = await f.request(BASE + '/orders', { method: 'POST', session: accountant, body, key: 'orders-http-create-retry' });
  assert.equal(accepted(retry).id, order.id); assert.deepEqual(effects(f), completed);
  f.service.accessCommand(f.service.getUser(admin.user.id),'user.update',{id:accountant.user.id,name:accountant.user.name,role:'viewer',active:true,
    expectedRevision:accountant.user.revision,reason:'Synthetic HTTP order writer downgrade'},'orders-http-downgrade-accountant');
  const afterAccess=effects(f);
  denied(await f.request(BASE + '/orders', { method: 'POST', session: accountant, body, key: 'orders-http-create-retry' }), 401, 'AUTH_REQUIRED');
  denied(await f.request(BASE + '/orders/' + order.id + '/reserve', { method: 'POST', session: accountant, body: actionBody(order, '1'), key: 'orders-http-reserve-retry' }), 401, 'AUTH_REQUIRED');
  const freshViewer=await f.login('accountant@demo.local');
  denied(await f.request(BASE + '/orders', { method: 'POST', session: freshViewer, body, key: 'orders-http-create-retry' }), 403, 'FORBIDDEN');
  denied(await f.request(BASE + '/orders/' + order.id + '/reserve', { method: 'POST', session: freshViewer, body: actionBody(order, '1'), key: 'orders-http-reserve-retry' }), 403, 'FORBIDDEN');
  assert.deepEqual(effects(f), afterAccess);
  for(const table of Object.keys(completed).filter(name=>!['audit','outbox','idempotency'].includes(name)))assert.equal(afterAccess[table],completed[table],`Access changes must not affect ${table}`);
  assert.equal(afterAccess.audit, (BigInt(completed.audit)+1n).toString());assert.equal(afterAccess.outbox, (BigInt(completed.outbox)+1n).toString());
  assert.equal(afterAccess.idempotency, (BigInt(completed.idempotency)+1n).toString());assert.equal(f.service.verifyAll().ok, true);
});

test('partial purchase/sale fulfillment is an atomic HTTP source chain and existing finance/stock CSVs retain literal amounts and journal links without counting planned or reserved value as income', async t => {
  const f = await stockHttpFixture(t), session = await f.login(); const a = await actors(f, session, 'CHAIN', '4');
  const before = await read(f, session, 'trial-balance'); const cash = (await read(f, session, 'overview')).cashBalance;
  const order = await post(f, session, '/orders', orderBody(a.product, 'sale', 'ORD-HTTP-CHAIN-SALE', '3'));
  await post(f, session, '/orders/' + order.id + '/reserve', actionBody(order, '2'));
  assert.equal((await read(f, session, 'trial-balance')).snapshotId, before.snapshotId);
  assert.equal((await read(f, session, 'overview')).cashBalance, cash);
  const available = await read(f, session, 'order-availability'); const row = available.rows.find(value => value.productId === a.product.id);
  assert.deepEqual([row.quantity, row.reservedQuantity, row.availableQuantity], ['4.000', '2.000', '2.000']);
  const event = await post(f, session, '/orders/' + order.id + '/fulfill', fulfillBody(order, '1', 'ORD-HTTP-CHAIN-FIRST'));
  const invoice = await read(f, session, 'documents/' + event.documentId), stock = await read(f, session, 'stock-movements/' + event.stockMovementId);
  assert.deepEqual([invoice.net, invoice.tax, invoice.total, stock.cost], ['10.00', '2.00', '12.00', '5.00']);
  assert.equal(stock.sourceJournalId, invoice.journalId); assert.equal(stock.documentId, invoice.id);
  assert.equal(event.lines[0].documentLineId, invoice.lines[0].id); assert.equal(event.lines[0].stockLineId, stock.lines[0].id);
  assert.equal(event.lines[0].reservationDelta, '-1.000'); journalIsBalanced(await read(f, session, 'journals/' + invoice.journalId));
  journalIsBalanced(await read(f, session, 'journals/' + stock.journalId));
  const persisted = effects(f);
  denied(await f.request(BASE + '/orders/' + order.id + '/fulfill', { method: 'POST', session, body: fulfillBody(order, '2.001', 'ORD-HTTP-CHAIN-OVER') }), 409, 'ORDER_QUANTITY_EXCEEDED');
  assert.deepEqual(effects(f), persisted);
  const current = await csv(f, session, 'stock-ledger', { productId: a.product.id });
  assert.deepEqual([current.report.quantity, current.report.value], ['3.000', '15.00']);
  assert.ok(current.report.rows.some(value => value.sourceId === stock.id && value.documentId === invoice.id && value.journalId === stock.journalId));
  const old = await csv(f, session, 'stock-ledger', { productId: a.product.id }, '2026-10-03');
  assert.deepEqual([old.report.quantity, old.report.value], ['4.000', '20.00']); assert.equal(old.report.rows.some(value => value.sourceId === stock.id), false);
  const party = await csv(f, session, 'party-ledger', { partyId: 'demo-customer' });
  assert.equal(party.report.balance, '12.00'); const financialRows = party.rows.slice(1).filter(value => value['Kaynak Kimliği'] === invoice.id);
  assert.equal(financialRows.length, 1); assert.equal(financialRows[0]['Fiş Kimliği'], invoice.journalId); assert.equal(decimal(financialRows[0]['Hareket Borç']), '12.00');
  assert.equal(party.rows.some(value => value['Kaynak Kimliği'] === order.id || value['Kaynak Kimliği'] === event.id), false);
  assert.deepEqual(effects(f), persisted, 'Reports and actual attachments do not mutate sources'); assert.equal(f.service.verifyAll().ok, true);
});

test('HTTP reservation races, exact-key retries, cancel and ordered atomic inverses preserve conflict codes, historical metadata and closed-period boundaries', async t => {
  const f = await stockHttpFixture(t), session = await f.login(); const a = await actors(f, session, 'RACE', '1');
  const orders = [];
  for (const suffix of ['A', 'B']) orders.push(await post(f, session, '/orders', orderBody(a.product, 'sale', 'ORD-HTTP-RACE-' + suffix, '1')));
  const competing = await Promise.all(orders.map(order => f.request(BASE + '/orders/' + order.id + '/reserve', { method: 'POST', session, body: actionBody(order, '1') })));
  assert.equal(competing.filter(response => response.status === 201).length, 1); const rejected = competing.find(response => response.status !== 201);
  denied(rejected, 409, 'INSUFFICIENT_AVAILABLE_STOCK'); const winner = orders.find(order => order.id === competing.find(response => response.status === 201).data.orderId);
  const input = fulfillBody(winner, '1', 'ORD-HTTP-RACE-WINNER'), key = 'orders-http-fulfill-retry', before = effects(f);
  const retries = await Promise.all([1, 2].map(() => f.request(BASE + '/orders/' + winner.id + '/fulfill', { method: 'POST', session, body: input, key })));
  retries.forEach(response => accepted(response)); assert.equal(retries[0].data.id, retries[1].data.id); const event = retries[0].data;
  assert.equal(effects(f).order_events, String(BigInt(before.order_events) + 1n)); assert.equal(effects(f).documents, String(BigInt(before.documents) + 1n));
  const committed = effects(f);
  denied(await f.request(BASE + '/orders/' + winner.id + '/fulfill', { method: 'POST', session, body: { ...input, stockNumber: 'CHANGED' }, key }), 409, 'IDEMPOTENCY_CONFLICT');
  denied(await f.request(BASE + '/stock-movements/' + event.stockMovementId + '/reverse', { method: 'POST', session, body: { date: '2026-10-05', reason: 'Cannot split managed inverse' } }), 409, 'ORDER_MANAGED_SOURCE');
  denied(await f.request(BASE + '/documents/' + event.documentId + '/reverse', { method: 'POST', session, body: { date: '2026-10-05', reason: 'Cannot split managed invoice' } }), 409, 'ORDER_MANAGED_SOURCE');
  assert.deepEqual(effects(f), committed);
  const inverse = await post(f, session, '/order-events/' + event.id + '/reverse', { date: '2026-10-05', reason: 'Synthetic atomic HTTP inverse' });
  assert.equal(inverse.kind, 'fulfill-reversal'); assert.equal(inverse.reversalOf, event.id);
  assert.equal((await read(f, session, 'documents/' + event.documentId)).status, 'reversed');
  assert.equal((await read(f, session, 'stock-movements/' + event.stockMovementId)).status, 'reversed');
  const historical = await read(f, session, 'order-events/' + event.id + '?asOf=2026-10-04');
  assert.equal(historical.status, 'posted'); assert.equal(historical.currentStatus, 'reversed'); assert.equal(historical.reversalEventId, null);
  const reopened = await read(f, session, 'orders/' + winner.id); assert.equal(reopened.status, 'open'); assert.equal(reopened.lines[0].reservedQuantity, '0.000');
  await post(f, session, '/orders/' + winner.id + '/reserve', actionBody(winner, '1', '2026-10-06'));
  const canceled = await post(f, session, '/orders/' + winner.id + '/cancel', { date: '2026-10-07', reason: 'Synthetic remaining work canceled' });
  assert.equal(canceled.kind, 'cancel'); assert.equal((await read(f, session, 'orders/' + winner.id)).lines[0].reservedQuantity, '0.000');
  const closed = effects(f);
  denied(await f.request(BASE + '/orders/' + winner.id + '/fulfill', { method: 'POST', session, body: fulfillBody(winner, '1', 'ORD-HTTP-CANCELED', '2026-10-08') }), 409, 'ORDER_CLOSED');
  assert.deepEqual(effects(f), closed);
  const period = (await read(f, session, 'periods')).find(value => value.status === 'open'); await reviewedHttpClose(f, session, period);
  const periodEffects = effects(f), loser = orders.find(order => order.id !== winner.id);
  denied(await f.request(BASE + '/orders/' + loser.id + '/reserve', { method: 'POST', session, body: actionBody(loser, '1', '2026-10-08') }), 409, 'PERIOD_CLOSED');
  assert.deepEqual(effects(f), periodEffects); assert.equal(f.service.verifyAll().ok, true);
});
