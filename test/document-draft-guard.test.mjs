import { test as nodeTest } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createHash, webcrypto } from 'node:crypto';
import { createContext, runInContext } from 'node:vm';
import { createDocumentDraftGuard } from '../public/document-draft-guard.mjs';
import { createPendingStorage } from '../public/pending-storage.mjs';
import { parseApiResponse } from '../public/api-client.mjs';
import { calculateLines, formatFixed } from '../src/core/money.mjs';

// DOM/API doubles use only memory and synthetic values. No account, service,
// auth database, filesystem fixture or financial payload storage is created.
const hash = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const test = (name, fn) => nodeTest(name, { timeout: 5000 }, fn);
const context = () => ({ sessionGeneration: 1, userId: 'synthetic-user', companyId: 'synthetic-company', asOf: null, epoch: 1 });
function deferred() { let resolve; const promise = new Promise(yes => { resolve = yes; }); return { promise, resolve }; }
const control = (name, value = '', disabled = false) => ({ name, value, disabled });
function form() {
  const fields = [control('kind', 'sale'), control('number'), control('partyId'), control('date', '2026-10-06'), control('dueDate', '2026-10-06')];
  const row = () => ({ inputs: [control('productId'), control('description'), control('quantity', '1.000'), control('unitPrice'), control('taxRate', '20.00')] });
  const rows = [row()], attributes = new Map(), submit = { disabled: false, innerHTML: 'Save', isConnected: true };
  const add = { disabled: false }, remove = { disabled: false };
  const result = { dataset: { form: 'document' }, isConnected: true, fields, lines: rows, submit, add, remove,
    error: { textContent: '', isConnected: true, scrollIntoView() {} },
    querySelectorAll(selector) { const values = [...fields, ...rows.flatMap(line => line.inputs)]; return selector.includes('button') ? [...values, submit, add, remove] : values; },
    getAttribute: name => attributes.get(name) ?? null, setAttribute: (name, value) => attributes.set(name, value), removeAttribute: name => attributes.delete(name),
    appendRow: () => { rows.push(row()); }, value: name => fields.find(field => field.name === name),
  };
  return result;
}
const values = value => value.querySelectorAll('input,select').map(item => [item.name, item.value]);
function edit(value) {
  value.value('kind').value = 'purchase'; value.value('number').value = 'SYN-DRAFT-1'; value.value('partyId').value = 'synthetic-party';
  value.value('date').value = '2026-09-30'; value.value('dueDate').value = '2026-10-20'; value.appendRow();
  value.lines.forEach((line, index) => {
    line.inputs.find(item => item.name === 'description').value = ' Synthetic line ' + index + ' ';
    line.inputs.find(item => item.name === 'quantity').value = index ? '2.000' : '1.250';
    line.inputs.find(item => item.name === 'unitPrice').value = index ? '3.5000' : '4.0000';
    line.inputs.find(item => item.name === 'taxRate').value = index ? '0.00' : '20.00';
  });
}
function guardHarness() {
  const decisions = [], notices = [];
  const guard = createDocumentDraftGuard({ confirmDiscard: () => decisions.shift() ?? false, onBusy: () => notices.push('busy') });
  const document = form(); guard.bind(document, context());
  return { guard, document, decisions, notices };
}

