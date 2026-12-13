import test from 'node:test';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { PassThrough } from 'node:stream';
import { createVerificationChannel } from '../tools/verification-channel.mjs';
import { gate, monitor } from '../tools/resource-guard.mjs';
import { createVerificationRunner, cancelOwnedVerificationChild } from '../tools/verification-runner.mjs';
import { createVerificationScope, spawnScopedVerificationChild, sealVerificationScope,
  cancelScopedVerificationChild, cancelVerificationScope, verificationScopeReceipt } from '../tools/verification-scope.mjs';
import { managedVerificationCommand, isManagedVerificationCommand } from '../tools/managed-verification.mjs';
import { checkInitialization, checkStop, checkCoordinatorMessage, boundedWire } from '../tools/verification-protocol.mjs';
const project = fileURLToPath(new URL('../', import.meta.url));
const leaf = fileURLToPath(new URL('./support/verification-managed-leaf.mjs', import.meta.url));
const healthy = { freeRAMBytes: 4 * 1024 ** 3, cpuPercent: 0 };
const cpuLimit = { ...healthy, cpuPercent: 75 }, ramLimit = { ...healthy, freeRAMBytes: healthy.freeRAMBytes - 1 };
const options = { cwd: project, env: { TZ: 'UTC' }, timeoutMs: 5000 };
const leafCommand = mode => ({ exe: process.execPath, args: ['--max-old-space-size=32', leaf, mode] });
const notOwned = error => error.code === 'VERIFICATION_SCOPE_NOT_OWNED';
async function rejection(promise) { let result; await assert.rejects(promise, error => { result = error; return true; }); return result; }
function within(promise, ms = 2000) {
  let timer;
  return Promise.race([promise, new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('Owned test cleanup deadline')), ms); })])
    .finally(() => clearTimeout(timer));
}
function local(t, generation, mode = 'cooperative') {
  const scope = createVerificationScope(generation), handle = spawnScopedVerificationChild(scope, leafCommand(mode), options);
  handle.child.stderr.resume();
  t.after(async () => {
    await cancelVerificationScope(scope, { graceMs: 50, remainingMs: 1000 });
    await within(handle.close);
    assert.equal(verificationScopeReceipt(scope).managedDescendantsCleanupProven, true);
  });
  return { scope, handle, ready: () => new Promise(resolve => handle.child.stdout.once('data', resolve)) };
}
function control(t, extra = {}) {
  let guard, handle, starts = 0;
  const messages = [];
  const runner = createVerificationRunner({ admit: () => gate({ read: () => healthy }),
    watch(settings) { guard = monitor({ ...settings, read: () => healthy }); return guard; },
    graceMs: 50, closeTimeoutMs: 1000, ...extra });
  function run(command, onReady = () => {}, custom = {}) {
    const { afterSpawn, ...settings } = custom;
    return runner.run(command, { ...options, onSpawn(value) {
      handle = value; starts++;
      value.channel?.onMessage(message => { messages.push(message); if (message.type === 'ready') onReady(guard, value, message); });
      t.after(async () => {
        if (value.child.exitCode === null && value.child.signalCode === null) guard?.observe(cpuLimit);
        await within(value.close);
        const cleanup = await cancelOwnedVerificationChild(value, { graceMs: 50, closeTimeoutMs: 1000 });
        assert.equal(cleanup.directChildCleanupProven, true);
      });
      afterSpawn?.(guard, value);
    }, ...settings });
  }
  return { runner, run, messages, starts: () => starts, handle: () => handle };
}
function evidence(t, failure, started, extra = {}) {
  const receipt = failure.receipt;
  t.diagnostic('MANAGED_DESCENDANT_RECEIPT ' + JSON.stringify({ failureCode: failure.code,
    elapsedMs: Date.now() - started, environmentKeys: Object.keys(options.env), ...receipt, ...extra }));
  assert.equal(receipt.closeObserved, true); assert.equal(receipt.directChildCleanupProven, true);
  assert.equal(receipt.processTreeCleanupProven, false);
  assert.equal(receipt.cancellation.stopRequests, 1);
}

