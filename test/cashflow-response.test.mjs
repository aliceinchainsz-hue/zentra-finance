import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { validateCashflowOutcome, parseCashflowResponse } from '../public/cashflow-ui.mjs';
import { cashflowFixture, cashflowDocument, cashflowPayment, partialCashflowSources, canonicalJson, COMPANY } from './cashflow-helpers.mjs';
import { postStockDocument } from './stock-helpers.mjs';

const base = `/api/companies/${COMPANY}`;
const clone = value => JSON.parse(JSON.stringify(value));
function rehash(report) { const { snapshotId, generatedAt, ...snapshot } = report;
  report.snapshotId = createHash('sha256').update(canonicalJson(snapshot)).digest('hex'); return report; }
function witness(f, asOf) {
  const params = asOf === null ? {} : { asOf };
  return { companyId: COMPANY, asOf, documents: f.read('documents', params), payments: f.read('payments', params),
    'stock-movements': f.read('stock-movements', params), refunds: f.read('refunds', params), parties: f.read('parties'),
    'cash-accounts': f.read('cash-accounts', params), cashAsOf: asOf };
}
async function accepts(path, value, context) {
  assert.deepEqual(await validateCashflowOutcome(path, clone(value), context), value);
  const response = new Response(JSON.stringify(value), { status: 200, headers: { 'Content-Type': 'application/json; charset=utf-8' } });
  assert.deepEqual(await parseCashflowResponse(response, { path, ...context }), value);
}
async function rejects(path, value, context, code = 'INVALID_RESPONSE') {
  await assert.rejects(validateCashflowOutcome(path, value, context), error => { assert.equal(error.code, code); return true; });
}

test('public cashflow validators accept actual source-backed reports but reject coherent payment omission, rebound scope and forged source names before rendering', async t => {
  const f = await cashflowFixture(t), s = partialCashflowSources(f), asOf = '2026-10-03', expectedCashflowSources = witness(f, asOf);
  const listPath = base + '/settlement-list?asOf=2026-10-03&referenceDate=2026-10-03', flowPath = base + '/cash-flow?asOf=2026-10-03&referenceDate=2026-10-03&horizonEnd=2026-10-04';
  const listed = f.read('settlement-list', { asOf, referenceDate: asOf }), planned = f.read('cash-flow', { asOf, referenceDate: asOf, horizonEnd: '2026-10-04' });
  await accepts(listPath, listed, { expectedCashflowSources }); await accepts(flowPath, planned, { expectedCashflowSources });
  const previewPath = base + '/settlement-preview?documentId=' + s.sale.id, preview = f.read('settlement-preview', { documentId: s.sale.id });
  await accepts(previewPath, preview, { expectedCashflowSources: witness(f, null) });
  const omitted = clone(listed); omitted.sourceSnapshot.payments = omitted.sourceSnapshot.payments.filter(item => item.id !== s.receipt.id);
  const row = omitted.rows.find(item => item.documentId === s.sale.id); row.paidAmount = '0.00'; row.outstanding = '1200.00'; row.sourceRefs = row.sourceRefs.filter(item => item.sourceId !== s.receipt.id);
  omitted.totals.receivables = '1200.00'; rehash(omitted);
  assert.ok(omitted.sourceSnapshot.ledger.rows.some(item => item.sourceId === s.receipt.id));
  await rejects(listPath, omitted, { expectedCashflowSources });
  const rebound = rehash({ ...clone(listed), asOf: '2026-10-02' }); await rejects(listPath, rebound, { expectedCashflowSources });
  const renamed = clone(listed); renamed.rows.find(item => item.documentId === s.sale.id).partyName = 'Coherently forged customer label'; rehash(renamed);
  await rejects(listPath, renamed, { expectedCashflowSources });
  const opening = clone(planned), openingRows = opening.sourceSnapshot.ledger.rows.filter(item => item.sourceType === 'opening');
  assert.equal(openingRows.length, 2); openingRows.find(item => item.cashAccountId === 'demo-bank').debit = '30000.00';
  openingRows.find(item => item.cashAccountId === null).credit = '30000.00';
  let running = 0n; for (const line of opening.sourceSnapshot.ledger.rows) { running += BigInt(line.debit.replace('.', '')) - BigInt(line.credit.replace('.', ''));
    const absolute = running < 0n ? -running : running; line.balance = (running < 0n ? '-' : '') + absolute / 100n + '.' + String(absolute % 100n).padStart(2, '0'); }
  opening.openingBalance = '30150.00'; opening.closingBalance = '30600.00';
  for (const bucket of opening.buckets) { const value = BigInt(bucket.cumulativeBalance.replace('.', '')) + 1000000n;
    bucket.cumulativeBalance = value / 100n + '.' + String(value % 100n).padStart(2, '0'); }
  rehash(opening); assert.equal(opening.sourceSnapshot.ledger.balance, '0.00');
  await rejects(flowPath, opening, { expectedCashflowSources });
  await rejects(listPath, clone(listed), {}, 'INVALID_RESPONSE');
  await rejects(listPath, clone(listed), { expectedCashflowSources: { ...expectedCashflowSources, asOf: '2026-10-02' } });
  await rejects(listPath, clone(listed), { expectedCashflowSources: { ...expectedCashflowSources, companyId: 'demo-company-2' } });
  for (const badPath of [listPath + '&unknown=1', listPath + '&asOf=2026-10-03', previewPath + '&asOf=2026-10-03']) {
    await rejects(badPath, badPath.includes('settlement-preview') ? clone(preview) : clone(listed), {
      expectedCashflowSources: badPath.includes('settlement-preview') ? witness(f, null) : expectedCashflowSources });
  }
  const malformed = new Response('{unfinished', { status: 200, headers: { 'Content-Type': 'application/json' } });
  await assert.rejects(parseCashflowResponse(malformed, { path: listPath, expectedCashflowSources }), error => { assert.equal(error.code, 'INVALID_RESPONSE'); return true; });
});

