import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync as nativeMkdtempSync, mkdirSync, writeFileSync, readFileSync,
  existsSync, symlinkSync, linkSync, renameSync, rmSync, lstatSync, realpathSync, readdirSync, unlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { Worker } from 'node:worker_threads';
import { assertFixtureDatabasePath, mkdtempSync, mkdtemp, fixtureRootProof,
  adoptFixtureRootProof } from './support/fixture-paths.mjs';
import { fixtureAppFactory } from './support/fixture-app.mjs';

const rejected = error => error.code === 'FIXTURE_PATH_REJECTED';
function directory(t, owned = true) {
  const root = (owned ? mkdtempSync : nativeMkdtempSync)(path.join(tmpdir(), 'finance-confinement-'));
  t.after(() => { rmSync(root, { recursive: true, force: true }); assert.equal(existsSync(root), false); });
  return root;
}
function openAfterGuard(candidate, open) { return open(assertFixtureDatabasePath(candidate)); }
// Windows directory junctions exercise real NTFS reparse points without asking
// for SeCreateSymbolicLinkPrivilege. POSIX keeps actual file/directory symlinks.
// File aliases are covered separately by real hardlinks on every platform.
const reparseType = process.platform === 'win32' ? 'junction' : 'dir';
const reparseTarget = (directory, file) => process.platform === 'win32' ? directory : file;

test('an owned fresh target is accepted before a harmless file write and reopen', t => {
  const root = directory(t), target = path.join(root, 'harmless.sqlite');
  let opens = 0;
  openAfterGuard(target, file => { opens++; writeFileSync(file, 'inert fixture bytes', { flag: 'wx' }); });
  assert.equal(opens, 1);
  assert.equal(openAfterGuard(target, file => readFileSync(file, 'utf8')), 'inert fixture bytes');
  mkdirSync(path.join(root, 'nested'));
  assert.equal(assertFixtureDatabasePath(path.join(root, 'nested', 'new.sqlite')), path.join(root, 'nested', 'new.sqlite'));
});

test('async fixture root creation also establishes ownership without opening any database', async t => {
  const root = await mkdtemp(path.join(tmpdir(), 'finance-confinement-async-'));
  t.after(() => { rmSync(root, { recursive: true, force: true }); assert.equal(existsSync(root), false); });
  assert.equal(assertFixtureDatabasePath(path.join(root, 'new.sqlite')), path.join(root, 'new.sqlite'));
  assert.equal(assertFixtureDatabasePath(':memory:'), ':memory:');
});

test('an unregistered temporary root cannot authorize open or overwrite of an existing sentinel', t => {
  const root = directory(t, false), target = path.join(root, 'sentinel.sqlite');
  writeFileSync(target, 'foreign inert bytes', { flag: 'wx' });
  let opens = 0;
  assert.throws(() => openAfterGuard(target, () => { opens++; }), rejected);
  assert.equal(opens, 0); assert.equal(readFileSync(target, 'utf8'), 'foreign inert bytes');
});

test('missing parents, traversal, sibling prefixes and directory targets fail before open', t => {
  const root = directory(t);
  for (const target of [path.join(root, 'missing', 'target.sqlite'), root, root + '-sibling/file.sqlite',
    root + path.sep + '..' + path.sep + path.basename(root) + path.sep + 'target.sqlite']) {
    let opens = 0;
    assert.throws(() => openAfterGuard(target, () => { opens++; }), rejected);
    assert.equal(opens, 0);
  }
  assert.equal(existsSync(path.join(root, 'missing')), false);
});

test('existing and dangling target reparse points cannot reach outside the owned root', t => {
  const root = directory(t), foreign = directory(t, false), sentinel = path.join(foreign, 'sentinel');
  writeFileSync(sentinel, 'preserve outside bytes', { flag: 'wx' });
  for (const [name, destination] of [['existing', reparseTarget(foreign, sentinel)], ['dangling', path.join(foreign, 'not-created')]]) {
    const target = path.join(root, name + '.sqlite');
    symlinkSync(destination, target, process.platform === 'win32' ? 'junction' : 'file');
    assert.equal(lstatSync(target).isSymbolicLink(), true);
    let opens = 0;
    assert.throws(() => openAfterGuard(target, () => { opens++; }), rejected); assert.equal(opens, 0);
  }
  assert.equal(readFileSync(sentinel, 'utf8'), 'preserve outside bytes');
  assert.equal(existsSync(path.join(foreign, 'not-created')), false);
});

test('a reparse-point parent is rejected even when the final target does not exist', t => {
  const root = directory(t), foreign = directory(t, false), parent = path.join(root, 'alias');
  symlinkSync(foreign, parent, reparseType);
  assert.equal(lstatSync(parent).isSymbolicLink(), true); assert.equal(realpathSync(parent), realpathSync(foreign)); let opens = 0;
  assert.throws(() => openAfterGuard(path.join(parent, 'new.sqlite'), () => { opens++; }), rejected);
  assert.equal(opens, 0); assert.equal(existsSync(path.join(foreign, 'new.sqlite')), false);
});

test('the root creator rejects an aliased parent before creating another directory', t => {
  const root = directory(t), foreign = directory(t, false), parent = path.join(root, 'alias');
  symlinkSync(foreign, parent, reparseType);
  assert.equal(lstatSync(parent).isSymbolicLink(), true); assert.equal(realpathSync(parent), realpathSync(foreign));
  const before = readdirSync(foreign);
  assert.throws(() => mkdtempSync(path.join(parent, 'unexpected-')), rejected);
  assert.deepEqual(readdirSync(foreign), before);
});

