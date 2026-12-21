import test from 'node:test';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { gate, monitor, resourceStatus, RESOURCE_POLICY } from '../tools/resource-guard.mjs';
import { checkResources } from '../scripts/resources.mjs';
import { createVerificationRunner, spawnOwnedVerificationChild,
  cancelOwnedVerificationChild } from '../tools/verification-runner.mjs';

const healthy = { freeRAMBytes: 4 * 1024 ** 3, cpuPercent: 0 };
const cpuLimit = { ...healthy, cpuPercent: 75 }, ramLimit = { ...healthy, freeRAMBytes: healthy.freeRAMBytes - 1 };
const project = fileURLToPath(new URL('../', import.meta.url));
const fixture = fileURLToPath(new URL('./support/verification-child.mjs', import.meta.url));
const command = mode => ({ name: 'harmless-' + mode, exe: process.execPath,
  args: ['--max-old-space-size=32', fixture, mode] });
const options = { cwd: project, env: { TZ: 'UTC' }, timeoutMs: 5000 };
function controlled(t, extra = {}) {
  let guard, handle, starts = 0;
  const runner = createVerificationRunner({ admit: () => gate({ read: () => healthy }),
    watch(settings) { guard = monitor({ ...settings, read: () => healthy }); return guard; },
    graceMs: 150, closeTimeoutMs: 1500, ...extra });
  function onSpawn(value) {
    handle = value; starts++;
    t.after(async () => {
      const cleanup = await cancelOwnedVerificationChild(value, { graceMs: 150, closeTimeoutMs: 1500 });
      assert.equal(cleanup.directChildCleanupProven, true);
    });
  }
  return { runner, onSpawn, guard: () => guard, handle: () => handle, starts: () => starts };
}
function afterReady(control, observe) {
  let text = '', observed = false;
  return bytes => {
    text += bytes.toString();
    if (!observed && text.includes('OWNED_CHILD_READY')) { observed = true; observe(control.guard()); }
  };
}
async function rejectedRun(promise) {
  let failure;
  await assert.rejects(promise, error => { failure = error; return true; });
  return failure;
}
function proof(t, failure, elapsedMs) {
  const receipt = failure.receipt;
  assert.equal(receipt.directChildCleanupProven, true);
  assert.equal(receipt.closeObserved, true);
  assert.equal(receipt.processTreeCleanupProven, false);
  assert.equal(receipt.cancellation.stopRequests, 1);
  assert.equal(receipt.identity.parentPID, process.pid);
  assert.equal(receipt.identity.executable, process.execPath);
  assert.equal(path.resolve(receipt.identity.cwd), path.resolve(project));
  assert.equal(Number.isInteger(receipt.identity.pid), true);
  t.diagnostic('OWNED_RESOURCE_RECEIPT ' + JSON.stringify({ failureCode: failure.code, resource: failure.resource,
    elapsedMs, environmentKeys: Object.keys(options.env), ...receipt }));
}

test('startup and running resource thresholds preserve exact RAM and CPU boundaries', () => {
  assert.equal(RESOURCE_POLICY.minimumFreeRAMBytes, 4294967296);
  assert.equal(RESOURCE_POLICY.startCPUStrictBelow, 50); assert.equal(RESOURCE_POLICY.hardCPUAtOrAbove, 75);
  for (const [phase, cpu, allowed] of [['start', 49.999, true], ['start', 50, false],
    ['running', 74.999, true], ['running', 75, false]]) {
    assert.equal(resourceStatus({ ...healthy, cpuPercent: cpu }, phase).allowed, allowed);
  }
  assert.equal(resourceStatus(ramLimit, 'start').allowed, false);
  assert.equal(resourceStatus(ramLimit, 'running').allowed, false);
});

test('missing, nonfinite and out-of-range observations fail closed', () => {
  for (const value of [null, {}, { ...healthy, freeRAMBytes: -1 }, { ...healthy, freeRAMBytes: Infinity },
    { ...healthy, cpuPercent: NaN }, { ...healthy, cpuPercent: -1 }, { ...healthy, cpuPercent: 101 }]) {
    assert.equal(resourceStatus(value, 'start').allowed, false);
    assert.equal(resourceStatus(value, 'running').allowed, false);
  }
  assert.throws(() => resourceStatus(healthy, 'unknown'), TypeError);
});

test('legacy resource helper reports admission policy instead of observational allowed true', async () => {
  const denied = await checkResources({ read: () => cpuLimit });
  assert.equal(denied.allowed, false); assert.equal(denied.policy, 'single-worker-resource-budget');
  assert.equal((await checkResources({ read: () => healthy })).allowed, true);
});

