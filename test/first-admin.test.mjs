import assert from 'node:assert/strict';
import test from 'node:test';
import { randomBytes } from 'node:crypto';
import { FinanceService } from '../src/core/service.mjs';
import { firstAdminSession, memoryFirstAdminSession, validateFirstAdminInput } from '../src/core/first-admin.mjs';
import { completeFirstAdminSetup } from '../scripts/first-admin.mjs';

const fields = () => ({ username: 'setup-' + randomBytes(5).toString('hex'), name: 'Sentetik Yönetici', password: randomBytes(24).toString('hex') });
function fixture() {
  const service = new FinanceService(':memory:');
  return { service, session: memoryFirstAdminSession(service), close: () => service.close() };
}
const count = (service, table) => service._get('SELECT count(*) AS n FROM ' + table).n;
const emptySetup = service => ['tenants', 'users', 'audit', 'access_security', 'access_baselines', 'companies', 'journals'].every(table => count(service, table) === 0n);

test('explicit memory first admin has one auditable identity and zero financial records', () => {
  const f = fixture(), input = fields();
  try {
    const result = f.session.submit(input), user = f.service.authenticate(input.username, input.password);
    assert.ok(user?.id === result.administratorId && user.role === 'admin' && user.active && user.companyIds.length === 0);
    for (const table of ['users', 'tenants', 'audit', 'access_security', 'access_baselines']) assert.equal(count(f.service, table), 1n);
    for (const table of ['companies', 'memberships', 'journals', 'documents', 'payments', 'outbox', 'access_receipts']) assert.equal(count(f.service, table), 0n);
    assert.ok(f.service.verifyAll().ok);
    const publicText = JSON.stringify(result) + f.service._get('SELECT payload FROM audit').payload;
    const row = f.service._get('SELECT password_salt,password_hash FROM users');
    assert.ok([input.username, input.name, input.password, row.password_salt, row.password_hash].every(secret => !publicText.includes(secret)));
    assert.ok(/^[a-f0-9]{32}$/.test(row.password_salt) && /^[a-f0-9]{128}$/.test(row.password_hash));
  } finally { f.close(); }
});

test('completed session refuses same and changed retries without rewriting its credential or audit', () => {
  const f = fixture(), input = fields();
  try {
    f.session.submit(input);
    for (const next of [input, fields()]) assert.throws(() => f.session.submit(next), { code: 'SETUP_CLOSED' });
    assert.equal(count(f.service, 'users'), 1n); assert.equal(count(f.service, 'audit'), 1n);
    assert.ok(Boolean(f.service.authenticate(input.username, input.password)));
  } finally { f.close(); }
});

test('a new session cannot treat an existing admin as first setup', () => {
  const f = fixture();
  try {
    f.session.submit(fields());
    assert.throws(() => memoryFirstAdminSession(f.service).submit(fields()), { code: 'SETUP_NOT_EMPTY' });
    assert.equal(count(f.service, 'users'), 1n); assert.ok(f.service.verifyAll().ok);
  } finally { f.close(); }
});

test('all-inactive account profile remains occupied; no reactivation or replacement', () => {
  const f = fixture();
  try {
    const result = f.session.submit(fields());
    f.service._run('UPDATE users SET active=0 WHERE id=?', result.administratorId);
    assert.throws(() => memoryFirstAdminSession(f.service).submit(fields()), { code: 'SETUP_NOT_EMPTY' });
    assert.equal(f.service._get('SELECT active FROM users').active, 0n); assert.equal(count(f.service, 'audit'), 1n);
  } finally { f.close(); }
});

test('a tenant with no users cannot silently become a new installation', () => {
  const f = fixture();
  try {
    f.service._run('INSERT INTO tenants(id,name) VALUES(?,?)', 'existing-source', 'Kaynak');
    assert.throws(() => f.session.submit(fields()), { code: 'SETUP_NOT_EMPTY' });
    assert.equal(count(f.service, 'tenants'), 1n); assert.equal(count(f.service, 'users'), 0n);
  } finally { f.close(); }
});

test('changed schema is refused without repair or account creation', () => {
  const f = fixture();
  try {
    f.service.db.exec('CREATE TABLE untrusted_source(value TEXT)');
    assert.throws(() => f.session.submit(fields()), { code: 'SETUP_NOT_EMPTY' });
    assert.equal(count(f.service, 'users'), 0n);
    assert.ok(Boolean(f.service._get("SELECT name FROM sqlite_schema WHERE name='untrusted_source'")));
  } finally { f.close(); }
});

