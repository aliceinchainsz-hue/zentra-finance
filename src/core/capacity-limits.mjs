/**
 * Profile capacity: the memory/time budget of the complete integrity verification
 * (verifyAll, backup verification, backup creation, source-backed reports).
 * One value scales the normalized envelope / raw / proof-work byte limits and the
 * row limit proportionally (100 000 rows per 16 MiB). Error codes and accept/reject
 * logic never change; only the thresholds do. See docs/PERFORMANCE.md (round 5).
 */
export const CAPACITY_ENV = 'ZENTRA_CAPACITY_MIB';
export const CAPACITY_DEFAULT_MIB = 16;
export const CAPACITY_MIN_MIB = 16;
export const CAPACITY_MAX_MIB = 128;
const ROWS_PER_MIB = 6250; // 100 000 rows per 16 MiB
export function resolveCapacityMiB(value = globalThis.process?.env?.[CAPACITY_ENV]) {
  if (value === undefined || value === '') return CAPACITY_DEFAULT_MIB;
  if (!/^[1-9][0-9]{0,3}$/.test(String(value)) || Number(value) < CAPACITY_MIN_MIB || Number(value) > CAPACITY_MAX_MIB) // money-lint-allow: MiB setting, not money
    throw new RangeError(CAPACITY_ENV + ' must be an integer number of MiB between ' + CAPACITY_MIN_MIB + ' and ' + CAPACITY_MAX_MIB + '.');
  return Number(value); // money-lint-allow: MiB setting, not money
}
export const PROFILE_CAPACITY_MIB = resolveCapacityMiB();
export const PROFILE_CAPACITY_BYTES = PROFILE_CAPACITY_MIB * 1024 * 1024;
export const PROFILE_CAPACITY_ROWS = PROFILE_CAPACITY_MIB * ROWS_PER_MIB;
