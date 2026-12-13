import assert from 'node:assert/strict';
import { browserArtifactDir } from './support/browser-artifacts.mjs';
import { mkdir, readFile, writeFile, rm } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { pathToFileURL } from 'node:url';
import { randomUUID, createHash } from 'node:crypto';
import { connect } from 'node:net';
import { mkdtemp } from './support/fixture-paths.mjs';
import { prepareSingleUserProfile } from './support/single-user-profile.mjs';
import { createApp } from '../src/server.mjs';
import { financialFingerprint } from './cashflow-helpers.mjs';
import { portableBrowserObserver } from './support/portable-browser-observer.mjs';

// Real local UI/API/SQLite, with a disposable synthetic profile. Delayed or
// dropped write replies follow real server commits; no fake success receipts.
const runtime = process.env.PLAYWRIGHT_CORE_PATH, executable = process.env.PLAYWRIGHT_EXECUTABLE_PATH;
const out = browserArtifactDir(process.env.COMPANY_PERIOD_ARTIFACTS, 'company-period-navigation');
if (!runtime || !executable) throw Error('Configure existing authorized Playwright and Chromium paths.');
process.umask(0o077); await mkdir(out, { recursive: false, mode: 0o700 });
const result = { scope: 'Synthetic localhost entry-form navigation, real local SQLite/API; listing-free behavior checks', checks: [], oldBugs: [], errors: [], externalRequests: [], posts: [] };
const observer = portableBrowserObserver(), releases = []; let app, browser, context, directory, origin, fixture, company;
const closedPort = port => new Promise(done => {
  const socket = connect({ host: '127.0.0.1', port }); socket.setTimeout(1000);
  socket.once('connect', () => { socket.destroy(); done(false); }); socket.once('error', error => done(error.code === 'ECONNREFUSED'));
  socket.once('timeout', () => { socket.destroy(); done(false); });
});
try {
  directory = await mkdtemp(join(tmpdir(), 'zentra-company-period-')); const dbPath = join(directory, 'finance.sqlite');
  fixture = prepareSingleUserProfile(dbPath); app = createApp({ dbPath, singleUser: true });
  const actor = app.service.getUser(fixture.userId); company = app.service.createCompany(actor, { name: 'Sentetik Günlük Form İncelemesi' }, randomUUID());
  const command = (action, input) => app.service.command(app.service.getUser(fixture.userId), company.id, action, input, randomUUID());
  const customer = command('party.create', { code: 'C-SETUP', name: 'Sentetik müşteri', kind: 'customer' });
  const supplier = command('party.create', { code: 'S-SETUP', name: 'Sentetik tedarikçi', kind: 'supplier' });
  const cashA = command('cash-account.create', { name: 'Sentetik banka A', kind: 'bank' }), cashB = command('cash-account.create', { name: 'Sentetik kasa B', kind: 'cash' });
  const product = command('product.create', { code: 'P-SETUP', name: 'Sentetik ürün', unit: 'adet' });
  const sale = command('document.post', { kind: 'sale', number: 'SYNTHETIC-FUND', partyId: customer.id, date: '2026-10-01', dueDate: '2026-10-31', lines: [{ description: 'Sentetik başlangıç kaynağı', quantity: '1', unitPrice: '100', taxRate: '0' }] });
  command('payment.post', { documentId: sale.id, cashAccountId: cashA.id, date: '2026-10-01', amount: '100', number: 'SYNTHETIC-FUND-PAID' });
  const otherCompany=app.service.createCompany(app.service.getUser(fixture.userId),{name:'Synthetic other company'},randomUUID());
  await new Promise((done, reject) => { app.server.once('error', reject); app.server.listen(0, '127.0.0.1', done); }); origin = 'http://127.0.0.1:' + app.server.address().port;
  const { chromium, expect } = await import(pathToFileURL(resolve(runtime)));
  browser = await chromium.launch({ executablePath: resolve(executable), headless: true, chromiumSandbox: false });
  context = await browser.newContext({ viewport: { width: 1440, height: 1000 }, serviceWorkers: 'block' });
  await context.route('**/*', route => { if (route.request().url().startsWith(origin + '/')) return route.continue(); result.externalRequests.push(new URL(route.request().url()).origin); return route.abort('internetdisconnected'); });
  const page = await context.newPage(); page.setDefaultTimeout(7000); page.on('pageerror', error => result.errors.push(error.message));
  const ui = id => page.getByTestId(id), detail = page.locator('#detail-dialog');
  const read = (resource, params = {}) => app.service.read(app.service.getUser(fixture.userId), company.id, resource, params);
  const fill = async (form, values) => { for (const [name, value] of Object.entries(values)) { const field = form.locator('[name="' + name + '"]').first(); if (await field.evaluate(node => node.tagName === 'SELECT')) await field.selectOption(value); else await field.fill(value); } };
  const close = async () => { if (await detail.isVisible()) await ui('detail-close').click(); };
  const nav = async name => { await close(); await ui('nav-' + name).click(); await page.locator('#content .loading').waitFor({ state: 'hidden' }); };
  await page.goto(origin); await ui('login-username').fill(fixture.input.username); await ui('login-password').fill(fixture.input.password); await ui('login-submit').click(); await ui('nav-overview').waitFor();
  await writeFile(join(out, 'OWNERS.json'), JSON.stringify({ driverPid: process.pid, fixtureDirectory: directory, serverPort: app.server.address().port, observedOwned: observer.snapshot() }, null, 2) + '\n', { mode: 0o600, flag: 'wx' });
  const dialogs=[];let discard=false;
  page.on('dialog',async d=>{dialogs.push(d.message());await(discard?d.accept():d.dismiss());});
  const values=form=>form.locator('input,select,textarea').evaluateAll(nodes=>nodes.filter(n=>n.name).map(n=>[n.name,n.value]));
  const count=type=>type==='company'?app.service.db.prepare('SELECT count(*) AS n FROM companies').get().n:read('periods').length;
  const audit=async()=>{discard=true;await close();if(await page.locator('#company-select').inputValue()!==company.id){await page.locator('#company-select').selectOption(company.id);await page.locator('#content .loading').waitFor({state:'hidden'});}await nav('audit');discard=false;await ui('company-form').waitFor();if(!await ui('period-create-panel').evaluate(n=>n.open))await ui('period-create-panel').locator('summary').click();};
  const fieldValues=type=>type==='company'?{name:'  SYNTHETIC-'+randomUUID()+'  '}:{reason:'  SYNTHETIC reason '+randomUUID()+'  '};
  const pathFor=type=>origin+(type==='company'?'/api/companies':'/api/companies/'+company.id+'/periods');
  const waitIdle=type=>page.waitForFunction(type=>document.querySelector('[data-form="'+type+'"]')?.getAttribute('aria-busy')!=='true',type);
  async function hold(type,{drop=false}={}){
    let release,entered;const held=new Promise(done=>{release=done;releases.push(done);}),fetched=new Promise(done=>{entered=done;});const path=pathFor(type);
    const handler=async route=>{if(route.request().method()!=='POST')return route.continue();try{result.posts.push({type,key:route.request().headers()['idempotency-key'],body:route.request().postDataJSON()});const response=await route.fetch();assert.equal(response.status(),201);entered();await held;if(drop)await route.abort('failed');else await route.fulfill({response});}catch(e){result.errors.push('transport:'+e.message);entered();await route.abort().catch(()=>{});}};
    await page.route(path,handler);return{release,fetched,path,dispose:()=>page.unroute(path,handler)};
  }
  const original=financialFingerprint(app.service);
  for(const type of ['company','period-create']){
    await audit();const form=ui(type+'-form');await fill(form,fieldValues(type));const before=await values(form),start=dialogs.length;
    await ui('nav-overview').click();assert.equal(dialogs.length,start+1);assert.deepEqual(await values(form),before);result.checks.push({name:type+'-cancel-menu-retains-raw-fields'});
    await page.locator('[data-action="refresh"]').first().click();assert.equal(dialogs.length,start+2);assert.deepEqual(await values(form),before);result.checks.push({name:type+'-cancel-refresh-retains-raw-fields'});
    await page.locator('[data-action="logout"]').first().click();assert.equal(dialogs.length,start+3);await expect(ui('nav-audit')).toBeVisible();assert.deepEqual(await values(form),before);result.checks.push({name:type+'-cancel-logout-retains-session-and-draft'});
    await page.locator('#company-select').selectOption(otherCompany.id);await expect(page.locator('#company-select')).toHaveValue(company.id);assert.equal(dialogs.length,start+4);assert.deepEqual(await values(form),before);result.checks.push({name:type+'-cancel-company-switch-retains-draft-and-scope'});
    assert.equal(financialFingerprint(app.service),original);discard=true;await ui('nav-overview').click();discard=false;await audit();assert.equal(await ui(type+'-form').locator('[name="'+(type==='company'?'name':'reason')+'"]').inputValue(),'');result.checks.push({name:type+'-explicit-discard-clean-reopen-no-write'});
  }
  for(const type of ['company','period-create']){
    await audit();const form=ui(type+'-form');await fill(form,fieldValues(type));const raw=await values(form),beforeCount=count(type),lost=await hold(type,{drop:true});
    await ui(type+'-submit').click();await lost.fetched;assert.equal(count(type),beforeCount+1);assert.ok(await form.locator('input,select,textarea').evaluateAll(nodes=>nodes.every(n=>n.disabled)));
    await form.evaluate(n=>n.requestSubmit());assert.equal(result.posts.filter(p=>p.type===type).length,1);result.checks.push({name:type+'-pending-lock-and-second-submit-no-new-post'});
    const committed=financialFingerprint(app.service),first=result.posts.at(-1);lost.release();await expect(form.getByTestId('form-error')).toContainText('AMBIGUOUS_RESPONSE');assert.deepEqual(await values(form),raw);await lost.dispose();result.checks.push({name:type+'-lost-real201-retains-fields-no-auto-retry'});
    const retry=await hold(type);await ui(type+'-submit').click();await retry.fetched;assert.deepEqual(result.posts.at(-1),first);const resumed=page.waitForResponse(r=>r.url()===retry.path&&r.request().method()==='POST'&&r.status()===201);retry.release();const receiptResponse=await resumed;await receiptResponse.finished();const receipt=await receiptResponse.json();if(type==='company')await expect(page.locator('#company-select')).toHaveValue(receipt.id);else await expect(detail).toBeVisible();await waitIdle(type);assert.equal(count(type),beforeCount+1);assert.equal(financialFingerprint(app.service),committed);await retry.dispose();result.checks.push({name:type+'-explicit-identical-key-body-single-record-replay'});
  }
  for(const type of ['company','period-create']){
    await audit();const other=type==='company'?'period-create':'company',form=ui(type+'-form'),otherForm=ui(other+'-form');await fill(form,fieldValues(type));await fill(otherForm,fieldValues(other));const otherBefore=await values(otherForm),prompts=dialogs.length,selected=await page.locator('#company-select').inputValue(),beforeCount=count(type);
    await ui(type+'-submit').click();await waitIdle(type);assert.equal(count(type),beforeCount+1);assert.equal(dialogs.length,prompts+1);assert.deepEqual(await values(otherForm),otherBefore);assert.equal(await page.locator('#company-select').inputValue(),selected);await expect(page.locator('#toast')).toContainText(type==='company'?'çalışma kapsamı değiştirilmedi':'görünüm yenilenmedi');assert.equal(await form.locator('[name="'+(type==='company'?'name':'reason')+'"]').inputValue(),'');result.checks.push({name:type+'-owned-save-resets-only-saved-form-keeps-other-draft-and-company-scope'});
  }
  for(const type of ['company','period-create'])for(const drop of [false,true]){
    await audit();const form=ui(type+'-form');await fill(form,fieldValues(type));const beforeCount=count(type),pending=await hold(type,{drop});await ui(type+'-submit').click();await pending.fetched;assert.equal(count(type),beforeCount+1);
    await nav('cash');await fill(ui('cash-account-form'),{name:'SYNTHETIC newer draft '+type+' '+drop});const before=await values(ui('cash-account-form')),committed=financialFingerprint(app.service),selected=await page.locator('#company-select').inputValue(),toast=await page.locator('#toast').textContent();
    const received=drop?page.waitForEvent('requestfailed',{predicate:req=>req.url()===pending.path&&req.method()==='POST'}):page.waitForResponse(r=>r.url()===pending.path&&r.request().method()==='POST'&&r.status()===201);pending.release();const response=await received;if(!drop)await response.finished();await page.evaluate(()=>new Promise(done=>setTimeout(done,150)));
    assert.deepEqual(await values(ui('cash-account-form')),before);assert.equal(await page.locator('#company-select').inputValue(),selected);assert.equal(await page.locator('#toast').textContent(),toast);assert.equal(count(type),beforeCount+1);assert.equal(financialFingerprint(app.service),committed);await pending.dispose();result.checks.push({name:type+'-late-'+(drop?'lost-reply':'real201')+'-cannot-replace-new-page-draft-or-company-scope'});
  }
  await audit();await fill(ui('company-form'),fieldValues('company'));const beforeCompany=count('company'),listPath=origin+'/api/companies';
  const failedList=async route=>route.request().method()==='GET'?route.abort('failed'):route.continue();await page.route(listPath,failedList);await ui('company-submit').click();await expect(ui('company-form').getByTestId('form-error')).toContainText('NETWORK_ERROR');await waitIdle('company');assert.equal(count('company'),beforeCompany+1);assert.equal(await ui('company-form').locator('[name="name"]').inputValue(),'');await expect(page.locator('#toast')).toContainText('Yeni şirket oluşturuldu. Şirket listesi yenilenemedi');assert.equal(await page.locator('#company-select').inputValue(),company.id);await page.unroute(listPath,failedList);result.checks.push({name:'company-real-commit-followed-by-GET-failure-reports-save-clean-form-no-scope-mutation'});
  assert.deepEqual(result.externalRequests,[]);assert.deepEqual(result.errors,[]);result.status='PASS';

} catch (error) { result.status = 'FAILED'; result.errors.push(String(error.stack ?? error)); }
finally {
  releases.forEach(release => release());
  if (context) try { await context.close(); } catch (error) { result.errors.push(error.message); }
  if (browser) try { await browser.close(); } catch (error) { result.errors.push(error.message); }
  const port = app?.server.address()?.port;
  if (app) try { await app.close(); } catch (error) { result.errors.push(error.message); }
  result.serverPortClosed = port ? await closedPort(port) : null;
  if (directory) try { await rm(directory, { recursive: true, force: false }); } catch (error) { result.errors.push(error.message); }
  await new Promise(done => setTimeout(done, 300));
  result.cleanup = { observedOwned: observer.finish(), serverListening: app?.server.listening ?? false, processTreeCleanupProven: false, privateFixtureDeleted: directory ? await import('node:fs').then(({ existsSync }) => !existsSync(directory)) : null };
  if (result.cleanup.observedOwned.live.length || result.cleanup.serverListening || result.serverPortClosed === false || result.cleanup.privateFixtureDeleted === false) result.errors.push('OWNED_CLEANUP_INCOMPLETE');
  result.sourceAppSha256 = createHash('sha256').update(await readFile(new URL('../public/app.mjs', import.meta.url))).digest('hex');
  await writeFile(join(out, 'RESULT.json'), JSON.stringify(result, null, 2) + '\n', { mode: 0o600, flag: 'wx' });
  console.log(JSON.stringify({ status: result.status, oldBugs: result.oldBugs.length, checks: result.checks.length, errors: result.errors.length, result: join(out, 'RESULT.json') }));
  process.exitCode = result.errors.length ? 1 : 0;
}
