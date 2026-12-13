import {mkdtemp} from './support/fixture-paths.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import {readdir, rm, readFile} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve, dirname, basename } from 'node:path';
import { randomUUID } from 'node:crypto';
import { createApp } from './support/fixture-server.mjs';

const DEMO_PASSWORD = 'Demo-2026!';
const COMPANY = '/api/companies/demo-company';
const DATE = '2026-10-03';
const PACKAGE_VERSION = JSON.parse(await readFile(new URL('../package.json', import.meta.url), 'utf8')).version;

async function fixture(t) {
  const directory = await mkdtemp(join(tmpdir(), 'finance-http-'));
  let app;
  t.after(async () => {
    try {
      if (app) await app.close();
    } finally {
      // Remove only the unique temporary directory allocated by this fixture.
      assert.equal(dirname(resolve(directory)), resolve(tmpdir()));
      assert.ok(basename(directory).startsWith('finance-http-'));
      await rm(directory, { recursive: true, force: true });
    }
  });
  app = await createApp({ dbPath: join(directory, 'finance.sqlite'), seed: true });
  await new Promise((accept, reject) => {
    app.server.once('error', reject);
    app.server.listen(0, '127.0.0.1', accept);
  });
  const origin = `http://127.0.0.1:${app.server.address().port}`;

  async function request(path, options = {}) {
    const method = options.method ?? 'GET';
    const headers = { Accept: 'application/json', ...options.headers };
    if (options.session) headers.Cookie = options.session.cookie;
    if (method !== 'GET' && method !== 'HEAD') {
      headers['Content-Type'] ??= 'application/json';
      if (options.origin !== null) headers.Origin = options.origin ?? origin;
      if (options.csrf !== null && options.session) {
        headers['X-CSRF-Token'] = options.csrf ?? options.session.csrfToken;
      }
      if (options.key !== null) headers['Idempotency-Key'] = options.key ?? randomUUID();
    }
    const response = await fetch(`${origin}${path}`, {
      method,
      headers,
      body: options.rawBody ?? (options.body === undefined ? undefined : JSON.stringify(options.body)),
      redirect: 'manual',
    });
    const text = await response.text();
    const type = response.headers.get('content-type') ?? '';
    let data;
    if (type.includes('application/json')) {
      assert.doesNotThrow(() => { data = JSON.parse(text); }, `${path}: invalid JSON`);
    }
    return { status: response.status, headers: response.headers, data, text };
  }

  async function login(username = 'admin@demo.local') {
    const result = await request('/api/login', {
      method: 'POST', body: { username, password: DEMO_PASSWORD },
    });
    assert.equal(result.status, 200, result.text);
    assert.equal(result.data.user.username, username);
    assert.equal(typeof result.data.csrfToken, 'string');
    assert.ok(result.data.csrfToken.length >= 16);
    const setCookie = result.headers.get('set-cookie');
    assert.ok(setCookie?.startsWith('finance_session='));
    return { cookie: setCookie.split(';')[0], csrfToken: result.data.csrfToken, user: result.data.user, setCookie };
  }

  return { ...app, request, login, origin, directory };
}

function successful(result) {
  assert.ok([200, 201].includes(result.status), `HTTP ${result.status}: ${result.text}`);
  assert.ok(result.data && typeof result.data === 'object', 'Expected a JSON resource');
  return result.data;
}

async function readJson(request, path, session) {
  const result = await request(path, { session });
  assert.equal(result.status, 200, result.text);
  assert.notEqual(result.data, undefined);
  return result.data;
}

function money(value) {
  assert.equal(typeof value, 'string', 'Money must be encoded as a decimal string');
  assert.match(value, /^-?\d+\.\d{2}$/);
  const negative = value.startsWith('-');
  const [whole, cents] = (negative ? value.slice(1) : value).split('.');
  const amount = BigInt(whole) * 100n + BigInt(cents);
  return negative ? -amount : amount;
}

async function createReferences(request, session, label) {
  const suffix = randomUUID().slice(0, 8);
  const party = successful(await request(`${COMPANY}/parties`, {
    method: 'POST', session,
    body: { code: `HTTP-${suffix}`, name: `${label} customer`, kind: 'customer' },
  }));
  const cash = successful(await request(`${COMPANY}/cash-accounts`, {
    method: 'POST', session,
    body: { name: `${label} bank ${suffix}`, kind: 'bank' },
  }));
  assert.equal(typeof party.id, 'string');
  assert.equal(typeof cash.id, 'string');
  return { party, cash };
}

