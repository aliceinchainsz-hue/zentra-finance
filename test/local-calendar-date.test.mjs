import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { createContext, runInContext } from 'node:vm';
import { localCalendarDate } from '../public/local-calendar-date.mjs';
import { cashflowDates, validateCashflowPair } from '../public/cashflow-ui.mjs';

// Expectations are literal calendar dates; workers use native Date and TZ, not
// copied date arithmetic. No service, account, credential or database is opened.
const vectors = [
  ['UTC control', 'UTC', '2026-10-06T00:00:00.000Z', '2026-10-06'],
  ['UTC+03 local midnight', 'Asia/Istanbul', '2026-10-05T21:00:00.000Z', '2026-10-06'],
  ['UTC+03 early morning', 'Asia/Istanbul', '2026-10-05T22:30:00.000Z', '2026-10-06'],
  ['negative offset evening', 'America/Los_Angeles', '2026-10-06T02:30:00.000Z', '2026-10-05'],
  ['month rollover', 'Asia/Istanbul', '2026-04-30T21:30:00.000Z', '2026-05-01'],
  ['year rollover', 'Asia/Istanbul', '2026-12-31T21:30:00.000Z', '2027-01-01'],
  ['leap day starts', 'Asia/Istanbul', '2028-02-28T21:30:00.000Z', '2028-02-29'],
  ['leap day ends', 'America/Los_Angeles', '2028-03-01T03:30:00.000Z', '2028-02-29'],
  ['spring DST before jump', 'America/Los_Angeles', '2026-03-08T09:59:59.000Z', '2026-03-08'],
  ['spring DST after jump', 'America/Los_Angeles', '2026-03-08T10:00:00.000Z', '2026-03-08'],
  ['fall DST first repeated hour', 'America/Los_Angeles', '2026-11-01T08:30:00.000Z', '2026-11-01'],
  ['fall DST second repeated hour', 'America/Los_Angeles', '2026-11-01T09:30:00.000Z', '2026-11-01'],
  ['European DST spring', 'Europe/Berlin', '2026-03-29T01:00:00.000Z', '2026-03-29'],
  ['European DST fall', 'Europe/Berlin', '2026-10-25T01:00:00.000Z', '2026-10-25'],
];
for (const [label, timezone, instant, expected] of vectors) {
  test(`native local calendar: ${label}`, () => {
    const moduleUrl = new URL('../public/local-calendar-date.mjs', import.meta.url).href;
    const script = `import {localCalendarDate} from ${JSON.stringify(moduleUrl)}; console.log(localCalendarDate(new Date(${JSON.stringify(instant)})));`;
    const child = spawnSync(process.execPath, ['--max-old-space-size=32', '--input-type=module', '-e', script], {
      env: { TZ: timezone }, encoding: 'utf8', timeout: 10_000, maxBuffer: 4096, windowsHide: true,
    });
    assert.equal(child.status, 0, child.stderr);
    assert.equal(child.stdout.trim(), expected);
  });
}

test('the helper uses each local getter once and preserves four-digit year padding', () => {
  const calls = [];
  const date = { getFullYear() { calls.push('year'); return 99; },
    getMonth() { calls.push('month'); return 0; }, getDate() { calls.push('day'); return 2; },
    toISOString() { throw new Error('UTC formatting must not select the local calendar.'); } };
  assert.equal(localCalendarDate(date), '0099-01-02');
  assert.deepEqual(calls, ['year', 'month', 'day']);
});

const appSource = readFileSync(new URL('../public/app.mjs', import.meta.url), 'utf8');
function section(start, end) {
  const first = appSource.indexOf(start), last = appSource.indexOf(end, first);
  assert.ok(first >= 0 && last > first, `Production section ${start} must exist.`);
  return appSource.slice(first, last);
}
const production = [
  section('const esc =', 'const paths ='),
  section('const sessionContext =', 'function sessionBoundary('),
  section('const hasWriteRole =', 'const scopeLabel ='),
  section('const option =', 'const foot ='),
  section('let lineCounter=', 'function renderDocuments('),
  section('function paymentForm(', 'function paymentRows('),
  section('function renderCash()', 'async function loadReport('),
  section('function cancelCashflowReads()', 'function clearCashflow('),
  section('const sameCashflowSelection=', 'function showSettlement('),
  section('async function submitForm(', 'async function logout('),
].join('\n');