test('managed channel decodes split and multiple frames without incomplete delivery', () => {
  const socket = new PassThrough(), channel = createVerificationChannel(socket), messages = [];
  assert.equal(channel.onMessage(value => messages.push(value)), undefined);
  socket.write('{"generation":'); assert.equal(messages.length, 0);
  socket.write('1}\n{"generation":2}\n');
  assert.deepEqual(messages, [{ generation: 1 }, { generation: 2 }]); channel.disconnect();
});

test('managed channel rejects malformed and oversized partial frames once', () => {
  for (const bytes of ['invalid JSON\n', 'x'.repeat(8193)]) {
    const socket = new PassThrough(), channel = createVerificationChannel(socket); let failures = 0;
    channel.onFailure(() => failures++); socket.write(bytes);
    assert.equal(failures, 1); assert.equal(channel.connected, false); channel.disconnect();
    assert.equal(failures, 1);
  }
});

test('managed channel rejects partial-frame EOF and oversized or absent serialization', async () => {
  const socket = new PassThrough(), channel = createVerificationChannel(socket); let failures = 0;
  channel.onFailure(() => failures++);
  const disconnected = new Promise(resolve => channel.onDisconnect(resolve));
  socket.end('{"generation":'); await disconnected;
  assert.equal(failures, 1); assert.equal(channel.connected, false);
  for (const value of [undefined, 'x'.repeat(16385)]) {
    const outgoing = new PassThrough(), sender = createVerificationChannel(outgoing);
    let error; sender.send(value, failure => { error = failure; });
    assert(error instanceof Error); sender.disconnect();
  }
});

// Pure capability/closed-schema cases do not spawn any child.
test('scope generation and cloned/PID metadata never authorize a local handle', () => {
  for (const value of [0, -1, NaN, '1', null]) assert.throws(() => createVerificationScope(value), TypeError);
  const scope = createVerificationScope(1); let calls = 0;
  const fake = { identity: { pid: process.pid, generation: 1 }, child: { pid: process.pid, kill() { calls++; } } };
  assert.throws(() => cancelScopedVerificationChild(scope, fake), notOwned);
  assert.throws(() => cancelVerificationScope({ ...scope }), notOwned);
  assert.equal(calls, 0);
});

test('sealed scope refuses admission before OS spawn', () => {
  const scope = createVerificationScope(1); sealVerificationScope(scope);
  assert.throws(() => spawnScopedVerificationChild(scope, leafCommand('natural'), options), error => error.code === 'VERIFICATION_SCOPE_SEALED');
  const receipt = verificationScopeReceipt(scope);
  assert.equal(receipt.members.length, 0); assert.equal(receipt.lateAdmissionDenied, 1);
});

test('closed old generation and simulated reused PID cannot signal another scope sentinel', async t => {
  const old = local(t, 1, 'natural'); await old.handle.close; sealVerificationScope(old.scope);
  const sentinel = local(t, 2); await sentinel.ready();
  const forged = { ...old.handle, identity: { ...old.handle.identity, pid: sentinel.handle.identity.pid, generation: 2 }, child: sentinel.handle.child };
  assert.throws(() => cancelScopedVerificationChild(old.scope, forged), notOwned);
  assert.throws(() => cancelScopedVerificationChild(old.scope, sentinel.handle), notOwned);
  const oldCleanup = await cancelScopedVerificationChild(old.scope, old.handle);
  assert.equal(oldCleanup.softSignalAttempts, 0); assert.equal(oldCleanup.forceSignalAttempts, 0);
  assert.equal(sentinel.handle.child.exitCode, null); assert.equal(sentinel.handle.child.signalCode, null);
  assert.equal(verificationScopeReceipt(sentinel.scope).members[0].stopRequests, 0);
  t.diagnostic('SENTINEL_MEMBERSHIP_RECEIPT ' + JSON.stringify({ oldPID: old.handle.identity.pid,
    sentinelPID: sentinel.handle.identity.pid, oldGeneration: 1, sentinelGeneration: 2,
    numericPIDReuseSimulationOnly: true, actualOSPIDReuseClaimed: false, sentinelUntouched: true, foreignStopRequests: 0 }));
});