test('startup RAM and CPU gates reject before any child can start', async () => {
  for (const value of [ramLimit, { ...healthy, cpuPercent: 50 }]) {
    await assert.rejects(gate({ read: () => value }), error => error.code === 'RESOURCE_START_GATE' && !error.resource.allowed);
  }
  assert.equal((await gate({ read: () => healthy })).allowed, true);
});

test('monitor latches first failure and notifies active stop once despite later samples', () => {
  const errors = [], guard = monitor({ read: () => healthy, onFailure: error => errors.push(error) });
  try {
    assert.equal(guard.observe(healthy), null);
    const first = guard.observe(cpuLimit);
    assert.equal(guard.observe(ramLimit), first); assert.equal(guard.observe(healthy), first);
    assert.equal(errors.length, 1); assert.equal(guard.failure(), first);
    assert.equal(first.code, 'RESOURCE_HARD_LIMIT'); assert.equal(first.resource.cpuPercent, 75);
    assert.equal(guard.stop(), first); assert.equal(guard.observe(cpuLimit), first);
  } finally { guard.stop(); }
});

test('polling Error, null and undefined observations fail closed and stopped monitor cannot notify', async () => {
  for (const thrown of [new Error('injected sample unavailable'), null, undefined]) {
    let resolve;
    const failure = new Promise(done => { resolve = done; });
    const guard = monitor({ intervalMs: 5, read() { throw thrown; }, onFailure: resolve });
    try {
      const error = await failure; assert.equal(error.code, 'RESOURCE_HARD_LIMIT');
      assert.equal(error.resource.allowed, false); assert.equal(typeof error.resource.observationError, 'string');
    } finally { guard.stop(); }
  }
  let calls = 0;
  const stopped = monitor({ read: () => healthy, onFailure() { calls++; } });
  stopped.stop(); stopped.observe(cpuLimit); assert.equal(calls, 0);
});

test('denied startup latches original failure and prohibits all later commands', async t => {
  let admissions = 0, starts = 0;
  const runner = createVerificationRunner({ admit() { admissions++; return gate({ read: () => ramLimit }); } });
  const first = await rejectedRun(runner.run(command('natural'), { ...options, onSpawn() { starts++; } }));
  assert.equal(first.code, 'RESOURCE_START_GATE');
  const second = await rejectedRun(runner.run(command('natural'), options));
  assert.equal(second, first); assert.equal(admissions, 1); assert.equal(starts, 0);
  t.diagnostic('DENIED_START_RECEIPT ' + JSON.stringify({ failureCode: first.code, admissions, childStarts: starts, nextCommandStarted: false }));
});

test('a false injected admission cannot bypass the startup resource thresholds', async () => {
  let starts = 0;
  const runner = createVerificationRunner({ admit: () => ({ ...ramLimit, allowed: true }) });
  const error = await rejectedRun(runner.run(command('natural'), { ...options, onSpawn() { starts++; } }));
  assert.equal(error.code, 'RESOURCE_START_GATE'); assert.equal(starts, 0);
});

test('unknown PID or forged child handle is rejected without any kill call', () => {
  let calls = 0;
  const fake = { pid: process.pid, kill() { calls++; }, identity: { pid: process.pid } };
  for (const value of [process.pid, null, fake, { child: fake, identity: fake.identity }]) {
    assert.throws(() => cancelOwnedVerificationChild(value), error => error.code === 'VERIFICATION_CHILD_NOT_OWNED');
  }
  assert.equal(calls, 0);
});

test('healthy sequential owned children require physical close before next spawn', async t => {
  const control = controlled(t); let priorClose;
  const first = await control.runner.run(command('natural'), { ...options, onSpawn: control.onSpawn });
  priorClose = first.exit.closedAt;
  const second = await control.runner.run(command('natural'), { ...options, onSpawn: value => {
    assert.equal(control.handle().child.exitCode, 0); assert.equal(first.closeObserved, true); control.onSpawn(value);
  } });
  assert.equal(first.cancellation, null); assert.equal(second.cancellation, null);
  assert.equal(first.directChildCleanupProven, true); assert.equal(second.directChildCleanupProven, true);
  assert.equal(control.starts(), 2); assert.equal(control.runner.failure(), null);
  t.diagnostic('NATURAL_CLOSE_RECEIPT ' + JSON.stringify({ priorClose, first, second, environmentKeys: Object.keys(options.env) }));
});