function harness({ date = '2026-10-06', asOf = null } = {}) {
  let calendar = date, captures = 0;
  class FixedDate extends Date {
    constructor(...args) {
      if (args.length) super(...args);
      else { super(`${calendar}T12:00:00.000Z`); captures++; }
    }
    getFullYear() { return Number(calendar.slice(0, 4)); }
    getMonth() { return Number(calendar.slice(5, 7)) - 1; }
    getDate() { return Number(calendar.slice(8, 10)); }
  }
  const state = { session: { user: { id: 'synthetic-user', role: 'accountant' } }, sessionGeneration: 1,
    companyId: 'synthetic-company', asOf, epoch: 1, page: 'documents', pending: new Map(),
    data: { documents: [{ id: 'synthetic-document', kind: 'sale', number: 'SYN-1', date,
      outstanding: '10.00', status: 'posted' }], parties: [{ id: 'synthetic-party', name: 'Synthetic party', code: 'SYN' }],
    products: [], 'cash-accounts': [{ id: 'synthetic-bank', kind: 'bank', name: 'Synthetic bank', balance: '0.00' }], transfers: [] } };
  const cashflowState = { requests: new Set(), referenceDate: null, horizonEnd: null,
    selectionEpoch: 1, dialogEpoch: 1, list: null, flow: null, dates: null };
  const calls = [], navigation = [], publications = [], dialog = { close() {} };
  let commandResult = async () => ({});
  const sandbox = createContext({ Date: FixedDate, localCalendarDate, state, cashflowState, URL, URLSearchParams,
    AbortController, location: { origin: 'http://synthetic.invalid' }, cashflowDates, validateCashflowPair,
    orderState: { dialogEpoch: 0 }, accessState: { dialogEpoch: 0 }, reconciliationState: { dialogEpoch: 0 },
    FormData: class { constructor(form) { return form.values[Symbol.iterator](); } },
    $(selector, root) { if (selector === '#detail-dialog') return dialog;
      return root?.nodes?.[selector] || null; },
    $$(selector, root) { return selector === '[data-line]' ? root.lines || [] : root.inputs || []; },
    icon: () => '', heading: () => '', readonly: () => '', foot: () => '', status: () => '',
    sourceLink: () => '', journalLink: () => '', transferList: () => '', table: () => '',
    card: (_title, _subtitle, body) => body, toast() {},
    navigate: async page => { navigation.push(page); return false; },
    command: async (scope, path, body, context) => { calls.push({ method: 'POST', scope, path, body: structuredClone(body), context }); return commandResult(); },
    api: async path => {
      calls.push({ method: 'GET', path }); const url = new URL(path, 'http://synthetic.invalid');
      const resource = url.pathname.split('/').at(-1);
      if (resource === 'cash-accounts') return state.data['cash-accounts'];
      const scope = { companyId: state.companyId, asOf: url.searchParams.get('asOf'),
        referenceDate: url.searchParams.get('referenceDate'), sourceSnapshot: { journalIds: [] } };
      return resource === 'settlement-list' ? { ...scope, rows: [] } : { ...scope, scheduledRows: [], unscheduledCredits: [] };
    },
    setPrioritySource: (...args) => publications.push(args), clearComparison() {},
  });
  runInContext(production, sandbox, { filename: 'actual public/app.mjs daily-date functions' });
  const form = (type, values) => {
    const nodes = { '.form-error': { textContent: '', isConnected: true, scrollIntoView() {} },
      '[type="submit"]': { innerHTML: 'Submit', disabled: false, isConnected: true } };
    return { dataset: { form: type }, isConnected: true, values: Object.entries(values), nodes,
      lines: [{ inputs: [{ name: 'description', value: 'Synthetic line' }, { name: 'quantity', value: '1' },
        { name: 'unitPrice', value: '10' }, { name: 'taxRate', value: '0' }] }],
      setAttribute() {}, removeAttribute() {} };
  };
  return { state, cashflowState, calls, navigation, publications, form, captures: () => captures,
    setDate: value => { calendar = value; }, setCommand: value => { commandResult = value; },
    run: expression => runInContext(expression, sandbox),
    submit: value => runInContext('submitForm', sandbox)(value),
    load: () => runInContext('loadCashflowView', sandbox)(runInContext('viewContext()', sandbox), state.data),
  };
}
function inputValue(html, id) {
  const value = html.match(new RegExp(`<input id="${id}"[^>]* value="([^"]*)"`));
  assert.ok(value, `Actual rendered input ${id} must exist.`); return value[1];
}