test('zero-credit journal-less returns require independent source completeness, and guarded payment receipts retain exact request/preview binding', async t => {
  const f = await cashflowFixture(t), product = f.command('product.create', { code: 'FLOW-RESPONSE-TINY', name: 'Synthetic zero-credit source', unit: 'adet' });
  const purchase = postStockDocument(f, { productId: product.id, number: 'FLOW-RESPONSE-TINY-BUY', quantity: '0.003', unitPrice: '3.3333', date: '2026-10-01' });
  f.command('stock.receipt.post', { documentId: purchase.id, date: '2026-10-01', number: 'FLOW-RESPONSE-TINY-RECEIPT', lines: [{ documentLineId: purchase.lines[0].id, quantity: '0.003' }] });
  const sale = postStockDocument(f, { kind: 'sale', productId: product.id, number: 'FLOW-RESPONSE-TINY-SALE', quantity: '0.003', unitPrice: '3.3333', date: '2026-10-01' });
  const delivery = f.command('stock.delivery.post', { documentId: sale.id, date: '2026-10-02', number: 'FLOW-RESPONSE-TINY-DELIVERY', lines: [{ documentLineId: sale.lines[0].id, quantity: '0.003' }] });
  const returned = f.command('stock.return.post', { deliveryId: delivery.id, date: '2026-10-03', number: 'FLOW-RESPONSE-TINY-RETURN', reason: 'Synthetic zero journal return', lines: [{ deliveryLineId: delivery.lines[0].id, quantity: '0.001' }] });
  assert.equal(returned.creditTotal, '0.00'); assert.equal(returned.cost, '0.00'); assert.equal(returned.journalId, null);
  const path = base + '/settlement-list?asOf=2026-10-03', listed = f.read('settlement-list', { asOf: '2026-10-03' }), expectedCashflowSources = witness(f, '2026-10-03');
  await accepts(path, listed, { expectedCashflowSources });
  const omitted = clone(listed), originalRow = clone(omitted.rows.find(item => item.documentId === sale.id));
  omitted.sourceSnapshot.returns = omitted.sourceSnapshot.returns.filter(item => item.id !== returned.id);
  omitted.rows.find(item => item.documentId === sale.id).sourceRefs = omitted.rows.find(item => item.documentId === sale.id).sourceRefs.filter(item => item.sourceId !== returned.id); rehash(omitted);
  assert.equal(omitted.rows.find(item => item.documentId === sale.id).outstanding, originalRow.outstanding); assert.deepEqual(omitted.totals, listed.totals);
  await rejects(path, omitted, { expectedCashflowSources });
  const normal = cashflowDocument(f, { number: 'FLOW-RESPONSE-PAYMENT' }), previewPath = base + '/settlement-preview?documentId=' + normal.id;
  const preview = f.read('settlement-preview', { documentId: normal.id }), body = { documentId: normal.id, cashAccountId: 'demo-bank', date: '2026-10-03', amount: '1', number: 'FLOW-RESPONSE-GUARDED-IN', expectedSnapshot: preview.snapshotId }, key = 'flow-response-guarded-key';
  const paymentWitness = witness(f, null); await accepts(previewPath, preview, { expectedCashflowSources: paymentWitness });
  const receipt = f.command('payment.post', body, key), context = { method: 'POST', body, key, expectedActor: f.service.getUser('admin-user'), expectedSettlementPreview: preview, expectedCashflowSources: paymentWitness };
  assert.deepEqual(await validateCashflowOutcome(base + '/payments', clone(receipt), context), receipt);
  await rejects(base + '/payments', { ...clone(receipt), documentId: sale.id }, context, 'AMBIGUOUS_RESPONSE');
  await rejects(base + '/payments', { ...clone(receipt), amount: '2.00' }, context, 'AMBIGUOUS_RESPONSE');
  await rejects(base + '/payments', clone(receipt), { ...context, expectedSettlementPreview: { ...preview, snapshotId: 'a'.repeat(64) } }, 'AMBIGUOUS_RESPONSE');
  await rejects(base + '/payments', clone(receipt), { ...context, expectedActor: { ...context.expectedActor, companyIds: [] } }, 'AMBIGUOUS_RESPONSE');
  await rejects(base + '/payments', clone(receipt), { ...context, expectedActor: { ...context.expectedActor, role: 'viewer' } }, 'AMBIGUOUS_RESPONSE');
  assert.equal(f.service.verifyAll().ok, true);
});

