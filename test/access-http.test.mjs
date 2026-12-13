import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { accessHttpFixture, newUser, updateUser, assertSafe, tableCounts, LOCAL_PASSWORD, COMPANY,
  heldBodyRequest, persisted } from './access-helpers.mjs';

const post = (f, session, url, body, extra = {}) => f.request(url, { session, method: 'POST', body, ...extra });
async function create(f, admin, suffix, extra = {}) {
  const result = await post(f, admin, '/api/access/users', newUser(suffix, extra));
  assert.equal(result.status, 201, JSON.stringify(result.data)); return result.data.event.after;
}
const current = (f, id) => f.service.accessRead(f.service.getUser('admin-user')).users.find(user => user.id === id);
function error(result, status, code) {
  assert.equal(result.status, status, JSON.stringify(result.data));
  assert.ok(result.data?.error && typeof result.data.error === 'object', 'HTTP failures use the documented error envelope');
  assert.equal(result.data.error.code, code);
}

test('access HTTP enforces admin tenant, explicit finance membership, CSRF, route identity and safe public receipts', async t => {
  const f = await accessHttpFixture(t), admin = await f.login(), viewer = await f.login('viewer@demo.local'), outsider = await f.login('outsider@demo.local');
  const access = await f.request('/api/access', { session: admin }); assert.equal(access.status, 200); assertSafe(access.data);
  assert.equal(access.data.actorId, admin.user.id); assert.equal(access.data.users.some(user => user.id === outsider.user.id), false);
  error(await f.request('/api/access', { session: viewer }), 403, 'FORBIDDEN');
  error(await post(f, viewer, '/api/access/users', newUser('viewer-denied')), 403, 'FORBIDDEN');
  error(await post(f, admin, '/api/access/users', newUser('csrf-denied'), { csrf: 'wrong' }), 403, 'CSRF_REJECTED');
  error(await post(f, admin, '/api/access/users', newUser('origin-denied'), { origin: 'https://foreign.test' }), 403, 'ORIGIN_REJECTED');
  const target = await create(f, admin, 'http-zero');
  const zero = await f.login(target.username, LOCAL_PASSWORD), own = await f.request('/api/account', { session: zero });
  assert.equal(own.status, 200); assert.deepEqual(own.data.user.companyIds, []); assertSafe(own.data, [LOCAL_PASSWORD]);
  assert.deepEqual((await f.request('/api/companies', { session: zero })).data, []);
  error(await f.request(`/api/companies/${COMPANY}/overview`, { session: zero }), 403, 'COMPANY_FORBIDDEN');
  error(await post(f, admin, `/api/access/users/${target.id}`, { ...updateUser(target, { name: 'Route spoof' }), id: 'viewer-user' }), 400, 'INVALID_PATH');
  error(await post(f, admin, '/api/access/users/outsider-user', updateUser({ ...target, id: 'outsider-user' }, { name: 'Cross tenant' })), 404, 'NOT_FOUND');
  error(await post(f, admin, `/api/access/users/${target.id}/membership`, { companyId: 'other-company', granted: true, expectedRevision: '0', reason: 'Foreign company rejected' }), 403, 'FORBIDDEN');
  const before = tableCounts(f.service);
  error(await post(f, admin, '/api/access/users', { ...newUser('unknown'), actorId: 'outsider-user' }), 400, 'VALIDATION');
  assert.deepEqual(tableCounts(f.service), before);
  const grant = await post(f, admin, `/api/access/users/${target.id}/membership`, { companyId: COMPANY, granted: true, expectedRevision: '0', reason: 'Explicit HTTP finance permission' });
  assert.equal(grant.status, 201); assertSafe(grant.data);
  error(await f.request('/api/account', { session: zero }), 401, 'AUTH_REQUIRED');
  const granted = await f.login(target.username, LOCAL_PASSWORD);
  assert.equal((await f.request(`/api/companies/${COMPANY}/overview`, { session: granted })).data.cashBalance, '20000.00');
  assert.equal(f.service.verifyAll().ok, true);
});

test('a held real HTTP body cannot write after its already authenticated session is revoked', async t => {
  const f = await accessHttpFixture(t), admin = await f.login(), target = await create(f, admin, 'held', { role: 'accountant', companyIds: [COMPANY] });
  const victim = await f.login(target.username, LOCAL_PASSWORD), before = tableCounts(f.service);
  const held = heldBodyRequest(f, victim, `/api/companies/${COMPANY}/parties`, { code: 'HELD-REVOKED', name: 'Never committed', kind: 'customer' });
  t.after(() => held.cleanup());
  const timeout = setTimeout(() => held.cleanup(), 10000);
  try {
    await held.authenticated;
    const revoke = await post(f, admin, `/api/access/users/${target.id}/sessions`, { expectedRevision: '0', reason: 'Synthetic revoke while body pending' });
    assert.equal(revoke.status, 201, JSON.stringify(revoke.data)); held.release();
    error(await held.response, 401, 'UNAUTHENTICATED');
  } finally { clearTimeout(timeout); held.cleanup(); }
  assert.equal(f.service.db.prepare("SELECT COUNT(*) AS n FROM parties WHERE code='HELD-REVOKED'").get().n, 0);
  const after = tableCounts(f.service);
  assert.equal(after.access_events, before.access_events + 1); assert.equal(after.idempotency, before.idempotency + 1);
  assert.equal(after.journals, before.journals); assert.equal(after.documents, before.documents);
  error(await f.request('/api/account', { session: victim }), 401, 'AUTH_REQUIRED'); assert.equal(f.service.verifyAll().ok, true);
});