test('one occupied scope cannot launch another worker or reuse a closed generation', async t => {
  const owned = local(t, 1, 'natural');
  assert.throws(() => spawnScopedVerificationChild(owned.scope, leafCommand('natural'), options), error => error.code === 'VERIFICATION_SCOPE_SEALED');
  await owned.handle.close;
  assert.throws(() => spawnScopedVerificationChild(owned.scope, leafCommand('natural'), options), error => error.code === 'VERIFICATION_SCOPE_SEALED');
  assert.equal(verificationScopeReceipt(owned.scope).members.length, 1);
});

test('owner-local repeated cancellation shares one promise and one leaf signal lifecycle', async t => {
  const owned = local(t, 1); await owned.ready();
  const first = cancelVerificationScope(owned.scope, { graceMs: 50, remainingMs: 1000 });
  assert.equal(cancelVerificationScope(owned.scope), first);
  const receipt = await first; assert.equal(receipt.stopRequests, 1); assert.equal(receipt.members[0].stopRequests, 1);
  assert.equal(receipt.members[0].softSignalAttempts, 1); assert.equal(receipt.members[0].forceSignalAttempts, 0);
  assert.equal(receipt.managedDescendantsCleanupProven, true); assert.equal(receipt.processTreeCleanupProven, false);
  t.diagnostic('LOCAL_SCOPE_RECEIPT ' + JSON.stringify(receipt));
});

test('initialization and stop schemas reject unknown scope/PID and unbounded data', () => {
  const init = { v: 1, type: 'initialize', generation: 1, mode: 'natural', fault: 'none', graceMs: 50, remainingMs: 1000, sealed: false };
  assert.equal(checkInitialization(init), init);
  for (const value of [{ ...init, pid: process.pid }, { ...init, generation: 0 }, { ...init, mode: 'external' },
    { ...init, remainingMs: Infinity }, { ...init, extra: 'x'.repeat(9000) }, null]) {
    assert.throws(() => checkInitialization(value), error => error.code === 'VERIFICATION_MANAGED_PROTOCOL');
  }
  assert.equal(boundedWire(undefined), false);
  for (const value of [{ v: 1, type: 'stop', generation: 2, remainingMs: 1000 },
    { v: 1, type: 'stop', generation: 1, remainingMs: 1000, pid: process.pid }]) assert.throws(() => checkStop(value, 1));
});

test('stale forged duplicate and extra-field ACKs cannot establish managed cleanup', () => {
  const member = { generation: 1, pid: 10, ownerPID: 9, closed: true,
    exit: { code: 0, signal: null, errorCode: null, closedAt: '2026-10-06T00:00:00Z' },
    stopRequests: 1, softSignalAttempts: 1, forceSignalAttempts: 0 };
  const receipt = { generation: 1, sealed: true, stopRequests: 1, lateAdmissionDenied: 0,
    members: [member], managedDescendantsCleanupProven: true, processTreeCleanupProven: false };
  const message = { v: 1, type: 'closed', generation: 1, receipt };
  const context = { generation: 1, ownerPID: 9, ready: true, finished: false, expectedPID: 10 };
  assert.equal(checkCoordinatorMessage(message, context), message);
  for (const value of [{ ...message, generation: 2 }, { ...message, extra: 'unexpected' },
    { ...message, receipt: { ...receipt, members: [{ ...member, pid: 11 }] } },
    { ...message, receipt: { ...receipt, processTreeCleanupProven: true } }]) assert.throws(() => checkCoordinatorMessage(value, context));
  assert.throws(() => checkCoordinatorMessage(message, { ...context, finished: true }));
  assert.throws(() => checkCoordinatorMessage(message, { ...context, ready: false, expectedPID: null, allowEmpty: true }));
  assert.throws(() => checkCoordinatorMessage({ ...message, receipt: { ...receipt, members: [] } },
    { ...context, ready: false, expectedPID: null, allowEmpty: false }));
});

test('managed command capability fixes coordinator and cannot be activated by copied wire data', () => {
  const command = managedVerificationCommand({ mode: 'natural' });
  assert.equal(isManagedVerificationCommand(command), true);
  assert.equal(isManagedVerificationCommand({ ...command }), false);
  assert.equal(command.exe, process.execPath);
  assert.equal(command.args[1], fileURLToPath(new URL('../tools/verification-supervisor.mjs', import.meta.url)));
  assert.throws(() => managedVerificationCommand({ mode: 'arbitrary-executable' }), TypeError);
});