test('actual document, payment and transfer renderers share the local daily default and one clock capture per today call', () => {
  const h = harness();
  const document = h.run('documentForm()');
  assert.equal(inputValue(document, 'document-date'), '2026-10-06');
  assert.equal(inputValue(document, 'document-dueDate'), '2026-10-06');
  assert.equal(inputValue(h.run('paymentForm()'), 'payment-date'), '2026-10-06');
  assert.equal(inputValue(h.run('renderCash()'), 'transfer-date'), '2026-10-06');
  assert.equal(h.captures(), 4);
});

test('actual submitForm captures default and explicit document/payment/transfer dates without UTC conversion', async t => {
  for (const type of ['document', 'payment', 'transfer']) for (const date of ['2026-10-06', '2026-09-30']) {
    await t.test(`${type} ${date}`, async () => {
      const h = harness();
      await h.submit(h.form(type, { date, dueDate: '2026-10-20', documentId: 'synthetic-document' }));
      assert.equal(h.calls.length, 1); assert.equal(h.calls[0].method, 'POST');
      assert.equal(h.calls[0].path, `/api/companies/synthetic-company/${type === 'document' ? 'documents' : type === 'payment' ? 'payments' : 'transfers'}`);
      assert.equal(h.calls[0].body.date, date);
      if (type === 'document') assert.equal(h.calls[0].body.dueDate, '2026-10-20');
    });
  }
});

test('reopening forms after local midnight reads the new day while already captured input remains explicit', async () => {
  const h = harness({ date: '2026-12-31' }), previous = inputValue(h.run('documentForm()'), 'document-date');
  h.setDate('2027-01-01');
  assert.equal(inputValue(h.run('documentForm()'), 'document-date'), '2027-01-01');
  assert.equal(inputValue(h.run('paymentForm()'), 'payment-date'), '2027-01-01');
  assert.equal(inputValue(h.run('renderCash()'), 'transfer-date'), '2027-01-01');
  await h.submit(h.form('payment', { date: previous, documentId: 'synthetic-document' }));
  assert.equal(h.calls[0].body.date, '2026-12-31');
});

test('actual current and historical cashflow loaders preserve local daily default and explicit date-only horizons', async t => {
  for (const asOf of [null, '2026-09-30']) await t.test(asOf || 'current', async () => {
    const h = harness({ asOf }), expected = asOf || '2026-10-06';
    assert.equal(await h.load(), true);
    assert.equal(h.cashflowState.dates.asOf, expected); assert.equal(h.cashflowState.dates.referenceDate, expected);
    assert.equal(h.cashflowState.dates.horizonEnd, asOf ? '2026-12-29' : '2027-01-04');
    for (const call of h.calls) {
      const url = new URL(call.path, 'http://synthetic.invalid'); assert.equal(url.searchParams.get('asOf'), expected);
      if (url.pathname.endsWith('settlement-list') || url.pathname.endsWith('cash-flow')) assert.equal(url.searchParams.get('referenceDate'), expected);
    }
    assert.equal(h.publications.length, 1);
  });
});