test('equal bank and cash receipts cannot exchange their source cash legs, including coherent original and reversal pairs', async t => {
  const f = await cashflowFixture(t), sale = cashflowDocument(f, { number: 'FLOW-RESPONSE-CASH-ORIGIN' });
  const bank = cashflowPayment(f, sale, { amount: '400', cashAccountId: 'demo-bank', number: 'FLOW-RESPONSE-BANK-IN' });
  const cash = cashflowPayment(f, sale, { amount: '400', cashAccountId: 'demo-cash', number: 'FLOW-RESPONSE-CASH-IN' });
  const ids = new Set([bank.id, cash.id]);
  const cashTotals = report => {
    const totals = new Map();
    for (const row of report.sourceSnapshot.ledger.rows) if (row.cashAccountId !== null) {
      totals.set(row.cashAccountId, (totals.get(row.cashAccountId) ?? 0n) + BigInt(row.debit.replace('.', '')) - BigInt(row.credit.replace('.', '')));
    }
    return [...totals].sort(([a], [b]) => a.localeCompare(b));
  };
  async function check(asOf, expectedLegs, expectedOutstanding) {
    const reports = [
      [base + `/settlement-list?asOf=${asOf}`, f.read('settlement-list', { asOf }), witness(f, asOf)],
      [base + `/cash-flow?asOf=${asOf}&horizonEnd=2026-10-04`, f.read('cash-flow', { asOf, horizonEnd: '2026-10-04' }), witness(f, asOf)],
      [base + '/settlement-preview?documentId=' + sale.id, f.read('settlement-preview', { documentId: sale.id }), witness(f, null)],
    ];
    for (const [path, actual, expectedCashflowSources] of reports) {
      await accepts(path, actual, { expectedCashflowSources });
      const document = actual.document ?? actual.rows?.find(row => row.documentId === sale.id);
      if (document) assert.equal(document.outstanding, expectedOutstanding);
      for (const exchangeAccountCodes of [false, true]) {
        const forged = clone(actual), legs = forged.sourceSnapshot.ledger.rows.filter(row => ids.has(row.sourceId) && row.cashAccountId !== null);
        assert.equal(legs.length, expectedLegs);
        for (const leg of legs) {
          assert.ok(['payment', 'payment-reversal'].includes(leg.sourceType));
          leg.cashAccountId = leg.cashAccountId === 'demo-bank' ? 'demo-cash' : 'demo-bank';
          // The second vector also keeps each account's 100/102 kind correct.
          // Money, source cards and independently loaded account totals stay unchanged.
          if (exchangeAccountCodes) leg.accountCode = leg.accountCode === '102' ? '100' : '102';
        }
        assert.deepEqual(cashTotals(forged), cashTotals(actual));
        assert.deepEqual(forged.sourceSnapshot.payments, actual.sourceSnapshot.payments);
        assert.deepEqual(forged.document ?? forged.rows ?? forged.scheduledRows, actual.document ?? actual.rows ?? actual.scheduledRows);
        rehash(forged);
        assert.notEqual(forged.snapshotId, actual.snapshotId);
        await rejects(path, forged, { expectedCashflowSources });
      }
      const wrongKind = clone(actual), bankLegs = wrongKind.sourceSnapshot.ledger.rows.filter(row => row.sourceId === bank.id && row.cashAccountId !== null);
      assert.equal(bankLegs.length, expectedLegs / 2);
      for (const leg of bankLegs) {
        assert.equal(leg.cashAccountId, 'demo-bank'); assert.equal(leg.accountCode, '102');
        // Keep the exact bank ID and original/inverse money, but call the
        // account cash. A preview needs its independent current account card
        // to distinguish this coherent source-kind substitution.
        leg.accountCode = '100';
      }
      assert.deepEqual(cashTotals(wrongKind), cashTotals(actual));
      assert.deepEqual(wrongKind.sourceSnapshot.payments, actual.sourceSnapshot.payments);
      rehash(wrongKind); await rejects(path, wrongKind, { expectedCashflowSources });
      if (path.includes('settlement-preview')) {
        const missingCards = { ...expectedCashflowSources }; delete missingCards['cash-accounts'];
        await rejects(path, clone(actual), { expectedCashflowSources: missingCards });
        await rejects(path, clone(actual), { expectedCashflowSources: { ...expectedCashflowSources, cashAsOf: asOf } });
      }
    }
  }
  assert.equal(f.read('overview').cashBalance, '20800.00');
  await check('2026-10-02', 2, '400.00');
  f.command('payment.reverse', { id: bank.id, date: '2026-10-03', reason: 'Synthetic source bank inverse' });
  f.command('payment.reverse', { id: cash.id, date: '2026-10-03', reason: 'Synthetic source cash inverse' });
  assert.equal(f.read('overview').cashBalance, '20000.00');
  await check('2026-10-03', 4, '1200.00');
  assert.equal(f.service.verifyAll().ok, true);
});
