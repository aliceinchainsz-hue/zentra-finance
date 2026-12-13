import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtempSync, lstatSync, rmSync, mkdirSync, writeFileSync, readFileSync, symlinkSync, chmodSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomBytes, createHash } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { FinanceService } from '../src/core/service.mjs';
import { memoryFirstAdminSession } from '../src/core/first-admin.mjs';
import { prepareNewFirstAdminProfile, validateNewFirstAdminProfile, privateWindowsAcl } from '../scripts/first-admin-profile.mjs';

function ownedRoot() {
  const directory = mkdtempSync(join(tmpdir(), 'finance-first-admin-')), identity = lstatSync(directory, { bigint: true });
  return { directory, remove() {
    const current = lstatSync(directory, { bigint: true });
    assert.ok(current.isDirectory() && !current.isSymbolicLink() && current.dev === identity.dev && current.ino === identity.ino);
    rmSync(directory, { recursive: true });
  } };
}
const fields = () => ({ username: 'setup-' + randomBytes(5).toString('hex'), name: 'Sentetik Yönetici', password: randomBytes(24).toString('hex') });
const hash = path => createHash('sha256').update(readFileSync(path)).digest('hex');

test('exclusive new profile persists exactly one synthetic admin across reopen', { skip: process.platform === 'win32' }, () => {
  const root = ownedRoot(); let prepared, reopened;
  try {
    const target = join(root.directory, 'new'); prepared = prepareNewFirstAdminProfile(target);
    const input = fields(); prepared.session.submit(input); prepared.session.close(); prepared = null;
    reopened = new FinanceService(join(target, 'finance.sqlite'));
    assert.ok(Boolean(reopened.authenticate(input.username, input.password)) && reopened.verifyAll().ok);
    const before = hash(reopened.dbPath);
    assert.throws(() => prepareNewFirstAdminProfile(target), { code: 'SETUP_PROFILE_EXISTS' });
    assert.equal(hash(reopened.dbPath), before);
    assert.throws(() => memoryFirstAdminSession(reopened), { code: 'SETUP_NOT_EMPTY' });
  } finally { reopened?.close(); prepared?.session.close(); root.remove(); }
});

test('a real independent SQLite writer blocks setup without partial rows; same owned session can retry', { skip: process.platform === 'win32' }, () => {
  const root = ownedRoot(); let prepared, writer;
  try {
    prepared = prepareNewFirstAdminProfile(join(root.directory, 'new')); writer = new DatabaseSync(prepared.dbPath);
    writer.exec('BEGIN IMMEDIATE');
    assert.throws(() => prepared.session.submit(fields()), { code: 'SETUP_DATABASE_BUSY' });
    assert.equal(writer.prepare('SELECT count(*) AS n FROM users').get().n, 0);
    writer.exec('ROLLBACK'); writer.close(); writer = null;
    assert.ok(prepared.session.submit(fields()).status === 'created');
  } finally { if (writer?.isTransaction) writer.exec('ROLLBACK'); writer?.close(); prepared?.session.close(); root.remove(); }
});

test('existing occupied or invalid directory is not opened or repaired', { skip: process.platform === 'win32' }, () => {
  const root = ownedRoot();
  try {
    const target = join(root.directory, 'existing'); mkdirSync(target, { mode: 0o700 });
    const path = join(target, 'finance.sqlite'); writeFileSync(path, randomBytes(80), { mode: 0o600 }); const before = hash(path);
    assert.throws(() => prepareNewFirstAdminProfile(target), { code: 'SETUP_PROFILE_EXISTS' }); assert.equal(hash(path), before);
  } finally { root.remove(); }
});

test('symlink profile and symlink ancestor are refused before database construction', { skip: process.platform === 'win32' }, () => {
  const root = ownedRoot();
  try {
    const target = join(root.directory, 'target'); mkdirSync(target, { mode: 0o700 });
    const alias = join(root.directory, 'alias'); symlinkSync(target, alias);
    assert.throws(() => validateNewFirstAdminProfile(alias), { code: 'SETUP_PROFILE_EXISTS' });
    assert.throws(() => prepareNewFirstAdminProfile(join(alias, 'new')), { code: 'SETUP_OWNER_REQUIRED' });
  } finally { root.remove(); }
});

test('public parent is refused without changing its permissions', { skip: process.platform === 'win32' }, () => {
  const root = ownedRoot();
  try {
    // Deliberately make only this owned throwaway fixture public, regardless of the runner's restrictive umask.
    const parent = join(root.directory, 'public'); mkdirSync(parent, { mode: 0o755 }); chmodSync(parent, 0o755);
    const before = lstatSync(parent).mode; assert.equal(before & 0o777, 0o755);
    assert.throws(() => prepareNewFirstAdminProfile(join(parent, 'new')), { code: 'SETUP_OWNER_REQUIRED' }); assert.equal(lstatSync(parent).mode, before);
  } finally { root.remove(); }
});

const sid = 'S-1-5-21-101-202-303-1001';
const privateAcl = () => ({ currentSid: sid, ownerSid: sid, rules: [{ sid, allow: true, rights: 2032127 }, { sid: 'S-1-5-18', allow: true, rights: 2032127 }] });
test('Windows ACL descriptor accepts only owner and privileged OS principals; actual Windows remains separate', () => {
  assert.equal(privateWindowsAcl(privateAcl()), true);
  for (const change of [
    value => ({ ...value, ownerSid: 'S-1-5-21-101-202-303-2002' }),
    value => ({ ...value, rules: [...value.rules, { sid: 'S-1-1-0', allow: true, rights: 1 }] }),
    value => ({ ...value, rules: [] }),
    value => ({ ...value, rules: [{ sid, allow: true, rights: -1 }] }),
  ]) assert.equal(privateWindowsAcl(change(privateAcl())), false);
  assert.equal(privateWindowsAcl(null), false);
});