test('cashflow explicit planning dates and financial date validation retain date-only UTC arithmetic', async () => {
  const h = harness(); h.cashflowState.referenceDate = '2026-10-20'; h.cashflowState.horizonEnd = '2027-02-01';
  assert.equal(await h.load(), true); assert.equal(h.cashflowState.dates.referenceDate, '2026-10-20');
  assert.equal(h.cashflowState.dates.horizonEnd, '2027-02-01');
  assert.equal(h.run("validFinancialDate('2028-02-29')"), true);
  assert.equal(h.run("validFinancialDate('2026-02-29')"), false);
  assert.equal(h.run("validFinancialDate('1899-12-31')"), false);
  assert.equal(h.run("validFinancialDate('9999-12-31')"), true);
});

test('current cashflow automatic dates advance on reopen after midnight while explicit and historical dates remain chosen', async () => {
  const automatic = harness({ date: '2026-12-31' });
  assert.equal(await automatic.load(), true);
  assert.equal(automatic.cashflowState.dates.referenceDate, '2026-12-31');
  automatic.setDate('2027-01-01');
  assert.equal(await automatic.load(), true);
  assert.equal(automatic.cashflowState.dates.asOf, '2027-01-01');
  assert.equal(automatic.cashflowState.dates.referenceDate, '2027-01-01');
  assert.equal(automatic.cashflowState.dates.horizonEnd, '2027-04-01');
  assert.equal(automatic.cashflowState.referenceDate, null);
  assert.equal(automatic.cashflowState.horizonEnd, null);
  const explicit = harness({ date: '2026-12-31' });
  explicit.cashflowState.referenceDate = '2027-01-15'; explicit.cashflowState.horizonEnd = '2027-03-15';
  await explicit.load(); explicit.setDate('2027-01-01'); await explicit.load();
  assert.equal(explicit.cashflowState.dates.referenceDate, '2027-01-15');
  assert.equal(explicit.cashflowState.dates.horizonEnd, '2027-03-15');
  const historical = harness({ date: '2026-12-31', asOf: '2026-09-30' });
  await historical.load(); historical.setDate('2027-01-01'); await historical.load();
  assert.equal(historical.cashflowState.dates.asOf, '2026-09-30');
  assert.equal(historical.cashflowState.dates.referenceDate, '2026-09-30');
  assert.equal(historical.cashflowState.dates.horizonEnd, '2026-12-29');
  const expired = harness({ date: '2026-12-31' });
  expired.cashflowState.referenceDate = '2026-12-31'; expired.cashflowState.horizonEnd = '2027-03-31';
  await expired.load(); expired.setDate('2027-01-01');
  await assert.rejects(expired.load(), /Planlama başlangıcı kaynak tarihinden önce olamaz/);
  assert.equal(expired.cashflowState.referenceDate, '2026-12-31');
  assert.equal(expired.cashflowState.horizonEnd, '2027-03-31');
});

test('late mutation completion after session, logout, company, date or view change cannot publish in the new scope', async t => {
  for (const [label, change] of [
    ['session', h => { h.state.sessionGeneration++; h.state.session.user.id = 'another-synthetic-user'; }],
    ['logout', h => { h.state.sessionGeneration++; h.state.session = null; }],
    ['company', h => { h.state.companyId = 'another-synthetic-company'; }],
    ['historical date', h => { h.state.asOf = '2026-09-30'; }],
    ['view', h => { h.state.epoch++; }],
  ]) await t.test(label, async () => {
    const h = harness(); let resolve; h.setCommand(() => new Promise(yes => { resolve = yes; }));
    const form = h.form('payment', { date: '2026-10-06', documentId: 'synthetic-document' }), pending = h.submit(form);
    assert.equal(h.calls.length, 1); change(h); resolve({ id: 'synthetic-delayed-payment' }); await pending;
    assert.equal(h.navigation.length, 0); assert.equal(form.nodes['.form-error'].textContent, '');
  });
});
