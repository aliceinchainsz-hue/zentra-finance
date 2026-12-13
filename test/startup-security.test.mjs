import {mkdtemp} from './support/fixture-paths.mjs';
import {EXPECTED_SCHEMA_VERSION} from './support/schema-version.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import {readFile, rm} from 'node:fs/promises';
import {randomBytes, randomUUID, createHash} from 'node:crypto';
import {FinanceService as ProductionFinanceService} from '../src/core/service.mjs';
import {createApp as createProductionApp, startLocal} from '../src/server.mjs';
import {SCHEMA_VERSION} from '../src/core/schema.mjs';
import {FinanceService as FixtureFinanceService} from './support/fixture-service.mjs';
import {SYNTHETIC_ADMIN_USERNAME, SYNTHETIC_ADMIN_PASSWORD} from './support/synthetic-demo.mjs';
import {seedShowcase} from './support/showcase.mjs';

const prefix = 'zentra-startup-security-';
const businessTables = ['tenants', 'users', 'companies', 'memberships', 'accounts', 'periods',
  'parties', 'cash_accounts', 'documents', 'document_lines', 'document_invoice_refs', 'document_files', 'payments', 'journals', 'journal_lines', 'audit', 'outbox'];
const quote = identifier => '"' + identifier.replaceAll('"', '""') + '"';
const secret = () => randomBytes(32).toString('base64url');

async function isolatedProfile(t) {
  const directory = await mkdtemp(path.join(os.tmpdir(), prefix));
  assert.equal(path.dirname(path.resolve(directory)), path.resolve(os.tmpdir()));
  const opened = new Set();
  const close = service => { if (opened.delete(service)) service.close(); };
  t.after(async () => {
    try { for (const service of opened) service.close(); }
    finally {
      assert.equal(path.dirname(path.resolve(directory)), path.resolve(os.tmpdir()));
      assert.equal(path.basename(directory).startsWith(prefix), true);
      await rm(directory, {recursive: true, force: true});
    }
  });
  return {directory, dbPath: path.join(directory, 'finance.sqlite'),
    open: (Class = ProductionFinanceService) => { const service = new Class(path.join(directory, 'finance.sqlite')); opened.add(service); return service; }, close};
}

// Keep credential bytes inside the isolated database and hash calculation. Even
// an assertion failure prints only a digest/counts, never passwords or hashes.
function databaseFingerprint(service) {
  const tables = service.db.prepare("SELECT name FROM sqlite_schema WHERE type='table' ORDER BY name").all();
  const counts = {}, content = [];
  for (const {name} of tables) {
    const statement = service.db.prepare('SELECT * FROM ' + quote(name));
    statement.setReadBigInts(true);
    const columns = statement.columns().map(column => column.name);
    const cell = value => value === null ? ['null'] : typeof value === 'bigint' ? ['integer', value.toString()]
      : value instanceof Uint8Array ? ['blob', Buffer.from(value).toString('hex')] : [typeof value, value];
    const rows = statement.all().map(row => JSON.stringify(columns.map(column => cell(row[column])))).sort();
    counts[name] = rows.length;
    content.push({name, columns, rows});
  }
  return {schemaVersion: Number(service.db.prepare('PRAGMA user_version').get().user_version), counts,
    sha256: createHash('sha256').update(JSON.stringify(content)).digest('hex')};
}

function assertNoGeneratedBusiness(service) {
  const snapshot = databaseFingerprint(service);
  assert.equal(snapshot.schemaVersion, SCHEMA_VERSION);
  assert.equal(SCHEMA_VERSION, EXPECTED_SCHEMA_VERSION);
  for (const table of businessTables) assert.equal(snapshot.counts[table], 0, table + ' must remain empty');
  return snapshot;
}

async function stopServer(server) {
  if (!server.listening) return;
  server.closeAllConnections();
  await new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
}
async function listen(server, port = 0) {
  await new Promise((resolve, reject) => {
    const failed = error => { server.off('listening', ready); reject(error); };
    const ready = () => { server.off('error', failed); resolve(); };
    server.once('error', failed); server.once('listening', ready); server.listen(port, '127.0.0.1');
  });
  return server.address().port;
}
async function unusedPort() {
  for (let attempt = 0; attempt < 3; attempt++) {
    const server = http.createServer();
    try { const port = await listen(server); if (port >= 1024 && port !== 4326) return port; }
    finally { await stopServer(server); }
  }
  throw new Error('No isolated test port selected');
}

test('production constructor never creates synthetic accounts or financial records', async t => {
  const profile = await isolatedProfile(t);
  assert.equal(typeof ProductionFinanceService.prototype.seedDemo, 'undefined');
  const first = profile.open();
  const before = assertNoGeneratedBusiness(first);
  profile.close(first);
  const next = profile.open();
  assert.deepEqual(assertNoGeneratedBusiness(next), before);
});

