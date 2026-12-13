import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { accessFixture, newUser, updateUser, safeUserKeys, assertSafe, domain, tableCounts, financialState,
  LOCAL_PASSWORD, COMPANY, concurrentAccess, sha256 } from './access-helpers.mjs';

test('local access receipts, fresh roster, immutable source and exact nonsecret retry preserve all financial sources', async t => {
  const f = await accessFixture(t), financial = financialState(f.service), key = randomUUID(), body = newUser('receipt', { companyIds: [COMPANY] });
  const created = f.command('user.create', body, key), target = created.event.after;
  assert.deepEqual(Object.keys(target).sort(), safeUserKeys); assertSafe(created, [LOCAL_PASSWORD]);
  assert.equal(created.event.before, null); assert.equal(created.event.previousRevision, '-1'); assert.equal(created.event.nextRevision, '0');
  assert.deepEqual(f.command('user.create', body, key), created);
  const edit = updateUser(target, { name: 'Synthetic renamed viewer' }), editKey = randomUUID(), edited = f.command('user.update', edit, editKey);
  assert.equal(edited.event.nextRevision, '1'); assert.equal(f.user(target.id).name, edit.name);
  const counts = tableCounts(f.service);
  assert.deepEqual(f.command('user.update', edit, editKey), edited, 'historical receipt is replayed without mutating current roster');
  assert.throws(() => f.command('user.update', { ...edit, name: 'Changed payload' }, editKey), domain('IDEMPOTENCY_CONFLICT'));
  assert.throws(() => f.command('user.update', updateUser(f.user(target.id))), domain('NO_CHANGE'));
  assert.throws(() => f.command('user.update', edit), domain('STALE_USER'));
  assert.throws(() => f.command('user.create', body, key), domain('STALE_SECRET_RECEIPT'));
  assert.deepEqual(tableCounts(f.service), counts); assert.deepEqual(financialState(f.service), financial);
  const source = f.service.db.prepare('SELECT * FROM access_events WHERE id=?').get(edited.event.id);
  assert.throws(() => f.service.db.prepare('UPDATE access_events SET reason=? WHERE id=?').run('Tamper', source.id));
  assert.throws(() => f.service.db.prepare('DELETE FROM access_receipts WHERE key=?').run(key));
  assert.equal(f.service.verifyAll().ok, true);
});

test('zero-member accounts, global roles, explicit tenant memberships and fresh captured epochs gate reads and cached writes', async t => {
  const f = await accessFixture(t), zero = f.create('zero'), captured = f.service.getUser(zero.id);
  assert.deepEqual(f.service.companies(captured), []); assert.equal(f.service.accountRead(captured).user.revision, '0');
  assert.throws(() => f.service.accessRead(captured), domain('FORBIDDEN', 403));
  assert.throws(() => f.service.read(captured, COMPANY, 'overview'), domain('FORBIDDEN', 403));
  const membership = { id: zero.id, companyId: COMPANY, granted: true, expectedRevision: '0', reason: 'Synthetic explicit membership' };
  f.command('membership.set', membership);
  assert.throws(() => f.service.accountRead(captured), domain('UNAUTHENTICATED', 401));
  const viewer = f.service.getUser(zero.id); assert.equal(f.service.read(viewer, COMPANY, 'overview').cashBalance, '20000.00');
  assert.throws(() => f.service.command(viewer, COMPANY, 'party.create', { code: 'DENIED', name: 'Denied', kind: 'customer' }, randomUUID()), domain('FORBIDDEN', 403));
  assert.throws(() => f.command('membership.set', { ...membership, companyId: 'other-company', expectedRevision: '1' }), domain('FORBIDDEN', 403));
  assert.throws(() => f.command('user.update', updateUser(f.user(zero.id)), randomUUID(), f.service.getUser('accountant-user')), domain('FORBIDDEN', 403));
  const zeroAdmin = f.create('zero-admin', { role: 'admin' }), actor = f.service.getUser(zeroAdmin.id);
  assert.ok(f.service.accessRead(actor).companies.some(company => company.id === COMPANY));
  assert.deepEqual(f.service.companies(actor), []);
  f.command('membership.set', { id: zeroAdmin.id, companyId: COMPANY, granted: true, expectedRevision: '0', reason: 'Synthetic admin self recovery' }, randomUUID(), actor);
  assert.equal(f.service.companies(f.service.getUser(zeroAdmin.id)).length, 1);
  const accountant = f.service.getUser('accountant-user'), key = randomUUID(), input = { code: 'FRESH', name: 'Synthetic fresh actor', kind: 'customer' };
  f.service.command(accountant, COMPANY, 'party.create', input, key);
  f.command('membership.set', { id: accountant.id, companyId: COMPANY, granted: false, expectedRevision: '0', reason: 'Synthetic revoke before cached reply' });
  assert.throws(() => f.service.command(accountant, COMPANY, 'party.create', input, key), domain('UNAUTHENTICATED', 401));
  assert.throws(() => f.service.command(f.service.getUser(accountant.id), COMPANY, 'party.create', input, key), domain('FORBIDDEN', 403));
  assert.equal(f.service.verifyAll().ok, true);
});

