import test from 'node:test';
import assert from 'node:assert/strict';
import { parseApiResponse, validateOutcome, editableApiError } from '../public/api-client.mjs';

test('fetch AbortError can be classified without assigning its read-only message', () => {
  const cause=new DOMException('The request was aborted','AbortError');
  const error=editableApiError(cause);
  error.message='Veriler yüklenemedi';error.code='NETWORK_ERROR';
  assert.equal(error.cause,cause);assert.equal(error.name,'AbortError');
  assert.equal(cause.message,'The request was aborted');assert.equal(cause.code,20);
});

test('ambiguous command and definite HTTP error metadata survive an editable wrapper', () => {
  for(const metadata of [
    {code:'AMBIGUOUS_RESPONSE',ambiguous:true,detail:'Interrupted committed response'},
    {status:401,code:'HTTP_ERROR',requestId:'request-1'},
    {code:'CANCELLED_SESSION'}
  ]) {
    const cause=Object.freeze(Object.assign(new Error('original'),metadata));
    const error=editableApiError(cause);error.message='localized';
    for(const [field,value] of Object.entries(metadata))assert.equal(error[field],value);
    assert.equal(cause.message,'original');assert.equal(error.cause,cause);
  }
});

const PAYMENT_PATH = '/api/companies/demo-company/payments';
const receipt = Object.freeze({
  id: 'pay-1', number: 'THS-1', kind: 'receipt', documentId: 'doc-1',
  cashAccountId: 'cash-1', date: '2026-10-03', amount: '10.00',
  status: 'posted', journalId: 'journal-1',
});
const context = Object.freeze({
  path: PAYMENT_PATH, method: 'POST', key: 'retry-payment-key',
  body: Object.freeze({ documentId: 'doc-1', cashAccountId: 'cash-1',
    date: '2026-10-03', amount: '10.00', number: 'THS-1' }),
});

function response(value, { status = 201, type = 'application/json; charset=utf-8', raw = false } = {}) {
  return new Response(raw ? value : JSON.stringify(value), {
    status, headers: { 'Content-Type': type },
  });
}

function ambiguous(error) {
  assert.ok(error instanceof Error);
  assert.equal(error.code, 'AMBIGUOUS_RESPONSE');
  assert.equal(error.ambiguous, true);
  assert.equal(error.status, undefined, 'A malformed success cannot be reclassified as a definite HTTP rejection');
  assert.equal(typeof error.detail, 'string');
  return true;
}

test('mutation 2xx with malformed, empty or missing resource JSON remains an ambiguous outcome', async t => {
  const cases = [
    ['malformed JSON', '{"id":'],
    ['empty body', ''],
    ['whitespace-only body', ' \r\n\t '],
    ['empty resource object', '{}'],
    ['null resource', 'null'],
    ['array instead of receipt', '[]'],
  ];
  for (const [label, raw] of cases) {
    await t.test(label, async () => {
      await assert.rejects(parseApiResponse(response(raw, { raw: true }), context), ambiguous);
    });
  }
  await assert.rejects(parseApiResponse(response(null, { status: 204, raw: true }), context), ambiguous);
});

test('mutation response decoding rejects incorrect content type and interrupted response reads', async () => {
  await assert.rejects(parseApiResponse(response(receipt, { type: 'text/html' }), context), ambiguous);
  const interrupted = {
    ok: true, status: 201, headers: new Headers({ 'Content-Type': 'application/json' }),
    text: async () => { throw new Error('Connection interrupted after the server may have committed'); },
  };
  await assert.rejects(parseApiResponse(interrupted, context), ambiguous);
});

test('complete payment receipts return their validated resource without changing caller command data', async () => {
  const result = await parseApiResponse(response(receipt), context);
  assert.deepEqual(result, receipt);
  assert.equal(result.amount, '10.00');
  assert.equal(context.key, 'retry-payment-key');
  assert.deepEqual(context.body, {
    documentId: 'doc-1', cashAccountId: 'cash-1', date: '2026-10-03', amount: '10.00', number: 'THS-1',
  });
  assert.equal(validateOutcome(PAYMENT_PATH, receipt, context), receipt);
});

test('missing payment receipt links and incorrectly typed decimal amounts cannot confirm a financial mutation', async t => {
  for (const field of ['id', 'number', 'kind', 'documentId', 'cashAccountId', 'date', 'amount', 'status', 'journalId']) {
    await t.test(`missing ${field}`, async () => {
      const incomplete = { ...receipt };
      delete incomplete[field];
      await assert.rejects(parseApiResponse(response(incomplete), context), ambiguous);
    });
  }
  for (const amount of [10, null, '10', '10.0', '1e1', 'NaN']) {
    await assert.rejects(parseApiResponse(response({ ...receipt, amount }), context), ambiguous);
  }
  await assert.rejects(parseApiResponse(response({ ...receipt, status: 'draft' }), context), ambiguous);
});