test('legacy seed options cannot bypass first setup and every failed app closes its database', async t => {
  const profile = await isolatedProfile(t), initial = profile.open();
  const before = assertNoGeneratedBusiness(initial); profile.close(initial);
  const originalClose = ProductionFinanceService.prototype.close, closed = [], unexpectedApps = [];
  ProductionFinanceService.prototype.close = function (...args) { closed.push(this); return originalClose.apply(this, args); };
  try {
    for (const options of [{}, {seed: true}, {seed: false}]) {
      const suppliedServer = http.createServer();
      assert.throws(() => { const app = createProductionApp({dbPath: profile.dbPath, server: suppliedServer, ...options}); unexpectedApps.push(app); },
        error => error.code === 'FIRST_SETUP_REQUIRED' && error.status === 503);
      assert.equal(suppliedServer.listening, false);
      assert.equal(suppliedServer.listenerCount('request'), 0, 'No successful locked empty HTTP application');
    }
    assert.equal(closed.length, 3);
    for (const service of closed) assert.throws(() => service.db.prepare('SELECT 1'), /not open|closed/i);
  } finally { ProductionFinanceService.prototype.close = originalClose; for (const app of unexpectedApps) await app.close(); }
  const after = profile.open(); assert.deepEqual(assertNoGeneratedBusiness(after), before);
});

test('normal empty startup returns first-setup status and releases only its own listening port', async t => {
  const profile = await isolatedProfile(t), port = await unusedPort(), messages = [];
  const result = await startLocal({dbPath: profile.dbPath, port, output: message => messages.push(message), errorOutput: message => messages.push(message)});
  try { assert.deepEqual({ok: result.ok, exitCode: result.exitCode, code: result.code, firstSetupRequired: result.firstSetupRequired, firstSetupImplemented: result.firstSetupImplemented},
    {ok: false, exitCode: 77, code: 'FIRST_SETUP_REQUIRED', firstSetupRequired: true, firstSetupImplemented: false}); }
  finally { if (result.app) await result.app.close(); }
  assert.equal(messages.length, 1);
  assert.equal(typeof messages[0], 'string');
  assert.equal(messages[0].length > 0, true);
  const service = profile.open(); assertNoGeneratedBusiness(service); profile.close(service);
  const portProbe = http.createServer();
  try { assert.equal(await listen(portProbe, port), port); } finally { await stopServer(portProbe); }
});

test('two normal starts refuse multiple active accounts while preserving credentials, memberships and financial records', async t => {
  const profile = await isolatedProfile(t), prepared = profile.open(FixtureFinanceService);
  prepared.seedDemo(); seedShowcase(prepared);
  const actor = prepared.authenticate(SYNTHETIC_ADMIN_USERNAME, SYNTHETIC_ADMIN_PASSWORD);
  assert.equal(Boolean(actor), true);
  const ownPassword = secret(), existingPassword = secret();
  const username = 'security-admin-' + randomBytes(10).toString('hex');
  const created = prepared.accessCommand(actor, 'user.create', {username, name: 'Synthetic security administrator', role: 'admin',
    password: existingPassword, companyIds: [...actor.companyIds], reason: 'Isolated startup preservation fixture'}, randomUUID()).event.after;
  prepared.accessCommand(actor, 'account.password.change', {currentPassword: SYNTHETIC_ADMIN_PASSWORD, password: ownPassword,
    expectedRevision: prepared.accountRead(actor).user.revision}, randomUUID());
  assert.equal(Boolean(prepared.authenticate(SYNTHETIC_ADMIN_USERNAME, SYNTHETIC_ADMIN_PASSWORD)), false);
  assert.equal(Boolean(prepared.authenticate(SYNTHETIC_ADMIN_USERNAME, ownPassword)), true);
  assert.equal(Boolean(prepared.authenticate(username, existingPassword)), true);
  assert.equal(prepared.verifyAll().ok, true);
  const before = databaseFingerprint(prepared), identity = prepared.getUser(created.id);
  assert.equal(before.counts.documents > 0 && before.counts.payments > 0 && before.counts.journals > 0, true);
  const authority = prepared._all('SELECT id,tenant_id,role,active FROM users ORDER BY id');
  const memberships = prepared._all('SELECT user_id,company_id FROM memberships ORDER BY user_id,company_id');
  profile.close(prepared);
  for (let restart = 0; restart < 2; restart++) {
    const messages = [], port = await unusedPort();
    const started = await startLocal({dbPath: profile.dbPath, port, output: message => messages.push(message), errorOutput: message => messages.push(message)});
    try {
      assert.deepEqual({ok:started.ok,exitCode:started.exitCode,code:started.code},{ok:false,exitCode:78,code:'SINGLE_USER_PROFILE_CONFLICT'});
      assert.equal(started.app,undefined);
    } finally { if (started.app) await started.app.close(); }
    const persisted = profile.open();
    assert.deepEqual(databaseFingerprint(persisted),before);assert.deepEqual(persisted.getUser(created.id),identity);
    assert.deepEqual(persisted._all('SELECT id,tenant_id,role,active FROM users ORDER BY id'),authority);
    assert.deepEqual(persisted._all('SELECT user_id,company_id FROM memberships ORDER BY user_id,company_id'),memberships);
    assert.ok(persisted.authenticate(username,existingPassword));assert.ok(persisted.authenticate(SYNTHETIC_ADMIN_USERNAME,ownPassword));
    assert.equal(Boolean(persisted.authenticate(SYNTHETIC_ADMIN_USERNAME,SYNTHETIC_ADMIN_PASSWORD)),false);
    assert.ok(persisted.verifyAll().ok);profile.close(persisted);
  }
});

