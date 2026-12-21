/** A serial verification runner; managed descendants retain their actual owners. */
import { gate, monitor, resourceStatus } from './resource-guard.mjs';
import { spawnOwnedVerificationChild, cancelOwnedVerificationChild } from './owned-verification-child.mjs';
import { isManagedVerificationCommand, attachManagedCoordinator } from './managed-verification.mjs';
export { spawnOwnedVerificationChild, cancelOwnedVerificationChild } from './owned-verification-child.mjs';
const coded = (message, code) => Object.assign(new Error(message), { code });
const STANDARD_TIMEOUT_MS = 120_000;
const MAX_COMMAND_TIMEOUT_MS = 900_000;
function duration(value, maximum = STANDARD_TIMEOUT_MS) {
  if (!Number.isSafeInteger(value) || value < 1 || value > maximum) throw new TypeError('Invalid lifecycle timeout');
  return value;
}

export function createVerificationRunner({ admit = gate, watch = monitor, graceMs = 1000,
  closeTimeoutMs = 5000, maxCommandTimeoutMs = STANDARD_TIMEOUT_MS } = {}) {
  duration(graceMs); duration(closeTimeoutMs);
  duration(maxCommandTimeoutMs, MAX_COMMAND_TIMEOUT_MS);
  let failure = null, running = false, generation = 0;
  const latch = error => {
    failure ??= error instanceof Error ? error : Object.assign(coded('Verification operation threw a non-Error value',
      'VERIFICATION_OPERATION_FAILED'), { cause: error });
    return failure;
  };
  async function run(command, { cwd, env, onStdout = () => {}, onStderr = () => {}, onSpawn = () => {},
    timeoutMs = STANDARD_TIMEOUT_MS } = {}) {
    if (failure) throw failure;
    if (running) throw coded('Verification commands must run serially', 'VERIFICATION_COMMAND_ALREADY_RUNNING');
    duration(timeoutMs, maxCommandTimeoutMs); running = true;
    let resources, handle, guard, cancellation, deadline, managed;
    let releaseFailure;
    const stopped = new Promise(resolve => { releaseFailure = resolve; });
    function fail(error) {
      latch(error);
      if (handle && !cancellation) {
        cancellation = managed ? managed.cancel() : cancelOwnedVerificationChild(handle, { graceMs, closeTimeoutMs });
        cancellation.then(releaseFailure);
      }
    }
    try {
      resources = resourceStatus(await admit(), 'start');
      if (!resources.allowed) throw Object.assign(coded('Resource admission did not authorize start', 'RESOURCE_START_GATE'), { resource: resources });
      handle = spawnOwnedVerificationChild(command, { cwd, env, ipc: isManagedVerificationCommand(command) });
      if (isManagedVerificationCommand(command)) managed = attachManagedCoordinator(handle, command,
        { generation: ++generation, graceMs, closeTimeoutMs, onFailure: fail });
      handle.child.on('error', fail);
      handle.child.stdout.on('data', bytes => { try { onStdout(bytes); } catch (error) { fail(error); } });
      handle.child.stderr.on('data', bytes => { try { onStderr(bytes); } catch (error) { fail(error); } });
      deadline = setTimeout(() => fail(coded('Verification child deadline exceeded', 'VERIFICATION_CHILD_TIMEOUT')), timeoutMs);
      guard = watch({ onFailure: fail });
      onSpawn(handle);
      const outcome = await Promise.race([handle.close.then(exit => ({ exit })), stopped.then(cleanup => ({ exit: cleanup.exit }))]);
      guard.stop();
      if (guard.failure()) fail(guard.failure());
      const managedError = managed?.completionError();
      if (managedError) fail(managedError);
      if (cancellation) await cancellation;
      const receipt = { name: command.name, resources, identity: handle.identity, exit: outcome.exit,
        cancellation: cancellation ? await cancellation : null, closeObserved: outcome.exit !== null,
        directChildCleanupProven: outcome.exit !== null, processTreeCleanupProven: false,
        managedDescendantsCleanupProven: managed?.proof() ?? false,
        managedDescendants: managed?.receipt() ?? null, generation: managed?.generation ?? null };
      if (!failure && (outcome.exit?.code !== 0 || outcome.exit?.signal !== null || outcome.exit?.errorCode)) {
        latch(coded('Verification child failed', 'VERIFICATION_CHILD_FAILED'));
      }
      if (failure) { failure.receipt = receipt; throw failure; }
      return receipt;
    } catch (error) {
      fail(error);
      if (cancellation) {
        const cleanup = await cancellation;
        failure.receipt ??= { name: command.name, resources, identity: handle.identity,
          exit: cleanup.exit, cancellation: cleanup, closeObserved: cleanup.closeObserved,
          directChildCleanupProven: cleanup.directChildCleanupProven, processTreeCleanupProven: false,
          managedDescendantsCleanupProven: managed?.proof() ?? false,
          managedDescendants: managed?.receipt() ?? null, generation: managed?.generation ?? null };
      }
      throw failure;
    } finally {
      clearTimeout(deadline); guard?.stop(); running = false;
    }
  }
  return Object.freeze({ run, failure: () => failure });
}
