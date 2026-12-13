import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { cashflowHttpFixture, cashflowCounts, financialFingerprint, errorEnvelope, assertReportHash, COMPANY } from './cashflow-helpers.mjs';
import { heldBodyRequest } from './access-helpers.mjs';

const base = `/api/companies/${COMPANY}`;
async function post(f, session, path, body, extra = {}) {
  const result = await f.request(path, { session, method: 'POST', body, ...extra });
  assert.equal(result.status, 201, JSON.stringify(result.data)); return result.data;
}
async function report(f, session, path) {
  const result = await f.request(path, { session }); assert.equal(result.status, 200, JSON.stringify(result.data)); assertReportHash(result.data); return result.data;
}
async function invoice(f, session, { kind = 'sale', number, amount = '1000', taxRate = '20', dueDate = '2026-10-03' }) {
  return post(f, session, base + '/documents', { kind, number, partyId: kind === 'sale' ? 'demo-customer' : 'demo-supplier', date: '2026-10-01', dueDate,
    lines: [{ description: 'Synthetic actual HTTP cashflow source', quantity: '1', unitPrice: amount, taxRate }] });
}

test('actual HTTP due and settlement snapshots bind source-backed partial receipt/payment and balanced original journals', async t => {
  const f = await cashflowHttpFixture(t), admin = await f.login(), viewer = await f.login('viewer@demo.local');
  const sale = await invoice(f, admin, { number: 'FLOW-HTTP-SALE' }), purchase = await invoice(f, admin, { kind: 'purchase', number: 'FLOW-HTTP-BUY', amount: '500', dueDate: '2026-10-04' });
  const initial = await report(f, admin, base + '/settlement-preview?documentId=' + sale.id);
  const receipt = await post(f, admin, base + '/payments', { documentId: sale.id, cashAccountId: 'demo-bank', date: '2026-10-02', amount: '400', number: 'FLOW-HTTP-IN', expectedSnapshot: initial.snapshotId });
  await post(f, admin, base + '/payments', { documentId: purchase.id, cashAccountId: 'demo-bank', date: '2026-10-02', amount: '250', number: 'FLOW-HTTP-OUT' });
  const before = cashflowCounts(f.service), fingerprint = financialFingerprint(f.service);
  const listed = await report(f, viewer, base + '/settlement-list?asOf=2026-10-03&referenceDate=2026-10-03');
  assert.deepEqual(listed.totals, { receivables: '800.00', payables: '350.00', customerCredits: '0.00', supplierCredits: '0.00' });
  const row = listed.rows.find(item => item.documentId === sale.id); assert.equal(row.outstanding, '800.00'); assert.equal(row.paidAmount, '400.00');
  assert.equal(row.dueStatus, 'due'); assert.ok(row.sourceRefs.some(ref => ref.sourceId === receipt.id && ref.journalId === receipt.journalId));
  const narrow = await report(f, viewer, base + '/cash-flow?asOf=2026-10-03&referenceDate=2026-10-03&horizonEnd=2026-10-03');
  assert.deepEqual([narrow.openingBalance, narrow.forecastInflow, narrow.forecastOutflow, narrow.closingBalance, narrow.outsideHorizonOutflow], ['20150.00', '800.00', '0.00', '20950.00', '350.00']);
  const inclusive = await report(f, admin, base + '/cash-flow?asOf=2026-10-03&referenceDate=2026-10-03&horizonEnd=2026-10-04');
  assert.deepEqual([inclusive.forecastInflow, inclusive.forecastOutflow, inclusive.closingBalance], ['800.00', '350.00', '20600.00']);
  for (const source of [sale, purchase, receipt]) {
    const journalResult = await f.request(base + '/journals/' + source.journalId, { session: viewer }); assert.equal(journalResult.status, 200);
    const journal = journalResult.data; assert.equal(journal.sourceId, source.id);
    assert.equal(journal.lines.reduce((sum, line) => sum + BigInt(line.debit.replace('.', '')), 0n), journal.lines.reduce((sum, line) => sum + BigInt(line.credit.replace('.', '')), 0n));
  }
  assert.deepEqual(cashflowCounts(f.service), before); assert.equal(financialFingerprint(f.service), fingerprint); assert.equal(f.service.verifyAll().ok, true);
});

