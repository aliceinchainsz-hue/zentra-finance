/** Explicit non-account regression selection; never start a service or seed. */
import { spawnSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, lstatSync, rmSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const project = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const files = [
  'test/api-client.test.mjs',
  'test/cashflow-request-order.test.mjs',
  'test/csv-client.test.mjs',
  'test/returns-csv.test.mjs',
  'test/verification-envelope-v2.test.mjs',
  'test/verification-budget-vectors.test.mjs',
  'test/fixture-confinement.test.mjs',
  'test/verification-resources.test.mjs',
  'test/verification-descendants.test.mjs',
  'test/local-calendar-date.test.mjs',
];
const parent = tmpdir(), root = mkdtempSync(path.join(parent, 'finance-account-free-'));
const identity = lstatSync(root, { bigint: true });
const temp = path.join(root, 'tmp');
const env = { TMPDIR: temp, TEMP: temp, TMP: temp, XDG_CONFIG_HOME: path.join(root, 'config'),
  XDG_CACHE_HOME: path.join(root, 'cache'), TZ: 'UTC' };
const argv = ['--max-old-space-size=512', '--test', '--test-concurrency=1', '--test-reporter=tap', ...files];
let result, cleaned = false;
try {
  for (const name of ['tmp', 'config', 'cache']) mkdirSync(path.join(root, name));
  result = spawnSync(process.execPath, argv, { cwd: project, env, encoding: 'utf8',
    timeout: 120_000, maxBuffer: 8 * 1024 * 1024, windowsHide: true });
  process.stdout.write(result.stdout || ''); process.stderr.write(result.stderr || '');
  process.exitCode = result.status === 0 ? 0 : 1;
  if (result.error) process.stderr.write('Account-free test child failed: ' + result.error.code + '\n');
} finally {
  const current = lstatSync(root, { bigint: true });
  if (current.isSymbolicLink() || !current.isDirectory() || current.dev !== identity.dev || current.ino !== identity.ino ||
      path.dirname(root) !== parent || !path.basename(root).startsWith('finance-account-free-')) {
    throw new Error('Owned account-free test root changed; cleanup refused.');
  }
  rmSync(root, { recursive: true, force: false }); cleaned = !existsSync(root);
  if (!cleaned) process.exitCode = 1;
  console.log('# ACCOUNT_FREE_RECEIPT ' + JSON.stringify({ files, argv, environmentKeys: Object.keys(env),
    ownedRoot: root, cleanup: cleaned, childExit: result?.status ?? null, childSignal: result?.signal ?? null }));
}
