import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, writeFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { randomUUID, createHash } from 'node:crypto';
import { parseCsvBytes, csvObjects, sha256Bytes } from './csv-helpers.mjs';

// All new users, grants, revokes, password changes and session boundaries below
// originate in visible app controls. FinanceService calls are read-only oracles.
// Root runs this helper in a fresh app, preserving the existing signin limits.
export async function runAccessRegressions({ page, service, artifacts, mark, progress, ui, nav, fill, until, close }) {
  const regressions = [], files = [], loginUsers = [], secretKeys = [], nativeDownloads = [];
  const dialog = page.locator('#detail-dialog'), runId = randomUUID();
  const downloadDirectory = await mkdtemp(path.join(os.tmpdir(), 'finance-access-download-'));
  const outputDirectory = path.join(artifacts, 'access-downloads', runId); await mkdir(outputDirectory, { recursive: true });
  const firstPassword = 'Synthetic-UI-Access-2026!', ownPassword = 'Synthetic-UI-Own-2026!', resetPassword = 'Synthetic-UI-Reset-2026!';
  const adminPassword = 'Synthetic-UI-Recovery-2026!', secrets = [firstPassword, ownPassword, resetPassword, adminPassword];
  const financialTables = ['documents','document_lines','journals','journal_lines','payments','refunds','orders','order_events','stock_movements','stock_lines'];
  const financialCounts = () => Object.fromEntries(financialTables.map(table => [table, service.db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get().n]));
  const initialCounts = financialCounts();
  const admin = () => service.getUser('admin-user');
  const roster = () => service.accessRead(admin());
  const current = id => roster().users.find(user => user.id === id);
  const events = id => roster().events.filter(event => event.targetUserId === id);
  const requestObserver = request => {
    if (request.method() === 'POST' && new URL(request.url()).pathname === '/api/login') {
      const body = request.postDataJSON(); loginUsers.push(body.username);
      // Passwords remain local test variables; request bodies are not saved.
    }
  };
  const downloadObserver = download => nativeDownloads.push(download.suggestedFilename());
  page.on('request', requestObserver); page.on('download', downloadObserver);
  let target, recovery;
  async function login(username, password, expectedPage = 'overview') {
    await ui('login-form').waitFor({ state: 'visible' });
    await until(async () => await ui('login-submit').isEnabled() && await ui('login-username').isEnabled() && await ui('login-password').isEnabled(), 'access login controls editable');
    await ui('login-username').fill(username); await ui('login-password').fill(password); await ui('login-submit').click();
    await ui(expectedPage === 'access' ? 'access-roster' : expectedPage === 'account' ? 'account-password-form' : 'overview').waitFor({ state: 'visible' });
    assert.equal(loginUsers.at(-1), username, 'actual submitted username matches the selected local account');
  }
  async function logout() {
    await close(); await page.locator('[data-action="logout"]').filter({ visible: true }).first().click();
    await ui('login-form').waitFor({ state: 'visible' });
    await until(() => ui('login-submit').isEnabled(), 'actual logout completes before next login');
  }
  async function access() { await close(); await nav('access'); await ui('access-roster').waitFor({ state: 'visible' }); }
  async function visibleError(form, code) {
    await until(async () => (await form.locator('.form-error').innerText()).includes(code), `access visible ${code}`);
    assert.equal(await form.locator('[type="submit"]').isEnabled(), true, 'failed form can be corrected or safely retried');
  }
  async function storageSafe() {
    const storage = await page.evaluate(() => ({ local: { ...localStorage }, session: { ...sessionStorage }, url: location.href }));
    const serialized = JSON.stringify(storage);
    const credentials = service.db.prepare('SELECT password_salt,password_hash FROM users').all();
    for (const secret of [...secrets, ...secretKeys, ...secrets.map(value => createHash('sha256').update(value).digest('hex')),
      ...credentials.flatMap(value => [value.password_salt, value.password_hash])])
      assert.equal(serialized.includes(secret), false, 'persistent browser state and URL contain no credential, derived commitment or secret retry key');
    return { localEntryCount: Object.keys(storage.local).length, sessionEntryCount: Object.keys(storage.session).length, leakedSecrets: false };
  }
  async function createUser(username, name, password, role = 'viewer') {
    await access(); const form = ui('access-create-form');
    await fill(form, { username, name, password, role, reason: 'Synthetic visible local user creation' });
    await ui('access-create-submit').click(); await ui('access-event-detail').waitFor({ state: 'visible' });
    const found = roster().users.filter(user => user.username === username); assert.equal(found.length, 1);
    assert.ok((await ui('access-event-detail').innerText()).includes(username)); await close(); return found[0];
  }
  async function action(id, kind, values, { self = false } = {}) {
    await access(); await ui(`access-user-${id}`).click(); await ui('access-user-detail').waitFor({ state: 'visible' });
    const button = kind === 'update' ? 'access-edit' : `access-${kind}`;
    await ui(button).click(); const form = ui(`access-${kind}-form`); await form.waitFor({ state: 'visible' });
    assert.equal(await form.getAttribute('data-id'), id);
    await fill(form, { ...values, reason: 'Synthetic visible access ' + kind });
    await ui(`access-${kind}-submit`).click();
    if (self) await ui('login-form').waitFor({ state: 'visible' });
    else { await ui('access-event-detail').waitFor({ state: 'visible' }); await close(); }
    return current(id);
  }
  async function download(resource, report, label) {
    const event = page.waitForEvent('download', { timeout: 10000 });
    await ui('csv-download').click(); const file = await event, filename = file.suggestedFilename();
    assert.equal(filename, `${resource}_${report.companyId}_${report.asOf ?? 'all'}.csv`);
    const temporary = path.join(downloadDirectory, `${files.length}-${label}.csv`); await file.saveAs(temporary);
    assert.equal(await file.failure(), null); const bytes = await readFile(temporary), records = parseCsvBytes(bytes), rows = csvObjects(records), metadata = rows[0];
    assert.equal(metadata['CSV Profili'], 'FA-CSV-1'); assert.equal(metadata['Şirket Kimliği'], report.companyId);
    assert.equal(metadata['Rapor'], resource); assert.equal(metadata['Rapor Anlık Görüntüsü'], report.snapshotId);
    assert.equal(metadata['Finans Tarihi Kesiti'], report.asOf ?? 'all');
    const rawMoney = value => value.replace(/^\t/, '').replace(',', '.');
    if (resource === 'cash-ledger') {
      assert.equal(metadata['Kasa/Banka Kimliği'], 'demo-bank'); assert.equal(rawMoney(metadata['Son Bakiye']), '20000.00');
      assert.deepEqual(rows.slice(1).map(row => [row['Kaynak Kimliği'], row['Fiş Kimliği'], rawMoney(row['Hareket Borç']), rawMoney(row['Hareket Alacak'])]),
        report.rows.map(row => [row.sourceId, row.journalId, row.debit, row.credit]));
      assert.ok(rows.some(row => row['Fiş Kimliği'] === 'demo-opening-journal'));
    } else {
      assert.equal(rawMoney(metadata['Genel Borç']), report.totalDebit); assert.equal(rawMoney(metadata['Genel Alacak']), report.totalCredit);
      assert.equal(rawMoney(metadata['Mizan Farkı']), '0.00');
      assert.deepEqual(rows.filter(row => row['Kayıt Türü'] === 'KAYNAK HAREKETİ').map(row => [row['Hesap Kodu'], row['Kaynak Kimliği'], row['Fiş Kimliği'], rawMoney(row['Hareket Borç']), rawMoney(row['Hareket Alacak'])]),
        report.rows.flatMap(account => account.sources.map(row => [account.accountCode, row.sourceId, row.journalId, row.debit, row.credit])));
    }
    const artifactName = `${files.length}-${label}.csv`; await writeFile(path.join(outputDirectory, artifactName), bytes, { flag: 'wx' });
    files.push({ label, filename, report: resource, companyId: report.companyId, snapshotId: report.snapshotId, byteLength: bytes.length,
      sha256: sha256Bytes(bytes), artifact: `access-downloads/${runId}/${artifactName}` });
    await until(() => ui('csv-download').isEnabled(), 'access native CSV completes');
  }
  try {
    progress('access-admin-create-and-memory-retry'); await login('admin@demo.local', 'Demo-2026!'); await access();
    const beforeUsers = roster().users.length, beforeEvents = roster().events.length;
    const pattern = '**/api/access/users'; let first = true, originalStatus;
    const routeHandler = async route => {
      if (route.request().method() !== 'POST') return route.continue();
      const body = route.request().postDataJSON(); assert.equal(body.password, firstPassword);
      secretKeys.push(route.request().headers()['idempotency-key']);
      if (!first) return route.continue(); first = false;
      const response = await route.fetch(); originalStatus = response.status(); assert.equal(originalStatus, 201);
      const headers = response.headers(); delete headers['content-length']; delete headers['content-encoding'];
      await route.fulfill({ status: 201, headers, body: '{malformed-access-receipt' });
    };
    await page.route(pattern, routeHandler);
    try {
      const form = ui('access-create-form'); await fill(form, { username: 'access-ui-member@test.local', name: 'Synthetic UI local member',
        role: 'viewer', password: firstPassword, reason: 'Synthetic visible local user creation' });
      await ui('access-create-submit').click(); await visibleError(form, 'AMBIGUOUS_RESPONSE');
      assert.equal(roster().users.length, beforeUsers + 1); assert.equal(roster().events.length, beforeEvents + 1);
      const beforeRetry = service.db.prepare('SELECT COUNT(*) AS n FROM access_receipts').get().n;
      await storageSafe(); await ui('access-create-submit').click(); await ui('access-event-detail').waitFor({ state: 'visible' });
      assert.equal(secretKeys.length, 2); assert.equal(secretKeys[0], secretKeys[1], 'unchanged secret form safely retries exact same key in memory');
      assert.equal(service.db.prepare('SELECT COUNT(*) AS n FROM access_receipts').get().n, beforeRetry);
      assert.equal(roster().users.length, beforeUsers + 1); assert.equal(roster().events.length, beforeEvents + 1);
      target = roster().users.find(user => user.username === 'access-ui-member@test.local'); assert.ok(target);
      const event = events(target.id)[0]; assert.equal(event.nextRevision, '0'); assert.ok((await ui('access-event-detail').innerText()).includes(event.id));
      await close();
    } finally { await page.unroute(pattern, routeHandler); }
    const duplicate = ui('access-create-form'); await fill(duplicate, { username: target.username, name: target.name, role: 'viewer', password: firstPassword, reason: 'Synthetic visible duplicate rejected' });
    await ui('access-create-submit').click(); await visibleError(duplicate, 'DUPLICATE'); assert.equal(roster().users.length, beforeUsers + 1);
    await access(); await ui('access-user-admin-user').click(); await ui('access-edit').click();
    const lastAdminForm = ui('access-update-form'); await fill(lastAdminForm, { role: 'viewer', reason: 'Synthetic last administrator protection' });
    await ui('access-update-submit').click(); await visibleError(lastAdminForm, 'LAST_ADMIN'); await close();
    assert.equal(current('admin-user').role, 'admin'); await storageSafe();
    regressions.push({ name: 'visible create, malformed receipt same-key memory retry, duplicate and last-admin protection', targetUserId: target.id, eventId: events(target.id)[0].id, originalStatus, exactSameKey: true });
    mark('Access UI creates one local user through a malformed receipt retry; secret state stays out of storage and last admin remains protected');

    progress('access-zero-member-own-password-and-sessions'); await logout(); await login(target.username, firstPassword, 'account');
    assert.equal(await ui('account-no-membership').isVisible(), true); assert.equal(await ui('company-select').isDisabled(), true);
    for (const name of ['access','overview','documents','reports','stock']) assert.equal(await ui(`nav-${name}`).count(), 0);
    await fill(ui('account-password-form'), { currentPassword: 'Wrong-Synthetic-Proof-2026!', password: ownPassword });
    await ui('account-password-submit').click(); await visibleError(ui('account-password-form'), 'CURRENT_PASSWORD_INVALID'); assert.equal(current(target.id).revision, '0');
    await fill(ui('account-password-form'), { currentPassword: firstPassword, password: ownPassword });
    await ui('account-password-submit').click(); await ui('login-form').waitFor({ state: 'visible' }); assert.equal(current(target.id).revision, '1');
    await login(target.username, ownPassword, 'account'); await ui('account-sessions-submit').click(); await ui('login-form').waitFor({ state: 'visible' });
    assert.equal(current(target.id).revision, '2'); await login(target.username, ownPassword, 'account'); await storageSafe();
    regressions.push({ name: 'zero-member own account, current-password rejection, password change and all-session revoke', targetUserId: target.id, revision: '2', financialNavigation: false });
    mark('A zero-member user sees only their own account and reauthenticates after password change and session revocation');

    progress('access-membership-role-active-reset-and-native-export'); await logout(); await login('admin@demo.local', 'Demo-2026!');
    await action(target.id, 'membership', { companyId: 'demo-company', granted: 'true' }); assert.deepEqual(current(target.id).companyIds, ['demo-company']);
    await action(target.id, 'update', { name: 'Synthetic UI accountant', role: 'accountant', active: 'true' }); assert.equal(current(target.id).role, 'accountant');
    await action(target.id, 'update', { name: 'Synthetic UI accountant', role: 'accountant', active: 'false' }); assert.equal(current(target.id).active, false);
    await action(target.id, 'update', { name: 'Synthetic UI accountant', role: 'accountant', active: 'true' }); assert.equal(current(target.id).active, true);
    const resetPattern = `**/api/access/users/${target.id}/password`; let resetRequests = 0, resetStatus;
    const resetHandler = async route => {
      resetRequests++; secretKeys.push(route.request().headers()['idempotency-key']);
      const response = await route.fetch(); resetStatus = response.status(); assert.equal(resetStatus, 201);
      const headers = response.headers(); delete headers['content-length']; delete headers['content-encoding'];
      await route.fulfill({ status: 201, headers, body: '{}' });
    };
    await page.route(resetPattern, resetHandler);
    try {
      await access(); await ui(`access-user-${target.id}`).click(); await ui('access-password-reset').click();
      await fill(ui('access-password-reset-form'), { password: resetPassword, reason: 'Synthetic visible ambiguous reset' });
      await ui('access-password-reset-submit').click(); await visibleError(ui('access-password-reset-form'), 'AMBIGUOUS_RESPONSE');
      assert.equal(current(target.id).revision, '7'); await storageSafe();
      await page.reload({ waitUntil: 'networkidle' }); await ui('overview').waitFor({ state: 'visible' }); await access();
      assert.equal(resetRequests, 1, 'refresh does not recover or resubmit a secret retry record');
      assert.equal(await ui('access-password').inputValue(), ''); assert.equal(await ui('access-reset-password').count(), 0); await storageSafe();
      const resetEvent = events(target.id).find(event => event.action === 'user.password.reset'); await ui(`access-event-${resetEvent.id}`).click();
      assert.ok((await ui('access-event-detail').innerText()).includes(target.username)); await close();
    } finally { await page.unroute(resetPattern, resetHandler); }
    await logout(); await login(target.username, resetPassword); assert.equal(await ui('nav-access').count(), 0);
    assert.deepEqual(await ui('company-select').locator('option').evaluateAll(options => options.map(option => option.value)), ['demo-company']);
    await nav('documents'); assert.equal(await ui('document-submit').isEnabled(), true, 'accountant role has finance write controls after explicit grant');
    await nav('reports'); await ui('report-cash').click(); await until(() => ui('csv-download').isEnabled(), 'granted accountant cash CSV available');
    await page.locator('#reportId').selectOption('demo-bank'); await page.locator('[data-form="report-filter"] [type="submit"]').click();
    await until(() => ui('csv-download').isEnabled(), 'explicit bank report loaded');
    await download('cash-ledger', service.read(service.getUser(target.id), 'demo-company', 'cash-ledger', { cashAccountId: 'demo-bank' }), 'granted-member-cash');
    await logout(); await login('admin@demo.local', 'Demo-2026!');
    await action(target.id, 'membership', { companyId: 'demo-company', granted: 'false' });
    await action(target.id, 'update', { name: 'Synthetic UI viewer without membership', role: 'viewer', active: 'true' });
    await logout(); await login(target.username, resetPassword, 'account'); assert.equal(await ui('account-no-membership').isVisible(), true); assert.equal(await ui('nav-reports').count(), 0);
    await logout(); await login('admin@demo.local', 'Demo-2026!');
    regressions.push({ name: 'explicit grant/revoke, role and active state, reset after ambiguous response reload and real authorized finance download', targetUserId: target.id, revision: '9', resetStatus, resetRequests, files: files.slice() });
    mark('Admin UI grants and removes finance membership, changes role/activity and resets a password; authorized native cash CSV retains exact sources');

    progress('access-zero-member-administrator-self-recovery'); recovery = await createUser('access-ui-admin@test.local', 'Synthetic zero-member UI administrator', adminPassword, 'admin');
    await logout(); await login(recovery.username, adminPassword, 'access');
    assert.equal(await ui('company-select').isDisabled(), true); assert.equal(await ui('nav-account').isVisible(), true); assert.equal(await ui('nav-overview').count(), 0);
    assert.equal(await ui('access-user-admin-user').isVisible(), true, 'same-tenant management roster is available without finance membership');
    await action(recovery.id, 'membership', { companyId: 'demo-company', granted: 'true' }, { self: true }); assert.equal(current(recovery.id).revision, '1');
    await login(recovery.username, adminPassword); assert.equal(await ui('nav-access').isVisible(), true);
    await nav('reports'); await ui('report-trial').click(); await until(() => ui('csv-download').isEnabled(), 'recovered admin trial CSV ready');
    await download('trial-balance', service.read(service.getUser(recovery.id), 'demo-company', 'trial-balance'), 'recovered-admin-trial');
    assert.equal(service.read(service.getUser(recovery.id), 'demo-company', 'overview').cashBalance, '20000.00');
    await storageSafe(); regressions.push({ name: 'zero-member administrator sees only authorized management and explicitly repairs own membership', targetUserId: recovery.id, revision: '1', file: files.at(-1) });
    mark('A zero-member admin repairs their own explicit membership and exports a native balanced trial report after reauthentication');

    progress('access-late-roster-after-logout'); await logout(); await login('admin@demo.local', 'Demo-2026!');
    let release, ready, heldStatus, heldRequest, routeOutcome, requestOutcome, requestFailureText;
    const gate = new Promise(resolve => { release = resolve; }), started = new Promise(resolve => { ready = resolve; });
    const requestFinished = request => { if (request === heldRequest) requestOutcome = 'finished'; };
    const requestFailed = request => { if (request === heldRequest) { requestOutcome = 'cancelled'; requestFailureText = request.failure()?.errorText; } };
    page.on('requestfinished', requestFinished); page.on('requestfailed', requestFailed);
    const accessPattern = '**/api/access';
    const heldHandler = async route => {
      heldRequest = route.request();
      const response = await route.fetch(); heldStatus = response.status(); assert.equal(heldStatus, 200); ready(); await gate;
      try { await route.fulfill({ response }); routeOutcome = 'fulfilled'; }
      catch (error) { if (!/already handled|cancel|closed|disposed/i.test(error.message)) throw error; routeOutcome = 'cancelled'; }
    };
    await page.route(accessPattern, heldHandler);
    try {
      await ui('nav-access').click(); await started;
      await page.locator('[data-action="logout"]').filter({ visible: true }).first().click(); await ui('login-form').waitFor({ state: 'visible' });
      await until(() => ui('login-submit').isEnabled(), 'late roster logout completed'); release();
      await until(() => Boolean(routeOutcome && requestOutcome), 'exact held roster request completes or explicitly cancels after logout');
      if (requestOutcome === 'cancelled') assert.match(requestFailureText ?? '', /abort|cancel|closed/i, 'only an explicit boundary cancellation may replace delivery');
      await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
      assert.equal(await ui('login-form').isVisible(), true); assert.equal(await ui('access-roster').count(), 0); assert.equal(await ui('access-user-detail').count(), 0);
    } finally {
      release(); await page.unroute(accessPattern, heldHandler);
      page.off('requestfinished', requestFinished); page.off('requestfailed', requestFailed);
    }
    await login('admin@demo.local', 'Demo-2026!'); await access(); assert.equal(await ui('access-user-admin-user').isVisible(), true);
    assert.deepEqual(financialCounts(), initialCounts); assert.equal(service.read(admin(), 'demo-company', 'overview').cashBalance, '20000.00');
    assert.equal(service.verifyAll().ok, true); const storage = await storageSafe();
    assert.equal(files.length, 2); assert.equal(nativeDownloads.length, 2); assert.ok(loginUsers.length < 20, 'access workflow respects unchanged signin limit');
    regressions.push({ name: 'held authenticated roster cannot cross logout boundary, safe fresh reauth and unchanged financial sources', heldStatus, routeOutcome, requestOutcome, loginAttempts: loginUsers.length, storage });
    mark('A delayed management response cannot restore data after logout; fresh login, secrets isolation and all financial sources remain valid');
    return { regressions, files, nativeDownloadCount: files.length, loginAttempts: loginUsers.length,
      captureScreenshots: async capture => {
        const screenshots = []; await access(); screenshots.push(await capture('access-roster-desktop.png'));
        const event = events(target.id).find(item => item.action === 'user.password.reset'); await ui(`access-event-${event.id}`).click();
        await ui('access-event-detail').waitFor({ state: 'visible' }); screenshots.push(await capture('access-event-source-desktop.png')); await close();
        await nav('account'); await ui('account-password-form').waitFor({ state: 'visible' }); screenshots.push(await capture('access-own-account-desktop.png'));
        await nav('overview'); await ui('overview').waitFor({ state: 'visible' }); return screenshots;
      } };
  } finally {
    page.off('request', requestObserver); page.off('download', downloadObserver);
    assert.equal(path.dirname(path.resolve(downloadDirectory)), path.resolve(os.tmpdir())); assert.ok(path.basename(downloadDirectory).startsWith('finance-access-download-'));
    await rm(downloadDirectory, { recursive: true, force: true });
  }
}