test('deactivate/reactivate and membership changes never revive old cookies, while password reset leaves another admin session usable', async t => {
  const f = await accessHttpFixture(t), admin = await f.login(), target = await create(f, admin, 'http-active', { companyIds: [COMPANY] });
  const old = await f.login(target.username, LOCAL_PASSWORD);
  const inactive = await post(f, admin, `/api/access/users/${target.id}`, updateUser(target, { active: false })); assert.equal(inactive.status, 201);
  await f.login(target.username, LOCAL_PASSWORD, 401);
  const active = await post(f, admin, `/api/access/users/${target.id}`, updateUser(current(f, target.id), { active: true })); assert.equal(active.status, 201);
  const fresh = await f.login(target.username, LOCAL_PASSWORD);
  error(await f.request('/api/account', { session: old }), 401, 'AUTH_REQUIRED');
  assert.equal((await f.request('/api/account', { session: fresh })).status, 200);
  const reset = await post(f, admin, `/api/access/users/${target.id}/password`, { password: 'Synthetic-HTTP-Reset-2026!', expectedRevision: '2', reason: 'Synthetic reset other user' });
  assert.equal(reset.status, 201); assert.equal(reset.headers.get('set-cookie'), null);
  error(await f.request('/api/account', { session: fresh }), 401, 'AUTH_REQUIRED');
  assert.equal((await f.request('/api/access', { session: admin })).status, 200);
  const newLogin = await f.login(target.username, 'Synthetic-HTTP-Reset-2026!');
  assert.equal(newLogin.user.revision, '3'); assert.equal(f.service.verifyAll().ok, true);
});

test('self password receipt expires old cookies but cached replay with a new authenticated session ignores obsolete proof without expiring it', async t => {
  const f = await accessHttpFixture(t), admin = await f.login(), target = await create(f, admin, 'http-own'), old = await f.login(target.username, LOCAL_PASSWORD);
  const key = randomUUID(), password = 'Synthetic-HTTP-Own-2026!', body = { currentPassword: LOCAL_PASSWORD, password, expectedRevision: '0' };
  const changed = await post(f, old, '/api/account/password', body, { key }); assert.equal(changed.status, 201); assertSafe(changed.data, [LOCAL_PASSWORD, password]);
  assert.match(changed.headers.get('set-cookie'), /Max-Age=0/);
  error(await f.request('/api/account', { session: old }), 401, 'AUTH_REQUIRED');
  await f.login(target.username, LOCAL_PASSWORD, 401); const fresh = await f.login(target.username, password);
  const counts = tableCounts(f.service), replay = await post(f, fresh, '/api/account/password', { ...body, currentPassword: 'Obsolete local proof' }, { key });
  assert.equal(replay.status, 201); assert.deepEqual(replay.data, changed.data); assert.equal(replay.headers.get('set-cookie'), null);
  assert.equal((await f.request('/api/account', { session: fresh })).status, 200); assert.deepEqual(tableCounts(f.service), counts);
  error(await post(f, fresh, '/api/account/password', { ...body, password: 'Different-HTTP-New-2026!' }, { key }), 409, 'IDEMPOTENCY_CONFLICT');
  const revoke = await post(f, fresh, '/api/account/sessions', { expectedRevision: '1' }); assert.equal(revoke.status, 201); assert.match(revoke.headers.get('set-cookie'), /Max-Age=0/);
  const later = await f.login(target.username, password);
  error(await post(f, later, '/api/account/password', body, { key }), 409, 'STALE_SECRET_RECEIPT');
  assert.equal(f.service.verifyAll().ok, true);
});

test('password attempt throttle includes exact cached replay and is independent of the unchanged signin limit', async t => {
  const f = await accessHttpFixture(t), admin = await f.login(), key = randomUUID(), body = newUser('throttle');
  const first = await post(f, admin, '/api/access/users', body, { key }); assert.equal(first.status, 201);
  const counts = tableCounts(f.service), receipt = persisted(first.data);
  for (let attempt = 1; attempt < 20; attempt++) {
    const replay = await post(f, admin, '/api/access/users', body, { key }); assert.equal(replay.status, 201); assert.deepEqual(persisted(replay.data), receipt);
  }
  error(await post(f, admin, '/api/access/users', body, { key }), 429, 'PASSWORD_RATE_LIMIT');
  assert.deepEqual(tableCounts(f.service), counts);
  const stillLogin = await f.login(body.username, LOCAL_PASSWORD);
  assert.equal((await f.request('/api/account', { session: stillLogin })).status, 200);
  assert.equal((await f.request('/api/access', { session: admin })).status, 200); assert.equal(f.service.verifyAll().ok, true);
});