test('hard CPU actively stops ready owned child and cooperative exit zero still fails', async t => {
  const control = controlled(t), started = Date.now(); let duringCleanup;
  const failure = await rejectedRun(control.runner.run(command('cooperative'), { ...options, onSpawn: control.onSpawn,
    onStdout: afterReady(control, guard => {
      guard.observe(cpuLimit); duringCleanup = rejectedRun(control.runner.run(command('natural'), options));
    }) }));
  assert.equal(failure.code, 'RESOURCE_HARD_LIMIT');
  assert.equal(await duringCleanup, failure);
  if (process.platform !== 'win32') { assert.equal(failure.receipt.exit.code, 0); assert.equal(failure.receipt.exit.signal, null); }
  assert.equal(failure.receipt.cancellation.softSignalAttempts, 1);
  assert.equal(failure.receipt.cancellation.forceSignalAttempts, 0);
  const again = await rejectedRun(control.runner.run(command('natural'), options));
  assert.equal(again, failure); assert.equal(control.starts(), 1);
  proof(t, failure, Date.now() - started);
});

test('hard RAM and repeat limit samples make one active owned stop and preserve first sample', async t => {
  const control = controlled(t), started = Date.now(); let first;
  const failure = await rejectedRun(control.runner.run(command('cooperative'), { ...options, onSpawn: control.onSpawn,
    onStdout: afterReady(control, guard => { first = guard.observe(ramLimit); guard.observe(cpuLimit); guard.observe(ramLimit); }) }));
  assert.equal(failure, first); assert.equal(failure.resource.freeRAMBytes, healthy.freeRAMBytes - 1);
  assert.equal(failure.receipt.cancellation.softSignalAttempts, 1); assert.equal(failure.receipt.cancellation.forceSignalAttempts, 0);
  proof(t, failure, Date.now() - started);
});

test('noncooperative owned child has bounded force escalation and close proof', async t => {
  const control = controlled(t), started = Date.now();
  const failure = await rejectedRun(control.runner.run(command('ignore'), { ...options, onSpawn: control.onSpawn,
    onStdout: afterReady(control, guard => { guard.observe(cpuLimit); }) }));
  assert.equal(failure.code, 'RESOURCE_HARD_LIMIT');
  if (process.platform !== 'win32') {
    assert.equal(failure.receipt.cancellation.forceSignalAttempts, 1); assert.equal(failure.receipt.exit.signal, 'SIGKILL');
  }
  assert(Date.now() - started < 4000); proof(t, failure, Date.now() - started);
});

test('repeated cancellation shares one owned stop lifecycle and rejects cloned authority', async t => {
  const handle = spawnOwnedVerificationChild(command('cooperative'), options);
  t.after(async () => { assert.equal((await cancelOwnedVerificationChild(handle)).directChildCleanupProven, true); });
  await new Promise(resolve => handle.child.stdout.once('data', resolve));
  assert.throws(() => cancelOwnedVerificationChild({ ...handle }), error => error.code === 'VERIFICATION_CHILD_NOT_OWNED');
  const first = cancelOwnedVerificationChild(handle), second = cancelOwnedVerificationChild(handle);
  assert.equal(second, first);
  const receipt = await first; assert.equal(receipt.stopRequests, 1); assert.equal(receipt.softSignalAttempts, 1);
  assert.equal(receipt.forceSignalAttempts, 0); assert.equal(receipt.directChildCleanupProven, true);
  t.diagnostic('IDEMPOTENT_STOP_RECEIPT ' + JSON.stringify(receipt));
});

test('already closed owned child is never signalled by later cleanup', async t => {
  const handle = spawnOwnedVerificationChild(command('natural'), options);
  await handle.close;
  const cleanup = await cancelOwnedVerificationChild(handle);
  assert.equal(cleanup.softSignalAttempts, 0); assert.equal(cleanup.forceSignalAttempts, 0);
  assert.equal(cleanup.directChildCleanupProven, true);
  t.diagnostic('CLOSED_NO_SIGNAL_RECEIPT ' + JSON.stringify(cleanup));
});