test('HTTP report routes reject unknown/duplicate dates, bad ranges, source suffixes and write methods without bypassing company or CSRF boundaries', async t => {
  const f = await cashflowHttpFixture(t), admin = await f.login(), viewer = await f.login('viewer@demo.local'), outsider = await f.login('outsider@demo.local');
  const sale = await invoice(f, admin, { number: 'FLOW-HTTP-VALIDATION' }), preview = await report(f, admin, base + '/settlement-preview?documentId=' + sale.id);
  const input = { documentId: sale.id, cashAccountId: 'demo-bank', date: '2026-10-02', amount: '1', number: 'FLOW-HTTP-REJECTED', expectedSnapshot: preview.snapshotId };
  const before = cashflowCounts(f.service), fingerprint = financialFingerprint(f.service);
  for (const suffix of [
    '/settlement-list', '/settlement-list?asOf=2026-10-03&asOf=2026-10-04', '/settlement-list?asOf=2026-10-03&partyId=demo-customer',
    '/settlement-list?asOf=2026-10-03&referenceDate=2026-10-02', '/cash-flow?asOf=2026-10-03',
    '/cash-flow?asOf=2026-10-03&horizonEnd=2026-10-02', '/cash-flow?asOf=2026-10-03&horizonEnd=2027-10-05',
    '/cash-flow?asOf=2026-02-30&horizonEnd=2026-10-03', '/cash-flow?asOf=2026-10-03&horizonEnd=2026-10-04&horizonEnd=2026-10-05',
    '/settlement-preview?documentId=' + sale.id + '&asOf=2026-10-03', '/settlement-preview?documentId=' + sale.id + '&documentId=' + sale.id,
  ]) errorEnvelope(await f.request(base + suffix, { session: admin }), 400, 'VALIDATION');
  for (const resource of ['settlement-list', 'cash-flow', 'settlement-preview']) {
    errorEnvelope(await f.request(base + '/' + resource + '/arbitrary-source', { session: admin }), 404, 'NOT_FOUND');
    errorEnvelope(await f.request(base + '/' + resource, { session: admin, method: 'POST', body: {} }), 405, 'METHOD_NOT_ALLOWED');
  }
  errorEnvelope(await f.request(base + '/settlement-list?asOf=2026-10-03', { session: outsider }), 403, 'COMPANY_FORBIDDEN');
  errorEnvelope(await f.request('/api/companies/demo-company-2/settlement-preview?documentId=' + sale.id, { session: admin }), 404, 'NOT_FOUND');
  errorEnvelope(await f.request(base + '/payments', { session: viewer, method: 'POST', body: input }), 403, 'FORBIDDEN');
  errorEnvelope(await f.request(base + '/payments', { session: admin, method: 'POST', body: input, origin: 'http://invalid-origin.local' }), 403, 'ORIGIN_REJECTED');
  errorEnvelope(await f.request(base + '/payments', { session: admin, method: 'POST', body: input, csrf: 'wrong-csrf' }), 403, 'CSRF_REJECTED');
  errorEnvelope(await f.request(base + '/payments', { session: admin, method: 'POST', body: { ...input, expectedSnapshot: 'not-a-sha256' } }), 400, 'VALIDATION');
  assert.deepEqual(cashflowCounts(f.service), before); assert.equal(financialFingerprint(f.service), fingerprint);
});

