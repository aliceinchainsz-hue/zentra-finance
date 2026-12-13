/**
 * Full-verification cost by profile size (round 5 capacity decision).
 * Usage: node scripts/bench-verify.mjs [targetsMiB=16,32,64]
 * Builds synthetic in-memory profiles just below each normalized-envelope target,
 * copies them to a temporary directory, and measures in a fresh child process per
 * profile: open (migrate+checks), verifyAll, createBackup (verify + snapshot) and
 * restoreBackup, plus peak RSS. Synthetic data only; nothing outside os.tmpdir().
 */
import { performance } from 'node:perf_hooks';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const self = fileURLToPath(import.meta.url), MiB = 1024 * 1024;
if (process.argv[2] === '--measure') {
  const { FinanceService } = await import('../src/core/service.mjs');
  const { createBackup, restoreBackup } = await import('./storage.mjs');
  const file = process.argv[3], dir = path.dirname(file), t = {};
  let s0 = performance.now(); const service = new FinanceService(file); t.openMs = performance.now() - s0;
  s0 = performance.now(); const v = service.verifyAll(); t.verifyAllMs = performance.now() - s0; t.verifyOk = v.ok;
  s0 = performance.now(); const b = createBackup(service, { directory: path.join(dir, 'backups-' + path.basename(file)) }); t.backupMs = performance.now() - s0;
  service.close();
  s0 = performance.now(); restoreBackup({ backupPath: b.backupPath ?? b.path ?? b.file, manifestPath: b.manifestPath ?? b.manifest, targetPath: path.join(dir, 'restored-' + path.basename(file)) }); t.restoreMs = performance.now() - s0;
  t.peakRssMiB = process.resourceUsage().maxRSS / 1024;
  for (const k of Object.keys(t)) if (typeof t[k] === 'number') t[k] = Math.round(t[k] * 10) / 10;
  console.log(JSON.stringify(t)); process.exit(0);
}
process.env.ZENTRA_CAPACITY_MIB ??= '128';
const { FinanceService } = await import('../test/support/fixture-service.mjs');
const { CapacityFastPath } = await import('../src/core/capacity-fast-path.mjs');
const targets = (process.argv[2] ?? '16,32,64').split(',').map(Number), work = mkdtempSync(path.join(tmpdir(), 'zentra-bench-verify-'));
const s = new FinanceService(':memory:'); s.seedDemo(); s._capacityFast = new CapacityFastPath(s, { fullScanEvery: 1e9 });
const u = s.getUser('admin-user'), date = '2026-10-03'; let i = 0;
const post = () => { i++; s.command(u, 'demo-company', 'document.post', { kind: 'sale', number: 'VER-' + i, partyId: 'demo-customer', date, dueDate: date, lines: [{ description: 'Synthetic verification line', quantity: '1', unitPrice: '10', taxRate: '20' }] }, 'ver-' + i); };
const rows = [];
try {
  for (const target of targets) {
    const goal = (target - 0.5) * MiB; let budget = s._cashflowVerificationBudget();
    while (budget.normalizedBytes < goal) { const step = Math.max(50, Math.floor((goal - budget.normalizedBytes) / 3800 * 0.9)); for (let k = 0; k < step; k++) post(); budget = s._cashflowVerificationBudget(); }
    const file = path.join(work, 'p' + target + '.sqlite'); s.db.exec("VACUUM INTO '" + file.replaceAll("'", "''") + "'");
    const child = spawnSync(process.execPath, [self, '--measure', file], { env: { ...process.env, ZENTRA_CAPACITY_MIB: '128', ZENTRA_CAPACITY_FAST_PATH: '0' }, encoding: 'utf8', maxBuffer: 16 * MiB });
    const measured = child.status === 0 ? JSON.parse(child.stdout.trim().split('\n').pop()) : { error: (child.stderr || child.stdout).slice(-400) };
    const row = { targetMiB: target, documents: i, registeredRows: budget.registeredRows, normalizedMiB: Math.round(budget.normalizedBytes / MiB * 100) / 100, fileMiB: Math.round(statSync(file).size / MiB * 10) / 10, ...measured };
    rows.push(row); console.log(JSON.stringify(row));
  }
} finally { s.close(); rmSync(work, { recursive: true, force: true }); }
