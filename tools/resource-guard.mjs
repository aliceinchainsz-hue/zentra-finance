import os from 'node:os';

export const RESOURCE_POLICY = Object.freeze({
  minimumFreeRAMBytes: 4 * 1024 ** 3,
  startCPUStrictBelow: 50,
  hardCPUAtOrAbove: 75,
  pollIntervalMs: 500,
});
function cpuTotals() {
  return os.cpus().reduce((sum, cpu) => ({ idle: sum.idle + cpu.times.idle,
    total: sum.total + Object.values(cpu.times).reduce((a, b) => a + b, 0) }), { idle: 0, total: 0 });
}
function between(before, after) {
  const total = after.total - before.total;
  return { at: new Date().toISOString(), totalRAMBytes: os.totalmem(), freeRAMBytes: os.freemem(),
    cpuPercent: total > 0 ? (1 - (after.idle - before.idle) / total) * 100 : 100,
    logicalProcessors: os.cpus().length };
}
export function resourceStatus(value, phase = 'start') {
  if (!['start', 'running'].includes(phase)) throw new TypeError('Unknown resource policy phase');
  const valid = value !== null && typeof value === 'object' && Number.isFinite(value.freeRAMBytes) &&
    value.freeRAMBytes >= 0 && Number.isFinite(value.cpuPercent) && value.cpuPercent >= 0 && value.cpuPercent <= 100;
  const allowed = valid && value.freeRAMBytes >= RESOURCE_POLICY.minimumFreeRAMBytes &&
    value.cpuPercent < (phase === 'start' ? RESOURCE_POLICY.startCPUStrictBelow : RESOURCE_POLICY.hardCPUAtOrAbove);
  return Object.freeze({ ...value, ...RESOURCE_POLICY, phase, policy: 'single-worker-resource-budget', allowed });
}
function rejected(value, phase) {
  return Object.assign(new Error(phase === 'start' ? 'Resource start gate rejected' : 'Hard resource limit crossed'),
    { code: phase === 'start' ? 'RESOURCE_START_GATE' : 'RESOURCE_HARD_LIMIT', resource: resourceStatus(value, phase) });
}
export async function sampleResources() {
  const before = cpuTotals();
  await new Promise(resolve => setTimeout(resolve, RESOURCE_POLICY.pollIntervalMs));
  return between(before, cpuTotals());
}
export async function gate({ read = sampleResources } = {}) {
  const value = resourceStatus(await read(), 'start');
  if (!value.allowed) throw rejected(value, 'start');
  return value;
}

/** The first failed observation owns the error and one cancellation notification. */
export function monitor({ onFailure = () => {}, read, intervalMs = RESOURCE_POLICY.pollIntervalMs } = {}) {
  if (!Number.isSafeInteger(intervalMs) || intervalMs < 1) throw new TypeError('Invalid polling interval');
  let before = cpuTotals(), latched = null, stopped = false;
  const poll = read ?? (() => { const after = cpuTotals(), value = between(before, after); before = after; return value; });
  function observe(value) {
    if (stopped || latched) return latched;
    if (!resourceStatus(value, 'running').allowed) {
      latched = rejected(value, 'running');
      try { onFailure(latched); } catch (error) { latched.notificationError = error; }
    }
    return latched;
  }
  const timer = setInterval(() => {
    if (latched || stopped) return;
    try { observe(poll()); } catch (error) {
      // Unreadable samples fail closed; they cannot silently disable cancellation.
      observe({ freeRAMBytes: null, cpuPercent: null, observationError: error instanceof Error ? error.message :
        'Non-Error resource observation failure (' + (error === null ? 'null' : typeof error) + ')' });
    }
  }, intervalMs);
  return Object.freeze({ observe, failure: () => latched,
    stop() { stopped = true; clearInterval(timer); return latched; } });
}