test('parallel HTTP guarded payments preserve one effect, exact cached receipts and a typed stale source failure before a second partial settlement', async t => {
  const f = await cashflowHttpFixture(t), admin = await f.login(), sale = await invoice(f, admin, { number: 'FLOW-HTTP-RACE', amount: '10', taxRate: '0' });
  const initial = await report(f, admin, base + '/settlement-preview?documentId=' + sale.id), key = randomUUID();
  const body = { documentId: sale.id, cashAccountId: 'demo-bank', date: '2026-10-02', amount: '6', number: 'FLOW-HTTP-SAME', expectedSnapshot: initial.snapshotId }, before = cashflowCounts(f.service);
  const duplicate = await Promise.all([1, 2].map(() => f.request(base + '/payments', { session: admin, method: 'POST', body, key })));
  assert.deepEqual(duplicate.map(result => result.status), [201, 201]); assert.equal(duplicate[0].data.id, duplicate[1].data.id);
  const after = cashflowCounts(f.service); for (const name of ['payments', 'journals', 'audit', 'outbox', 'idempotency']) assert.equal(after[name], before[name] + 1);
  const current = await report(f, admin, base + '/settlement-preview?documentId=' + sale.id); assert.equal(current.document.outstanding, '4.00');
  const failedBefore = cashflowCounts(f.service);
  errorEnvelope(await f.request(base + '/payments', { session: admin, method: 'POST', body: { ...body, number: 'FLOW-HTTP-STALE', amount: '1' } }), 409, 'PAYMENT_SOURCE_CHANGED');
  errorEnvelope(await f.request(base + '/payments', { session: admin, method: 'POST', body: { ...body, amount: '7' }, key }), 409, 'IDEMPOTENCY_CONFLICT');
  assert.deepEqual(cashflowCounts(f.service), failedBefore);
  const second = await invoice(f, admin, { number: 'FLOW-HTTP-RACE-B', amount: '10', taxRate: '0' }), snapshot = await report(f, admin, base + '/settlement-preview?documentId=' + second.id);
  const raced = await Promise.all([1, 2].map(index => f.request(base + '/payments', { session: admin, method: 'POST', body: { ...body, documentId: second.id, number: `FLOW-HTTP-OTHER-${index}`, expectedSnapshot: snapshot.snapshotId } })));
  assert.deepEqual(raced.map(result => result.status).sort(), [201, 409]); errorEnvelope(raced.find(result => result.status === 409), 409, 'PAYMENT_SOURCE_CHANGED');
  const read = await report(f, admin, base + '/settlement-preview?documentId=' + second.id); assert.equal(read.document.outstanding, '4.00');
  assert.equal(f.service.verifyAll().ok, true);
});

test('a held authenticated payment body cannot cross a real session revocation and a cached guarded payment still requires fresh role and company rights', async t => {
  const f = await cashflowHttpFixture(t), admin = await f.login(), accountant = await f.login('accountant@demo.local');
  const sale = await invoice(f, admin, { number: 'FLOW-HTTP-EPOCH' }), first = await report(f, accountant, base + '/settlement-preview?documentId=' + sale.id);
  const body = { documentId: sale.id, cashAccountId: 'demo-bank', date: '2026-10-02', amount: '1', number: 'FLOW-HTTP-HELD', expectedSnapshot: first.snapshotId };
  const held = heldBodyRequest(f, accountant, base + '/payments', body), before = cashflowCounts(f.service);
  try {
    await held.authenticated;
    const target = f.service.accessRead(f.service.getUser('admin-user')).users.find(user => user.id === 'accountant-user');
    await post(f, admin, `/api/access/users/${target.id}/sessions`, { expectedRevision: target.revision, reason: 'Synthetic held cashflow command session revoke' });
    const revoked = cashflowCounts(f.service); held.release();
    const result = await held.response; assert.equal(result.status, 401); assert.equal(result.data.error.code, 'UNAUTHENTICATED');
    assert.deepEqual(cashflowCounts(f.service), revoked); assert.equal(revoked.payments, before.payments); assert.equal(revoked.journals, before.journals);
  } finally { held.cleanup(); }
  errorEnvelope(await f.request(base + '/settlement-list?asOf=2026-10-03', { session: accountant }), 401, 'AUTH_REQUIRED');
  const fresh = await f.login('accountant@demo.local'), current = await report(f, fresh, base + '/settlement-preview?documentId=' + sale.id), key = randomUUID();
  const original = await post(f, fresh, base + '/payments', { ...body, expectedSnapshot: current.snapshotId }, { key });
  const target = f.service.accessRead(f.service.getUser('admin-user')).users.find(user => user.id === 'accountant-user');
  await post(f, admin, `/api/access/users/${target.id}`, { name: target.name, role: 'viewer', active: true, expectedRevision: target.revision, reason: 'Synthetic cached guarded payment role downgrade' });
  const viewer = await f.login('accountant@demo.local'), counts = cashflowCounts(f.service);
  errorEnvelope(await f.request(base + '/payments', { session: viewer, method: 'POST', body: { ...body, expectedSnapshot: current.snapshotId }, key }), 403, 'FORBIDDEN');
  assert.equal((await f.request(base + '/payments/' + original.id, { session: viewer })).status, 200); assert.deepEqual(cashflowCounts(f.service), counts);
  assert.equal(f.service.verifyAll().ok, true);
});