test('pristine defaults, DOM IDs and edits fully reverted do not require discard', () => {
  const h = guardHarness(); assert.equal(h.guard.dirty(), false);
  h.document.value('number').id = 'regenerated-id'; assert.equal(h.guard.allowLeave(), true);
  h.document.value('number').value = 'temporary'; assert.equal(h.guard.dirty(), true);
  h.document.value('number').value = ''; assert.equal(h.guard.dirty(), false); assert.equal(h.guard.allowLeave(), true);
});
test('row addition is dirty and removing that exact row restores the initial draft', () => {
  const h = guardHarness(); h.document.appendRow(); assert.equal(h.guard.dirty(), true);
  h.document.lines.pop(); assert.equal(h.guard.dirty(), false);
});
test('cancel preserves every raw control value and ordered row without replacing the form', () => {
  const h = guardHarness(); edit(h.document); const original = hash(values(h.document));
  assert.equal(h.guard.allowLeave(), false); assert.equal(h.guard.allowLeave(), false);
  assert.equal(hash(values(h.document)), original); assert.equal(h.document.lines.length, 2); assert.equal(h.guard.dirty(), true);
});
test('explicit discard permits the next blank form without restoring old payloads', () => {
  const h = guardHarness(); edit(h.document); h.decisions.push(true); assert.equal(h.guard.allowLeave(), true);
  h.document.isConnected = false; const reopened = form(); h.guard.bind(reopened, context());
  assert.equal(reopened.value('number').value, ''); assert.equal(reopened.lines.length, 1); assert.equal(h.guard.dirty(), false);
});
test('attempt admission freezes controls synchronously and restores their original disabled state', () => {
  const h = guardHarness(); edit(h.document); h.document.lines[0].inputs[0].disabled = true;
  const owned = h.guard.begin(h.document, context()); assert.ok(owned);
  assert.ok(h.document.querySelectorAll('input,select,button').every(item => item.disabled));
  assert.equal(h.guard.begin(h.document, context()), null); assert.equal(h.guard.allowLeave(), false);
  assert.equal(h.guard.shouldBlockUnload(), true); assert.equal(h.guard.finish(owned), true);
  assert.equal(h.document.submit.disabled, false); assert.equal(h.document.lines[0].inputs[0].disabled, true); assert.equal(h.guard.dirty(), true);
});
test('raw values changed programmatically while disabled invalidate that receipt ownership', () => {
  const h = guardHarness(); edit(h.document); const owned = h.guard.begin(h.document, context());
  h.document.lines[0].inputs[1].value += ' changed'; assert.equal(h.guard.owns(owned, h.document, context()), false);
  h.guard.finish(owned); assert.equal(h.guard.dirty(), true);
});
for (const [name, value] of [['sessionGeneration', 2], ['userId', 'synthetic-other'], ['companyId', 'synthetic-other-company'], ['asOf', '2026-09-30'], ['epoch', 2]]) {
  test(`receipt ownership includes existing ${name} boundary`, () => {
    const h = guardHarness(); edit(h.document); const owned = h.guard.begin(h.document, context());
    assert.equal(h.guard.owns(owned, h.document, { ...context(), [name]: value }), false); h.guard.finish(owned);
  });
}
test('a detached form cannot publish into its replacement even with the same view epoch', () => {
  const h = guardHarness(); edit(h.document); const owned = h.guard.begin(h.document, context());
  h.document.isConnected = false; const reopened = form(); h.guard.bind(reopened, context()); edit(reopened);
  assert.equal(h.guard.owns(owned, reopened, context()), false); assert.equal(h.guard.begin(reopened, context()), null);
  h.guard.finish(owned); assert.equal(h.guard.dirty(), true); assert.ok(h.guard.begin(reopened, context()));
});
test('reset retires old attempts; their completion cannot unlock a new actor attempt', () => {
  const h = guardHarness(); edit(h.document); const old = h.guard.begin(h.document, context()); h.guard.reset();
  const fresh = form(), next = { ...context(), userId: 'synthetic-other', sessionGeneration: 2 };
  h.guard.bind(fresh, next); edit(fresh); const owned = h.guard.begin(fresh, next);
  assert.equal(h.guard.finish(old, { saved: true }), false); assert.equal(h.guard.allowLeave(), false); assert.equal(fresh.submit.disabled, true);
  assert.equal(h.guard.owns(owned, fresh, next), true); h.guard.finish(owned); assert.equal(h.guard.dirty(), true);
});

const app = readFileSync(new URL('../public/app.mjs', import.meta.url), 'utf8');
function section(start, end) {
  const first = app.indexOf(start), last = app.indexOf(end, first); assert.ok(first >= 0 && last > first, start);
  return app.slice(first, last);
}
const production = [section('const pendingIdentity =', 'const pendingStorage ='),
  section('const sessionContext =', 'const pages ='), section('const hasWriteRole =', 'const scopeLabel ='),
  section('async function command(', 'async function secretCommand('), section('async function navigate(', 'function renderPage('),
  section('async function submitForm(', 'document.addEventListener(\'submit\''),
  section('document.addEventListener(\'submit\'', 'async function boot('), section('addEventListener(\'beforeunload\'', 'boot();')].join('\n');
