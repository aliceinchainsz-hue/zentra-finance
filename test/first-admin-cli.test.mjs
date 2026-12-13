import assert from 'node:assert/strict';
import test from 'node:test';
import { PassThrough, Writable } from 'node:stream';
import { randomBytes } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { firstAdminProfileArgument, readHiddenLine, collectFirstAdminInput, runFirstAdminCli, completeFirstAdminSetup, writeFixedMessage } from '../scripts/first-admin.mjs';

function terminal() {
  const input = new PassThrough(), output = new PassThrough(); let text = '';
  input.isTTY = true; output.isTTY = true; input.isRaw = false; input.setRawMode = raw => { input.isRaw = raw; }; input.pause();
  output.on('data', bytes => { text += bytes; });
  return { input, output, text: () => text };
}

test('profile argument parser accepts only the explicit new-profile option', () => {
  assert.equal(firstAdminProfileArgument(['--profile', '/synthetic/new']), '/synthetic/new');
  for (const argv of [[], ['--profile'], ['--profile', '/new', '--password', 'value'], ['--password', 'value'], ['--profile', '--help']]) {
    assert.throws(() => firstAdminProfileArgument(argv), { code: 'SETUP_PROFILE_REQUIRED' });
  }
});

test('hidden input never echoes identity or password and restores raw mode', async () => {
  const t = terminal(), secret = randomBytes(12).toString('hex');
  const promise = readHiddenLine('Gizli giriş: ', t);
  for (const char of secret) t.input.emit('keypress', char, { name: char });
  t.input.emit('keypress', '\r', { name: 'return' });
  assert.ok(await promise === secret); assert.equal(t.text(), 'Gizli giriş: ');
  assert.equal(t.input.isRaw, false); assert.equal(t.input.isPaused(), true);
});

test('cancel and oversized input leave no terminal listener or raw mode', async () => {
  for (const kind of ['cancel', 'overflow']) {
    const t = terminal(), promise = readHiddenLine('Gizli giriş: ', { ...t, limit: 2 });
    if (kind === 'cancel') t.input.emit('keypress', '\u0003', { name: 'c', ctrl: true });
    else t.input.emit('keypress', 'long', {});
    await assert.rejects(promise, { code: kind === 'cancel' ? 'SETUP_CANCELLED' : 'SETUP_INPUT_INVALID' });
    assert.equal(t.input.listenerCount('keypress'), 0); assert.equal(t.input.isRaw, false);
  }
});

test('initial non-flowing TTY input stops reading after completion or cancellation', async () => {
  for (const cancelled of [false, true]) {
    const input = new PassThrough(), output = new PassThrough(); output.resume();
    input.isTTY = true; output.isTTY = true; input.isRaw = false; input.setRawMode = raw => { input.isRaw = raw; };
    assert.equal(input.readableFlowing, null); assert.equal(input.isPaused(), false);
    const promise = readHiddenLine('Gizli giriş: ', { input, output });
    input.emit('keypress', cancelled ? '\u0003' : '\r', cancelled ? { name: 'c', ctrl: true } : { name: 'return' });
    if (cancelled) await assert.rejects(promise, { code: 'SETUP_CANCELLED' }); else assert.equal(await promise, '');
    assert.equal(input.readableFlowing, false); assert.equal(input.isRaw, false); assert.equal(input.listenerCount('keypress'), 0);
  }
});

test('CLI module can load and reject unsupported runtime when SQLite imports are unavailable', () => {
  const loader = 'data:text/javascript,' + encodeURIComponent("export async function resolve(name, context, next) { if (name === 'node:sqlite') throw new Error('Synthetic unavailable SQLite'); return next(name, context); }");
  const code = `import { runFirstAdminCli } from ${JSON.stringify(new URL('../scripts/first-admin.mjs', import.meta.url).href)};
    const result = await runFirstAdminCli({ version: '20.0.0', errorOutput: { write() {} } });
    process.stdout.write(result.code); process.exitCode = result.code === 'SETUP_RUNTIME_UNSUPPORTED' ? 0 : 1;`;
  const child = spawnSync(process.execPath, ['--experimental-loader', loader, '--input-type=module', '-e', code], { encoding: 'utf8', timeout: 10_000 });
  assert.equal(child.status, 0); assert.equal(child.stdout, 'SETUP_RUNTIME_UNSUPPORTED');
});

test('confirmation mismatch returns no setup input object', async () => {
  const values = ['local-user', 'Sentetik Ad', randomBytes(12).toString('hex'), randomBytes(12).toString('hex')];
  await assert.rejects(collectFirstAdminInput(async () => values.shift()), { code: 'SETUP_PASSWORD_CONFIRMATION' });
});

test('noninteractive CLI refuses before profile access and emits only a fixed code', async () => {
  let output = '';
  const result = await runFirstAdminCli({ argv: ['--profile', '/unopened/synthetic'], input: { isTTY: false }, output: { isTTY: false }, errorOutput: { write: text => { output += text; } } });
  assert.equal(result.code, 'SETUP_TTY_REQUIRED'); assert.ok(output.includes('SETUP_TTY_REQUIRED') && !output.includes('/unopened'));
});

test('unsupported runtime and secret argv are refused before reading input', async () => {
  let prompts = 0;
  const input = { isTTY: true, setRawMode: () => { prompts++; } }, output = { isTTY: true, write: () => { prompts++; } }, errorOutput = { write() {} };
  assert.equal((await runFirstAdminCli({ argv: ['--profile', '/unopened'], version: '25.0.0', input, output, errorOutput })).code, 'SETUP_RUNTIME_UNSUPPORTED');
  assert.equal((await runFirstAdminCli({ argv: ['--password', 'value'], input, output, errorOutput })).code, 'SETUP_PROFILE_REQUIRED');
  assert.equal(prompts, 0);
});

test('real Writable callback and error event after durable submit yield only uncertain result', async () => {
  const secret = randomBytes(24).toString('hex'); let submits = 0;
  const output = new Writable({ write(_chunk, _encoding, callback) { callback(new Error(secret)); } });
  const result = await completeFirstAdminSetup({ submit() { submits++; return { status: 'created' }; } }, {}, message => writeFixedMessage(output, message));
  assert.deepEqual(result, { ok: false, code: 'SETUP_RESULT_UNCERTAIN', exitCode: 74, committed: true });
  assert.equal(submits, 1); assert.ok(!JSON.stringify(result).includes(secret)); assert.equal(output.listenerCount('error'), 0);
});

test('real stderr stream failure is consumed without raw storage error', async () => {
  const errorOutput = new Writable({ write(_chunk, _encoding, callback) { callback(new Error(randomBytes(24).toString('hex'))); } });
  const result = await runFirstAdminCli({ version: '20.0.0', errorOutput });
  assert.equal(result.code, 'SETUP_RUNTIME_UNSUPPORTED'); assert.equal(errorOutput.listenerCount('error'), 0);
});
