import {mkdtemp} from './support/fixture-paths.mjs';
// Optional real-browser acceptance for the capacity indicator, the product barcode field and the
// interop page (round 6). Like the other *-browser.mjs runs it needs an authorized read-only runtime:
//   PLAYWRIGHT_CORE_PATH=<playwright-core dir> [PLAYWRIGHT_EXECUTABLE_PATH=<chromium>] node test/capacity-interop-browser.mjs
import assert from 'node:assert/strict';
import {rm} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {pathToFileURL} from 'node:url';
import {createApp} from './support/fixture-server.mjs';

const runtimePath = process.env.PLAYWRIGHT_CORE_PATH, executablePath = process.env.PLAYWRIGHT_EXECUTABLE_PATH;
if (!runtimePath) throw new Error('Set PLAYWRIGHT_CORE_PATH to an existing authorized read-only browser runtime.');
const runtimeEntry = /\.m?js$/u.test(runtimePath) ? runtimePath : path.join(runtimePath, 'index.mjs');
const {chromium} = await import(pathToFileURL(runtimeEntry).href);
const directory = await mkdtemp(path.join(os.tmpdir(), 'finance-capacity-browser-'));
const app = createApp({dbPath: path.join(directory, 'finance.sqlite'), seed: true});
const checks = [];
let browser;
try {
  await new Promise((resolve, reject) => { app.server.once('error', reject); app.server.listen(0, '127.0.0.1', resolve); });
  const origin = 'http://127.0.0.1:' + app.server.address().port;
  browser = await chromium.launch({headless: true, ...(executablePath ? {executablePath} : {})});
  const context = await browser.newContext({baseURL: origin}), page = await context.newPage();
  const login = await context.request.post('/api/login', {headers: {Origin: origin}, data: {username: 'admin@demo.local', password: 'Demo-2026!'}});
  assert.equal(login.status(), 200);

  await page.goto('/');
  const indicator = page.locator('[data-testid="capacity-indicator"]');
  await indicator.waitFor({state: 'visible', timeout: 15000});
  assert.match(await indicator.innerText(), /Kapasite: %\d+ kullanıldı/); checks.push('capacity indicator shows the used percentage');
  const csp = []; page.on('console', m => { if (/Content Security Policy/u.test(m.text())) csp.push(m.text()); });
  assert.match(await page.locator('.capacity-bar span').evaluate(n => n.style.width), /^\d+%$/u); checks.push('bar width set through CSSOM (no inline style attribute)');

  await page.route('**/api/companies/*/capacity', route => route.fulfill({status: 200, contentType: 'application/json', body: JSON.stringify({percent: 86, warning: true, guidance: 'Kapasite dolmak üzere. Yapılacaklar: güncel bir yedek alın.'})}));
  await page.reload();
  await page.locator('.capacity-warning [data-testid="capacity-note"]').waitFor({state: 'visible', timeout: 15000});
  assert.match(await indicator.innerText(), /%86[\s\S]*yedek alın/); checks.push('above 80 % the indicator warns and says what to do');
  await page.unroute('**/api/companies/*/capacity');

  await page.locator('[data-page="stock"]').first().click();
  const barcode = page.locator('[data-testid="product-barcode"]');
  await barcode.waitFor({state: 'visible', timeout: 15000});
  await page.locator('[data-testid="product-code"]').fill('UI-BAR-1'); await page.locator('[data-testid="product-name"]').fill('Barkodlu UI ürünü');
  await barcode.fill('96385074'); await page.locator('[data-testid="product-submit"]').click();
  await page.waitForFunction(() => document.body.innerText.includes('UI-BAR-1'), null, {timeout: 15000});
  checks.push('product form accepts an optional GTIN barcode');

  await page.goto('/interop.html');
  await page.locator('#file:not([disabled])').waitFor({timeout: 15000});
  const upload = bundle => page.locator('#file').setInputFiles({name: 'bundle.json', mimeType: 'application/json', buffer: Buffer.from(JSON.stringify(bundle))});
  await upload({format: 'zentra-interop', version: 1, products: [{code: 'UI-INT-1', name: 'Arayüz ürünü', unit: 'adet', barcode: '4006381333931'}], salesDocuments: []});
  await page.locator('#preview:not([disabled])').click();
  await page.waitForFunction(() => document.getElementById('result').innerText.includes('1 oluşturulacak'), null, {timeout: 15000});
  await page.locator('#apply:not([disabled])').click();
  await page.waitForFunction(() => document.getElementById('status').innerText.startsWith('Uygulandı'), null, {timeout: 15000});
  checks.push('interop page previews and applies a barcode bundle');

  await upload({format: 'zentra-interop', version: 1, products: [{code: 'UI-INT-1', name: 'Arayüz ürünü', unit: 'adet', barcode: '036000291452'}], salesDocuments: []});
  await page.locator('#preview:not([disabled])').click();
  await page.waitForFunction(() => document.getElementById('status').innerText.includes('barkod çakışması'), null, {timeout: 15000});
  assert.equal(await page.locator('#apply').isDisabled(), true); checks.push('a barcode conflict is shown and apply stays disabled');

  const products = await (await context.request.get('/api/companies/demo-company/products')).json();
  const list = Array.isArray(products) ? products : products.products ?? products.rows ?? [];
  assert.equal(list.find(p => p.code === 'UI-INT-1')?.barcode, '4006381333931'); assert.equal(list.find(p => p.code === 'UI-BAR-1')?.barcode, '96385074');
  checks.push('stored barcodes are visible through the API');
  assert.deepEqual(csp, [], 'no CSP violations'); console.log(JSON.stringify({ok: true, checks}, null, 2));
} finally {
  try { await browser?.close(); } finally { try { await app.close(); } finally { await rm(directory, {recursive: true, force: true}); } }
}