async function sale(request, session, partyId, suffix) {
  return successful(await request(`${COMPANY}/documents`, {
    method: 'POST', session,
    body: {
      kind: 'sale', number: `HTTP-SALE-${suffix}`, partyId,
      date: DATE, dueDate: '2026-10-31',
      lines: [{ description: 'Synthetic service', quantity: '1', unitPrice: '1000', taxRate: '20' }],
    },
  }));
}

function payment(documentId, cashAccountId, amount, number) {
  return { documentId, cashAccountId, date: DATE, amount, number };
}

test('HTTP sessions, CSRF, Origin, roles and tenant/company isolation', async (t) => {
  const { request, login } = await fixture(t);
  let admin;
  let viewer;
  let accountant;
  let outsider;

  await t.test('health reports the packaged version and protected API rejects an unauthenticated request', async () => {
    const health = await request('/health');
    assert.equal(health.status, 200);
    assert.equal(health.data.version, PACKAGE_VERSION, 'Operational health metadata must match the shipped package');
    assert.equal((await request('/api/companies')).status, 401);
    assert.equal((await request(`${COMPANY}/documents`)).status, 401);
  });

  await t.test('login requires the matching Origin and a valid password', async () => {
    const body = { username: 'admin@demo.local', password: DEMO_PASSWORD };
    assert.equal((await request('/api/login', { method: 'POST', body, origin: null })).status, 403);
    assert.equal((await request('/api/login', { method: 'POST', body, origin: 'https://untrusted.invalid' })).status, 403);
    assert.equal((await request('/api/login', {
      method: 'POST', body: { ...body, password: 'incorrect-password' },
    })).status, 401);
    admin = await login();
    assert.match(admin.setCookie, /;\s*HttpOnly(?:;|$)/i);
    assert.match(admin.setCookie, /;\s*SameSite=(?:Strict|Lax)(?:;|$)/i);
    const session = await readJson(request, '/api/session', admin);
    assert.equal(session.user.id, admin.user.id);
    assert.equal(session.csrfToken, admin.csrfToken);
    assert.equal(session.user.password, undefined);
    assert.equal(session.user.passwordHash, undefined);
  });

  await t.test('mutations reject missing/invalid CSRF and absent/foreign Origin without side effects', async () => {
    const before = await readJson(request, `${COMPANY}/parties`, admin);
    const body = { code: 'FORBIDDEN-CSRF', name: 'Rejected synthetic party', kind: 'customer' };
    for (const options of [
      { csrf: null }, { csrf: 'invalid-csrf-token' },
      { origin: null }, { origin: 'https://untrusted.invalid' },
    ]) {
      const result = await request(`${COMPANY}/parties`, { method: 'POST', session: admin, body, ...options });
      assert.equal(result.status, 403, result.text);
    }
    const after = await readJson(request, `${COMPANY}/parties`, admin);
    assert.deepEqual(after.map((row) => row.id), before.map((row) => row.id));
  });

  await t.test('invalid content types/JSON and oversized JSON return bounded errors without resetting the socket', async () => {
    const before = await readJson(request, `${COMPANY}/parties`, admin);
    const input = { code: 'REJECTED-BODY', name: 'Rejected party', kind: 'customer' };
    const invalidType = await request(`${COMPANY}/parties`, {
      method: 'POST', session: admin, body: input,
      headers: { 'Content-Type': 'text/plain' },
    });
    assert.equal(invalidType.status, 415, invalidType.text);
    const malformed = await request(`${COMPANY}/parties`, {
      method: 'POST', session: admin, rawBody: '{"code":',
    });
    assert.equal(malformed.status, 400, malformed.text);
    const oversizedBody = JSON.stringify({ ...input, name: 'x'.repeat(256 * 1024) });
    assert.ok(Buffer.byteLength(oversizedBody, 'utf8') > 256 * 1024);
    // fetch() must receive an actual JSON 413 response; a socket reset fails this test.
    const oversized = await request(`${COMPANY}/parties`, {
      method: 'POST', session: admin, rawBody: oversizedBody,
    });
    assert.equal(oversized.status, 413, oversized.text);
    assert.equal(oversized.data.error.code, 'BODY_TOO_LARGE');
    assert.equal((await request(`${COMPANY}/overview`, { session: admin })).status, 200);
    const after = await readJson(request, `${COMPANY}/parties`, admin);
    assert.deepEqual(after.map((row) => row.id), before.map((row) => row.id));
  });

  await t.test('a Latin-1 CSRF header with multibyte UTF-8 encoding is rejected with 403', async () => {
    const result = await request(`${COMPANY}/parties`, {
      method: 'POST', session: admin, csrf: '\u00e9'.repeat(43),
      body: { code: 'UNICODE-CSRF', name: 'Rejected party', kind: 'customer' },
    });
    assert.equal(result.status, 403, result.text);
    assert.equal(result.data.error.code, 'CSRF_REJECTED');
  });

  await t.test('viewer reads but cannot post and accountant cannot use an unassigned company', async () => {
    viewer = await login('viewer@demo.local');
    accountant = await login('accountant@demo.local');
    assert.equal((await request(`${COMPANY}/overview`, { session: viewer })).status, 200);
    assert.equal((await request(`${COMPANY}/parties`, {
      method: 'POST', session: viewer,
      body: { code: 'VIEWER-WRITE', name: 'Rejected party', kind: 'customer' },
    })).status, 403);
    assert.equal((await request('/api/companies/demo-company-2/overview', { session: accountant })).status, 403);
    const companies = await readJson(request, '/api/companies', accountant);
    assert.ok(companies.some((row) => row.id === 'demo-company'));
    assert.ok(companies.every((row) => row.id !== 'demo-company-2' && row.id !== 'other-company'));
  });

  await t.test('other tenant cannot read/write demo data or place foreign IDs in a command', async () => {
    outsider = await login('outsider@demo.local');
    const companies = await readJson(request, '/api/companies', outsider);
    assert.deepEqual(companies.map((row) => row.id), ['other-company']);
    for (const resource of ['overview', 'documents', 'journals', 'audit', 'integrity']) {
      assert.equal((await request(`${COMPANY}/${resource}`, { session: outsider })).status, 403);
    }
    assert.equal((await request(`${COMPANY}/parties`, {
      method: 'POST', session: outsider,
      body: { code: 'CROSS-TENANT', name: 'Rejected party', kind: 'customer' },
    })).status, 403);
    const foreignParty = successful(await request('/api/companies/other-company/parties', {
      method: 'POST', session: outsider,
      body: { code: 'ISOLATED-PARTY', name: 'Synthetic foreign tenant party', kind: 'customer' },
    }));
    const crossReference = await request(`${COMPANY}/documents`, {
      method: 'POST', session: admin,
      body: {
        kind: 'sale', number: 'CROSS-TENANT-DOCUMENT', partyId: foreignParty.id,
        date: DATE, dueDate: '2026-10-31',
        lines: [{ description: 'Rejected foreign party', quantity: '1', unitPrice: '100', taxRate: '20' }],
      },
    });
    assert.ok([403, 404].includes(crossReference.status), crossReference.text);
    const documents = await readJson(request, `${COMPANY}/documents`, admin);
    assert.ok(documents.every((row) => row.number !== 'CROSS-TENANT-DOCUMENT'));
  });

  await t.test('unknown API resources and unknown source IDs return 404', async () => {
    assert.equal((await request(`${COMPANY}/unknown-resource`, { session: admin })).status, 404);
    assert.equal((await request(`${COMPANY}/documents/does-not-exist`, { session: admin })).status, 404);
    assert.equal((await request('/api/not-a-real-route', { session: admin })).status, 404);
  });

  await t.test('static serving cannot expose server source, database or files outside public', async () => {
    const page = await request('/');
    assert.equal(page.status, 200);
    assert.match(page.text, /<title>Zentra Finance — Finans çalışma alanı<\/title>/);
    assert.doesNotMatch(page.text, /href="\/favicon\.svg"/);
    for (const [assetPath, contentType] of [['/app.mjs', 'text/javascript; charset=utf-8'], ['/styles.css', 'text/css; charset=utf-8']]) {
      const asset = await request(assetPath);
      assert.equal(asset.status, 200);
      assert.equal(asset.headers.get('content-type'), contentType);
      assert.equal(asset.headers.get('x-content-type-options'), 'nosniff');
      assert.equal(asset.headers.get('content-security-policy'), page.headers.get('content-security-policy'));
    }
    assert.equal((await request('/favicon.svg')).status, 404);
    for (const path of ['/src/server.mjs', '/data/finance.sqlite', '/package.json', '/..%2fsrc%2fserver.mjs']) {
      const result = await request(path, { session: admin });
      assert.equal(result.status, 404, `${path}: ${result.text}`);
      assert.ok(result.headers.get('content-type')?.includes('application/json'));
      assert.doesNotMatch(result.text, /SQLite format 3|export function createApp/);
    }
  });

  await t.test('logout invalidates the server session', async () => {
    assert.ok([200, 204].includes((await request('/api/logout', {
      method: 'POST', session: viewer, body: {},
    })).status));
    assert.equal((await request(`${COMPANY}/overview`, { session: viewer })).status, 401);
  });
});

