/** Opt-in fixed coordinator/leaf fixture; opaque legacy commands keep direct-only receipts. */
import { fileURLToPath } from 'node:url';
import { performance } from 'node:perf_hooks';
import { cancelOwnedVerificationChild } from './owned-verification-child.mjs';
import { checkCoordinatorMessage, LEAF_MODES, ACK_FAULTS, protocolError } from './verification-protocol.mjs';
const commands = new WeakMap();
const coordinator = fileURLToPath(new URL('./verification-supervisor.mjs', import.meta.url));
export function managedVerificationCommand({ name = 'managed-harmless-leaf', mode = 'cooperative', fault = 'none' } = {}) {
  if (!LEAF_MODES.includes(mode) || !ACK_FAULTS.includes(fault) || typeof name !== 'string' || name.length > 80) throw new TypeError('Invalid managed fixture command');
  const command = Object.freeze({ name, exe: process.execPath, args: Object.freeze(['--max-old-space-size=32', coordinator]) });
  commands.set(command, Object.freeze({ mode, fault }));
  return command;
}
export function isManagedVerificationCommand(command) { return commands.has(command); }
function within(promise, milliseconds) {
  let timer;
  return Promise.race([promise, new Promise(resolve => { timer = setTimeout(() => resolve(null), Math.max(1, milliseconds)); })])
    .finally(() => clearTimeout(timer));
}
export function attachManagedCoordinator(handle, command, { generation, graceMs, closeTimeoutMs, onFailure }) {
  const config = commands.get(command);
  if (!config) throw protocolError('Managed command capability missing');
  const channel = handle.channel;
  if (!channel) throw protocolError('Managed owner channel missing');
  const send = channel.send.bind(channel);
  const budgetMs = Math.min(120_000, graceMs + closeTimeoutMs);
  let initialized = false, stopped = false, sealedBootstrap = false, stopSent = false, cancellation = null, end = Infinity;
  let ready = false, expectedPID = null, receipt = null, rejected = false, close = null;
  handle.close.then(value => { close = value; });
  const remaining = () => Math.max(1, Math.floor(end - performance.now()));
  const transmit = message => {
    if (!channel.connected) { onFailure(protocolError('Managed owner channel disconnected')); return; }
    try { send(message, error => { if (error) onFailure(error); }); } catch (error) { onFailure(error); }
  };
  function stop() {
    if (!initialized || stopSent) return;
    stopSent = true;
    transmit({ v: 1, type: 'stop', generation, remainingMs: Math.min(120_000, remaining()) });
  }
  handle.child.once('spawn', () => {
    initialized = true;
    sealedBootstrap = stopped;
    transmit({ v: 1, type: 'initialize', generation, mode: config.mode, fault: config.fault,
      graceMs, remainingMs: stopped ? remaining() : budgetMs, sealed: stopped });
    if (stopped) stopSent = true; // Sealed bootstrap is the single stop notification.
  });
  channel.onMessage(value => {
    try {
      checkCoordinatorMessage(value, { generation, ownerPID: handle.identity.pid, ready, finished: receipt !== null, expectedPID, allowEmpty: sealedBootstrap });
      if (value.type === 'ready') { ready = true; expectedPID = value.member.pid; }
      else receipt = value.receipt;
    } catch (error) { rejected = true; onFailure(error); }
  });
  channel.onFailure(error => { rejected = true; onFailure(error); });
  channel.onDisconnect(() => { if (!receipt) onFailure(protocolError('Managed owner channel disconnected before close receipt')); });
  return Object.freeze({
    generation,
    cancel() {
      if (cancellation) return cancellation;
      stopped = true; end = performance.now() + budgetMs;
      cancellation = Promise.resolve().then(async () => {
        stop();
        const reserve = Math.min(250, closeTimeoutMs);
        let exit = await within(handle.close, Math.max(1, budgetMs - reserve));
        let direct = null;
        if (!exit) {
          direct = await cancelOwnedVerificationChild(handle, { graceMs: 1, closeTimeoutMs: reserve,
            cleanupBudgetMs: remaining() });
          exit = direct.exit;
        }
        return { identity: handle.identity, stopRequests: 1, ownerStopNotificationAttempts: stopSent ? 1 : 0,
          directOwnerCancellation: direct, exit, closeObserved: exit !== null, directChildCleanupProven: exit !== null,
          managedDescendantsCleanupProven: !rejected && receipt !== null && exit !== null,
          managedDescendants: receipt, rootCleanupBudgetMs: budgetMs, processTreeCleanupProven: false };
      });
      return cancellation;
    },
    completionError() {
      if (!receipt || rejected || !close) return protocolError('Managed descendant physical-close receipt incomplete');
      if (receipt.members.some(member => member.exit.code !== 0 || member.exit.signal !== null)) {
        return Object.assign(new Error('Managed descendant verification child failed'), { code: 'VERIFICATION_MANAGED_CHILD_FAILED' });
      }
      return null;
    },
    receipt: () => receipt,
    proof: () => !rejected && receipt !== null && close !== null,
  });
}
