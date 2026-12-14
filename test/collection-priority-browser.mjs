import {mkdtemp} from './support/fixture-paths.mjs';
import { browserArtifactDir } from './support/browser-artifacts.mjs';
// Optional real-browser acceptance run. The browser runtime is read from an
// explicitly configured path; it is not installed or copied into this project.
import assert from 'node:assert/strict';
import {rm, mkdir, writeFile, readFile} from 'node:fs/promises';
import { spawn } from 'node:child_process';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL, fileURLToPath } from 'node:url';
import { createApp } from './support/fixture-server.mjs';
import { checkResources } from '../scripts/resources.mjs';
import { runCollectionPriorityRegressions, collectionPriorityExpectedHttp } from './collection-priority-ui.mjs';
import { installMobileObserver, readMobileObserver } from './mobile-observer.mjs';

const runtimePath = process.env.PLAYWRIGHT_CORE_PATH;
const executablePath = process.env.PLAYWRIGHT_EXECUTABLE_PATH;
const browserEngine = process.env.PLAYWRIGHT_BROWSER ?? 'chromium';
const browserTransport = process.env.PLAYWRIGHT_TRANSPORT ?? 'pipe';
const disableGPU = process.env.PLAYWRIGHT_DISABLE_GPU === '1';
const renderingMode = disableGPU ? 'cpu-requested (--disable-gpu)' : 'default';
if (!runtimePath) throw new Error('Set PLAYWRIGHT_CORE_PATH to an existing authorized read-only browser runtime.');
if (browserTransport === 'cdp' && !executablePath) throw new Error('CDP requires PLAYWRIGHT_EXECUTABLE_PATH.');
if (!['chromium', 'firefox', 'webkit'].includes(browserEngine)) throw new Error('PLAYWRIGHT_BROWSER must be chromium, firefox or webkit.');
if (!['pipe', 'cdp'].includes(browserTransport)) throw new Error('PLAYWRIGHT_TRANSPORT must be pipe or cdp.');
if (browserTransport === 'cdp' && browserEngine !== 'chromium') throw new Error('CDP transport requires the chromium engine.');
if (disableGPU && browserTransport !== 'cdp') throw new Error('PLAYWRIGHT_DISABLE_GPU=1 requires the owned CDP launcher.');
const artifacts = browserArtifactDir(process.env.BROWSER_ARTIFACTS, 'priority-0100-' + browserEngine);
let resources;
let directory;
let app;
let origin;
let browser;
let runtimeBrowserVersion = null;
let page;
let ownedBrowserProcess;
let browserProcessOutput = '';
let stage = 'start';
const problems = [];
const consoleEvents = [];
const networkEvents = [];
const requestFailures = [];
const knownAbort = text => /^(?:net::ERR_ABORTED|Load (?:request )?cancelled|The resource load was cancelled|NS_BINDING_ABORTED|cancelled)$/i.test(text ?? '');
let capturePhase = null;
const expectedHttp = [
  { method: 'GET', path: /^\/api\/session$/, status: 401, code: 'AUTH_REQUIRED', label: 'Initial unauthenticated session' },
  ...collectionPriorityExpectedHttp,
];
const responseWork = [];
let cspEvents = [];
const styleInsertions = [];
let screenshots = [];
const checks = [];
let focusTimeline = [];
const progress = value => { stage = value; console.log(JSON.stringify({ browserStage: stage, at: new Date().toISOString() })); };
const mark = description => { checks.push(description); progress(description); };
const ui = name => page.locator(`[data-testid="${name}"], #${name}`).first();

async function deadline(work, milliseconds, label) {
  let timer;
  try {
    return await Promise.race([work, new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error(`Timeout after ${milliseconds}ms at ${label}`)), milliseconds);
    })]);
  } finally { clearTimeout(timer); }
}

