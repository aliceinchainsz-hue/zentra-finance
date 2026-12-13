/** Signal authority stays with the actual locally spawned ChildProcess handle. */
import { spawn } from 'node:child_process';
import { performance } from 'node:perf_hooks';
import { createVerificationChannel } from './verification-channel.mjs';

const owned = new WeakMap();
const coded = (message, code) => Object.assign(new Error(message), { code });
function duration(value) {
  if (!Number.isSafeInteger(value) || value < 1 || value > 120_000) throw new TypeError('Invalid lifecycle timeout');
  return value;
}
function within(promise, milliseconds) {
  let timer;
  return Promise.race([promise, new Promise(resolve => { timer = setTimeout(() => resolve(null), milliseconds); })])
    .finally(() => clearTimeout(timer));
}

export function spawnOwnedVerificationChild(command, options = {}) {
  const { ipc = false, ...spawnOptions } = options;
  // The child wraps fd 3 in an asynchronous net.Socket. Windows needs an
  // overlapped handle for its writes to complete; ordinary stdio pipes do not
  // supply FILE_FLAG_OVERLAPPED. The captured owner/closed-wire policy is unchanged.
  const controlPipe = process.platform === 'win32' ? 'overlapped' : 'pipe';
  const child = spawn(command.exe, command.args, { ...spawnOptions, shell: false, detached: false,
    windowsHide: true, stdio: ipc ? ['ignore', 'pipe', 'pipe', controlPipe] : ['ignore', 'pipe', 'pipe'] });
  const identity = Object.freeze({ pid: child.pid ?? null, parentPID: process.pid, executable: command.exe,
    args: Object.freeze([...command.args]), cwd: options.cwd ?? process.cwd(), platform: process.platform, spawnedAt: new Date().toISOString() });
  const state = { child, identity, kill: child.kill.bind(child), closed: false, spawned: false,
    spawnError: null, cancellation: null };
  const close = new Promise(resolve => {
    child.once('spawn', () => { state.spawned = true; });
    child.on('error', error => { state.spawnError ??= error; });
    child.once('close', (code, signal) => {
      state.closed = true;
      resolve(Object.freeze({ code, signal, errorCode: state.spawnError?.code ?? null, closedAt: new Date().toISOString() }));
    });
  });
  const handle = Object.freeze({ child, identity, close, channel: ipc ? createVerificationChannel(child.stdio[3]) : null });
  owned.set(handle, state);
  return handle;
}

/** Never takes a PID, and never signals a foreign or already closed process. */
export function cancelOwnedVerificationChild(handle, { graceMs = 1000, closeTimeoutMs = 5000, cleanupBudgetMs } = {}) {
  const state = handle && typeof handle === 'object' ? owned.get(handle) : null;
  if (!state) throw coded('Cancellation requires the captured owned child handle', 'VERIFICATION_CHILD_NOT_OWNED');
  if (state.cancellation) return state.cancellation;
  duration(graceMs); duration(closeTimeoutMs);
  if (cleanupBudgetMs !== undefined) duration(cleanupBudgetMs);
  const end = cleanupBudgetMs === undefined ? Infinity : performance.now() + cleanupBudgetMs;
  const remaining = limit => Math.max(1, Math.min(limit, Math.ceil(end - performance.now())));
  state.cancellation = Promise.resolve().then(async () => {
    const receipt = { identity: state.identity, stopRequests: 1, softSignalAttempts: 0, forceSignalAttempts: 0,
      signalErrors: [], closeObserved: false, directChildCleanupProven: false, processTreeCleanupProven: false };
    const live = () => !state.closed && state.child.exitCode === null && state.child.signalCode === null;
    function signal(name, counter) {
      if (!live() || !state.spawned || state.child.pid !== state.identity.pid || !Number.isInteger(state.identity.pid)) return;
      receipt[counter]++;
      try { receipt[name + 'Accepted'] = state.kill(name); } catch (error) { receipt.signalErrors.push({ signal: name, code: error.code ?? null }); }
    }
    // spawn/error events are delivered before timers; never signal an unconfirmed spawn.
    if (!state.spawned && live()) await within(new Promise(resolve => {
      state.child.once('spawn', resolve); state.child.once('error', resolve);
    }), remaining(graceMs));
    signal('SIGTERM', 'softSignalAttempts');
    let exit = await within(handle.close, remaining(graceMs));
    if (!exit) {
      signal('SIGKILL', 'forceSignalAttempts');
      exit = await within(handle.close, remaining(closeTimeoutMs));
    }
    receipt.exit = exit; receipt.closeObserved = exit !== null;
    receipt.directChildCleanupProven = exit !== null && state.closed;
    if (!exit) {
      // A deadline failure is reported, never converted to successful cleanup.
      state.child.stdout.destroy(); state.child.stderr.destroy(); state.child.unref();
    }
    return Object.freeze(receipt);
  });
  return state.cancellation;
}
