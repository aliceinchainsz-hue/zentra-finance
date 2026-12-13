/** Local ownership registry. Serialized identity/generation data never registers a handle. */
import { performance } from 'node:perf_hooks';
import { spawnOwnedVerificationChild, cancelOwnedVerificationChild } from './owned-verification-child.mjs';
const scopes = new WeakMap();
const rejected = () => Object.assign(new Error('Child handle does not belong to this command scope'), { code: 'VERIFICATION_SCOPE_NOT_OWNED' });
const integer = value => Number.isSafeInteger(value) && value > 0 && value <= 120_000;

export function createVerificationScope(generation) {
  if (!Number.isSafeInteger(generation) || generation < 1) throw new TypeError('Invalid command generation');
  const state = { generation, members: new Map(), sealed: false, cancellation: null, lateAdmissionDenied: 0 };
  const scope = Object.freeze({ generation });
  scopes.set(scope, state);
  return scope;
}
export function spawnScopedVerificationChild(scope, command, options) {
  const state = scopes.get(scope);
  if (!state) throw rejected();
  if (state.sealed || state.members.size >= 1) {
    state.lateAdmissionDenied++;
    throw Object.assign(new Error('Verification scope admission is sealed or occupied'), { code: 'VERIFICATION_SCOPE_SEALED' });
  }
  const handle = spawnOwnedVerificationChild(command, options);
  const member = { handle, exit: null, cancellation: null, cleanup: null };
  state.members.set(handle, member);
  handle.close.then(exit => { member.exit = exit; });
  return handle;
}
export function sealVerificationScope(scope) {
  const state = scopes.get(scope);
  if (!state) throw rejected();
  state.sealed = true;
}
export function cancelScopedVerificationChild(scope, handle, options) {
  const member = scopes.get(scope)?.members.get(handle);
  if (!member) throw rejected();
  member.cancellation ??= cancelOwnedVerificationChild(handle, options).then(cleanup => { member.cleanup = cleanup; return cleanup; });
  return member.cancellation;
}
export function cancelVerificationScope(scope, { graceMs = 1000, remainingMs = 6000 } = {}) {
  const state = scopes.get(scope);
  if (!state) throw rejected();
  if (state.cancellation) return state.cancellation;
  if (!integer(graceMs) || !integer(remainingMs)) throw new TypeError('Invalid scope cleanup budget');
  state.sealed = true;
  const end = performance.now() + remainingMs;
  state.cancellation = Promise.resolve().then(async () => {
    await Promise.all([...state.members.keys()].map(handle => cancelScopedVerificationChild(scope, handle,
      { graceMs: Math.min(graceMs, remainingMs), closeTimeoutMs: remainingMs,
        cleanupBudgetMs: Math.max(1, Math.ceil(end - performance.now())) })));
    return verificationScopeReceipt(scope);
  });
  return state.cancellation;
}
export function verificationScopeReceipt(scope) {
  const state = scopes.get(scope);
  if (!state) throw rejected();
  const members = [...state.members.values()].map(member => ({ generation: state.generation,
    pid: member.handle.identity.pid, ownerPID: member.handle.identity.parentPID,
    closed: member.exit !== null, exit: member.exit, stopRequests: member.cancellation ? 1 : 0,
    softSignalAttempts: member.cleanup?.softSignalAttempts ?? 0, forceSignalAttempts: member.cleanup?.forceSignalAttempts ?? 0 }));
  return Object.freeze({ generation: state.generation, sealed: state.sealed,
    stopRequests: state.cancellation ? 1 : 0, lateAdmissionDenied: state.lateAdmissionDenied,
    members, managedDescendantsCleanupProven: state.sealed && members.every(member => member.closed),
    processTreeCleanupProven: false });
}