for (const [name, change] of [
  ['unknown role field', value => ({ ...value, role: 'admin' })],
  ['nonlocal username', value => ({ ...value, username: 'local@example.com' })],
  ['short password', value => ({ ...value, password: 'short' })],
  ['control password', value => ({ ...value, password: value.password + '\n' })],
  ['malformed password', value => ({ ...value, password: value.password + '\uD800' })],
  ['name whitespace', value => ({ ...value, name: ' ' + value.name })],
]) {
  test(`first admin refuses ${name} before any installation rows`, () => {
    const f = fixture();
    try { assert.throws(() => f.session.submit(change(fields())), { code: 'SETUP_INPUT_INVALID' }); assert.ok(emptySetup(f.service)); }
    finally { f.close(); }
  });
}

test('existing password policy accepts the limits without trimming', () => {
  const value = fields();
  for (const password of [' ' + randomBytes(5).toString('hex'), randomBytes(64).toString('hex')]) assert.ok(validateFirstAdminInput({ ...value, password }));
  assert.throws(() => validateFirstAdminInput({ ...value, password: randomBytes(65).toString('hex') }), { code: 'SETUP_INPUT_INVALID' });
});

test('user insertion failure rolls back the preceding tenant and hides its raw secret cause', () => {
  const f = fixture(), input = fields(), original = f.service._run;
  try {
    f.service._run = function(sql, ...args) { if (sql.startsWith('INSERT INTO users')) throw new Error(input.password); return original.call(this, sql, ...args); };
    let failure;
    try { f.session.submit(input); } catch (error) { failure = error; }
    assert.ok(failure?.code === 'SETUP_STORAGE_UNAVAILABLE' && !String(failure.stack).includes(input.password) && !failure.cause);
    assert.ok(emptySetup(f.service)); assert.equal(f.service.db.isTransaction, false);
    f.service._run = original;
    assert.ok(f.session.submit(input).status === 'created');
  } finally { f.close(); }
});

test('baseline failure rolls back user, audit and security together', () => {
  const f = fixture(), original = f.service._captureAccessBaselines;
  try {
    f.service._captureAccessBaselines = function() { original.call(this); throw new Error('Synthetic baseline fault'); };
    assert.throws(() => f.session.submit(fields()), { code: 'SETUP_STORAGE_UNAVAILABLE' });
    assert.ok(emptySetup(f.service)); assert.ok(f.service.verifyAll().ok);
  } finally { f.close(); }
});

test('empty-profile decision and owner check run inside the writer transaction', () => {
  const f = fixture(); let locked = false, calls = 0;
  try {
    const session = firstAdminSession(f.service, () => { calls++; if (calls === 2) locked = f.service.db.isTransaction; });
    session.submit(fields()); assert.equal(calls, 2); assert.equal(locked, true);
  } finally { f.close(); }
});

test('state changed after preflight is refused at the transaction boundary', () => {
  const f = fixture(); let calls = 0;
  try {
    const session = firstAdminSession(f.service, () => {
      if (++calls === 2) f.service._run('INSERT INTO tenants(id,name) VALUES(?,?)', 'concurrent-source', 'Kaynak');
    });
    assert.throws(() => session.submit(fields()), { code: 'SETUP_NOT_EMPTY' });
    assert.ok(emptySetup(f.service));
  } finally { f.close(); }
});

test('owner refusal cannot be converted into an empty-profile write', () => {
  const f = fixture();
  try {
    const session = firstAdminSession(f.service, () => { throw Object.assign(new Error('refused'), { code: 'SETUP_OWNER_REQUIRED' }); });
    assert.throws(() => session.submit(fields()), { code: 'SETUP_OWNER_REQUIRED' }); assert.ok(emptySetup(f.service));
  } finally { f.close(); }
});

test('notification lost after commit preserves one admin and closes setup', async () => {
  const f = fixture(), input = fields();
  try {
    const result = await completeFirstAdminSetup(f.session, input, () => { throw new Error(input.password); });
    assert.ok(result.code === 'SETUP_RESULT_UNCERTAIN' && result.committed && result.exitCode !== 0);
    assert.ok(!JSON.stringify(result).includes(input.password));
    assert.throws(() => f.session.submit(input), { code: 'SETUP_CLOSED' });
    assert.equal(count(f.service, 'users'), 1n); assert.equal(count(f.service, 'audit'), 1n); assert.ok(f.service.verifyAll().ok);
  } finally { f.close(); }
});

test('cancelled memory session cannot create an account', () => {
  const f = fixture(); f.session.close(); assert.throws(() => f.session.submit(fields()), { code: 'SETUP_CLOSED' });
});
