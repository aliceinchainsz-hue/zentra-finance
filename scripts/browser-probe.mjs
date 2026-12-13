// Supported browser preflight, separate from application acceptance.
// Uses an existing authorized runtime and its matching WebKit cache. No install,
// personal profile, external request, custom browser arguments or sandbox bypass.
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import assert from 'node:assert/strict';
import { checkResources } from './resources.mjs';

const runtime = process.env.PLAYWRIGHT_CORE_PATH;
const executable = process.env.PLAYWRIGHT_EXECUTABLE_PATH;
if (!runtime || !executable) throw new Error('Set existing authorized runtime and matching WebKit executable paths.');
const artifacts = fileURLToPath(new URL('../test/artifacts/probe/', import.meta.url));
await mkdir(artifacts, { recursive: true });
let browser;
let phase = 'resources';
const report = { ok: false, executedAt: new Date().toISOString(), browserEngine: 'webkit', purpose: 'runtime preflight; not application acceptance', checks: [], pageErrors: [], launchOptions: { executablePath: executable, headless: true, timeout: 20000 } };
let primaryError;
const progress = value => { phase = value; console.log(JSON.stringify({ probeStage: phase, at: new Date().toISOString() })); };
async function deadline(work, ms, label) {
  let timer;
  try { return await Promise.race([work, new Promise((_, reject) => { timer = setTimeout(() => reject(new Error(`${label} exceeded ${ms}ms`)), ms); })]); }
  finally { clearTimeout(timer); }
}
try {
  report.resources = await deadline(checkResources(), 5000, 'Resource observation');
  progress('runtime-import');
  const playwright = await deadline(import(pathToFileURL(path.resolve(runtime)).href), 10000, 'Runtime import');
  progress('webkit-launch');
  browser = await playwright.webkit.launch(report.launchOptions);
  report.browserVersion = browser.version();
  report.checks.push('Supported WebKit launch and browser protocol connected');
  progress('page-create');
  const page = await deadline(browser.newPage({ viewport: { width: 800, height: 500 } }), 10000, 'Page creation');
  page.on('pageerror', error => report.pageErrors.push(error.message));
  await page.route('**/*', route => route.abort());
  progress('local-render-and-click');
  await page.setContent('<!doctype html><html lang="tr"><title>Finans runtime kontrolü</title><body><h1>Tarayıcı çalışma kontrolü</h1><button id="probe">Kontrol et</button><output id="result"></output><script>document.getElementById("probe").addEventListener("click",()=>document.getElementById("result").textContent="Tamam");</script></body></html>', { timeout: 10000 });
  await page.locator('#probe').click({ timeout: 5000 });
  assert.equal(await page.locator('#result').innerText(), 'Tamam');
  assert.deepEqual(report.pageErrors, []);
  report.checks.push('Actual page rendering, JavaScript event and click completed');
  await page.screenshot({ path: path.join(artifacts, 'webkit-runtime.png'), timeout: 10000 });
  report.screenshot = 'webkit-runtime.png';
  report.ok = true;
} catch (error) {
  primaryError = error;
  report.error = error.message;
  report.errorName = error.name;
} finally {
  report.completedPhase = phase;
  if (browser) {
    progress('owned-browser-normal-close');
    try { await deadline(browser.close(), 10000, 'Normal browser close'); report.normalClose = true; }
    catch (error) { report.normalClose = false; report.closeError = error.message; report.ok = false; }
  }
  report.completedAt = new Date().toISOString();
  await writeFile(path.join(artifacts, 'webkit-runtime.json'), JSON.stringify(report, null, 2) + '\n');
  console.log(JSON.stringify(report, null, 2));
}
if (primaryError || !report.ok) process.exitCode = 1;