function vmHarness() {
  let current = form(), started = deferred(); const decisions = [], notices = [], requests = [], navigation = [], outcomeQueue = [];
  const local = new Map(), events = new Map(), effects = { reads: 0, renders: 0, toasts: 0, details: 0, dialogCloses: 0, logins: 0 };
  const state = { session: { user: { id: 'synthetic-user', role: 'accountant' } }, sessionGeneration: 1, epoch: 1, companyId: 'synthetic-company',
    page: 'documents', tab: 'entry', asOf: null, authBusy: false, companies: [{ id: 'synthetic-company' }], pending: new Map(), data: {} };
  state.documentDraft = createDocumentDraftGuard({ confirmDiscard: () => decisions.shift() ?? false, onBusy: () => notices.push('busy') });
  state.documentDraft.bind(current, context());
  const dialogEvents = new Map();
  const dialog = { close() { effects.dialogCloses++; }, addEventListener: (name, fn) => dialogEvents.set(name, fn), innerHTML: '' },
    toastNode = { hidden: true, textContent: '' }, content = { innerHTML: '' };
  const storage = { getItem: key => local.get(key) ?? null, setItem: (key, value) => local.set(key, value) };
  const pendingStorage = createPendingStorage({ pending: state.pending, identity: (scope, digest) => scope.endsWith(':' + digest) ? scope : scope + ':' + digest, getStorage: () => storage });
  const stockState = {}, refundState = {}, orderState = { dialogEpoch: 1 }, accessState = { dialogEpoch: 1, secretPending: new Map() },
    reconciliationState = { dialogEpoch: 1 }, cashflowState = { dialogEpoch: 1, selectionEpoch: 1 };
  const sandbox = createContext({ state, pendingStorage, crypto: webcrypto, TextEncoder, URL, AbortController, setTimeout, clearTimeout,
    stockState, refundState, orderState, accessState, reconciliationState, cashflowState, toastTimer: undefined,
    pages: { documents: ['document', 'Documents'], overview: ['dashboard', 'Overview'], account: ['shield', 'Account'], access: ['people', 'Access'] },
    location: { origin: 'http://synthetic.invalid' },
    FormData: class { constructor(value) { return values(value).filter(([name]) => !value.querySelectorAll('input,select').find(item => item.name === name)?.disabled)[Symbol.iterator](); } },
    $(selector, root) {
      if (root?.dataset?.form) return selector === '.form-error' ? root.error : selector === '[type="submit"]' ? root.submit : null;
      if (selector === '#detail-dialog') return dialog; if (selector === '#toast') return toastNode; if (selector === '#content') return content;
      return null;
    },
    $$(selector, root) { return selector === '[data-line]' ? root.lines : root.inputs; },
    document: { addEventListener: (name, fn) => events.set(name, fn) }, addEventListener: (name, fn) => events.set(name, fn),
    cancelCsv() {}, releaseDownloadUrls() {}, clearReconciliation() {}, clearCashflow() {}, clearComparison() {}, cancelCashflowReads() {},
    invalidateComparison() {}, clearPriority() {}, invalidatePriorityDialog() {}, invalidateComparisonDialog() {}, focusContent() {},
    renderShell() { navigation.push({ page: state.page, tab: state.tab, companyId: state.companyId }); current.isConnected = false; },
    loadData: async () => { effects.reads++; return {}; },
    renderPage() { effects.renders++; current.isConnected = false; current = form(); state.documentDraft.bind(state.tab === 'entry' && state.page === 'documents' ? current : null, vmContext()); },
    renderLogin() { effects.logins++; current.isConnected = false; }, toast() { effects.toasts++; }, showDocument: async () => { effects.details++; },
    api: async (path, options) => {
      if (path === '/api/logout') return { ok: true };
      requests.push({ path, body: options.body, key: options.key }); started.resolve();
      const next = outcomeQueue.shift(); assert.ok(next, 'A controlled synthetic response must be queued.');
      const response = await next.promise;
      return parseApiResponse({ ok: response.status >= 200 && response.status < 300, status: response.status,
        headers: { get: () => response.contentType ?? 'application/json' }, text: async () => response.raw ?? JSON.stringify(response.body) },
      { path, method: 'POST', body: options.body, key: options.key });
    },
  });
  runInContext(production, sandbox, { filename: 'actual app document navigation/submit/boundary handlers' });
  function vmContext() { return runInContext('viewContext()', sandbox); }
  return { state, decisions, notices, requests, effects, navigation, local, events, form: () => current,
    edit: () => edit(current), submit: value => runInContext('submitForm', sandbox)(value ?? current),
    navigate: page => runInContext('navigate', sandbox)(page),
    click: dataset => events.get('click')({ target: { closest: () => ({ dataset }) } }),
    company: target => events.get('change')({ target }),
    boundary: value => runInContext('sessionBoundary', sandbox)(value),
    replace() { current.isConnected = false; current = form(); state.documentDraft.bind(current, vmContext()); return current; },
    queue() { const next = deferred(); outcomeQueue.push(next); started = deferred(); return { ...next, started: started.promise }; },
  };
}
const rejection = () => ({ status: 409, body: { error: { code: 'SYNTHETIC_REJECTION', message: 'Synthetic rejection' } } });
const success = body => ({ status: 201, body: { id: 'synthetic-document', number: body.number, kind: body.kind, partyId: body.partyId,
  date: body.date, dueDate: body.dueDate, ...documentAmounts(body), status: 'posted', currentStatus: 'posted',
  currency:'TRY', ruleVersion:'TRY-LINE-HALF-UP-v1', journalId: 'synthetic-journal' } });