test('resource-denied start launches neither coordinator nor leaf and blocks later command', async t => {
  const owned = control(t, { admit: () => gate({ read: () => ({ ...healthy, cpuPercent: 50 }) }) });
  const failure = await rejection(owned.run(managedVerificationCommand()));
  assert.equal(failure.code, 'RESOURCE_START_GATE'); assert.equal(owned.starts(), 0); assert.equal(owned.messages.length, 0);
  assert.equal(await rejection(owned.run(managedVerificationCommand({ mode: 'natural' }))), failure);
});

test('natural managed scope closes leaf and coordinator before next command with fresh generation', async t => {
  const owned = control(t);
  const first = await owned.run(managedVerificationCommand({ mode: 'natural' }));
  const second = await owned.run(managedVerificationCommand({ mode: 'natural' }));
  for (const receipt of [first, second]) {
    assert.equal(receipt.exit.code, 0); assert.equal(receipt.managedDescendantsCleanupProven, true);
    assert.equal(receipt.managedDescendants.members[0].closed, true); assert.equal(receipt.processTreeCleanupProven, false);
  }
  assert.equal(first.generation, 1); assert.equal(second.generation, 2);
  t.diagnostic('NATURAL_MANAGED_RECEIPT ' + JSON.stringify({ first, second }));
});

test('nonzero managed leaf cannot become success through coordinator exit zero', async t => {
  const owned = control(t), started = Date.now();
  const failure = await rejection(owned.run(managedVerificationCommand({ mode: 'nonzero' })));
  assert.equal(failure.code, 'VERIFICATION_MANAGED_CHILD_FAILED');
  assert.equal(failure.receipt.exit.code, 0); assert.equal(failure.receipt.managedDescendants.members[0].exit.code, 3);
  assert.equal(failure.receipt.managedDescendantsCleanupProven, true);
  assert.equal(await rejection(owned.run(managedVerificationCommand({ mode: 'natural' }))), failure);
  evidence(t, failure, started);
});

for (const [label, sample] of [['CPU', cpuLimit], ['RAM', ramLimit]]) {
  test('managed ' + label + ' cancellation keeps resource failure after both cooperative exits zero', async t => {
    const owned = control(t), started = Date.now(); let during;
    const failure = await rejection(owned.run(managedVerificationCommand(), guard => {
      guard.observe(sample); guard.observe(cpuLimit); during = rejection(owned.run(managedVerificationCommand({ mode: 'natural' })));
    }));
    assert.equal(failure.code, 'RESOURCE_HARD_LIMIT'); assert.equal(await during, failure);
    assert.equal(failure.receipt.exit.code, 0); assert.equal(failure.receipt.managedDescendantsCleanupProven, true);
    const member = failure.receipt.managedDescendants.members[0];
    if (process.platform !== 'win32') assert.equal(member.exit.code, 0);
    assert.equal(member.ownerPID, failure.receipt.identity.pid); assert.equal(member.stopRequests, 1);
    assert.equal(failure.receipt.managedDescendants.stopRequests, 1);
    assert.equal(failure.receipt.cancellation.ownerStopNotificationAttempts, 1); assert.equal(owned.starts(), 1);
    assert.equal(await rejection(owned.run(managedVerificationCommand({ mode: 'natural' }))), failure);
    evidence(t, failure, started);
  });
}

test('only leaf actual owner escalates uncooperative descendant and preserves root failure', async t => {
  const owned = control(t), started = Date.now();
  const failure = await rejection(owned.run(managedVerificationCommand({ mode: 'ignore' }), guard => guard.observe(cpuLimit)));
  const member = failure.receipt.managedDescendants.members[0];
  assert.equal(failure.code, 'RESOURCE_HARD_LIMIT'); assert.equal(failure.receipt.managedDescendantsCleanupProven, true);
  assert.equal(failure.receipt.cancellation.directOwnerCancellation, null);
  if (process.platform !== 'win32') { assert.equal(member.forceSignalAttempts, 1); assert.equal(member.exit.signal, 'SIGKILL'); }
  assert.equal(member.ownerPID, failure.receipt.identity.pid); assert(Date.now() - started < 2000);
  evidence(t, failure, started);
});

