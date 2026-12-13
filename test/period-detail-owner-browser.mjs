import assert from 'node:assert/strict';
import { browserArtifactDir } from './support/browser-artifacts.mjs';
import { readFile, writeFile, mkdir } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { pathToFileURL } from 'node:url';
import { randomUUID } from 'node:crypto';
import { mkdtemp } from './support/fixture-paths.mjs';
import { prepareSingleUserProfile } from './support/single-user-profile.mjs';
import { createApp } from '../src/server.mjs';
import { financialFingerprint } from './cashflow-helpers.mjs';
import { portableBrowserObserver } from './support/portable-browser-observer.mjs';

// Real localhost HTTP with synthetic private profile. Only an already computed
// readiness response is delayed; this run never closes an accounting period.
const runtime = process.env.PLAYWRIGHT_CORE_PATH, executable = process.env.PLAYWRIGHT_EXECUTABLE_PATH;
const out = browserArtifactDir(process.env.PERIOD_DETAIL_BROWSER_ARTIFACTS, 'period-detail-owner-browser');
if (!runtime || !executable) throw Error('Configure existing authorized Playwright and Chromium paths.');
process.umask(0o077); await mkdir(out, { recursive: false, mode: 0o700 });
const result = { scope: 'Synthetic Linux Chromium period detail ownership, no real profile or financial writes during navigation', checks: [], errors: [], externalRequests: [] };
const observer = portableBrowserObserver(); let app, browser, context, directory;
const releases = [];
try {
  directory = await mkdtemp(join(tmpdir(), 'zentra-period-owner-browser-')); result.privateFixtureDirectory = directory;
  const f = prepareSingleUserProfile(join(directory, 'finance.sqlite'));
  app = createApp({ dbPath: join(directory, 'finance.sqlite'), singleUser: true });
  const actor = app.service.getUser(f.userId), company = app.service.createCompany(actor, { name: 'Sentetik Dönem Ayrıntısı' }, randomUUID());
  const period = app.service.read(actor, company.id, 'periods')[0];
  await new Promise((done, reject) => { app.server.once('error', reject); app.server.listen(0, '127.0.0.1', done); });
  const origin = 'http://127.0.0.1:' + app.server.address().port;
  const { chromium, expect } = await import(pathToFileURL(resolve(runtime)));
  browser = await chromium.launch({ executablePath: resolve(executable), headless: true });
  context = await browser.newContext({ viewport: { width: 1440, height: 1000 }, serviceWorkers: 'block' });
  await context.route('**/*', route => {
    if (route.request().url().startsWith(origin + '/')) return route.continue();
    result.externalRequests.push(new URL(route.request().url()).origin); return route.abort('internetdisconnected');
  });
  const page = await context.newPage(); page.setDefaultTimeout(7000);
  page.on('pageerror', error => result.errors.push(error.message));
  const ui = id => page.getByTestId(id), detail = page.locator('#detail-dialog');
  await page.goto(origin); await ui('login-username').fill(f.input.username); await ui('login-password').fill(f.input.password);
  await ui('login-submit').click(); await ui('nav-overview').waitFor(); await ui('nav-audit').click();
  await ui('period-readiness-' + period.id).waitFor();
  const fingerprint = financialFingerprint(app.service), path = origin + '/api/companies/' + company.id + '/periods/' + period.id + '/readiness';
  for (const failed of [false, true]) {
    let release, entered; const held = new Promise(done => { release = done; releases.push(done); });
    const fetched = new Promise(done => { entered = done; });
    await page.route(path, async route => {
      const response = await route.fetch(); assert.equal(response.status(), 200); entered(); await held;
      return failed ? route.fulfill({ status: 503, contentType: 'application/json', body: '{"error":{"code":"SERVICE_BUSY","message":"Synthetic delayed read"}}' }) : route.fulfill({ response });
    });
    await ui('period-readiness-' + period.id).click(); await fetched;
    await ui('period-activity-' + period.id).click();
    await expect(detail.getByRole('heading', { name: 'Operasyonel dönem hareketleri', exact: true })).toBeVisible();
    const html = await detail.innerHTML(), toast = await page.locator('#toast').textContent();
    const complete = page.waitForResponse(response => response.url() === path); release(); await complete;
    // A renderer task after response parsing observes all event-handler effects.
    await page.evaluate(() => new Promise(done => setTimeout(done, 100)));
    assert.equal(await detail.innerHTML(), html); assert.equal(await page.locator('#toast').textContent(), toast);
    assert.equal(financialFingerprint(app.service), fingerprint);
    result.checks.push({ name: failed ? 'old-readiness-error-silent' : 'old-readiness-success-does-not-replace-activity', financialRowsUnchanged: true });
    await page.unroute(path); await ui('detail-close').click();
  }
  await ui('period-readiness-' + period.id).click(); await expect(ui('period-readiness')).toBeVisible();
  assert.equal(financialFingerprint(app.service), fingerprint); result.checks.push({ name: 'current-readiness-opens-own-review', financialRowsUnchanged: true });
  result.sourceAppSha256 = await import('node:crypto').then(({ createHash }) => readFile(new URL('../public/app.mjs', import.meta.url)).then(bytes => createHash('sha256').update(bytes).digest('hex')));
  assert.deepEqual(result.externalRequests, []); result.status = 'PERIOD_DETAIL_BROWSER_PASS';
} catch (error) { result.status = 'FAILED'; result.errors.push(String(error.stack ?? error)); }
finally {
  releases.forEach(release => release());
  if (context) try { await context.close(); } catch (error) { result.errors.push(error.message); }
  if (browser) try { await browser.close(); } catch (error) { result.errors.push(error.message); }
  if (app) try { await app.close(); } catch (error) { result.errors.push(error.message); }
  await new Promise(done => setTimeout(done, 300));
  result.cleanup = { observedOwned: observer.finish(), serverListening: app?.server.listening ?? false, processTreeCleanupProven: false, privateFixtureRetained: true };
  if (result.cleanup.observedOwned.live.length || result.cleanup.serverListening) result.errors.push('OWNED_CLEANUP_INCOMPLETE');
  await writeFile(join(out, 'RESULT.json'), JSON.stringify(result, null, 2) + '\n', { mode: 0o600, flag: 'wx' });
  console.log(JSON.stringify({ status: result.status, checks: result.checks.length, errors: result.errors.length, result: join(out, 'RESULT.json') }));
  process.exitCode = result.errors.length ? 1 : 0;
}
