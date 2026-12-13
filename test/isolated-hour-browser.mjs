import assert from 'node:assert/strict';
import { mkdir, readFile, writeFile, appendFile, rm, stat } from 'node:fs/promises';
import { existsSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { performance } from 'node:perf_hooks';
import { pathToFileURL } from 'node:url';
import { randomUUID, createHash } from 'node:crypto';
import { connect } from 'node:net';
import { DatabaseSync } from 'node:sqlite';
import { spawnOwnedVerificationChild, cancelOwnedVerificationChild } from '../tools/owned-verification-child.mjs';
import { mkdtemp, fixtureRootProof } from './support/fixture-paths.mjs';
import { prepareSingleUserProfile } from './support/single-user-profile.mjs';
import { portableBrowserObserver } from './support/portable-browser-observer.mjs';
import { sampleResources } from '../tools/resource-guard.mjs';
import { parseCsvBytes, csvObjects } from './csv-helpers.mjs';
import { createApp } from '../src/server.mjs';

// A dated, task-owned observation, not accelerated days or a capacity benchmark.
// The outer soak runner owns admission, hard resource cancellation and native EOF.
const phase = process.argv[2];
assert.ok(['pilot', 'observation'].includes(phase));
const pilot = phase === 'pilot', ticks = pilot ? 6 : 60, growthCycles = pilot ? 2 : 20;
const cadenceMs = pilot ? 1000 : 60000, windowMs = pilot ? 5000 : 3600000;
const out = resolve(process.env.SOAK_BROWSER_ARTIFACTS);
const runtime = process.env.PLAYWRIGHT_CORE_PATH, executable = process.env.PLAYWRIGHT_EXECUTABLE_PATH;
assert.ok(runtime && executable && process.env.SOAK_BROWSER_ARTIFACTS);
process.umask(0o077); await mkdir(out, { mode: 0o700 });
const hash = b => createHash('sha256').update(b).digest('hex');
const money = cents => (cents / 100n) + '.' + (cents % 100n).toString().padStart(2, '0');
const tr = value => value.replace('.', ',');
const visibleMoney = value => { const [whole,fraction]=value.split('.'); return whole.replace(/\B(?=(\d{3})+(?!\d))/g,'.')+','+fraction; };
const result = { phase, plannedTicks: ticks, plannedGrowthCycles: growthCycles, plannedWindowMs: windowMs, cadenceMs,
    checkpoints: [], units: [], exports: [], history: [], replays: [], reopens: [],
    telemetry: [], workloads: [], appClosures: [], errors: [], externalRequests: [], processTreeCleanupProven: false };
const observer = portableBrowserObserver();
let directory, dbPath, fixture, app, appHandle, appPort, appPid, appStartTime, readonlyDb, browser, context, page, origin, expect;
let customer, supplier, bank, cash, product, company, epoch = 0;
let stage = 'bootstrap', firstFailure, stopRuntimePromise, telemetryTimer, sampling = false, started;
const posts = [], ownedBrowserProfiles = new Set();
const tables = ['tenants','memberships','accounts','schema_migrations','sqlite_sequence','reconciliation_baselines',
    'companies','parties','cash_accounts','products','documents','document_lines','payments','refunds','transfers',
    'stock_movements','stock_lines','orders','order_lines','order_events','order_event_lines','journals','journal_lines',
    'periods','period_close_reviews','proof_objects','reconciliations','reconciliation_events','audit','outbox','idempotency'];
result.snapshotTables = tables;
const actor = () => app.service.getUser(fixture.userId);
const read = async (resource, params = {}) => {
    const { id, ...query } = params;
    const path = resource === 'document' ? 'documents/' + encodeURIComponent(id) : resource;
    const response = await context.request.get(origin + '/api/companies/' + company.id + '/' + path + '?' + new URLSearchParams(query));
    assert.equal(response.status(), 200); return response.json();
};
let requestSerial = 0; const pendingRpc = new Map();
function rpc(kind, payload = {}) {
    const id = ++requestSerial;
    return new Promise((done, reject) => {
        const timer = setTimeout(() => { pendingRpc.delete(id); reject(Object.assign(Error('Owned application protocol timed out'), {code:'HOUR_APP_RPC_TIMEOUT'})); }, 20000);
        pendingRpc.set(id, {done, reject, timer});
        appHandle.channel.send({id, kind, ...payload}, error => { if (error) { clearTimeout(timer); pendingRpc.delete(id); reject(error); } });
    });
}
function procIdentity(pid) {
    const fields = readFileSync('/proc/' + pid + '/stat','utf8').split(') ').pop().split(' ');
    return {pid, ppid:Number(fields[1]), startTime:fields[19]};
}
const command = (action, input) => app.service.command(actor(), company.id, action, input, randomUUID());
const fingerprint = () => hash(JSON.stringify(Object.fromEntries(tables.map(name => {
    const s = readonlyDb.prepare('SELECT * FROM ' + name + ' ORDER BY rowid'); s.setReadBigInts(true);
    return [name, s.all()];
})), (_, value) => typeof value === 'bigint' ? value.toString() : value));
const ui = id => page.getByTestId(id);
const loaded = () => page.locator('#content .loading').waitFor({ state: 'hidden' });
const ready = async () => { await ui('nav-overview').waitFor(); await loaded(); };
async function closeDialog() { const dialog=page.locator('#detail-dialog'); if (await dialog.isVisible()) { await ui('detail-close').click(); await expect(dialog).toBeHidden(); } }
async function nav(name) { await closeDialog(); await ui('nav-' + name).click(); await loaded(); }
async function fill(form, values) {
    for (const [name, value] of Object.entries(values)) {
        const node = form.locator('[name="' + name + '"]').first();
        if (await node.evaluate(e => e.tagName === 'SELECT')) await node.selectOption(String(value));
        else await node.fill(String(value));
    }
}
function checkFailure() { if (firstFailure) throw firstFailure; }
async function unit(name, work) {
    checkFailure(); stage = name; const begin = performance.now(); let timer;
    try { return await Promise.race([work(), new Promise((_, reject) => {
        timer = setTimeout(() => reject(Object.assign(Error('Bounded work unit expired'), { code: 'SOAK_UNIT_TIMEOUT' })), 120000);
    })]); }
    finally { clearTimeout(timer); result.units.push({ name, epoch, durationMs: performance.now() - begin }); }
}
async function waitUntil(target) {
    while (performance.now() < target) {
        checkFailure(); await new Promise(done => setTimeout(done, Math.min(1000, target - performance.now())));
    }
    checkFailure();
}
const closedPort = port => new Promise(done => {
    const s = connect({ host: '127.0.0.1', port }); s.setTimeout(1000);
    s.once('connect', () => { s.destroy(); done(false); }); s.once('error', e => done(e.code === 'ECONNREFUSED'));
    s.once('timeout', () => { s.destroy(); done(false); });
});
function ownedSnapshot() {
    const states = observer.snapshot();
    for (const p of states) for (const match of (p.cmdline ?? '').matchAll(/--user-data-dir=(\/tmp\/playwright_chromiumdev_profile-[A-Za-z0-9]+)/g)) ownedBrowserProfiles.add(match[1]);
    const live = states.filter(p => p.pid !== appPid && !['Z','ENOENT','PID_REUSED'].includes(p.state));
    let rssBytes = 0;
    for (const p of live) {
        try { rssBytes += Number(readFileSync('/proc/' + p.pid + '/status', 'utf8').match(/^VmRSS:\s+(\d+)\s+kB$/m)?.[1] ?? 0) * 1024; }
        catch (e) { if (e.code !== 'ENOENT') throw e; }
    }
    return { liveCount: live.length, livePids: live.map(p => p.pid), childRssSumBytes: rssBytes };
}
async function sample() {
    if (sampling) return; sampling = true;
    try {
        const system = await sampleResources(), owned = ownedSnapshot(), memory = process.memoryUsage();
        const application = appHandle ? await rpc('memory') : null;
        if(application) { assert.equal(application.pid, appPid); assert.equal(procIdentity(appPid).startTime, appStartTime); }
        const dbBytes = dbPath ? await stat(dbPath).then(s => s.size).catch(() => 0) : 0;
        result.telemetry.push({ at: new Date().toISOString(), elapsedMs: started ? performance.now() - started : null,
            epoch, system, driverPid: process.pid, driverRssBytes: Number(readFileSync('/proc/self/status','utf8').match(/^VmRSS:\s+(\d+)\s+kB$/m)?.[1])*1024, driverRuntimeRssBytes: memory.rss, driverHeapUsedBytes: memory.heapUsed, application, ...owned, dbBytes });
    } catch (e) { firstFailure ??= Object.assign(Error('Telemetry observation failed'), { code: e.code ?? 'SOAK_TELEMETRY_FAILED' }); }
    finally { sampling = false; }
}
async function stopRuntime() {
    if (stopRuntimePromise) return stopRuntimePromise;
    stopRuntimePromise = (async () => {
        const port = appPort;
        const thisContext = context, thisBrowser = browser, thisHandle = appHandle;
        context = undefined; browser = undefined;
        if (thisContext) await thisContext.close(); if (thisBrowser) await thisBrowser.close();
        if (thisHandle) {
            await rpc('close'); const exit = await thisHandle.close;
            assert.equal(exit.code, 0); assert.equal(exit.signal, null); assert.equal(exit.errorCode, null);
            assert.equal(thisHandle.child.stdout.readableEnded, true); assert.equal(thisHandle.child.stderr.readableEnded, true);
            result.appClosures.push({identity:thisHandle.identity,exit,outEOF:true,errEOF:true}); appHandle = undefined;
        }
        const portAbsent = port ? await closedPort(port) : true;
        await new Promise(done => setTimeout(done, 300));
        const owned = ownedSnapshot();
        assert.equal(portAbsent, true); assert.equal(owned.liveCount, 0);
        result.reopens.push({ event: 'owned-runtime-closed', epoch, at: new Date().toISOString(), port, portAbsent, liveOwned: owned.liveCount });
    })();
    return stopRuntimePromise;
}
process.once('SIGTERM', () => {
    firstFailure ??= Object.assign(Error('Owned runner cancellation received'), { code: 'SOAK_CANCELLED' });
    stopRuntime().catch(() => {});
});
async function openRuntime() {
    checkFailure(); stopRuntimePromise = undefined; ++epoch;
    appHandle = spawnOwnedVerificationChild({name:'isolated-hour-application',exe:process.execPath,args:['test/support/isolated-hour-app.mjs']},{cwd:process.cwd(),env:{...process.env,NO_COLOR:'1'},ipc:true});
    appHandle.child.stdout.resume(); appHandle.child.stderr.on('data', bytes => { process.stderr.write(bytes); });
    appHandle.channel.onMessage(message => {
        const pending = pendingRpc.get(message.id); if (!pending) return;
        clearTimeout(pending.timer); pendingRpc.delete(message.id);
        if(message.error) pending.reject(Object.assign(Error('Owned app instrumentation failed'),{code:message.error})); else pending.done(message.value);
    });
    const protocolFail = error => { if (pendingRpc.size) firstFailure ??= error; for(const pending of pendingRpc.values()) { clearTimeout(pending.timer); pending.reject(error); } pendingRpc.clear(); };
    appHandle.channel.onFailure(protocolFail);
    appHandle.channel.onDisconnect(() => protocolFail(Object.assign(Error('Owned app channel closed'),{code:'HOUR_APP_DISCONNECTED'})));
    const opened = await rpc('open', {dbPath,proof:fixtureRootProof(dbPath)});
    appPid=opened.pid; appPort=opened.port; appStartTime=procIdentity(appPid).startTime;
    assert.equal(appPid,appHandle.identity.pid); assert.notEqual(appPid,process.pid); assert.equal(procIdentity(appPid).ppid,process.pid);
    result.applicationIdentities ??= []; result.applicationIdentities.push({...appHandle.identity,startTime:appStartTime,epoch});
    origin = 'http://127.0.0.1:' + appPort;
    const p = await import(pathToFileURL(resolve(runtime))); expect = p.expect;
    browser = await p.chromium.launch({ executablePath: resolve(executable), headless: true, chromiumSandbox: false });
    context = await browser.newContext({ viewport: { width: 1440, height: 1000 }, serviceWorkers: 'block', acceptDownloads: true });
    await context.route('**/*', route => {
        const url = route.request().url();
        if (url.startsWith(origin + '/') || url.startsWith('blob:' + origin + '/')) return route.continue();
        result.externalRequests.push(new URL(url).origin); return route.abort('internetdisconnected');
    });
    page = await context.newPage(); page.setDefaultTimeout(15000);
    page.on('pageerror', () => { firstFailure ??= Object.assign(Error('Unexpected page error'), { code: 'SOAK_PAGE_ERROR' }); });
    page.on('request', r => { if (r.method() === 'POST' && new URL(r.url()).pathname.startsWith('/api/companies/')) posts.push({ path: new URL(r.url()).pathname }); });
    await page.goto(origin + '/'); await ui('login-username').fill(fixture.input.username); await ui('login-password').fill(fixture.input.password);
    await ui('login-submit').click(); await ready();
    await appendFile(join(out, 'OWNERS.jsonl'), JSON.stringify({ epoch, at: new Date().toISOString(), driverPid: process.pid,
        fixtureDirectory: directory, applicationPid: appPid, applicationStartTime: appStartTime, port: appPort, observedOwned: observer.snapshot() }) + '\n', { mode: 0o600 });
    result.browserVersion = browser.version();
}
async function submit(form, path, { drop = false } = {}) {
    let record, used = false;
    const route = async r => {
        if (r.request().method() !== 'POST' || used) return r.continue(); used = true;
        record = { key: r.request().headers()['idempotency-key'], body: r.request().postDataJSON() };
        try {
            const response = await r.fetch(); assert.equal(response.status(), 201); const actual=await response.json(); record.result={id:actual.id,journalId:actual.journalId}; record.status = 201;
            if (drop) await r.abort('failed'); else await r.fulfill({ response });
        } catch (error) { firstFailure ??= Object.assign(Error('Actual financial route failed'),{code:'SOAK_ROUTE_FAILED'}); await r.abort().catch(()=>{}); }
    };
    await page.route(origin + path, route);
    try {
        await form.locator('[type="submit"]').click();
        if (drop) await expect(form.locator('.form-error')).toContainText('AMBIGUOUS_RESPONSE');
        else { await page.waitForFunction(() => [...document.querySelectorAll('form')].every(f => f.getAttribute('aria-busy') !== 'true')); await loaded(); }
        await expect.poll(() => record?.status, { timeout: 15000 }).toBe(201);
        if (!drop) {
            await expect(page.locator('#content .screen-error')).toHaveCount(0);
            // Production completes navigation before asynchronously loading this
            // actual committed source's detail. List readiness alone is insufficient.
            const dialog=page.locator('#detail-dialog'); await expect(dialog).toBeVisible();
            const detailId=path.endsWith('/transfers')?record.result.journalId:record.result.id;
            assert.ok(detailId); await expect(dialog).toContainText(detailId); await closeDialog();
        }
        return record;
    } finally { await page.unroute(origin + path, route); }
}
const prefix = () => '/api/companies/' + company.id;
async function document(kind, number) {
    await nav('documents'); const form = ui('document-form');
    await fill(form, { kind, number, partyId: (kind === 'sale' ? customer : supplier).id, date: '2026-10-10', dueDate: '2026-10-31' });
    await fill(form.locator('[data-line]').first(), { productId: product.id, description: 'Synthetic product line', quantity: kind === 'sale' ? '1' : '2', unitPrice: kind === 'sale' ? '30' : '10', taxRate: '0' });
    if (kind === 'sale') { await ui('add-document-line').click(); await fill(form.locator('[data-line]').nth(1), { description: 'Synthetic service line', quantity: '1', unitPrice: '10', taxRate: '0' }); }
    await submit(form, prefix() + '/documents');
    const matches = (await read('documents')).filter(d => d.number === number); assert.equal(matches.length, 1);
    return await read('document', { id: matches[0].id });
}
async function fulfillment(kind, doc, number) {
    await nav('stock'); await ui('stock-tab-fulfillment').click(); await loaded(); await ui('stock-fulfillment-kind').selectOption(kind); await loaded();
    await ui('stock-document').selectOption(doc.id); await loaded(); await fill(ui('stock-fulfillment-form'), { date: '2026-10-10', number });
    await ui('stock-quantity-' + doc.lines[0].id).fill(kind === 'receipt' ? '2' : '1');
    await submit(ui('stock-fulfillment-form'), prefix() + (kind === 'receipt' ? '/stock-receipts' : '/stock-deliveries'));
}
async function payment(doc, number) {
    await nav('payments'); await ui('payment-tab-payments').click(); await loaded(); const form = ui('payment-form');
    await form.locator('[name="documentId"]').selectOption(doc.id); await fill(form, { cashAccountId: bank.id, date: '2026-10-10', amount: doc.total, number });
    await submit(form, prefix() + '/payments');
}
async function oracle(n) {
    const [documents,payments,movements,transfers] = await Promise.all(['documents','payments','stock-movements','transfers'].map(resource=>read(resource)));
    for (const [rows, count, key] of [[documents,1+2*n,'number'],[payments,1+2*n,'number'],[movements,2*n,'number'],[transfers,n,'reference']]) {
        assert.equal(rows.length, count); assert.equal(new Set(rows.map(r => r.id)).size, count); assert.equal(new Set(rows.map(r => r[key])).size, count);
    }
    const expected = { bank: money(50000n + BigInt(n)*1500n), cash: money(BigInt(n)*500n), total: money(50000n + BigInt(n)*2000n), inventory: money(BigInt(n)*1000n), trial: money(100000n + BigInt(n)*15500n) };
    const [accounts,overview,inventory,trial] = await Promise.all(['cash-accounts','overview','inventory-overview','trial-balance'].map(resource=>read(resource)));
    assert.equal(accounts.find(a => a.id === bank.id).balance, expected.bank); assert.equal(accounts.find(a => a.id === cash.id).balance, expected.cash);
    assert.equal(overview.cashBalance, expected.total); assert.equal(overview.receivables, '0.00'); assert.equal(overview.payables, '0.00');
    assert.equal(inventory.inventoryValue, expected.inventory); assert.equal(inventory.rows[0].quantity, n + '.000'); assert.equal(inventory.rows[0].value, expected.inventory);
    assert.equal(trial.totalDebit, expected.trial); assert.equal(trial.totalCredit, expected.trial); assert.equal(trial.difference, '0.00');
    assert.equal((await read('integrity')).ok, true); assert.equal((await rpc('integrity')).ok,true);
    return { cycle: n, counts: { documents: documents.length, payments: payments.length, movements: movements.length, transfers: transfers.length }, ...expected };
}
async function csv(kind, n, expected) {
    await nav('reports'); await ui('report-' + (kind === 'trial-balance' ? 'trial' : 'cash')).click(); await loaded();
    if (kind === 'cash-ledger') { await page.locator('#reportId').selectOption(bank.id); await page.locator('[data-form="report-filter"] [type="submit"]').click(); await loaded(); }
    const before = fingerprint(); await expect(ui('csv-download')).toBeEnabled();
    const download = page.waitForEvent('download'), reply = page.waitForResponse(r => new URL(r.url()).pathname.endsWith('/' + kind + '/export.csv'));
    await ui('csv-download').click(); const [file, response] = await Promise.all([download, reply]); assert.equal(response.status(), 200); assert.equal(await file.failure(), null);
    const path = join(directory, 'current-export.csv'); await file.saveAs(path); const bytes = await readFile(path), rows = csvObjects(parseCsvBytes(bytes));
    assert.equal(bytes.length, Number(response.headers()['x-csv-bytes'])); assert.equal(hash(bytes), response.headers()['x-csv-sha256']);
    assert.equal(rows[0]['Şirket Kimliği'], company.id); assert.equal(rows[0]['Rapor'], kind);
    if (kind === 'trial-balance') {
        assert.equal(rows[0]['Genel Borç'], tr(expected.trial)); assert.equal(rows[0]['Genel Alacak'], tr(expected.trial)); assert.equal(rows[0]['Mizan Farkı'], '0,00');
        const summaries = rows.filter(r => r['Kayıt Türü'] === 'HESAP ÖZETİ');
        assert.equal(summaries.find(r => r['Hesap Kodu'] === '102')['Özet Bakiye'], tr(expected.bank));
        assert.equal(summaries.find(r => r['Hesap Kodu'] === '100')['Özet Bakiye'], tr(expected.cash));
        assert.equal(summaries.find(r => r['Hesap Kodu'] === '153')['Özet Bakiye'], tr(expected.inventory));
    } else { assert.equal(rows[0]['Son Bakiye'], tr(expected.bank)); assert.equal(rows.filter(r => r['Kayıt Türü'] === 'HAREKET').length, 1 + 3*n); }
    assert.equal(fingerprint(), before); result.exports.push({ cycle: n, kind, bytes: bytes.length, sha256: hash(bytes), rows: rows.length, actualNativeDownload: true, readOnly: true });
    await rm(path); await file.delete();
}
async function navigation(n, tick) {
    const before = fingerprint(), count = posts.length;
    if (pilot || tick % 3 === 0) { await page.reload(); await ready(); result.history.push({ cycle: n, kind: 'native-F5' }); }
    if (pilot || tick % 5 === 0) {
        await page.goto(origin + '/?soak-view=a'); await ready(); await page.goto(origin + '/?soak-view=b'); await ready();
        await page.goBack(); await ready(); assert.equal(new URL(page.url()).search, '?soak-view=a');
        await page.goForward(); await ready(); assert.equal(new URL(page.url()).search, '?soak-view=b'); result.history.push({ cycle: n, kind: 'native-Back-Forward' });
    }
    await nav('overview'); await expect(ui('metric-cashBalance')).toContainText(visibleMoney(money(50000n+BigInt(n)*2000n)));
    await nav('cash'); await expect(ui('cash-accounts-table')).toContainText(visibleMoney(money(50000n+BigInt(n)*1500n))); await expect(ui('cash-accounts-table')).toContainText(visibleMoney(money(BigInt(n)*500n)));
    await nav('cashflow'); await nav('parties'); await nav('overview'); assert.equal(posts.length, count); assert.equal(fingerprint(), before);
}
async function representativeRead(tick, expected) {
    const before=fingerprint(),count=posts.length,variant=(tick-1)%3;
    if(variant===0) {
        await nav('cashflow'); await fill(ui('cashflow-filter'),{referenceDate:'2026-10-11',horizonEnd:'2026-11-01'}); await ui('cashflow-apply').click();await loaded();await expect(ui('cashflow-reference-date')).toHaveValue('2026-10-11');
    } else if(variant===1) {
        await nav('stock');await ui('stock-tab-ledger').click();await loaded();await ui('stock-ledger-product').selectOption(product.id);await ui('stock-ledger-submit').click();await loaded();await expect(ui('stock-ledger-product')).toHaveValue(product.id);
    } else {
        await nav('reconciliations');await ui('reconciliation-kind').selectOption('cash');await loaded();await fill(ui('reconciliation-filter'),{targetId:bank.id,asOf:'2026-10-10'});await ui('reconciliation-preview-submit').click();await loaded();await expect(ui('reconciliation-target')).toHaveValue(bank.id);
        const preview=await read('reconciliation-preview',{kind:'cash',targetId:bank.id,asOf:'2026-10-10'});assert.equal(preview.balance,expected.bank);
    }
    assert.equal(posts.length,count);assert.equal(fingerprint(),before);result.workloads.push({tick,kind:['planning-dates','product-ledger','bank-reconciliation-preview'][variant],readOnly31Tables:true});
}
async function reopen(n, reason) {
    const before = fingerprint(), count = posts.length, begin = performance.now();
    await stopRuntime(); await openRuntime(); assert.equal(fingerprint(), before); assert.equal(posts.length, count); await oracle(n);
    await nav('cash'); await expect(ui('cash-accounts-table')).toContainText(visibleMoney(money(50000n+BigInt(n)*1500n)));
    result.reopens.push({ event: 'controlled-profile-reopened', reason, afterCycle: n, epoch, durationMs: performance.now()-begin, fingerprintUnchanged: true, freshLogin: true });
}
try {
    directory = await mkdtemp(join(tmpdir(), 'zentra-daily-soak-')); dbPath = join(directory, 'finance.sqlite'); fixture = prepareSingleUserProfile(dbPath);
    // Bootstrap only synthetic prerequisites; all 7 per-cycle subjects use UI.
    app = createApp({ dbPath, singleUser: true }); company = app.service.createCompany(actor(), { name: 'Synthetic real-time soak' }, randomUUID());
    customer = command('party.create', { code: 'SOAK-C', name: 'Synthetic customer', kind: 'customer' }); supplier = command('party.create', { code: 'SOAK-S', name: 'Synthetic supplier', kind: 'supplier' });
    bank = command('cash-account.create', { name: 'Synthetic bank', kind: 'bank' }); cash = command('cash-account.create', { name: 'Synthetic cash', kind: 'cash' }); product = command('product.create', { code: 'SOAK-P', name: 'Synthetic product', unit: 'adet' });
    const funding = command('document.post', { kind: 'sale', partyId: customer.id, number: 'SOAK-FUNDING', date: '2026-10-01', dueDate: '2026-10-31', lines: [{ description: 'Synthetic initial funding', quantity: '1', unitPrice: '500', taxRate: '0' }] });
    command('payment.post', { documentId: funding.id, cashAccountId: bank.id, date: '2026-10-01', amount: '500', number: 'SOAK-FUNDING-PAID' }); await app.close(); app = undefined; readonlyDb = new DatabaseSync(dbPath,{readOnly:true});
    await openRuntime(); await oracle(0); await sample(); telemetryTimer = setInterval(() => { void sample(); }, 5000);
    const driverIdentity = procIdentity(process.pid);
    const roles = {recordedAt:new Date().toISOString(),supervisorPid:process.ppid,driver:driverIdentity,application:{...procIdentity(appPid),ownedSpawn:appHandle.identity},browser:ownedSnapshot(),fixedPidRequiredForTimedWindow:true};
    await writeFile(join(out,'PID-ROLES.json'),JSON.stringify(roles,null,2)+'\n',{mode:0o600,flag:'wx'}); result.pidRoles=roles;
    started = performance.now(); result.observationStartedAt = new Date().toISOString();
    await writeFile(join(out, 'RUN-START.json'), JSON.stringify({ phase, at: result.observationStartedAt, monotonicMs: started, plannedWindowMs: windowMs, plannedTicks:ticks, plannedGrowthCycles:growthCycles, cadenceMs,appPid,driverPid:process.pid }, null, 2)+'\n', { mode: 0o600, flag: 'wx' });
    const span = ticks/3; let n=0;
    for (let i=0; i<ticks; ++i) {
        await waitUntil(started + i*cadenceMs); const begin = performance.now(), tick=i+1;
        const segment = i<span?'fixed-initial':i<2*span?'controlled-growth':'fixed-grown';
        const fixedBefore = fingerprint(), postBefore = posts.length;
        await unit('tick-'+tick, async () => {
            if(segment==='controlled-growth') {
                ++n; const buy = await document('purchase', 'SOAK-BUY-'+n); await fulfillment('receipt', buy, 'SOAK-RECEIPT-'+n);
                const sale = await document('sale', 'SOAK-SALE-'+n); await fulfillment('delivery', sale, 'SOAK-DELIVERY-'+n);
                await payment(buy, 'SOAK-BUY-PAID-'+n); await payment(sale, 'SOAK-SALE-PAID-'+n);
                await nav('cash'); await fill(ui('transfer-form'), { fromCashAccountId: bank.id, toCashAccountId: cash.id, date: '2026-10-10', amount: '5', reference: 'SOAK-TRANSFER-'+n });
                const lost=pilot||n%5===0,first=await submit(ui('transfer-form'),prefix()+'/transfers',{drop:lost});
                if(lost) {const before=fingerprint(),again=await submit(ui('transfer-form'),prefix()+'/transfers');assert.deepEqual(again,first);assert.equal(fingerprint(),before);result.replays.push({cycle:n,tick,sameKeyAndBody:true,singleSource:true,full31TableSnapshotUnchanged:true});}
            }
            const expected=await oracle(n); await csv('trial-balance',n,expected); await csv('cash-ledger',n,expected); await navigation(n,tick); await representativeRead(tick,expected); await oracle(n);
            if(segment!=='controlled-growth'){assert.equal(fingerprint(),fixedBefore);assert.equal(posts.length,postBefore);}
            const checkpoint={...expected,tick,segment,at:new Date().toISOString(),elapsedMs:performance.now()-started,scheduledStartMs:i*cadenceMs,startLagMs:begin-started-i*cadenceMs,durationMs:performance.now()-begin,posts:posts.length,epoch,appPid,driverPid:process.pid,businessFingerprint:fingerprint(),owned:ownedSnapshot()};
            assert.equal(posts.length,7*n+(pilot?n:Math.floor(n/5))); if(!pilot)assert.ok(checkpoint.durationMs<=cadenceMs);
            result.checkpoints.push(checkpoint);
            await writeFile(join(out,'CHECKPOINT-'+String(tick).padStart(2,'0')+'.json'),JSON.stringify(checkpoint,null,2)+'\n',{mode:0o600,flag:'wx'});
            console.log(JSON.stringify({tick,segment,elapsedSeconds:Math.round(checkpoint.elapsedMs/1000),growthCycle:n,counts:expected.counts,total:expected.total,appPid,driverPid:process.pid}));
        });
    }
    await waitUntil(started+windowMs); result.observationEndedAt=new Date().toISOString(); result.observedWindowMs=performance.now()-started;
    assert.ok(result.observedWindowMs>=windowMs); assert.equal(n,growthCycles);
    clearInterval(telemetryTimer); while(sampling)await new Promise(done=>setTimeout(done,50)); await sample();
    assert.equal(result.applicationIdentities.length,1); result.timedApplicationPidStable=true;
    await unit('post-window-profile-reopen',()=>reopen(n,'after-observation-integrity')); result.final=await oracle(n);
    assert.equal(result.externalRequests.length,0); checkFailure(); result.status='PASS';
} catch(error) {
    firstFailure ??= error; result.status='FAILED'; result.errors.push({stage,code:firstFailure.code??'SOAK_FAILED',message:firstFailure.code==='ERR_ASSERTION'?'Independent soak assertion failed':String(firstFailure.message).replace(/[a-f0-9]{48}/g,'[REDACTED_SYNTHETIC]')});
    if(started)result.failedElapsedMs=performance.now()-started;
} finally {
    clearInterval(telemetryTimer); while(sampling)await new Promise(done=>setTimeout(done,50));
    try { await stopRuntime(); } catch { result.errors.push({stage:'cleanup',code:'OWNED_RUNTIME_CLOSE_FAILED'}); }
    if(appHandle) { const receipt=await cancelOwnedVerificationChild(appHandle,{graceMs:10000,closeTimeoutMs:5000}); result.appEmergencyCancellation=receipt; appHandle=undefined; }
    if(readonlyDb)readonlyDb.close();
    if(directory)try { await rm(directory,{recursive:true,force:false}); } catch { result.errors.push({stage:'cleanup',code:'OWNED_FIXTURE_REMOVE_FAILED'}); }
    result.cleanup={observedOwned:observer.finish(),fixtureAbsent:directory?!existsSync(directory):null,browserProfiles:[...ownedBrowserProfiles].map(path=>({path,absent:!existsSync(path)})),processTreeCleanupProven:false};
    if(result.cleanup.observedOwned.live.length||result.cleanup.fixtureAbsent===false||result.cleanup.browserProfiles.some(p=>!p.absent))result.errors.push({stage:'cleanup',code:'OWNED_CLEANUP_INCOMPLETE'});
    if(result.errors.length)result.status='FAILED'; result.finishedAt=new Date().toISOString(); result.actualProcessSeconds=process.uptime();
    result.sourceAppSha256=hash(await readFile(new URL('../public/app.mjs',import.meta.url)));
    await writeFile(join(out,'RESULT.json'),JSON.stringify(result,null,2)+'\n',{mode:0o600,flag:'wx'});
    console.log(JSON.stringify({phase,status:result.status,ticks:result.checkpoints.length,observedWindowMs:result.observedWindowMs,errors:result.errors,result:join(out,'RESULT.json')}));
    process.exitCode=result.status==='PASS'?0:1;
}
