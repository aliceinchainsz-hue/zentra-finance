import {fixtureRootProof} from './support/fixture-paths.mjs';
import {mkdtemp} from './support/fixture-paths.mjs';
import assert from 'node:assert/strict';
import {rm} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { randomUUID, createHash } from 'node:crypto';
import { Worker } from 'node:worker_threads';
import http from 'node:http';
import { FinanceService } from './support/fixture-service.mjs';
import { createApp } from './support/fixture-server.mjs';

export const DEMO_PASSWORD = 'Demo-2026!';
export const LOCAL_PASSWORD = 'Synthetic-Access-2026!';
export const COMPANY = 'demo-company';
export const sha256 = value => createHash('sha256').update(value).digest('hex');
export const persisted = value => Array.isArray(value) ? value.map(persisted) : value && typeof value === 'object'
  ? Object.fromEntries(Object.entries(value).filter(([key]) => key !== 'generatedAt').map(([key, item]) => [key, persisted(item)])) : value;
export const domain = (code, status = 409) => error => { assert.equal(error.code, code); assert.equal(error.status, status); return true; };
export const newUser = (suffix, extra = {}) => ({ username: `access-${suffix}@test.local`, name: `Synthetic ${suffix}`,
  role: 'viewer', password: LOCAL_PASSWORD, companyIds: [], reason: 'Synthetic access acceptance', ...extra });
export const updateUser = (user, extra = {}) => ({ id: user.id, name: user.name, role: user.role, active: user.active,
  expectedRevision: user.revision, reason: 'Synthetic account update', ...extra });
export const safeUserKeys = ['active', 'companyIds', 'id', 'name', 'revision', 'role', 'tenantId', 'username'];
export function assertSafe(value, forbidden = []) {
  const walk = item => {
    if (!item || typeof item !== 'object') return;
    for (const [key, child] of Object.entries(item)) {
      assert.doesNotMatch(key, /password|salt|hash|digest|authVersion|public_input|payload_hash/i);
      walk(child);
    }
  };
  walk(value);
  const serialized = JSON.stringify(value);
  for (const secret of forbidden) assert.equal(serialized.includes(secret), false, 'public result must exclude supplied secret');
}
export function tableCounts(service) {
  return Object.fromEntries(['users','memberships','access_security','access_events','access_receipts','audit','outbox','idempotency',
    'documents','document_lines','journals','journal_lines','payments','refunds','orders','order_events','stock_movements']
    .map(table => [table, service.db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get().n]));
}
export function financialState(service, user = service.getUser('admin-user')) {
  return persisted({ overview: service.read(user, COMPANY, 'overview'), trial: service.read(user, COMPANY, 'trial-balance'),
    documents: service.read(user, COMPANY, 'documents'), journals: service.read(user, COMPANY, 'journals'),
    orders: service.read(user, COMPANY, 'orders'), inventory: service.read(user, COMPANY, 'inventory-overview') });
}
async function ownedDirectory(prefix) {
  const directory = await mkdtemp(path.join(os.tmpdir(), prefix));
  return { directory, cleanup: async () => {
    assert.equal(path.dirname(path.resolve(directory)), path.resolve(os.tmpdir()));
    assert.ok(path.basename(directory).startsWith(prefix)); await rm(directory, { recursive: true, force: true });
  } };
}
export async function accessFixture(t) {
  const { directory, cleanup } = await ownedDirectory('finance-access-core-');
  const dbPath = path.join(directory, 'finance.sqlite'), opened = new Set();
  const service = new FinanceService(dbPath); opened.add(service); service.seedDemo();
  const closeService = item => { if (opened.has(item)) { item.close(); opened.delete(item); } };
  t.after(async () => { try { for (const item of opened) item.close(); } finally { await cleanup(); } });
  const admin = () => service.getUser('admin-user');
  const command = (action, input, key = randomUUID(), actor = admin()) => service.accessCommand(actor, action, input, key);
  const roster = () => service.accessRead(admin());
  const user = id => roster().users.find(item => item.id === id);
  const create = (suffix, extra, key) => command('user.create', newUser(suffix, extra), key).event.after;
  const open = () => { const extra = new FinanceService(dbPath); opened.add(extra); return extra; };
  return { service, dbPath, directory, admin, command, roster, user, create, open, closeService };
}
export async function accessHttpFixture(t) {
  const { directory, cleanup } = await ownedDirectory('finance-access-http-');
  const app = createApp({ dbPath: path.join(directory, 'finance.sqlite'), seed: true });
  t.after(async () => { try { await app.close(); } finally { await cleanup(); } });
  await new Promise((resolve, reject) => { app.server.once('error', reject); app.server.listen(0, '127.0.0.1', resolve); });
  const origin = `http://127.0.0.1:${app.server.address().port}`;
  async function request(url, { session, method = 'GET', body, key = randomUUID(), csrf, origin: requestOrigin = origin } = {}) {
    const headers = { Accept: 'application/json', ...(session ? { Cookie: session.cookie } : {}) };
    if (method !== 'GET') Object.assign(headers, { Origin: requestOrigin, 'Content-Type': 'application/json',
      'X-CSRF-Token': csrf ?? session?.csrfToken ?? '', 'Idempotency-Key': key });
    const response = await fetch(origin + url, { method, headers, body: body === undefined ? undefined : JSON.stringify(body), redirect: 'manual' });
    const bytes = Buffer.from(await response.arrayBuffer());
    const data = (response.headers.get('content-type') ?? '').includes('application/json') ? JSON.parse(bytes.toString('utf8')) : undefined;
    return { status: response.status, headers: response.headers, bytes, data };
  }
  async function login(username = 'admin@demo.local', password = DEMO_PASSWORD, expectedStatus = 200) {
    const result = await request('/api/login', { method: 'POST', body: { username, password } });
    assert.equal(result.status, expectedStatus, JSON.stringify(result.data));
    if (result.status !== 200) return result;
    return { cookie: result.headers.get('set-cookie').split(';')[0], csrfToken: result.data.csrfToken, user: result.data.user };
  }
  return { ...app, directory, origin, request, login };
}