test('a receipt for another source, account, reference or amount cannot confirm this command', async () => {
  for (const changed of [
    { documentId: 'another-document' }, { cashAccountId: 'another-account' },
    { number: 'ANOTHER-REFERENCE' }, { date: '2026-10-04' }, { amount: '10.01' },
  ]) {
    await assert.rejects(parseApiResponse(response({ ...receipt, ...changed }), context), ambiguous);
  }
  const largeContext = { ...context, body: { ...context.body, amount: '90071992547409.91' } };
  const exactLargeReceipt = { ...receipt, amount: '90071992547409.91' };
  assert.deepEqual(await parseApiResponse(response(exactLargeReceipt), largeContext), exactLargeReceipt);
  await assert.rejects(parseApiResponse(response({ ...exactLargeReceipt, amount: '90071992547409.92' }), largeContext), ambiguous);
  const equivalentInput = { ...context, body: { ...context.body, amount: '00010.0000' } };
  assert.deepEqual(await parseApiResponse(response(receipt), equivalentInput), receipt);
});

test('reversal confirmation requires the addressed source and a linked reversal journal on the requested date', async () => {
  const reverseContext = {
    path: `${PAYMENT_PATH}/${receipt.id}/reverse`, method: 'POST', key: 'retry-reversal-key',
    body: { id: receipt.id, date: '2026-10-05', reason: 'Synthetic correction' },
  };
  const reversal = {
    ...receipt, status: 'reversed', reversalJournalId: 'journal-reversal-1',
    reversalDate: '2026-10-05', reversalReason: 'Synthetic correction',
  };
  assert.deepEqual(await parseApiResponse(response(reversal), reverseContext), reversal);
  for (const changed of [
    { id: 'another-payment' }, { status: 'posted' }, { reversalJournalId: null },
    { reversalDate: '2026-10-06' }, { reversalReason: '' },
  ]) {
    await assert.rejects(parseApiResponse(response({ ...reversal, ...changed }), reverseContext), ambiguous);
  }
});

test('definite non-2xx domain errors preserve status, code and message rather than becoming ambiguous success errors', async () => {
  const rejection = { error: { code: 'OVERPAYMENT', message: 'Synthetic payment exceeds outstanding balance', requestId: 'request-1' } };
  await assert.rejects(parseApiResponse(response(rejection, { status: 409 }), context), error => {
    assert.equal(error.status, 409);
    assert.equal(error.code, 'OVERPAYMENT');
    assert.equal(error.message, rejection.error.message);
    assert.notEqual(error.ambiguous, true);
    return true;
  });
  await assert.rejects(parseApiResponse(response({ code: 'CSRF_REJECTED', message: 'Synthetic token rejection' }, { status: 403 }), context), error => {
    assert.equal(error.status, 403);
    assert.equal(error.code, 'CSRF_REJECTED');
    assert.equal(error.message, 'Synthetic token rejection');
    assert.notEqual(error.ambiguous, true);
    return true;
  });
  await assert.rejects(parseApiResponse(response('<html>upstream unavailable</html>', { status: 503, type: 'text/html', raw: true }), context), error => {
    assert.equal(error.status, 503);
    assert.equal(error.code, 'HTTP_ERROR');
    assert.notEqual(error.ambiguous, true);
    assert.doesNotMatch(error.message, /<html>/);
    return true;
  });
});

test('read responses reject malformed money and another company/date scope without claiming a mutation outcome', async () => {
  const readContext = { path: '/api/companies/demo-company/overview?asOf=2026-10-04', method: 'GET' };
  const overview = {
    companyId: 'demo-company', currency: 'TRY', ruleVersion: 'TRY-LINE-HALF-UP-v1',
    generatedAt: '2026-10-03T05:00:00.000Z', scope: 'Financial dates through 2026-10-04', asOf: '2026-10-04',
    receivables: '800.00', payables: '0.00', cashBalance: '20400.00',
    netSales: '1000.00', expenses: '0.00', trialBalanceDifference: '0.00',
  };
  assert.deepEqual(await parseApiResponse(response(overview, { status: 200 }), readContext), overview);
  for (const changed of [{ receivables: 800 }, { companyId: 'other-company' }, { asOf: '2026-10-05' }]) {
    await assert.rejects(parseApiResponse(response({ ...overview, ...changed }, { status: 200 }), readContext), error => {
      assert.equal(error.code, 'INVALID_RESPONSE');
      assert.equal(error.ambiguous, false);
      return true;
    });
  }
});