for (const fault of ['stale', 'forged', 'malformed', 'oversized', 'duplicate', 'missing']) {
  test(fault + ' coordinator ACK remains unproven and cannot replace original resource failure', async t => {
    const owned = control(t), started = Date.now();
    const failure = await rejection(owned.run(managedVerificationCommand({ fault }), guard => guard.observe(cpuLimit)));
    assert.equal(failure.code, 'RESOURCE_HARD_LIMIT'); assert.equal(failure.receipt.exit.code, 0);
    assert.equal(failure.receipt.managedDescendantsCleanupProven, false); assert.equal(owned.starts(), 1);
    assert.equal(await rejection(owned.run(managedVerificationCommand({ mode: 'natural' }))), failure);
    evidence(t, failure, started, { diagnosticFault: fault, ownerMessages: owned.messages });
  });
}

test('late ACK cannot extend root deadline or authorize descendant cleanup proof', async t => {
  const owned = control(t), started = Date.now(); let diagnostic = '';
  const failure = await rejection(owned.run(managedVerificationCommand({ fault: 'late' }), guard => guard.observe(cpuLimit),
    { onStdout(bytes) { diagnostic += bytes.toString(); } }));
  assert.equal(failure.code, 'RESOURCE_HARD_LIMIT'); assert.equal(failure.receipt.managedDescendantsCleanupProven, false);
  assert.equal(failure.receipt.cancellation.rootCleanupBudgetMs, 1050);
  assert.equal(failure.receipt.cancellation.directOwnerCancellation.stopRequests, 1);
  assert.equal(failure.receipt.cancellation.directOwnerCancellation.identity.pid, failure.receipt.identity.pid);
  const localClose = JSON.parse(diagnostic.trim().slice('MANAGED_OWNER_BEFORE_DELAY '.length));
  assert.equal(localClose.members[0].closed, true);
  if (process.platform !== 'win32') assert.equal(localClose.members[0].exit.code, 0);
  assert.equal(localClose.members[0].ownerPID, failure.receipt.identity.pid);
  assert(Date.now() - started < 2000);
  assert.equal(await rejection(owned.run(managedVerificationCommand({ mode: 'natural' }))), failure);
  evidence(t, failure, started, { lateACK: true, ownerLocalCloseDiagnostic: localClose });
});

test('sealed owner rejects late admission before spawn and still closes its one known leaf', async t => {
  const owned = control(t), started = Date.now();
  const failure = await rejection(owned.run(managedVerificationCommand({ fault: 'late-admission' }), guard => guard.observe(cpuLimit)));
  assert.equal(failure.receipt.managedDescendantsCleanupProven, true);
  assert.equal(failure.receipt.managedDescendants.lateAdmissionDenied, 1);
  assert.equal(failure.receipt.managedDescendants.members.length, 1);
  evidence(t, failure, started);
});

test('stale stop generation closes only owner-held leaf and produces rejected completion', async t => {
  const owned = control(t), started = Date.now();
  const failure = await rejection(owned.run(managedVerificationCommand(), (guard, handle, ready) => {
    guard.observe(cpuLimit);
    handle.channel.send({ v: 1, type: 'stop', generation: ready.generation + 1, remainingMs: 1000 });
  }));
  assert.equal(failure.code, 'RESOURCE_HARD_LIMIT'); assert.equal(failure.receipt.managedDescendantsCleanupProven, false);
  evidence(t, failure, started);
});

test('failure before initialization seals empty descendant admission and retains original callback error', async t => {
  const owned = control(t), original = new Error('injected before managed initialization'), started = Date.now();
  const failure = await rejection(owned.run(managedVerificationCommand(), undefined, { onSpawn() { throw original; } }));
  assert.equal(failure, original); assert.equal(failure.receipt.managedDescendantsCleanupProven, true);
  assert.equal(failure.receipt.managedDescendants.members.length, 0);
  assert.equal(await rejection(owned.run(managedVerificationCommand({ mode: 'natural' }))), original);
  evidence(t, failure, started);
});