function declaration(source, name) {
  const line = source.split(/\r?\n/).find(value => new RegExp('^const\\s+' + name + '\\s*=').test(value));
  assert.equal(typeof line, 'string', 'Actual production helper declaration must be found: ' + name);
  return line;
}
function between(source, start, end) {
  const from = source.indexOf(start), to = source.indexOf(end, from + start.length);
  assert.equal(from >= 0 && to > from, true, 'Actual production function boundaries must be found');
  return source.slice(from, to);
}
function attribute(tag, name) {
  return new RegExp('\\b' + name + '="([^"]*)"').exec(tag)?.[1];
}

test('actual production login renderer starts blank and accepts only user-entered masked password input', async () => {
  const source = await readFile(new URL('../public/app.mjs', import.meta.url), 'utf8');
  const index = await readFile(new URL('../public/index.html', import.meta.url), 'utf8');
  for (const value of [SYNTHETIC_ADMIN_USERNAME, SYNTHETIC_ADMIN_PASSWORD]) {
    assert.equal(source.includes(value) || index.includes(value), false, 'Production UI must not contain test fixture credentials');
  }
  const root = {innerHTML: ''}, attributes = new Map();
  const form = {setAttribute: (name, value) => attributes.set(name, value)};
  const username = {value: '', type: 'text', disabled: false}, password = {value: '', type: 'password', disabled: false};
  const submit = {disabled: false}, waiting = {hidden: true}, inputControls = [username, password, submit];
  const context = vm.createContext({state: {authBusy: false}, icon: () => '',
    $: selector => selector === '[data-form="login"]' ? form : selector === '[data-testid="auth-waiting"]' ? waiting : root,
    $$: (_selector, scope) => scope === form ? inputControls : []});
  const script = [declaration(source, 'esc'), declaration(source, 'field'),
    between(source, 'function lockLoginControls(', '\nfunction renderLogin('),
    between(source, 'function renderLogin(', '\nfunction renderShell('),
    'globalThis.loginFunctions={renderLogin,lockLoginControls};'].join('\n');
  new vm.Script(script, {filename: 'production-login-renderer-isolated.mjs'}).runInContext(context, {timeout: 1000});
  context.loginFunctions.renderLogin();
  const tags = root.innerHTML.match(/<input\b[^>]*>/g) || [];
  const usernameTag = tags.find(tag => attribute(tag, 'name') === 'username');
  const passwordTag = tags.find(tag => attribute(tag, 'name') === 'password');
  assert.equal(Boolean(usernameTag && passwordTag), true);
  assert.equal(attribute(usernameTag, 'value') === '', true, 'Initial username must be empty');
  assert.equal(attribute(passwordTag, 'value') === '', true, 'Initial password must be empty');
  assert.equal(attribute(passwordTag, 'type') === 'password', true);
  assert.equal(/data-form="login"/.test(root.innerHTML), true);
  assert.equal(/data-testid="login-submit"/.test(root.innerHTML), true);
  assert.equal(/data-action="demo-user"|data-action="login-user"|data-email=|<code\b|demo-accounts|demo-access/i.test(root.innerHTML), false,
    'Normal login must not disclose a canned credential or provide demo-selection controls');
  const entered = secret(); password.value = entered; username.value = 'synthetic-local-user';
  context.state.authBusy = true; context.loginFunctions.lockLoginControls();
  assert.equal(password.value === entered, true, 'Busy-state control locking preserves only the input supplied by the user');
  assert.equal(password.type === 'password', true);
  assert.equal(inputControls.every(control => control.disabled), true);
});