async function launchOwnedChromium(playwright) {
  const profileDirectory = path.join(directory, 'owned-chromium-profile');
  await mkdir(profileDirectory, { recursive: false });
  progress('owned-chromium-process-start');
  const argumentsList = [
    '--headless', '--remote-debugging-port=0', '--remote-debugging-address=127.0.0.1',
    `--user-data-dir=${profileDirectory}`, '--no-first-run', '--disable-background-networking',
  ];
  if (disableGPU) argumentsList.push('--disable-gpu');
  ownedBrowserProcess = spawn(executablePath, argumentsList, { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
  let processError;
  ownedBrowserProcess.once('error', error => { processError = error; });
  const capture = chunk => { browserProcessOutput = (browserProcessOutput + chunk.toString()).slice(-65536); };
  ownedBrowserProcess.stdout.on('data', capture);
  ownedBrowserProcess.stderr.on('data', capture);
  progress('owned-chromium-devtools-discovery');
  const start = Date.now();
  let websocket;
  while (Date.now() - start < 20000) {
    if (processError) throw processError;
    if (ownedBrowserProcess.exitCode !== null || ownedBrowserProcess.signalCode !== null) {
      throw new Error(`Owned Chromium exited before DevTools was available (${ownedBrowserProcess.exitCode ?? ownedBrowserProcess.signalCode}): ${browserProcessOutput}`);
    }
    const printed = browserProcessOutput.match(/DevTools listening on (ws:\/\/[^\s]+)/);
    if (printed) websocket = printed[1];
    if (!websocket) {
      try {
        const lines = (await readFile(path.join(profileDirectory, 'DevToolsActivePort'), 'utf8')).trim().split(/\r?\n/);
        if (/^\d{1,5}$/.test(lines[0]) && Number(lines[0]) > 0 && Number(lines[0]) <= 65535 &&
          /^\/devtools\/browser\/[A-Za-z0-9-]+$/.test(lines[1])) websocket = `ws://127.0.0.1:${lines[0]}${lines[1]}`;
      } catch (error) { if (error.code !== 'ENOENT') throw error; }
    }
    if (websocket) break;
    await new Promise(done => setTimeout(done, 100));
  }
  if (!websocket) throw new Error(`Owned Chromium DevTools discovery exceeded 20000ms: ${browserProcessOutput}`);
  const endpoint = new URL(websocket);
  if (endpoint.protocol !== 'ws:' || !['127.0.0.1', 'localhost', '[::1]'].includes(endpoint.hostname)) {
    throw new Error('Owned Chromium returned a non-loopback DevTools endpoint.');
  }
  progress('owned-chromium-devtools-ready');
  return playwright.chromium.connectOverCDP(websocket, { timeout: 20000 });
}

async function stopOwnedBrowserProcess() {
  const child = ownedBrowserProcess;
  if (!child?.pid || child.exitCode !== null || child.signalCode !== null) return;
  progress('owned-chromium-process-close');
  await deadline(new Promise((accept, reject) => {
    child.once('exit', accept);
    child.once('error', reject);
    // This handle belongs only to the process created by this test.
    child.kill();
  }), 5000, 'owned Chromium process close');
}

async function waitFor(predicate, description, timeout = 10000) {
  const started = Date.now();
  while (Date.now() - started < timeout) {
    if (await predicate()) return;
    await new Promise(done => setTimeout(done, 50));
  }
  throw new Error(`Timed out: ${description}`);
}

function fields(form, values) {
  return Object.entries(values).reduce((work, [name, value]) => work.then(async () => {
    const field = form.locator(`[name="${name}"]`).first();
    if (await field.evaluate(element => element.tagName === 'SELECT')) await field.selectOption(value);
    else await field.fill(value);
  }), Promise.resolve());
}

try {
  progress('resource-observation-start');
  resources = await deadline(checkResources(), 5000, 'resource observation');
  console.log(JSON.stringify({ resources }));
  progress('resource-observation-complete');
  progress('playwright-import-start');
  const playwright = await deadline(import(pathToFileURL(path.resolve(runtimePath)).href), 20000, 'Playwright import');
  progress('playwright-import-complete');
  progress('temporary-directory-start');
  directory = await deadline(mkdtemp(path.join(os.tmpdir(), 'finance-browser-test-')), 5000, 'temporary directory');
  await mkdir(artifacts, { recursive: true });
  progress('temporary-directory-complete');
  progress('application-create-start');
  app = createApp({ dbPath: path.join(directory, 'browser.sqlite'), seed: true });
  progress('application-create-complete');
  progress('application-listen-start');
  await deadline(new Promise((accept, reject) => {
    app.server.once('error', reject);
    app.server.listen(0, '127.0.0.1', accept);
  }), 10000, 'application listen');
  origin = `http://127.0.0.1:${app.server.address().port}`;
  progress('application-listen-complete');
  progress(`${browserEngine}-launch-start`);
  if (browserTransport === 'cdp') browser = await launchOwnedChromium(playwright);
  else {
    const launchOptions = { ...(executablePath ? { executablePath } : {}), headless: true, timeout: 20000 };
    // Same as the rest of the suite: Ubuntu 24.04 runners block the unprivileged user namespaces
    // the Chromium sandbox needs (AppArmor), so a sandboxed launch aborts with SIGABRT there.
    if (browserEngine === 'chromium') { launchOptions.chromiumSandbox = false; launchOptions.ignoreDefaultArgs = ['--enable-unsafe-swiftshader', '--unsafely-disable-devtools-self-xss-warnings']; }
    browser = await playwright[browserEngine].launch(launchOptions);
  }
  runtimeBrowserVersion = browser.version();
  progress(`${browserEngine}-launch-complete`);
  page = await deadline(browser.newPage({ viewport: { width: 1440, height: 1000 } }), 10000, 'browser page creation');
  page.setDefaultTimeout(10000);
  page.setDefaultNavigationTimeout(15000);
  page.__cashflowExpectedCancellations = new Map();
  progress('browser-page-created');
  await page.exposeBinding('__financeRecordCsp', (_, event) => { cspEvents.push(event); });
  await page.exposeBinding('__financeRecordStyle', (_, event) => { styleInsertions.push(event); });
  await installMobileObserver(page);
  await page.addInitScript(() => {
    globalThis.__cashflowBoundaryPhase = null;
    globalThis.__cashflowAbortCalls = [];
    const signalUrls = new WeakMap(), originalFetch = globalThis.fetch, originalAbort = AbortController.prototype.abort;
    globalThis.fetch = function(input, options) {
      const signal = options?.signal ?? input?.signal;
      if (signal) {
        const rawUrl = typeof input === 'string' || input instanceof URL ? String(input) : input?.url;
        try { signalUrls.set(signal, new URL(rawUrl, location.href).href); } catch {}
      }
      return Reflect.apply(originalFetch, this, arguments);
    };
    AbortController.prototype.abort = function() {
      const record = { phase: globalThis.__cashflowBoundaryPhase, url: signalUrls.get(this.signal) ?? null,
        wasAborted: this.signal.aborted, at: performance.now() };
      const result = Reflect.apply(originalAbort, this, arguments);
      record.isAborted = this.signal.aborted; globalThis.__cashflowAbortCalls.push(record); return result;
    };
    globalThis.__financeCspEvents = [];
    globalThis.__financeCapturePhase = null;
    addEventListener('securitypolicyviolation', event => {
      const record = { phase: globalThis.__financeCapturePhase ?? 'application', blockedURI: event.blockedURI,
        effectiveDirective: event.effectiveDirective, violatedDirective: event.violatedDirective,
        sourceFile: event.sourceFile, lineNumber: event.lineNumber, disposition: event.disposition };
      globalThis.__financeCspEvents.push(record);
      globalThis.__financeRecordCsp(record);
    });
    new MutationObserver(records => {
      for (const record of records) for (const node of record.addedNodes) {
        if (node.nodeType === 1 && node.tagName === 'STYLE') globalThis.__financeRecordStyle({
          phase: globalThis.__financeCapturePhase ?? 'application', text: node.textContent,
        });
      }
    }).observe(document, { childList: true, subtree: true });
  });
  page.on('pageerror', error => problems.push('pageerror: ' + error.message));
  page.on('requestfailed', request => {
    const cancellation = page.__cashflowExpectedCancellations.get(request), errorText = request.failure()?.errorText ?? '';
    const expected = Boolean(cancellation && request.method() === 'GET' && cancellation.url === request.url()
      && cancellation.committedFetchStatus === 200 && knownAbort(errorText));
    const entry = { method: request.method(), url: request.url(), errorText, expected,
      label: expected ? cancellation.label : null, boundary: expected ? cancellation.boundary : null,
      phase: expected ? cancellation.phase : null };
    requestFailures.push(entry);
    if (expected) cancellation.consumed = true;
    else problems.push('Unexpected request failure: ' + JSON.stringify(entry));
  });
  page.on('console', message => {
    if (['error', 'warning'].includes(message.type())) consoleEvents.push({
      phase: capturePhase ?? 'application', type: message.type(), text: message.text(), location: message.location(),
    });
  });
  page.on('response', response => {
    if (response.status() < 400) return;
    const task = (async () => {
      const pathname = new URL(response.url()).pathname;
      let body;
      try { body = await response.json(); } catch {}
      const entry = { method: response.request().method(), path: pathname, url: response.url(), status: response.status(), code: body?.error?.code ?? body?.code };
      const expected = expectedHttp.find(e => e.method === entry.method && e.path.test(pathname) && e.status === entry.status && e.code === entry.code);
      networkEvents.push({ ...entry, expected: Boolean(expected), label: expected?.label });
      if (!expected) problems.push('Unexpected HTTP error: ' + JSON.stringify(entry));
    })();
    responseWork.push(task);
  });
  progress('application-page-load-start');
  await page.goto(origin, { waitUntil: 'networkidle', timeout: 15000 });
  progress('application-page-load-complete');
  const workflow = await runCollectionPriorityRegressions({ page, origin, service: app.service, artifacts, mark, progress });
  await Promise.all(responseWork);
  await page.waitForTimeout(50);
  const nativeAbortCalls = await page.evaluate(() => globalThis.__cashflowAbortCalls);
  for (const failure of requestFailures.filter(event => event.expected)) assert.ok(nativeAbortCalls.some(call => call.phase === failure.phase
    && call.url === failure.url && call.wasAborted === false && call.isAborted === true), 'Every classified cancellation requires an actual matching controller abort transition');
  assert.deepEqual(cspEvents, [], 'Application actions must cause no CSP violation before screenshot instrumentation');
  assert.deepEqual(problems, [], 'Application must have no uncaught JavaScript or unexpected HTTP errors');
  const isExpectedNetworkConsole = event => {
    if (event.location?.url && requestFailures.some(request => request.expected && request.url === event.location.url
      && /Failed to load resource/i.test(event.text) && /(?:ERR_ABORTED|cancelled|canceled|NS_BINDING_ABORTED)/i.test(event.text))) return true;
    const match = event.text.match(/Failed to load resource: the server responded with a status of (\d+)/);
    if (!match) return false;
    const url = event.location?.url;
    return networkEvents.some(network => network.expected && network.status === Number(match[1]) && (!url || url === network.url));
  };
  assert.deepEqual(consoleEvents.filter(event => !isExpectedNetworkConsole(event)), [], 'Application console warnings/errors must have an explicit expected HTTP cause');
  mark('All functional UI assertions pass with zero application CSP violations, uncaught errors or unexpected HTTP failures');
  screenshots = await workflow.captureScreenshots(async name => {
    capturePhase = 'capture:' + name;
    await page.evaluate(phase => { globalThis.__financeCapturePhase = phase; }, capturePhase);
    try {
      await page.screenshot({ path: path.join(artifacts, name), fullPage: false });
      await page.waitForTimeout(50);
    } finally {
      await page.evaluate(() => { globalThis.__financeCapturePhase = null; });
      capturePhase = null;
    }
    return name;
  });
  await Promise.all(responseWork);
  await page.waitForTimeout(50);
  const isKnownScreenshotCsp = event => browserEngine === 'webkit' && event.phase.startsWith('capture:') &&
    event.blockedURI === 'inline' && event.effectiveDirective === 'style-src-elem' && event.violatedDirective === 'style-src-elem' &&
    event.disposition === 'enforce' && event.sourceFile === '' && event.lineNumber === 5 &&
    styleInsertions.some(style => style.phase === event.phase && style.text === 'body {}');
  assert.deepEqual(cspEvents.filter(event => !isKnownScreenshotCsp(event)), [], 'Only the independently proven WebKit screenshot helper CSP event is attributable to capture');
  const isKnownScreenshotConsole = event => browserEngine === 'webkit' && event.phase.startsWith('capture:') &&
    event.text === "Refused to apply a stylesheet because its hash, its nonce, or 'unsafe-inline' does not appear in the style-src directive of the Content Security Policy." &&
    cspEvents.some(csp => csp.phase === event.phase && isKnownScreenshotCsp(csp));
  assert.deepEqual(consoleEvents.filter(event => !isExpectedNetworkConsole(event) && !isKnownScreenshotConsole(event)), [], 'Every console diagnostic is retained and explained by a verified event');
  assert.deepEqual(problems, [], 'Capture navigation must not introduce application errors');
  const result = { ok: true, executedAt: new Date().toISOString(), browserEngine, browserTransport, renderingMode, runtimeBrowserVersion, executablePath,
    resources, checks, collectionPriorityRegressions: workflow.collectionPriorityRegressions, browserProblems: problems, networkEvents, requestFailures,
    abortCalls: await page.evaluate(() => globalThis.__cashflowAbortCalls), consoleEvents, cspEvents, styleInsertions, screenshots, captureMode: 'viewport',
    applicationCspBeforeCapture: 0, captureLimitation: cspEvents.length ? 'WebKit screenshot helper injects an inline style; unchanged CSP blocks it. Functional UI caused zero CSP violations before capture.' : null };
  result.focusTimeline = await readMobileObserver(page);
  await writeFile(path.join(artifacts, 'result.json'), JSON.stringify(result, null, 2) + '\n');
  console.log(JSON.stringify(result, null, 2));
} catch (error) {
  console.error(JSON.stringify({ browserFailureStage: stage, error: error.message }));
  await mkdir(artifacts, { recursive: true });
  if (page) {
    focusTimeline = await readMobileObserver(page).catch(() => []);
    capturePhase = 'capture:failure.png';
    await page.evaluate(phase => { globalThis.__financeCapturePhase = phase; }, capturePhase).catch(() => {});
    try { await deadline(page.screenshot({ path: path.join(artifacts, 'failure.png'), fullPage: true, timeout: 10000 }), 11000, 'failure screenshot').catch(() => {}); }
    finally {
      await page.evaluate(() => { globalThis.__financeCapturePhase = null; }).catch(() => {});
      capturePhase = null;
    }
  }
  await writeFile(path.join(artifacts, 'result.json'), JSON.stringify({ ok: false, executedAt: new Date().toISOString(),
    browserEngine, browserTransport, renderingMode, runtimeBrowserVersion, executablePath, resources, stage, checks, browserProblems: problems, networkEvents, requestFailures,
    abortCalls: page ? await page.evaluate(() => globalThis.__cashflowAbortCalls ?? []).catch(() => []) : [], consoleEvents, cspEvents, styleInsertions, screenshots, focusTimeline, browserProcessOutput, error: error.message }, null, 2) + '\n');
  throw error;
} finally {
  if (browser) await deadline(browser.close(), 10000, 'browser close').catch(error => { console.error(error.message); process.exitCode = 1; });
  await stopOwnedBrowserProcess().catch(error => { console.error(error.message); process.exitCode = 1; });
  if (app) await deadline(app.close(), 5000, 'application close').catch(error => { console.error(error.message); process.exitCode = 1; });
  if (directory) {
    assert.equal(path.dirname(path.resolve(directory)), path.resolve(os.tmpdir()));
    assert.ok(path.basename(directory).startsWith('finance-browser-test-'));
    await rm(directory, { recursive: true, force: true });
  }
}