test('long command deadlines require explicit bounded opt-in without widening cleanup limits', async t => {
  const normal = controlled(t), extended = controlled(t, { maxCommandTimeoutMs: 900_000 });
  for (const [context, timeoutMs] of [[normal, 120_001], [extended, 900_001]]) {
    await assert.rejects(context.runner.run(command('natural'), {
      ...options, timeoutMs, onSpawn: context.onSpawn,
    }), TypeError);
    assert.equal(context.starts(), 0);
  }
  assert.throws(() => createVerificationRunner({ maxCommandTimeoutMs: 900_001 }), TypeError);
  assert.throws(() => createVerificationRunner({
    maxCommandTimeoutMs: 900_000, closeTimeoutMs: 120_001,
  }), TypeError);
  const receipt = await extended.runner.run(command('natural'), {
    ...options, timeoutMs: 900_000, onSpawn: extended.onSpawn,
  });
  assert.equal(receipt.directChildCleanupProven, true);
  assert.equal(receipt.cancellation, null);
});
test('wall deadline cancels only the owned child and blocks next command', async t => {
  const control = controlled(t), started = Date.now();
  const failure = await rejectedRun(control.runner.run(command('cooperative'), { ...options, timeoutMs: 100,
    onSpawn: control.onSpawn }));
  assert.equal(failure.code, 'VERIFICATION_CHILD_TIMEOUT');
  assert.equal(await rejectedRun(control.runner.run(command('natural'), options)), failure);
  proof(t, failure, Date.now() - started);
});

test('monitor setup failure preserves original error and closes the already owned child', async t => {
  const original = new Error('injected monitor setup error');
  const control = controlled(t, { watch() { throw original; } });
  // A setup throw occurs before onSpawn, so no external hook can own its cleanup.
  const failure = await rejectedRun(control.runner.run(command('cooperative'), options));
  assert.equal(failure, original); assert.equal(failure.receipt.directChildCleanupProven, true);
  assert.equal(await rejectedRun(control.runner.run(command('natural'), options)), original);
  proof(t, failure, null);
});

test('spawn callback failure keeps its original error and uses bounded owned cleanup', async t => {
  const original = new Error('injected spawn callback error'), control = controlled(t);
  const failure = await rejectedRun(control.runner.run(command('cooperative'), { ...options, onSpawn: handle => {
    control.onSpawn(handle); throw original;
  } }));
  assert.equal(failure, original); proof(t, failure, null);
  const nonError = controlled(t);
  const invalid = await rejectedRun(nonError.runner.run(command('cooperative'), { ...options, onSpawn: handle => {
    nonError.onSpawn(handle); throw null;
  } }));
  assert.equal(invalid.code, 'VERIFICATION_OPERATION_FAILED'); assert.equal(invalid.cause, null);
  assert.equal(await rejectedRun(nonError.runner.run(command('natural'), options)), invalid);
  proof(t, invalid, null);
});

test('output callback failure actively closes owned child and keeps original failure', async t => {
  const original = new Error('injected output callback error'), control = controlled(t);
  const failure = await rejectedRun(control.runner.run(command('cooperative'), { ...options, onSpawn: control.onSpawn,
    onStdout() { throw original; } }));
  assert.equal(failure, original); proof(t, failure, null);
});

test('spawn error and nonzero exit both latch failure and prohibit a later start', async t => {
  for (const childCommand of [{ name: 'missing-owned-executable', exe: path.join(project, 'absent-synthetic-executable'), args: [] }, command('nonzero')]) {
    const control = controlled(t);
    const failure = await rejectedRun(control.runner.run(childCommand, { ...options, onSpawn: control.onSpawn }));
    assert.equal(failure.receipt.closeObserved, true);
    if (childCommand.name === 'missing-owned-executable') {
      assert.equal(failure.code, 'ENOENT'); assert.equal(failure.receipt.exit.errorCode, 'ENOENT');
    } else { assert.equal(failure.code, 'VERIFICATION_CHILD_FAILED'); assert.equal(failure.receipt.exit.code, 3); }
    assert.equal(await rejectedRun(control.runner.run(command('natural'), options)), failure);
    assert.equal(control.starts(), 1);
  }
});

test('concurrent command is denied while the prior startup admission is pending', async t => {
  let authorize, admissions = 0;
  const pending = new Promise(resolve => { authorize = resolve; });
  const control = controlled(t, { admit() { admissions++; return pending; } });
  const first = control.runner.run(command('natural'), { ...options, onSpawn: control.onSpawn });
  const overlap = await rejectedRun(control.runner.run(command('natural'), options));
  assert.equal(overlap.code, 'VERIFICATION_COMMAND_ALREADY_RUNNING'); assert.equal(control.starts(), 0);
  authorize(resourceStatus(healthy));
  assert.equal((await first).exit.code, 0); assert.equal(admissions, 1); assert.equal(control.starts(), 1);
});
