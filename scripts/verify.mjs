import { mkdirSync, writeFileSync, readdirSync } from 'node:fs';
import { resolve } from 'node:path';
import { checkResources } from './resources.mjs';
import { createVerificationRunner } from '../tools/verification-runner.mjs';

const resources = await checkResources();
const directory = resolve('test', 'artifacts', 'verification');
mkdirSync(directory, { recursive: true });
const result = { at: new Date().toISOString(), resources, syntax: null, tests: null, ok: false };
// Full serial coverage can take 10+ minutes on Windows; other runner callers keep the 120 s bound.
const FULL_SUITE_TIMEOUT_MS = 900_000;
const runner = createVerificationRunner({ maxCommandTimeoutMs: FULL_SUITE_TIMEOUT_MS });
async function execute(name, args, logName, timeoutMs) {
  const chunks = []; let bytes = 0, receipt, error;
  const capture = chunk => {
    bytes += chunk.length;
    if (bytes > 10 * 1024 ** 2) throw Object.assign(new Error('Verification output limit exceeded'), { code: 'VERIFICATION_OUTPUT_LIMIT' });
    chunks.push(chunk);
  };
  try {
    receipt = await runner.run({ name, exe: process.execPath, args }, { onStdout: capture, onStderr: capture, timeoutMs });
  } catch (failure) { error = failure; receipt = failure.receipt; }
  const log = Buffer.concat(chunks).toString('utf8');
  writeFileSync(resolve(directory, logName), log);
  return { log, receipt, exitCode: error ? 1 : receipt.exit.code, error: error?.message ?? null,
    errorCode: error?.code ?? null, resource: error?.resource ?? null };
}
if (resources.allowed) {
  const syntax = await execute('syntax', ['scripts/check.mjs'], 'syntax.log', 60_000);
  result.syntax = { exitCode: syntax.exitCode, error: syntax.error, errorCode: syntax.errorCode, receipt: syntax.receipt };
  if (syntax.exitCode === 0) {
    const files = readdirSync('test').filter(name => name.endsWith('.test.mjs')).map(name => resolve('test', name));
    const tests = await execute('tests', ['--test', '--test-concurrency=1', '--test-reporter=tap', ...files], 'tests.tap', FULL_SUITE_TIMEOUT_MS);
    const count = label => Number(tests.log.match(new RegExp(`^# ${label} (\\d+)\\s*$`, 'm'))?.[1] || 0);
    result.tests = { exitCode: tests.exitCode, total: count('tests'), passed: count('pass'), failed: count('fail'),
      skipped: count('skipped'), error: tests.error, errorCode: tests.errorCode, receipt: tests.receipt };
    result.ok = tests.exitCode === 0 && result.tests.total > 0 && result.tests.failed === 0;
    if (!result.ok) process.stdout.write(tests.log);
  }
} else result.errorCode = 'RESOURCE_START_GATE';
writeFileSync(resolve(directory, 'result.json'), JSON.stringify(result, null, 2) + '\n');
console.log(JSON.stringify(result, null, 2));
if (!result.ok) process.exitCode = 1;
