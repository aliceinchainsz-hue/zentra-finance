// Regenerates docs/assets/zentra-finance-dashboard.jpg from the SYNTHETIC demo profile (npm run demo).
// PLAYWRIGHT_CORE_PATH=<playwright-core/index.mjs> [PLAYWRIGHT_EXECUTABLE_PATH=<chromium>] node tools/readme-screenshot.mjs
import { spawn } from 'node:child_process';
import { createRequire } from 'node:module';
import { dirname, join, resolve } from 'node:path';
import { mkdirSync, statSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { SYNTHETIC_ADMIN_USERNAME, SYNTHETIC_ADMIN_PASSWORD } from '../test/support/synthetic-demo.mjs';

const root = resolve(import.meta.dirname, '..'), port = 4391, origin = 'http://127.0.0.1:' + port;
const core = process.env.PLAYWRIGHT_CORE_PATH ?? join(dirname(createRequire(join(root, 'package.json')).resolve('playwright-core/package.json')), 'index.mjs');
const { chromium } = await import(pathToFileURL(core).href);
const demo = spawn(process.execPath, [join(root, 'scripts', 'demo.mjs')], { cwd: root, env: { ...process.env, FINANCE_PORT: String(port) }, stdio: ['ignore', 'pipe', 'pipe'] });
let browser;
try {
  for (let i = 0; ; i++) { try { if ((await fetch(origin + '/')).ok) break; } catch {} if (i > 100) throw new Error('demo did not start'); await new Promise(r => setTimeout(r, 200)); }
  browser = await chromium.launch({ headless: true, ...(process.env.PLAYWRIGHT_EXECUTABLE_PATH ? { executablePath: process.env.PLAYWRIGHT_EXECUTABLE_PATH } : {}) });
  const context = await browser.newContext({ baseURL: origin, viewport: { width: 1360, height: 820 }, deviceScaleFactor: 1, locale: 'tr-TR' });
  const login = await context.request.post('/api/login', { headers: { Origin: origin }, data: { username: SYNTHETIC_ADMIN_USERNAME, password: SYNTHETIC_ADMIN_PASSWORD } });
  if (login.status() !== 200) throw new Error('login ' + login.status());
  const page = await context.newPage(); await page.goto('/');
  await page.locator('[data-testid="capacity-indicator"]').waitFor({ state: 'visible', timeout: 15000 });
  await page.waitForTimeout(800);
  const out = join(root, 'docs', 'assets', 'zentra-finance-dashboard.jpg'); mkdirSync(dirname(out), { recursive: true });
  await page.screenshot({ path: out, type: 'jpeg', quality: 82 });
  console.log(JSON.stringify({ path: 'docs/assets/zentra-finance-dashboard.jpg', bytes: statSync(out).size }));
} finally { await browser?.close(); demo.kill('SIGTERM'); }