test('stop after initialization before ready keeps nonempty descendant evidence incomplete', async t => {
  const owned = control(t), started = Date.now();
  const failure = await rejection(owned.run(managedVerificationCommand(), undefined, { afterSpawn(guard, handle) {
    // Coordinator bootstrap handler was registered first; this stops after it dispatches open initialization.
    handle.child.once('spawn', () => guard.observe(cpuLimit));
  } }));
  assert.equal(failure.code, 'RESOURCE_HARD_LIMIT'); assert.equal(failure.receipt.managedDescendantsCleanupProven, false);
  assert.equal(await rejection(owned.run(managedVerificationCommand({ mode: 'natural' }))), failure);
  evidence(t, failure, started, { stoppedBeforeReady: true, ownerMessages: owned.messages });
});

test('wall deadline is root-bounded across managed scope and leaves no accepted success', async t => {
  const owned = control(t), started = Date.now();
  const failure = await rejection(owned.run(managedVerificationCommand(), undefined, { timeoutMs: 150 }));
  assert.equal(failure.code, 'VERIFICATION_CHILD_TIMEOUT'); assert(Date.now() - started < 2000);
  assert.equal(await rejection(owned.run(managedVerificationCommand({ mode: 'natural' }))), failure);
  evidence(t, failure, started);
});

for (const [label, bytes] of [['malformed JSON', 'invalid\n'], ['partial EOF', '{"partial":'], ['oversized partial', 'x'.repeat(8193)]]) {
  test('captured pipe ' + label + ' closes owner-held leaf and root without replacing resource failure', async t => {
    const owned = control(t), started = Date.now(); let diagnostic = '';
    const failure = await rejection(owned.run(managedVerificationCommand(), (guard, handle) => {
      guard.observe(cpuLimit);
      handle.child.stdio[3].write(bytes, () => handle.channel.disconnect());
    }, { onStdout(chunk) { diagnostic += chunk.toString(); } }));
    assert.equal(failure.code, 'RESOURCE_HARD_LIMIT'); assert.equal(failure.receipt.managedDescendantsCleanupProven, false);
    const localClose = JSON.parse(diagnostic.trim().slice('MANAGED_OWNER_DISCONNECTED_CLOSE '.length));
    assert.equal(localClose.members[0].closed, true); assert.equal(localClose.members[0].ownerPID, failure.receipt.identity.pid);
    assert.equal(localClose.members[0].stopRequests, 1); assert.equal(localClose.members[0].softSignalAttempts, 1);
    assert.equal(await rejection(owned.run(managedVerificationCommand({ mode: 'natural' }))), failure);
    evidence(t, failure, started, { channelFault: label, ownerLocalCloseDiagnostic: localClose });
  });
}

test('disconnected captured channel preserves resource failure after genuine owner and root close', async t => {
  const owned = control(t), started = Date.now(); let diagnostic = '';
  const failure = await rejection(owned.run(managedVerificationCommand(), (guard, handle) => {
    guard.observe(cpuLimit); handle.channel.disconnect();
  }, { onStdout(bytes) { diagnostic += bytes.toString(); } }));
  assert.equal(failure.code, 'RESOURCE_HARD_LIMIT'); assert.equal(failure.receipt.managedDescendantsCleanupProven, false);
  assert.equal(failure.receipt.exit.code, 0); assert(Date.now() - started < 2000);
  const localClose = JSON.parse(diagnostic.trim().slice('MANAGED_OWNER_DISCONNECTED_CLOSE '.length));
  assert.equal(localClose.members.length, 1); assert.equal(localClose.members[0].closed, true);
  assert.equal(localClose.members[0].ownerPID, failure.receipt.identity.pid);
  assert.equal(localClose.members[0].stopRequests, 1); assert.equal(localClose.members[0].softSignalAttempts, 1);
  if (process.platform !== 'win32') assert.equal(localClose.members[0].exit.code, 0);
  assert.equal(await rejection(owned.run(managedVerificationCommand({ mode: 'natural' }))), failure);
  evidence(t, failure, started, { disconnected: true, ownerLocalCloseDiagnostic: localClose });
});
