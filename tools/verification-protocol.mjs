/** Small, closed wire schema. Wire identities are diagnostics, never kill capabilities. */
export const MANAGED_PROTOCOL_VERSION = 1;
export const LEAF_MODES = Object.freeze(['natural', 'cooperative', 'ignore', 'nonzero']);
export const ACK_FAULTS = Object.freeze(['none', 'stale', 'forged', 'malformed', 'oversized', 'duplicate', 'missing', 'late', 'late-admission']);
const own = (value, keys) => value && typeof value === 'object' && !Array.isArray(value) &&
  Object.keys(value).length === keys.length && keys.every(key => Object.hasOwn(value, key));
const positive = value => Number.isSafeInteger(value) && value > 0;
export function protocolError(message = 'Managed verification protocol rejected') {
  return Object.assign(new Error(message), { code: 'VERIFICATION_MANAGED_PROTOCOL' });
}
export function boundedWire(value) {
  try { return JSON.stringify(value).length <= 8192; } catch { return false; }
}
export function checkInitialization(value) {
  if (!boundedWire(value) || !own(value, ['v', 'type', 'generation', 'mode', 'fault', 'graceMs', 'remainingMs', 'sealed']) ||
    value.v !== 1 || value.type !== 'initialize' || !positive(value.generation) || !LEAF_MODES.includes(value.mode) ||
    !ACK_FAULTS.includes(value.fault) || !positive(value.graceMs) || value.graceMs > 120_000 ||
    !positive(value.remainingMs) || value.remainingMs > 120_000 || typeof value.sealed !== 'boolean') throw protocolError();
  return value;
}
export function checkStop(value, generation) {
  if (!boundedWire(value) || !own(value, ['v', 'type', 'generation', 'remainingMs']) || value.v !== 1 || value.type !== 'stop' ||
    value.generation !== generation || !positive(value.remainingMs) || value.remainingMs > 120_000) throw protocolError();
  return value;
}
function checkMember(member, generation, ownerPID, closed) {
  if (!own(member, ['generation', 'pid', 'ownerPID', 'closed', 'exit', 'stopRequests', 'softSignalAttempts', 'forceSignalAttempts']) || member.generation !== generation ||
    !positive(member.pid) || member.ownerPID !== ownerPID || member.closed !== closed || ![0, 1].includes(member.stopRequests) ||
    ![0, 1].includes(member.softSignalAttempts) || ![0, 1].includes(member.forceSignalAttempts)) throw protocolError();
  if (!closed) { if (member.exit !== null || member.stopRequests !== 0 || member.softSignalAttempts !== 0 || member.forceSignalAttempts !== 0) throw protocolError(); return; }
  if (!own(member.exit, ['code', 'signal', 'errorCode', 'closedAt']) ||
    !((Number.isInteger(member.exit.code) && member.exit.signal === null) ||
      (member.exit.code === null && ['SIGTERM', 'SIGKILL'].includes(member.exit.signal))) || member.exit.errorCode !== null ||
    typeof member.exit.closedAt !== 'string' || !Number.isFinite(Date.parse(member.exit.closedAt))) throw protocolError();
}
export function checkCoordinatorMessage(value, { generation, ownerPID, ready, finished, expectedPID, allowEmpty = false }) {
  if (!boundedWire(value) || !value || value.v !== 1 || value.generation !== generation || finished) throw protocolError();
  if (value.type === 'ready') {
    if (ready || !own(value, ['v', 'type', 'generation', 'member'])) throw protocolError();
    checkMember(value.member, generation, ownerPID, false);
  } else if (value.type === 'closed') {
    if (!own(value, ['v', 'type', 'generation', 'receipt']) || !own(value.receipt,
      ['generation', 'sealed', 'stopRequests', 'lateAdmissionDenied', 'members', 'managedDescendantsCleanupProven', 'processTreeCleanupProven'])) throw protocolError();
    const receipt = value.receipt;
    if (receipt.generation !== generation || receipt.sealed !== true || ![0, 1].includes(receipt.stopRequests) ||
      !Number.isSafeInteger(receipt.lateAdmissionDenied) || receipt.lateAdmissionDenied < 0 || !Array.isArray(receipt.members) ||
      receipt.members.length > 1 || receipt.managedDescendantsCleanupProven !== true || receipt.processTreeCleanupProven !== false) throw protocolError();
    if (receipt.members.length && (!ready || !positive(expectedPID))) throw protocolError();
    for (const member of receipt.members) {
      checkMember(member, generation, ownerPID, true);
      if (expectedPID !== null && member.pid !== expectedPID) throw protocolError();
    }
    if ((ready || !allowEmpty) && receipt.members.length !== 1) throw protocolError();
  } else throw protocolError();
  return value;
}
