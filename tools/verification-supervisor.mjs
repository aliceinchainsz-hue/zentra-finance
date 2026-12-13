/** Fixed trusted fixture coordinator. Only its locally registered leaf handle is signalled. */
import { fileURLToPath } from 'node:url';
import { createVerificationScope, spawnScopedVerificationChild, cancelVerificationScope,
  sealVerificationScope, verificationScopeReceipt } from './verification-scope.mjs';
import { checkInitialization, checkStop } from './verification-protocol.mjs';
import { openVerificationOwnerChannel } from './verification-channel.mjs';
const channel = openVerificationOwnerChannel();
const leaf = fileURLToPath(new URL('../test/support/verification-managed-leaf.mjs', import.meta.url));
let scope = null, config = null, finishing = null, readySent = false, protocolRejected = false;
const lifetime = setTimeout(() => finish(true), 4000);
function send(message) {
  return new Promise(resolve => {
    if (!channel.connected) { resolve(); return; }
    channel.send(message, () => resolve());
  });
}
async function finish(cancel) {
  if (finishing) return finishing;
  finishing = Promise.resolve().then(async () => {
    clearTimeout(lifetime);
    if (!scope) { process.exitCode = 1; if (channel.connected) channel.disconnect(); return; }
    if (cancel) await cancelVerificationScope(scope, { graceMs: config.graceMs, remainingMs: config.remainingMs });
    else sealVerificationScope(scope);
    if (config.fault === 'late-admission') {
      try { spawnScopedVerificationChild(scope, { exe: process.execPath, args: [] }); } catch (error) {
        if (error.code !== 'VERIFICATION_SCOPE_SEALED') process.exitCode = 1;
      }
    }
    const receipt = verificationScopeReceipt(scope);
    if (!channel.connected) process.stdout.write('MANAGED_OWNER_DISCONNECTED_CLOSE ' + JSON.stringify(receipt) + '\n');
    let message = { v: 1, type: 'closed', generation: config.generation, receipt };
    // Fault diagnostics happen only after owner-local cleanup; no orphan-PID recovery is needed.
    if (config.fault === 'stale') message = { ...message, generation: config.generation + 1 };
    if (config.fault === 'forged' && receipt.members.length) message = { ...message,
      receipt: { ...receipt, members: receipt.members.map(member => ({ ...member, pid: member.pid + 1 })) } };
    if (config.fault === 'malformed' || protocolRejected) message = { ...message, receipt: { claimedClosed: true } };
    if (config.fault === 'oversized') message = { ...message, extra: 'x'.repeat(9000) };
    if (config.fault === 'late') {
      // Diagnostic only: never an accepted root cleanup ACK. Leaf is already physically closed.
      process.stdout.write('MANAGED_OWNER_BEFORE_DELAY ' + JSON.stringify(receipt) + '\n');
      await new Promise(resolve => setTimeout(resolve, 1500));
    }
    if (config.fault !== 'missing') await send(message);
    if (config.fault === 'duplicate') await send(message);
    process.exitCode ??= 0;
    if (channel.connected) channel.disconnect();
  });
  return finishing;
}
channel.onMessage(value => {
  try {
    if (!config) {
      config = checkInitialization(value);
      scope = createVerificationScope(config.generation);
      if (config.sealed) { finish(true); return; }
      const handle = spawnScopedVerificationChild(scope, { exe: process.execPath,
        args: ['--max-old-space-size=32', leaf, config.mode] }, { env: { TZ: 'UTC' } });
      handle.child.stdout.on('data', bytes => {
        if (!readySent && !finishing && bytes.toString().includes('MANAGED_LEAF_READY')) {
          readySent = true;
          send({ v: 1, type: 'ready', generation: config.generation, member: {
            generation: config.generation, pid: handle.identity.pid, ownerPID: process.pid,
            closed: false, exit: null, stopRequests: 0, softSignalAttempts: 0, forceSignalAttempts: 0 } });
        }
      });
      handle.child.stderr.resume();
      handle.child.on('error', () => finish(true));
      handle.close.then(() => finish(false));
    } else {
      const stop = checkStop(value, config.generation);
      config.remainingMs = Math.min(config.remainingMs, stop.remainingMs);
      finish(true);
    }
  } catch {
    // A malformed stop never gives a PID authority; it seals and closes only local members.
    protocolRejected = true; finish(true);
  }
});
channel.onDisconnect(() => finish(true));
channel.onFailure(() => { protocolRejected = true; finish(true); });
process.on('SIGTERM', () => finish(true));