test('HTTP financial workflow traces sources and serializes competing payments', async (t) => {
  const { request, login } = await fixture(t);
  const admin = await login();
  const { party, cash } = await createReferences(request, admin, 'HTTP race');
  const document = await sale(request, admin, party.id, randomUUID().slice(0, 8));
  assert.equal(document.total, '1200.00');
  assert.equal(document.net, '1000.00');
  assert.equal(document.tax, '200.00');
  const firstPayment = successful(await request(`${COMPANY}/payments`, {
    method: 'POST', session: admin,
    body: payment(document.id, cash.id, '400', 'HTTP-PARTIAL'),
  }));

  await t.test('a posted source drills down to its balanced journal and partial settlement', async () => {
    const detail = await readJson(request, `${COMPANY}/documents/${document.id}`, admin);
    assert.equal(detail.id, document.id);
    assert.equal(detail.outstanding, '800.00');
    assert.ok(Array.isArray(detail.lines) && detail.lines.length === 1);
    assert.equal(detail.journal.id, document.journalId);
    const journal = await readJson(request, `${COMPANY}/journals/${document.journalId}`, admin);
    assert.equal(journal.sourceId, document.id);
    assert.equal(journal.lines.reduce((sum, row) => sum + money(row.debit), 0n), 120000n);
    assert.equal(journal.lines.reduce((sum, row) => sum + money(row.credit), 0n), 120000n);
    const paymentJournal = await readJson(request, `${COMPANY}/journals/${firstPayment.journalId}`, admin);
    assert.equal(paymentJournal.sourceId, firstPayment.id);
    assert.equal(paymentJournal.lines.reduce((sum, row) => sum + money(row.debit), 0n), 40000n);
    assert.equal(paymentJournal.lines.reduce((sum, row) => sum + money(row.credit), 0n), 40000n);
  });

  let acceptedPayment;
  await t.test('two concurrent 600 TRY requests against 800 TRY outstanding accept exactly one', async () => {
    const results = await Promise.all(['A', 'B'].map((suffix) => request(`${COMPANY}/payments`, {
      method: 'POST', session: admin,
      body: payment(document.id, cash.id, '600', `HTTP-RACE-${suffix}`),
      key: `http-race-${suffix}`,
    })));
    const accepted = results.filter((result) => [200, 201].includes(result.status));
    const rejected = results.filter((result) => ![200, 201].includes(result.status));
    assert.equal(accepted.length, 1, results.map((result) => result.text).join('\n'));
    assert.equal(rejected.length, 1);
    assert.ok([400, 409, 422].includes(rejected[0].status), rejected[0].text);
    acceptedPayment = accepted[0].data;
    const detail = await readJson(request, `${COMPANY}/documents/${document.id}`, admin);
    assert.equal(detail.outstanding, '200.00');
    const payments = await readJson(request, `${COMPANY}/payments`, admin);
    assert.equal(payments.filter((row) => row.documentId === document.id && row.status === 'posted').length, 2);
  });

  await t.test('party/cash ledgers and trial balance retain source and journal links', async () => {
    const partyLedger = await readJson(request, `${COMPANY}/party-ledger?partyId=${encodeURIComponent(party.id)}`, admin);
    assert.equal(partyLedger.balance, '200.00');
    for (const source of [document, firstPayment, acceptedPayment]) {
      const row = partyLedger.rows.find((candidate) => candidate.sourceId === source.id);
      assert.ok(row, `Missing ledger source ${source.id}`);
      assert.equal(row.journalId, source.journalId);
      const journal = await readJson(request, `${COMPANY}/journals/${row.journalId}`, admin);
      assert.equal(journal.sourceId, row.sourceId);
    }
    const cashLedger = await readJson(request, `${COMPANY}/cash-ledger?cashAccountId=${encodeURIComponent(cash.id)}`, admin);
    assert.equal(cashLedger.balance, '1000.00');
    assert.ok(cashLedger.rows.some((row) => row.sourceId === firstPayment.id));
    assert.ok(cashLedger.rows.some((row) => row.sourceId === acceptedPayment.id));
    const trialBalance = await readJson(request, `${COMPANY}/trial-balance`, admin);
    assert.equal(trialBalance.difference, '0.00');
    assert.equal(money(trialBalance.totalDebit), money(trialBalance.totalCredit));
    assert.equal(trialBalance.currency, 'TRY');
    assert.equal(trialBalance.asOf, null);
    assert.equal(typeof trialBalance.generatedAt, 'string');
    assert.ok(Number.isFinite(Date.parse(trialBalance.generatedAt)));
    assert.ok(trialBalance.scope);
    assert.equal(trialBalance.ruleVersion, 'TRY-LINE-HALF-UP-v1');
    assert.equal((await readJson(request, `${COMPANY}/integrity`, admin)).ok, true);
  });
});

