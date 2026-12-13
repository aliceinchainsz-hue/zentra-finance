import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { cashflowFixture, cashflowHttpFixture, cashflowDocument, cashflowPayment, cashflowCounts,
  financialFingerprint, canonicalJson, independentCents, errorEnvelope, COMPANY } from './cashflow-helpers.mjs';

export { cashflowFixture as comparisonFixture, cashflowHttpFixture as comparisonHttpFixture,
  cashflowDocument, cashflowPayment, cashflowCounts, financialFingerprint, independentCents, errorEnvelope, COMPANY };
export const compareParams = { asOf: '2026-10-01', actualAsOf: '2026-10-04', horizonEnd: '2026-10-06' };
export const comparisonPath = (companyId = COMPANY, params = compareParams) => `/api/companies/${companyId}/cash-comparison?` + new URLSearchParams(params);
export const clone = value => JSON.parse(JSON.stringify(value));
export function stableComparison(report) {
  const value = clone(report); delete value.generatedAt; delete value.plan.generatedAt; delete value.actual.generatedAt;
  return value;
}
export function rehashComparison(report) {
  const value = stableComparison(report); delete value.snapshotId;
  report.snapshotId = createHash('sha256').update(canonicalJson(value)).digest('hex'); return report;
}
export function assertComparisonHash(report) {
  assert.match(report.snapshotId, /^[a-f0-9]{64}$/);
  const copy = clone(report), claimed = copy.snapshotId; rehashComparison(copy); assert.equal(copy.snapshotId, claimed);
  for (const current of [report, report.plan, report.actual]) assert.ok(Number.isFinite(Date.parse(current.generatedAt)));
}
export function nativeComparisonCut(f, asOf, companyId = COMPANY) {
  const reader = (resource, params = {}) => f.service.read(f.service.getUser('admin-user'), companyId, resource, params);
  const cut = { asOf };
  return { companyId, asOf, cashAsOf: asOf, documents: reader('documents', cut), payments: reader('payments', cut),
    'stock-movements': reader('stock-movements', cut), refunds: reader('refunds', cut), parties: reader('parties'),
    'cash-accounts': reader('cash-accounts', cut), transfers: reader('transfers', cut), journals: reader('journals', cut),
    'trial-balance': reader('trial-balance', cut) };
}
export function nativeComparisonWitness(f, params = compareParams, companyId = COMPANY) {
  return { baseline: nativeComparisonCut(f, params.asOf, companyId), actual: nativeComparisonCut(f, params.actualAsOf, companyId) };
}
export function comparisonSources(f, suffix = 'C') {
  const sale = cashflowDocument(f, { number: `COMPARE-SALE-${suffix}`, dueDate: '2026-10-03' });
  const purchase = cashflowDocument(f, { kind: 'purchase', number: `COMPARE-BUY-${suffix}`, net: '500', dueDate: '2026-10-04' });
  const outside = cashflowDocument(f, { number: `COMPARE-OUTSIDE-${suffix}`, net: '100', taxRate: '0', dueDate: '2026-10-11' });
  const added = cashflowDocument(f, { number: `COMPARE-NEW-${suffix}`, net: '50', taxRate: '0', date: '2026-10-02', dueDate: '2026-10-03' });
  const receipt = cashflowPayment(f, sale, { amount: '400', number: `COMPARE-IN-${suffix}` });
  const paid = cashflowPayment(f, purchase, { amount: '250', number: `COMPARE-OUT-${suffix}` });
  const known = cashflowPayment(f, outside, { amount: '100', number: `COMPARE-KNOWN-${suffix}` });
  const newReceipt = cashflowPayment(f, added, { amount: '50', number: `COMPARE-NEW-IN-${suffix}` });
  const transfer = f.command('transfer.post', { fromCashAccountId: 'demo-bank', toCashAccountId: 'demo-cash',
    amount: '20', date: '2026-10-02', reference: `COMPARE-NEUTRAL-${suffix}` });
  assert.equal(f.read('overview').cashBalance, '20300.00');
  return { sale, purchase, outside, added, receipt, paid, known, newReceipt, transfer };
}
export async function actualComparisonHttpSetup(f, session, suffix = 'HTTP') {
  const post = async (resource, body) => {
    const response = await f.request(`/api/companies/${COMPANY}/${resource}`, { session, method: 'POST', body, key: randomUUID() });
    assert.equal(response.status, 201, JSON.stringify(response.data)); return response.data;
  };
  const sale = await post('documents', { kind: 'sale', number: `COMPARE-HTTP-SALE-${suffix}`, partyId: 'demo-customer',
    date: '2026-10-01', dueDate: '2026-10-03', lines: [{ description: 'Synthetic comparison sale', quantity: '1', unitPrice: '1000', taxRate: '20' }] });
  const purchase = await post('documents', { kind: 'purchase', number: `COMPARE-HTTP-BUY-${suffix}`, partyId: 'demo-supplier',
    date: '2026-10-01', dueDate: '2026-10-04', lines: [{ description: 'Synthetic comparison purchase', quantity: '1', unitPrice: '500', taxRate: '20' }] });
  const receipt = await post('payments', { documentId: sale.id, cashAccountId: 'demo-bank', date: '2026-10-02', amount: '400', number: `COMPARE-HTTP-IN-${suffix}` });
  const payment = await post('payments', { documentId: purchase.id, cashAccountId: 'demo-bank', date: '2026-10-02', amount: '250', number: `COMPARE-HTTP-OUT-${suffix}` });
  const transfer = await post('transfers', { fromCashAccountId: 'demo-bank', toCashAccountId: 'demo-cash', date: '2026-10-02', amount: '20', reference: `COMPARE-HTTP-NEUTRAL-${suffix}` });
  return { sale, purchase, receipt, payment, transfer };
}
