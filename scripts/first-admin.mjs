import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { emitKeypressEvents } from 'node:readline';
import { supportedRuntime } from './launch.mjs';

// Keep the runtime/TTY gate loadable even when node:sqlite is unavailable.
const firstAdminError = code => Object.assign(new Error('Güvenli ilk yönetici kurulumu tamamlanamadı.'), { code });

const publicSetupCodes = new Set(['SETUP_CLOSED', 'SETUP_NOT_EMPTY', 'SETUP_INPUT_INVALID', 'SETUP_STORAGE_UNAVAILABLE',
  'SETUP_OWNER_REQUIRED', 'SETUP_OWNER_UNVERIFIED', 'SETUP_PROFILE_REQUIRED', 'SETUP_PROFILE_EXISTS', 'SETUP_TTY_REQUIRED',
  'SETUP_CANCELLED', 'SETUP_PASSWORD_CONFIRMATION', 'SETUP_RUNTIME_UNSUPPORTED', 'SETUP_DATABASE_BUSY', 'SETUP_RESULT_UNCERTAIN']);

export function firstAdminProfileArgument(argv) {
  if (!Array.isArray(argv) || argv.length !== 2 || argv[0] !== '--profile' || typeof argv[1] !== 'string' || !argv[1] || argv[1].startsWith('--')) {
    throw firstAdminError('SETUP_PROFILE_REQUIRED');
  }
  return argv[1];
}

/** No echo, no readline history, no argv/env secrets. Restore the caller's terminal mode on every exit. */
export function readHiddenLine(prompt, { input = process.stdin, output = process.stdout, limit = 128 } = {}) {
  if (!input.isTTY || !output.isTTY || typeof input.setRawMode !== 'function') return Promise.reject(firstAdminError('SETUP_TTY_REQUIRED'));
  return new Promise((resolveLine, reject) => {
    let value = '', finished = false;
    const oldRaw = Boolean(input.isRaw), wasFlowing = input.readableFlowing === true;
    function finish(error) {
      if (finished) return;
      finished = true; input.off('keypress', keypress); input.off('error', failed); input.off('end', ended); output.off('error', failed);
      try { input.setRawMode(oldRaw); if (!wasFlowing) input.pause(); } catch { error ??= firstAdminError('SETUP_TTY_REQUIRED'); }
      const result = value; value = '';
      if (error) reject(error); else resolveLine(result);
    }
    function failed() { finish(firstAdminError('SETUP_TTY_REQUIRED')); }
    function ended() { finish(firstAdminError('SETUP_CANCELLED')); }
    function keypress(text, key = {}) {
      if (key.ctrl && ['c', 'd'].includes(key.name)) { finish(firstAdminError('SETUP_CANCELLED')); return; }
      if (key.name === 'return' || key.name === 'enter') { finish(); return; }
      if (key.name === 'backspace') { value = Array.from(value).slice(0, -1).join(''); return; }
      if (key.ctrl || key.meta || ['escape', 'tab', 'up', 'down', 'left', 'right', 'delete'].includes(key.name)) return;
      if (typeof text === 'string' && !/[\x00-\x1f\x7f]/u.test(text)) {
        if (value.length + text.length > limit) { finish(firstAdminError('SETUP_INPUT_INVALID', 400)); return; }
        value += text;
      }
    }
    try {
      output.on('error', failed); input.on('error', failed); input.on('end', ended);
      emitKeypressEvents(input); input.on('keypress', keypress); input.setRawMode(true); output.write(prompt); input.resume();
    } catch { failed(); }
  });
}

export async function collectFirstAdminInput(ask) {
  const username = await ask('Yerel kullanıcı adı (gizli giriş): ', 100);
  const name = await ask('\nGörünen ad (gizli giriş): ', 120);
  const password = await ask('\nParola (10–128 karakter, gizli giriş): ', 128);
  const confirmation = await ask('\nParola tekrar (gizli giriş): ', 128);
  if (password !== confirmation) throw firstAdminError('SETUP_PASSWORD_CONFIRMATION', 400);
  return { username, name, password };
}

export async function completeFirstAdminSetup(session, input, publish) {
  const result = session.submit(input);
  // Completion is durable before notification. A failed terminal write must never reopen setup.
  try { await publish('\nİlk yönetici kaydedildi. Kurulum kapalı; normal giriş ekranını kullanın.\n'); }
  catch { return { ok: false, code: 'SETUP_RESULT_UNCERTAIN', exitCode: 74, committed: true }; }
  return { ok: true, code: 'FIRST_ADMIN_CREATED', exitCode: 0, result };
}

/** A Writable callback failure can also emit error. Keep its safe listener through that event turn. */
export function writeFixedMessage(stream, message) {
  if (typeof stream.on !== 'function' || typeof stream.off !== 'function') {
    try { stream.write(message); return Promise.resolve(); } catch { return Promise.reject(firstAdminError('SETUP_RESULT_UNCERTAIN')); }
  }
  return new Promise((done, reject) => {
    let failed = false, scheduled = false;
    const finish = error => {
      failed ||= Boolean(error);
      if (scheduled) return;
      scheduled = true;
      setImmediate(() => { stream.off('error', onError); if (failed) reject(firstAdminError('SETUP_RESULT_UNCERTAIN')); else done(); });
    };
    const onError = () => finish(true);
    stream.on('error', onError);
    try { stream.write(message, finish); } catch { finish(true); }
  });
}

export async function runFirstAdminCli({ argv = process.argv.slice(2), input = process.stdin, output = process.stdout,
  errorOutput = process.stderr, version = process.versions.node } = {}) {
  let setup, fields;
  try {
    if (!supportedRuntime(version)) throw firstAdminError('SETUP_RUNTIME_UNSUPPORTED');
    const profilePath = firstAdminProfileArgument(argv);
    if (!input.isTTY || !output.isTTY || typeof input.setRawMode !== 'function') throw firstAdminError('SETUP_TTY_REQUIRED');
    const { validateNewFirstAdminProfile, prepareNewFirstAdminProfile } = await import('./first-admin-profile.mjs');
    const { validateFirstAdminInput } = await import('../src/core/first-admin.mjs');
    validateNewFirstAdminProfile(profilePath);
    fields = await collectFirstAdminInput((prompt, limit) => readHiddenLine(prompt, { input, output, limit }));
    validateFirstAdminInput(fields);
    setup = prepareNewFirstAdminProfile(profilePath);
    return await completeFirstAdminSetup(setup.session, fields, message => writeFixedMessage(output, message));
  } catch (error) {
    const code = publicSetupCodes.has(error?.code) ? error.code : 'SETUP_STORAGE_UNAVAILABLE';
    try { await writeFixedMessage(errorOutput, `\nİlk yönetici kurulumu tamamlanmadı (${code}). Mevcut profil veya hesap sıfırlanmadı.\n`); } catch { /* No raw error, cause, fields, or path reaches a fallback log. */ }
    return { ok: false, code, exitCode: code === 'SETUP_CANCELLED' ? 130 : 74 };
  } finally {
    fields = null;
    try { setup?.session.close(); } catch { /* Durable success is not repeated because close reported an error. */ }
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const result = await runFirstAdminCli(); process.exitCode = result.exitCode;
}