test('concurrent HTTP retries share one financial effect and altered payload is rejected', async (t) => {
  const { request, login } = await fixture(t);
  const admin = await login();
  const { party, cash } = await createReferences(request, admin, 'HTTP retry');
  const document = await sale(request, admin, party.id, randomUUID().slice(0, 8));
  const body = payment(document.id, cash.id, '300', 'HTTP-IDEMPOTENT');
  const beforeJournals = await readJson(request, `${COMPANY}/journals`, admin);
  const key = 'http-duplicate-payment';
  const results = await Promise.all([1, 2].map(() => request(`${COMPANY}/payments`, {
    method: 'POST', session: admin, body, key,
  })));
  for (const result of results) successful(result);
  assert.equal(results[0].data.id, results[1].data.id);
  assert.equal(results[0].data.journalId, results[1].data.journalId);
  const payments = await readJson(request, `${COMPANY}/payments`, admin);
  assert.equal(payments.filter((row) => row.documentId === document.id).length, 1);
  const journals = await readJson(request, `${COMPANY}/journals`, admin);
  assert.equal(journals.length, beforeJournals.length + 1);
  assert.equal(journals.filter((row) => row.sourceId === results[0].data.id).length, 1);
  assert.equal((await readJson(request, `${COMPANY}/documents/${document.id}`, admin)).outstanding, '900.00');

  const changed = await request(`${COMPANY}/payments`, {
    method: 'POST', session: admin, key, body: { ...body, amount: '400' },
  });
  assert.equal(changed.status, 409, changed.text);
  assert.equal((await readJson(request, `${COMPANY}/documents/${document.id}`, admin)).outstanding, '900.00');
  assert.equal((await readJson(request, `${COMPANY}/journals`, admin)).length, journals.length);

  const missingKey = await request(`${COMPANY}/payments`, {
    method: 'POST', session: admin, key: null,
    body: { ...body, amount: '100', number: 'HTTP-MISSING-KEY' },
  });
  assert.ok([400, 422].includes(missingKey.status), missingKey.text);
  assert.equal((await readJson(request, `${COMPANY}/documents/${document.id}`, admin)).outstanding, '900.00');
});

