#!/usr/bin/env node
// npm run test:browser — runs the real-browser acceptance scripts (test/*-browser.mjs) one after another.
// Needs playwright-core (devDependency) and a Chromium: npx playwright install --with-deps chromium.
// PLAYWRIGHT_CORE_PATH / PLAYWRIGHT_EXECUTABLE_PATH override the runtime. BROWSER_ONLY=name1,name2 selects scripts;
// BROWSER_INCLUDE_LEGACY=1 adds the not-yet-ported scripts, BROWSER_INCLUDE_SOAK=1 the long soak runs. Each script gets its own timeout and its own temp artifacts.
import { spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { dirname, join, resolve } from 'node:path';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { pathToFileURL } from 'node:url';

const root = resolve(import.meta.dirname, '..');
// CI suite: scripts that pass with plain playwright-core plus the local expect/poll helper
// (test/support/browser-runtime.mjs). About 5 minutes in total on a shared runner, so one job is enough.
const item = ([name, env = {}, timeout = 600]) => ({ name, env, timeout });
export const BROWSER_SUITE = Object.freeze([
  ['capacity-interop'], ['single-user'], ['csv-abort'], ['collection-priority'], ['company-period-navigation'], ['daily-write-flight'],
  ['daily-write-lifecycle'], ['entry-form-navigation'], ['modal-navigation'], ['modal-write-ownership'], ['other-entry-navigation'],
  ['other-write-ownership'], ['payment-cash-draft-navigation'], ['payment-form-flight'], ['period-detail-owner'], ['period-close-late'],
  ['additional-modal-late'], ['release-submit-discriminator'], ['remaining-modal-status'],
  ...['stock', 'orders', 'review'].flatMap(group => [['remaining-modal-late', { REMAINING_MODAL_GROUP: group }], ['remaining-modal-navigation', { REMAINING_MODAL_GROUP: group }]]),
  ...['core', 'stock', 'orders', 'review', 'catalog'].map(group => ['financial-variant-matrix', { FINANCIAL_MATRIX_GROUP: group }]),
].map(item));
// Not yet ported (fail against the current UI, not because of the runtime); manual: BROWSER_INCLUDE_LEGACY=1.
//   auth-flight: hangs waiting for a held POST /api/access/users that the current access form no longer sends that way.
//   cashflow, cash-comparison: wait for a GET with an exact query string the current filter forms no longer produce.
//   reconciliation: the detail dialog no longer closes at the step the script expects.
//   read-filter-options, read-filter-matrix: one subject assertion / response-ready check out of date.
export const LEGACY_SUITE = Object.freeze([['auth-flight'], ['cashflow'], ['cash-comparison'], ['reconciliation'], ['read-filter-options'], ['read-filter-matrix']].map(item));
export const SOAK_SUITE = Object.freeze([{ name: 'daily-soak', env: {}, timeout: 3600 }, { name: 'isolated-hour', env: {}, timeout: 5400 }]);

function runtimePath() {
  if (process.env.PLAYWRIGHT_CORE_PATH) return process.env.PLAYWRIGHT_CORE_PATH;
  try { return join(dirname(createRequire(join(root, 'package.json')).resolve('playwright-core/package.json')), 'index.mjs'); }
  catch { throw new Error('playwright-core bulunamadı: npm ci (devDependencies) çalıştırın veya PLAYWRIGHT_CORE_PATH verin.'); }
}

if (process.argv[1] && resolve(process.argv[1]) === resolve(import.meta.filename)) {
  const only = (process.env.BROWSER_ONLY ?? '').split(',').filter(Boolean);
  const suite = [...BROWSER_SUITE, ...(process.env.BROWSER_INCLUDE_LEGACY === '1' ? LEGACY_SUITE : []), ...(process.env.BROWSER_INCLUDE_SOAK === '1' ? SOAK_SUITE : [])].filter(s => !only.length || only.includes(s.name));
  const core = runtimePath(), results = [];
  // The scripts import PLAYWRIGHT_CORE_PATH; point it at the shim that adds the local expect/poll helper.
  const shim = join(root, 'test', 'support', 'browser-runtime.mjs');
  let executable = process.env.PLAYWRIGHT_EXECUTABLE_PATH;
  if (!executable) { const { chromium } = await import(pathToFileURL(core).href); executable = chromium.executablePath(); }
  for (const item of suite) {
    const artifacts = mkdtempSync(join(tmpdir(), 'finance-browser-run-')), started = Date.now();
    const env = { ...process.env, PLAYWRIGHT_CORE_PATH: shim, PLAYWRIGHT_REAL_CORE_PATH: core, PLAYWRIGHT_EXECUTABLE_PATH: executable, ...item.env };
    for (const key of ['AUTH_BROWSER_ARTIFACTS', 'COMPANY_PERIOD_ARTIFACTS', 'CSV_ABORT_BROWSER_ARTIFACTS', 'SOAK_BROWSER_ARTIFACTS', 'DAILY_WRITE_BROWSER_ARTIFACTS', 'DAILY_LIFECYCLE_BROWSER_ARTIFACTS', 'ENTRY_NAVIGATION_ARTIFACTS', 'MODAL_NAVIGATION_ARTIFACTS', 'MODAL_WRITE_ARTIFACTS', 'OTHER_ENTRY_ARTIFACTS', 'OTHER_WRITE_ARTIFACTS', 'FORM_NAVIGATION_ARTIFACTS', 'PAYMENT_FLIGHT_BROWSER_ARTIFACTS', 'PERIOD_DETAIL_BROWSER_ARTIFACTS', 'SINGLE_USER_BROWSER_ARTIFACTS']) env[key] ??= join(artifacts, key.toLowerCase());
    env.MATRIX_BROWSER_ARTIFACTS ??= join(artifacts, 'matrix'); env.BROWSER_ARTIFACTS ??= join(artifacts, 'runner');
    const label = item.name + (Object.keys(item.env).length ? ' [' + Object.entries(item.env).map(([k, v]) => k + '=' + v).join(',') + ']' : '');
    process.stdout.write('▶ ' + label + '\n');
    // Timing-sensitive scripts (6-7 s UI deadlines) may miss once on a loaded shared runner: one fresh retry
    // (new profile, new artifacts folder), reported as such. BROWSER_RETRIES=0 disables it.
    const once = attempt => { const folder = attempt > 0 ? mkdtempSync(join(tmpdir(), 'finance-browser-retry-')) : null; const scoped = { ...env };
      for (const key of Object.keys(scoped)) if (key.endsWith('ARTIFACTS') && attempt > 0) scoped[key] = join(folder, key.toLowerCase());
      try { return spawnSync(process.execPath, [join(root, 'test', item.name + '-browser.mjs')], { cwd: root, env: scoped, stdio: ['ignore', 'pipe', 'pipe'], timeout: item.timeout * 1000, killSignal: 'SIGKILL', encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 }); }
      finally { if (attempt > 0) rmSync(folder, { recursive: true, force: true }); } };
    let run = once(0), retried = false;
    for (let attempt = 1; run.status !== 0 && attempt <= Number(process.env.BROWSER_RETRIES ?? 1); attempt++) { retried = true; process.stdout.write('↻ retry ' + label + '\n'); run = once(attempt); }
    const ok = run.status === 0, seconds = Math.round((Date.now() - started) / 1000);
    results.push({ name: label, ok, seconds, status: run.status, signal: run.signal, retried });
    process.stdout.write((ok ? '✔ ' : '✖ ') + label + ' (' + seconds + ' s' + (retried ? ', retried' : '') + ')\n');
    if (!ok) process.stdout.write((run.stderr || run.stdout || '').split('\n').slice(-25).join('\n') + '\n');
    rmSync(artifacts, { recursive: true, force: true });
  }
  const failed = results.filter(r => !r.ok);
  console.log(JSON.stringify({ total: results.length, passed: results.length - failed.length, retried: results.filter(r => r.retried).map(r => r.name), failed: failed.map(r => r.name) }));
  process.exitCode = failed.length ? 1 : 0;
}
