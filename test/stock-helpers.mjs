import {mkdtemp} from './support/fixture-paths.mjs';
import assert from 'node:assert/strict';
import {rm} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { FinanceService } from './support/fixture-service.mjs';
import { createApp } from './support/fixture-server.mjs';

export const COMPANY = 'demo-company';
export const DATE = '2026-10-03';
const PASSWORD = 'Demo-2026!';

async function ownedDirectory(prefix) {
  const directory = await mkdtemp(path.join(os.tmpdir(), prefix));
  const cleanup = async () => {
    assert.equal(path.dirname(path.resolve(directory)), path.resolve(os.tmpdir()));
    assert.ok(path.basename(directory).startsWith(prefix));
    await rm(directory, { recursive: true, force: true });
  };
  return { directory, cleanup };
}

export async function stockFixture(t) {
  const { directory, cleanup } = await ownedDirectory('finance-stock-core-');
  const dbPath = path.join(directory, 'finance.sqlite');
  const services = [];
  t.after(async () => { try { for (const item of services.reverse()) item.close(); } finally { await cleanup(); } });
  const service = new FinanceService(dbPath);
  services.push(service);
  service.seedDemo();
  const admin = service.getUser('admin-user');
  assert.ok(admin?.companyIds.includes(COMPANY));
  const read = (resource, params = {}, options = {}) => service.read(admin, COMPANY, resource, params, options);
  const command = (action, input, key = randomUUID(), user = admin, companyId = COMPANY) => service.command(user, companyId, action, input, key);
  const open = () => { const extra = new FinanceService(dbPath); services.push(extra); return extra; };
  return { directory, dbPath, service, admin, read, command, open };
}

export async function stockHttpFixture(t) {
  const { directory, cleanup } = await ownedDirectory('finance-stock-http-');
  let app;
  t.after(async () => { try { if (app) await app.close(); } finally { await cleanup(); } });
  app = createApp({ dbPath: path.join(directory, 'finance.sqlite'), seed: true });
  await new Promise((resolve, reject) => {
    app.server.once('error', reject);
    app.server.listen(0, '127.0.0.1', resolve);
  });
  const origin = `http://127.0.0.1:${app.server.address().port}`;
  async function request(url, { session, method = 'GET', body, key = randomUUID(), csrf, origin: requestOrigin = origin } = {}) {
    const headers = { Accept: 'application/json', ...(session ? { Cookie: session.cookie } : {}) };
    if (method !== 'GET') Object.assign(headers, {
      Origin: requestOrigin, 'Content-Type': 'application/json',
      'X-CSRF-Token': csrf ?? session?.csrfToken ?? '', 'Idempotency-Key': key,
    });
    const response = await fetch(origin + url, { method, headers, body: body === undefined ? undefined : JSON.stringify(body), redirect: 'manual' });
    const bytes = Buffer.from(await response.arrayBuffer());
    const data = (response.headers.get('content-type') ?? '').includes('application/json') ? JSON.parse(bytes.toString('utf8')) : undefined;
    return { status: response.status, headers: response.headers, bytes, data };
  }
  async function login(username = 'admin@demo.local') {
    const result = await request('/api/login', { method: 'POST', body: { username, password: PASSWORD } });
    assert.equal(result.status, 200, JSON.stringify(result.data));
    return { cookie: result.headers.get('set-cookie').split(';')[0], csrfToken: result.data.csrfToken, user: result.data.user };
  }
  return { ...app, directory, origin, request, login };
}

export function postStockDocument(f, { kind = 'purchase', number, productId, quantity, unitPrice, taxRate = '0', date = DATE, lines, ...extra }) {
  const source = f.command('document.post', {
    kind, number, partyId: kind === 'purchase' ? 'demo-supplier' : 'demo-customer',
    date, dueDate: '2026-10-31',
    lines: lines ?? [{ productId, description: `Synthetic ${number}`, quantity, unitPrice, taxRate }],
    ...extra,
  });
  const detail = f.read('document', { id: source.id });
  assert.ok(detail.lines.every(line => typeof line.id === 'string'));
  return detail;
}

export function expectDomain(code, status = 409) {
  return error => {
    assert.equal(error.code, code);
    assert.equal(error.status, status);
    return true;
  };
}

export function exactCents(value) {
  assert.equal(typeof value, 'string');
  assert.match(value, /^-?\d+\.\d{2}$/);
  return BigInt(value.replace('.', ''));
}

export function journalIsBalanced(journal) {
  assert.ok(journal.lines.length >= 2);
  const debit = journal.lines.reduce((sum, line) => sum + exactCents(line.debit), 0n);
  const credit = journal.lines.reduce((sum, line) => sum + exactCents(line.credit), 0n);
  assert.equal(debit, credit);
  assert.ok(debit > 0n);
  return debit;
}