test('HTTP refuses installation-wide backups and exposes no database download', async (t) => {
  const { request, login, directory } = await fixture(t);
  const admin = await login();
  const viewer = await login('viewer@demo.local');
  const accountant = await login('accountant@demo.local');
  const outsider = await login('outsider@demo.local');
  const filesBefore = (await readdir(directory, { recursive: true })).sort();
  for (const session of [viewer, accountant, outsider]) {
    const rejected = await request(`${COMPANY}/backups`, { method: 'POST', session, body: {} });
    assert.equal(rejected.status, 403, rejected.text);
  }
  const result = await request(`${COMPANY}/backups`, { method: 'POST', session: admin, body: {} });
  assert.equal(result.status, 403, result.text);
  assert.equal(result.data.error.code, 'OPERATOR_REQUIRED');
  assert.equal(result.data.id, undefined);
  assert.equal(result.data.dbPath, undefined);
  assert.equal(result.data.downloadUrl, undefined);
  assert.doesNotMatch(result.text, /[A-Za-z]:\\|SQLite format 3|CREATE TABLE/i);
  for (const path of [
    `${COMPANY}/backups/not-an-exposed-snapshot/download`,
    '/api/backups/not-an-exposed-snapshot/download',
  ]) {
    const download = await request(path, { session: admin });
    assert.equal(download.status, 404, download.text);
    assert.doesNotMatch(download.headers.get('content-type') ?? '', /sqlite|octet-stream/i);
  }
  assert.deepEqual((await readdir(directory, { recursive: true })).sort(), filesBefore,
    'Rejected HTTP backup must not create a snapshot or metadata file');
});