// Independent SQLite writers capture authority before entering a shared barrier.
// Both commands demote their own admin; one must be rejected while one remains.
export async function concurrentAccess(f, commands) {
  const signal = new SharedArrayBuffer(4), gate = new Int32Array(signal), workers = [], ready = [], results = [];
  const source = `const {parentPort,workerData}=require('node:worker_threads');
    (async()=>{let service;try{const {FinanceService,adoptFixtureRootProof}=await import(workerData.url);adoptFixtureRootProof(workerData.rootProof);service=new FinanceService(workerData.dbPath);
      const actor=service.getUser(workerData.actorId);parentPort.postMessage({ready:true});
      Atomics.wait(new Int32Array(workerData.signal),0,0,10000);
      try{parentPort.postMessage({result:service.accessCommand(actor,workerData.action,workerData.input,workerData.key)});}
      catch(e){parentPort.postMessage({error:{code:e.code,status:e.status}});}
    }catch(e){parentPort.postMessage({fatal:e.stack});}finally{service?.close();}})();`;
  let timer;
  try {
    for (const command of commands) {
      const worker = new Worker(source, { eval: true, workerData: { ...command, signal, rootProof: fixtureRootProof(f.dbPath), dbPath: f.dbPath,
        url: new URL('./support/fixture-service.mjs', import.meta.url).href } }); workers.push(worker);
      let yesReady, noReady, yesResult, noResult;
      ready.push(new Promise((yes, no) => { yesReady = yes; noReady = no; }));
      results.push(new Promise((yes, no) => { yesResult = yes; noResult = no; }));
      worker.on('message', message => { if (message.ready) yesReady(); else if (message.fatal) { const error = new Error(message.fatal); noReady(error); noResult(error); } else yesResult(message); });
      worker.on('error', error => { noReady(error); noResult(error); });
      worker.on('exit', code => { if (code !== 0) { const error = new Error(`Owned access worker exited ${code}`); noReady(error); noResult(error); } });
    }
    const timeout = new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('Access writer barrier timed out')), 15000); });
    await Promise.race([Promise.all(ready), timeout]); Atomics.store(gate, 0, 1); Atomics.notify(gate, 0);
    return await Promise.race([Promise.all(results), timeout]);
  } finally { clearTimeout(timer); await Promise.all(workers.map(worker => worker.terminate())); }
}

// A real HTTP body is paused after authentication, then completed after a revoke.
// The hook observes getUser; it neither supplies authority nor changes its result.
export function heldBodyRequest(f, session, url, body) {
  const bytes = Buffer.from(JSON.stringify(body)), original = f.service.getUser;
  let observed, rejectObserved;
  const authenticated = new Promise((resolve, reject) => { observed = resolve; rejectObserved = reject; });
  f.service.getUser = function(id) { const result = original.call(this, id); if (id === session.user.id) observed(); return result; };
  let request;
  const response = new Promise((resolve, reject) => {
    request = http.request(f.origin + url, { method: 'POST', headers: { Cookie: session.cookie, Origin: f.origin,
      'Content-Type': 'application/json', 'Content-Length': bytes.length, 'X-CSRF-Token': session.csrfToken,
      'Idempotency-Key': randomUUID() } }, incoming => {
      const chunks = []; incoming.on('data', chunk => chunks.push(chunk)); incoming.on('end', () => {
        const data = JSON.parse(Buffer.concat(chunks).toString('utf8')); resolve({ status: incoming.statusCode, data });
      }); incoming.on('error', reject);
    }); request.on('error', error => { reject(error); rejectObserved(error); }); request.write(bytes.subarray(0, 1));
  });
  return { authenticated, response, release: () => request.end(bytes.subarray(1)), cleanup: () => {
    f.service.getUser = original; request.destroy();
  } };
}