function documentAmounts(body) {
  const calculation=calculateLines(body.lines);
  const amounts=value=>Object.fromEntries(['net','tax','total'].map(name=>[name,formatFixed(value[name])]));
  return {...amounts(calculation),outstanding:formatFixed(calculation.total),
    lines:calculation.lines.map((line,index)=>({...line,...amounts(line),productId:body.lines[index].productId??null}))};
}
for (const [label, dataset] of [['list tab', { action: 'document-tab', tab: 'list' }], ['active entry tab', { action: 'document-tab', tab: 'entry' }],
  ['sidebar', { page: 'overview' }], ['refresh', { action: 'refresh' }]]) {
  test(`actual ${label} cancellation happens before state, DOM or navigation reads change`, async () => {
    const h = vmHarness(); h.edit(); const original = h.form(), fingerprint = hash(values(original));
    await h.click(dataset); assert.equal(h.form(), original); assert.equal(hash(values(h.form())), fingerprint);
    assert.equal(h.form().lines.length, 2); assert.equal(h.state.page, 'documents'); assert.equal(h.state.tab, 'entry');
    assert.equal(h.effects.reads, 0); assert.equal(h.effects.renders, 0); assert.equal(h.effects.dialogCloses, 0); assert.equal(h.requests.length, 0);
  });
}
test('actual company cancellation restores selector before company/boundary or reads mutate', async () => {
  const h = vmHarness(); h.edit(); const fingerprint = hash(values(h.form())), target = { id: 'company-select', value: 'synthetic-other-company' };
  await h.company(target); assert.equal(target.value, 'synthetic-company'); assert.equal(h.state.companyId, 'synthetic-company');
  assert.equal(hash(values(h.form())), fingerprint); assert.equal(h.effects.reads, 0); assert.equal(h.requests.length, 0);
});
test('actual navigate central guard also rejects programmatic destructive navigation', async () => {
  const h = vmHarness(); h.edit(); assert.equal(await h.navigate('overview'), false);
  assert.equal(h.state.page, 'documents'); assert.equal(h.state.epoch, 1); assert.equal(h.effects.reads, 0);
});
test('actual explicit tab discard opens requested tab and reopens pristine local-day form', async () => {
  const h = vmHarness(); h.edit(); h.decisions.push(true); await h.click({ action: 'document-tab', tab: 'list' });
  assert.equal(h.state.tab, 'list'); await h.click({ action: 'document-tab', tab: 'entry' });
  assert.equal(h.form().value('number').value, ''); assert.equal(h.form().lines.length, 1); assert.equal(h.state.documentDraft.dirty(), false);
  assert.equal(h.requests.length, 0);
});
test('actual submit claims before digest, freezes editing, blocks repeat calls and busy navigation', async () => {
  const h = vmHarness(); h.edit(); const next = h.queue(), original = h.form(), fingerprint = hash(values(original));
  const sending = h.submit(); assert.equal(original.getAttribute('aria-busy'), 'true'); assert.ok(original.querySelectorAll('input,select,button').every(item => item.disabled));
  await h.submit(); await h.click({ action: 'document-tab', tab: 'entry' }); await h.click({ page: 'overview' });
  const target = { id: 'company-select', value: 'synthetic-other-company' }; await h.company(target);
  assert.equal(target.value, 'synthetic-company'); assert.equal(h.form(), original); assert.equal(hash(values(original)), fingerprint);
  await next.started; assert.equal(h.requests.length, 1); assert.equal(h.effects.reads, 0);
  next.resolve(rejection()); await sending; assert.equal(original.submit.disabled, false); assert.equal(original.getAttribute('aria-busy'), null);
  assert.equal(h.state.documentDraft.dirty(), true); assert.equal(original.error.textContent.includes('SYNTHETIC_REJECTION'), true);
});
test('actual ambiguous response keeps exact body/key for an explicit retry without automatic POST', async () => {
  const h = vmHarness(); h.edit(); const original = hash(values(h.form())), first = h.queue(), sending = h.submit();
  await first.started; first.resolve({ status: 201, raw: '<html>synthetic incomplete outcome</html>', contentType: 'text/html' }); await sending;
  assert.equal(h.form().error.textContent.includes('AMBIGUOUS_RESPONSE'), true); assert.equal(hash(values(h.form())), original);
  assert.equal(h.requests.length, 1); assert.equal(h.state.documentDraft.dirty(), true);
  const second = h.queue(), retry = h.submit(); await second.started;
  assert.equal(hash(h.requests[0].body), hash(h.requests[1].body)); assert.equal(hash(h.requests[0].key), hash(h.requests[1].key));
  second.resolve(rejection()); await retry;
  const stored = JSON.parse(h.local.get('finance-pending-v1')); assert.equal(stored.length, 1);
  assert.equal(Object.keys(stored[0][1]).sort().join(','), 'hash,key'); assert.equal(h.local.size, 1); assert.equal(h.navigation.length, 0);
});
test('actual validated same-form receipt clears dirty protection and opens normal list/detail', async () => {
  const h = vmHarness(); h.edit(); const next = h.queue(), sending = h.submit(); await next.started;
  next.resolve(success(h.requests[0].body)); await sending;
  assert.equal(h.state.tab, 'list'); assert.equal(h.navigation.length, 1); assert.equal(h.effects.details, 1); assert.equal(h.effects.toasts, 1);
  assert.equal(h.state.documentDraft.shouldBlockUnload(), false); assert.equal(h.state.pending.size, 0);
});
test('actual delayed validated receipt cannot clear edits made programmatically in its connected frozen form', async () => {
  const h = vmHarness(); h.edit(); const next = h.queue(), sending = h.submit(); await next.started;
  h.form().value('number').value += '-EDITED'; const fingerprint = hash(values(h.form()));
  next.resolve(success(h.requests[0].body)); await sending;
  assert.equal(hash(values(h.form())), fingerprint); assert.equal(h.navigation.length, 0); assert.equal(h.effects.toasts, 0);
  assert.equal(h.state.documentDraft.dirty(), true); assert.equal(h.form().submit.disabled, false);
});
test('actual delayed valid receipt cannot publish to a new dirty form at the same epoch', async () => {
  const h = vmHarness(); h.edit(); const next = h.queue(), sending = h.submit(); await next.started;
  h.replace(); h.edit(); const fingerprint = hash(values(h.form())); await h.submit(); assert.equal(h.requests.length, 1);
  next.resolve(success(h.requests[0].body)); await sending;
  assert.equal(hash(values(h.form())), fingerprint); assert.equal(h.state.epoch, 1); assert.equal(h.navigation.length, 0); assert.equal(h.effects.toasts, 0);
  assert.equal(h.state.documentDraft.dirty(), true); assert.equal(h.form().submit.disabled, false);
});
test('actual logout retires old form immediately and delayed success cannot restore it', async () => {
  const h = vmHarness(); h.edit(); const next = h.queue(), sending = h.submit(); await next.started;
  const signingOut = h.click({ action: 'logout' }); assert.equal(h.state.session, null); assert.equal(h.state.documentDraft.shouldBlockUnload(), false);
  assert.equal(h.effects.logins, 1); await signingOut; assert.equal(h.effects.logins, 2);
  next.resolve(success(h.requests[0].body)); await sending;
  assert.equal(h.navigation.length, 0); assert.equal(h.effects.toasts, 0); assert.equal(h.effects.details, 0);
});
test('actual session boundary retires old attempt without unlocking a new actor save', async () => {
  const h = vmHarness(); h.edit(); const first = h.queue(), sending = h.submit(); await first.started;
  h.boundary({ user: { id: 'synthetic-other-user', role: 'accountant' } }); h.state.companyId = 'synthetic-other-company'; h.state.page = 'documents';
  h.replace(); h.edit(); const second = h.queue(), fresh = h.submit(); await second.started;
  first.resolve(success(h.requests[0].body)); await sending;
  assert.equal(h.form().getAttribute('aria-busy'), 'true'); assert.equal(h.form().submit.disabled, true); assert.equal(h.state.documentDraft.allowLeave(), false);
  second.resolve(rejection()); await fresh; assert.equal(h.form().submit.disabled, false); assert.equal(h.state.documentDraft.dirty(), true);
  assert.equal(h.requests.length, 2); assert.equal(h.navigation.length, 0); assert.equal(h.effects.toasts, 0);
});
test('actual beforeunload protects only current dirty or sending document; reset clears protection', () => {
  const h = vmHarness(); const event = { prevented: false, preventDefault() { this.prevented = true; } };
  h.events.get('beforeunload')(event); assert.equal(event.prevented, false);
  h.edit(); h.events.get('beforeunload')(event); assert.equal(event.prevented, true); assert.equal(event.returnValue, '');
  h.boundary(); const fresh = { prevented: false, preventDefault() { this.prevented = true; } };
  h.events.get('beforeunload')(fresh); assert.equal(fresh.prevented, false);
});