test('two independent writers cannot demote the last active tenant admin', async t => {
  const f = await accessFixture(t), second = f.create('second-admin', { role: 'admin' }), first = f.user('admin-user');
  const results = await concurrentAccess(f, [first, second].map(user => ({ actorId: user.id, action: 'user.update',
    input: updateUser(user, { role: 'viewer' }), key: randomUUID() })));
  assert.equal(results.filter(item => item.result).length, 1); assert.equal(results.filter(item => item.error?.code === 'LAST_ADMIN').length, 1);
  const admins = f.service.db.prepare("SELECT * FROM users WHERE tenant_id=? AND role='admin' AND active=1").all(first.tenantId);
  assert.equal(admins.length, 1); assert.equal(f.service.verifyAll().ok, true);
  const survivor = f.service.getUser(admins[0].id), roster = f.service.accessRead(survivor), user = roster.users.find(item => item.id === survivor.id);
  assert.throws(() => f.service.accessCommand(survivor, 'user.update', updateUser(user, { active: false }), randomUUID()), domain('LAST_ADMIN'));
});

test('password commands retain only nonsecret commitments and replay against current credential and revision', async t => {
  const f = await accessFixture(t), initial = f.create('password', { companyIds: [COMPANY] }), resetKey = randomUUID(), next = 'Synthetic-Reset-2026!';
  const resetBody = { id: initial.id, password: next, expectedRevision: '0', reason: 'Synthetic credential reset' };
  const reset = f.command('user.password.reset', resetBody, resetKey);
  assert.equal(f.service.authenticate(initial.username, LOCAL_PASSWORD), null); assert.ok(f.service.authenticate(initial.username, next));
  assert.deepEqual(f.command('user.password.reset', resetBody, resetKey), reset);
  assert.throws(() => f.command('user.password.reset', { ...resetBody, password: 'Different-Password-2026!' }, resetKey), domain('IDEMPOTENCY_CONFLICT'));
  const actor = f.service.getUser(initial.id), changeKey = randomUUID(), changedPassword = 'Synthetic-Own-Change-2026!';
  const changeBody = { currentPassword: next, password: changedPassword, expectedRevision: '1' };
  const changed = f.command('account.password.change', changeBody, changeKey, actor);
  assert.throws(() => f.service.accountRead(actor), domain('UNAUTHENTICATED', 401));
  const fresh = f.service.authenticate(initial.username, changedPassword); assert.ok(fresh);
  assert.deepEqual(f.command('account.password.change', { ...changeBody, currentPassword: 'Obsolete proof is not reused' }, changeKey, fresh), changed);
  assert.throws(() => f.command('account.password.change', { currentPassword: 'Wrong local proof', password: 'Synthetic-New-2026!', expectedRevision: '2' }, randomUUID(), fresh), domain('CURRENT_PASSWORD_INVALID', 403));
  assert.throws(() => f.command('user.password.reset', { id: 'admin-user', password: next, expectedRevision: '0', reason: 'Self reset denied' }), domain('SELF_PASSWORD_RESET'));
  const secrets = [LOCAL_PASSWORD, next, changedPassword, sha256(LOCAL_PASSWORD), sha256(next), sha256(changedPassword)];
  assertSafe(f.roster(), secrets); assertSafe(reset, secrets); assertSafe(changed, secrets);
  for (const row of f.service.db.prepare('SELECT * FROM access_receipts').all()) {
    const publicInput = JSON.parse(row.public_input); assert.equal(Object.hasOwn(publicInput, 'password'), false); assert.equal(Object.hasOwn(publicInput, 'currentPassword'), false);
    for (const secret of secrets) assert.equal(JSON.stringify(row).includes(secret), false);
  }
  for (const table of ['audit','outbox','idempotency']) for (const row of f.service.db.prepare(`SELECT * FROM ${table}`).all())
    for (const secret of secrets) assert.equal(JSON.stringify(row).includes(secret), false);
  f.command('user.sessions.revoke', { id: initial.id, expectedRevision: '2', reason: 'Synthetic later revision' });
  assert.throws(() => f.command('user.password.reset', resetBody, resetKey), domain('STALE_SECRET_RECEIPT'));
  assert.equal(f.service.verifyAll().ok, true);
});