test('database and WAL/SHM/journal hardlinks cannot alias outside sentinels', t => {
  const root = directory(t), foreign = directory(t, false), sentinel = path.join(foreign, 'sentinel');
  writeFileSync(sentinel, 'sidecar sentinel', { flag: 'wx' });
  for (const [index, suffix] of ['', '-wal', '-shm', '-journal'].entries()) {
    const target = path.join(root, `case-${index}-hardlink.sqlite`), alias = target + suffix;
    linkSync(sentinel, alias); assert.equal(lstatSync(alias).nlink, 2);
    let opens = 0;
    assert.throws(() => openAfterGuard(target, () => { opens++; }), rejected); assert.equal(opens, 0);
    assert.equal(readFileSync(sentinel, 'utf8'), 'sidecar sentinel'); unlinkSync(alias);
    assert.equal(lstatSync(sentinel).nlink, 1);
  }
});

test('database and WAL/SHM/journal reparse points cannot reach outside sentinels', t => {
  const root = directory(t), foreign = directory(t, false), sentinel = path.join(foreign, 'sentinel');
  writeFileSync(sentinel, 'sidecar sentinel', { flag: 'wx' });
  for (const [index, suffix] of ['', '-wal', '-shm', '-journal'].entries()) {
    const target = path.join(root, `case-${index}-reparse.sqlite`), alias = target + suffix;
    symlinkSync(reparseTarget(foreign, sentinel), alias, process.platform === 'win32' ? 'junction' : 'file');
    assert.equal(lstatSync(alias).isSymbolicLink(), true);
    let opens = 0;
    assert.throws(() => openAfterGuard(target, () => { opens++; }), rejected); assert.equal(opens, 0);
    assert.equal(readFileSync(sentinel, 'utf8'), 'sidecar sentinel'); unlinkSync(alias);
  }
});

test('replacement of a registered root invalidates its inode identity', t => {
  const root = directory(t), saved = root + '-saved';
  renameSync(root, saved); t.after(() => { rmSync(saved, { recursive: true, force: true }); assert.equal(existsSync(saved), false); });
  mkdirSync(root); let opens = 0;
  assert.throws(() => openAfterGuard(path.join(root, 'new.sqlite'), () => { opens++; }), rejected);
  assert.equal(opens, 0); assert.equal(existsSync(path.join(root, 'new.sqlite')), false);
});

test('trusted worker adoption requires a matching physical root and preserves pre-adoption rejection', async t => {
  const root = directory(t), target = path.join(root, 'new.sqlite'), proof = fixtureRootProof(target);
  for (const key of ['dev', 'ino', 'uid']) assert.throws(() => adoptFixtureRootProof({ ...proof, [key]: proof[key] + '9' }), rejected);
  assert.throws(() => adoptFixtureRootProof({ ...proof, unexpected: true }), rejected);
  const worker = new Worker(new URL('./support/fixture-path-worker.mjs', import.meta.url),
    { workerData: { target, proof }, execArgv: [], resourceLimits: { maxOldGenerationSizeMb: 32 } });
  const exited = new Promise(resolve => worker.once('exit', resolve));
  const message = await new Promise((resolve, reject) => { worker.once('message', resolve); worker.once('error', reject); });
  const exit = await exited;
  assert.equal(exit, 0); assert.deepEqual(message, { rejectedBeforeAdoption: true, accepted: target });
  assert.equal(existsSync(target), false);
});

function adapter({ seedFailure = false, guardFailure = false } = {}) {
  const events = [];
  const createApp = fixtureAppFactory({
    assertPath(file) { events.push('guard'); if (guardFailure) throw Object.assign(new Error('guard refused'), { code: 'FIXTURE_PATH_REJECTED' }); return file; },
    openFixture() { events.push('open'); return { seedDemo() { events.push('seed-stub'); if (seedFailure) throw new Error('stub failure'); }, close() { events.push('close'); } }; },
    createProductionApp(options) { events.push('app-stub'); return options; },
  });
  return { createApp, events };
}

test('default and explicit false seeding never open or seed a fixture', () => {
  for (const options of [{ dbPath: '/inert/fixture' }, { dbPath: '/inert/fixture', seed: false }]) {
    const f = adapter(); assert.deepEqual(f.createApp(options), { dbPath: '/inert/fixture' });
    assert.deepEqual(f.events, ['guard', 'app-stub']);
  }
});

test('explicit true invokes only a seed stub and closes it before the app callback', () => {
  const f = adapter(); f.createApp({ dbPath: '/inert/fixture', seed: true });
  assert.deepEqual(f.events, ['guard', 'open', 'seed-stub', 'close', 'app-stub']);
  const failed = adapter({ seedFailure: true }); assert.throws(() => failed.createApp({ dbPath: '/inert/fixture', seed: true }), /stub failure/u);
  assert.deepEqual(failed.events, ['guard', 'open', 'seed-stub', 'close']);
});

test('invalid opt-in, memory HTTP target and rejected confinement block open/app callbacks', () => {
  for (const seed of [null, 1, 'true', {}, []]) {
    const f = adapter(); assert.throws(() => f.createApp({ dbPath: '/inert/fixture', seed }), TypeError); assert.deepEqual(f.events, []);
  }
  const memory = adapter(); assert.throws(() => memory.createApp({ dbPath: ':memory:', seed: true }), /temporary file/u); assert.deepEqual(memory.events, ['guard']);
  for (const seed of [false, true]) {
    const f = adapter({ guardFailure: true }); assert.throws(() => f.createApp({ dbPath: '/inert/fixture', seed }), rejected);
    assert.deepEqual(f.events, ['guard']);
  }
});
