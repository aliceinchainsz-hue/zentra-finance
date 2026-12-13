/**
 * npm run demo — start Zentra Finance with a throw-away SYNTHETIC demo profile.
 *
 * The profile is created in a fresh private folder under the OS temp directory, never in
 * ./data and never inside a real profile. It contains one synthetic administrator and a few
 * synthetic documents/payments so the UI can be explored. Do not enter real data into it.
 */
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { supportedRuntime } from './launch.mjs';

const DEMO_DEFAULT_PORT = 4327;

export async function runDemo({ version = process.versions.node, output = console.log, errorOutput = console.error, env = process.env, start = true } = {}) {
  if (!supportedRuntime(version)) {
    errorOutput(`Zentra Finance demo: Node.js 24.15.0 veya daha yeni 24.x gerekir (bulunan: ${version}). https://nodejs.org adresinden Node.js 24 LTS kurun ve tekrar deneyin.`);
    return { ok: false, exitCode: 78, code: 'NODE_VERSION_UNSUPPORTED' };
  }
  const port = Number(env.FINANCE_PORT || DEMO_DEFAULT_PORT);
  if (!Number.isInteger(port) || port < 1024 || port > 65535) {
    errorOutput('Zentra Finance demo: FINANCE_PORT 1024-65535 arasında bir tam sayı olmalıdır. Demo profili oluşturulmadı.');
    return { ok: false, exitCode: 64, code: 'INVALID_PORT' };
  }
  const { mkdtemp } = await import('../test/support/fixture-paths.mjs');
  const { FinanceService } = await import('../test/support/fixture-service.mjs');
  const { seedSyntheticSingleUser, SYNTHETIC_ADMIN_USERNAME, SYNTHETIC_ADMIN_PASSWORD } = await import('../test/support/synthetic-demo.mjs');
  const { seedShowcase } = await import('../test/support/showcase.mjs');
  const directory = await mkdtemp(join(tmpdir(), 'zentra-demo-'));
  const dbPath = join(directory, 'finance.sqlite');
  const service = new FinanceService(dbPath);
  try { seedSyntheticSingleUser(service); seedShowcase(service); }
  finally { service.close(); }
  output('');
  output('=== Zentra Finance — SENTETİK DEMO / SYNTHETIC DEMO ===');
  output(`Demo profili / demo profile: ${dbPath}`);
  output(`Giriş / login: ${SYNTHETIC_ADMIN_USERNAME}  Parola / password: ${SYNTHETIC_ADMIN_PASSWORD}`);
  output('UYARI: Bu profil yalnızca deneme içindir; gerçek veri girmeyin. Gerçek kullanım için: npm run setup -- --profile <yeni-klasör>');
  output('WARNING: demo only, never enter real data. For real use run: npm run setup -- --profile <new-folder>');
  output('');
  if (!start) return { ok: true, exitCode: 0, dbPath, port };
  const { runLocalCli } = await import('../src/server.mjs');
  return runLocalCli({ dbPath, port });
}

if (process.argv[1] && import.meta.url === (await import('node:url')).pathToFileURL((await import('node:path')).resolve(process.argv[1])).href) {
  const result = await runDemo();
  if (!result.ok) process.exitCode = result.exitCode;
}