test('deactivation and reactivation never revive captured epochs and malformed commands change no state', async t => {
  const f = await accessFixture(t), target = f.create('active', { companyIds: [COMPANY] }), original = f.service.getUser(target.id);
  f.command('user.update', updateUser(target, { active: false }));
  assert.equal(f.service.authenticate(target.username, LOCAL_PASSWORD), null);
  f.command('user.update', updateUser(f.user(target.id), { active: true }));
  assert.ok(f.service.authenticate(target.username, LOCAL_PASSWORD));
  assert.throws(() => f.service.accountRead(original), domain('UNAUTHENTICATED', 401));
  const before = tableCounts(f.service);
  for (const extra of [{ username: 'external@example.com' }, { password: 'short' }, { name: 'Bad\u0000name' }, { password: 'bad\ud800credential' },
    { companyIds: [COMPANY, COMPANY] }, { tenantId: 'other-tenant' }])
    assert.throws(() => f.command('user.create', newUser('invalid', extra)), domain('VALIDATION', 400));
  assert.throws(() => f.command('user.create', newUser('foreign', { companyIds: ['other-company'] })), domain('FORBIDDEN', 403));
  assert.throws(() => f.command('user.update', updateUser(f.user(target.id), { expectedRevision: '02', name: 'Changed' })), domain('VALIDATION', 400));
  assert.deepEqual(tableCounts(f.service), before); assert.equal(f.service.verifyAll().ok, true);
});

test('access event, audit, outbox and receipt failures roll back credential, membership and epoch atomically', async t => {
  const f = await accessFixture(t), initial = f.create('atomic', { companyIds: [COMPANY] });
  for (const table of ['access_events','audit','outbox','access_receipts']) {
    const before = tableCounts(f.service), target = f.user(initial.id), credential = f.service.db.prepare('SELECT password_salt,password_hash FROM users WHERE id=?').get(initial.id);
    f.service.db.exec(`CREATE TEMP TRIGGER access_test_abort BEFORE INSERT ON ${table} BEGIN SELECT RAISE(ABORT,'ACCESS_TEST_ROLLBACK'); END`);
    try { assert.throws(() => f.command('user.password.reset', { id: target.id, password: 'Synthetic-Atomic-Reset-2026!', expectedRevision: target.revision, reason: 'Synthetic injected write fault' })); }
    finally { f.service.db.exec('DROP TRIGGER access_test_abort'); }
    assert.deepEqual(tableCounts(f.service), before); assert.deepEqual(f.user(initial.id), target);
    assert.deepEqual(f.service.db.prepare('SELECT password_salt,password_hash FROM users WHERE id=?').get(initial.id), credential);
    assert.ok(f.service.authenticate(initial.username, LOCAL_PASSWORD)); assert.equal(f.service.verifyAll().ok, true);
  }
});
