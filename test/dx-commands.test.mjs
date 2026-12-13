import test from 'node:test';
import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {existsSync} from 'node:fs';
import {rm} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {DatabaseSync} from 'node:sqlite';
import {mkdtemp} from './support/fixture-paths.mjs';
import {runDemo} from '../scripts/demo.mjs';
import {moneyLintViolations} from '../scripts/money-lint.mjs';

const project = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

test('npm run demo prepares a synthetic single-user profile in the OS temp folder without starting a server', async t => {
  const lines = [], result = await runDemo({start: false, env: {}, output: line => lines.push(line), errorOutput: line => lines.push(line)});
  t.after(() => rm(path.dirname(result.dbPath), {recursive: true, force: true}));
  assert.equal(result.ok, true); assert.equal(result.port, 4327);
  assert.equal(path.dirname(path.dirname(result.dbPath)), (await import('node:fs')).realpathSync(os.tmpdir()));
  assert.ok(existsSync(result.dbPath));
  const db = new DatabaseSync(result.dbPath, {readOnly: true});
  try { assert.equal(Number(db.prepare('SELECT COUNT(*) AS n FROM users WHERE active=1').get().n), 1); assert.ok(Number(db.prepare("SELECT COUNT(*) AS n FROM documents WHERE number LIKE 'DEMO-%'").get().n) >= 2); }
  finally { db.close(); }
  assert.ok(lines.some(line => /SENTETİK DEMO/.test(line))); assert.ok(lines.some(line => /gerçek veri girmeyin/.test(line)));
});

test('npm run demo refuses an invalid port or Node version before creating anything', async () => {
  const messages = [];
  assert.deepEqual(await runDemo({start: false, env: {FINANCE_PORT: '80'}, errorOutput: m => messages.push(m)}), {ok: false, exitCode: 64, code: 'INVALID_PORT'});
  assert.deepEqual(await runDemo({start: false, version: '22.0.0', env: {}, errorOutput: m => messages.push(m)}), {ok: false, exitCode: 78, code: 'NODE_VERSION_UNSUPPORTED'});
  assert.match(messages[1], /Node\.js 24\.15\.0/);
});

test('npm run setup without a terminal stops with SETUP_TTY_REQUIRED and creates no profile', async t => {
  const parent = await mkdtemp(path.join(os.tmpdir(), 'finance-setup-notty-')); t.after(() => rm(parent, {recursive: true, force: true}));
  const profile = path.join(parent, 'profile');
  const run = spawnSync(process.execPath, [path.join(project, 'scripts/first-admin.mjs'), '--profile', profile], {cwd: project, encoding: 'utf8', stdio: ['pipe', 'pipe', 'pipe'], input: '', windowsHide: true, timeout: 30000});
  assert.equal(run.status, 74); assert.match(run.stderr, /SETUP_TTY_REQUIRED/); assert.equal(existsSync(profile), false);
  const missing = spawnSync(process.execPath, [path.join(project, 'scripts/first-admin.mjs')], {cwd: project, encoding: 'utf8', input: '', windowsHide: true, timeout: 30000});
  assert.equal(missing.status, 74); assert.match(missing.stderr, /SETUP_PROFILE_REQUIRED/);
});

test('money lint refuses Math.round and toFixed unless explicitly allowed', () => {
  assert.deepEqual(moneyLintViolations('const a=Math.round(x*100);\nconst b=v.toFixed(2);\nconst c=Math.max(1,2);\nconst d=v.toFixed(1); // money-lint-allow: percentage label', 'g.mjs'), ['g.mjs:1', 'g.mjs:2']);
});

test('money lint flags Number/parseFloat/parseInt on money names and honours explicit allow comments', () => {
  assert.deepEqual(moneyLintViolations('const a=Number(row.amount);\nconst b=parseFloat(x);\nconst c=Number(count);\nconst d=parseInt(unitPrice,10); // money-lint-allow: test', 'f.mjs'), ['f.mjs:1', 'f.mjs:2']);
});
