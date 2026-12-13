// Business setup and mutations in this acceptance workflow use visible UI controls.
// Service reads below are independent assertions after a UI-originated operation.
import assert from 'node:assert/strict';
import { runClosureUiChecks } from './closure-ui.mjs';
import { runCsvUiChecks } from './csv-ui.mjs';
import { runStockRegressions } from './stock-ui.mjs';
import { runReturnsRegressions } from './returns-ui.mjs';
import { runOrdersRegressions } from './orders-ui.mjs';

const displayMoney = value => String(value).replace('.', ',').replace(/\B(?=(\d{3})+(?!\d))/g, '.');
const cents = text => BigInt(text.trim().replace(/\./g, '').replace(',', '').replace(/[^\d-]/g, ''));

export async function runFinanceUiWorkflow({ page, service, artifacts, mark, progress }) {
  const ui = name => page.locator(`[data-testid="${name}"], #${name}`).first();
  const dialog = page.locator('#detail-dialog');
  const reviewRegressions = [];
  const admin = service.authenticate('admin@demo.local', 'Demo-2026!');
  let companyId;
  const read = (resource, params = {}) => service.read(admin, companyId, resource, params);
  async function until(predicate, label, timeout = 10000) {
    const end = Date.now() + timeout;
    while (Date.now() < end) {
      if (await predicate()) return;
      await new Promise(resolve => setTimeout(resolve, 40));
    }
    throw new Error(`UI assertion timed out: ${label}`);
  }
  async function fill(form, values) {
    for (const [name, value] of Object.entries(values)) {
      const field = form.locator(`[name="${name}"]`).first();
      if (await field.evaluate(element => element.tagName === 'SELECT')) await field.selectOption(value);
      else await field.fill(value);
    }
  }
  async function selectNamed(field, token) {
    const options = await field.locator('option').evaluateAll(elements => elements.map(e => ({ value: e.value, label: e.textContent })));
    const found = options.filter(option => option.label.includes(token));
    assert.equal(found.length, 1, `A single visible option must contain ${token}`);
    await field.selectOption(found[0].value);
    return found[0].value;
  }
  async function nav(name) {
    await ui(`nav-${name}`).click();
    await page.locator('#content .loading').waitFor({ state: 'hidden' });
    await until(async () => (await page.locator('#content').innerText()).trim().length > 50, `${name} page loaded`);
  }
  async function close() { if (await dialog.isVisible()) await ui('detail-close').click(); }
  async function title(number) {
    await dialog.getByRole('heading', { name: number, exact: true }).waitFor({ state: 'visible' });
  }
  async function error(form, code) {
    await until(async () => (await form.locator('.form-error').innerText()).includes(code), `visible ${code} error`);
    assert.equal(await form.locator('[type="submit"]').isEnabled(), true, 'failed operation can be corrected or retried');
  }
  async function login(email, password = 'Demo-2026!') {
    await until(async () => await ui('login-submit').isEnabled() && await ui('login-username').isEnabled() && await ui('login-password').isEnabled(),
      'login fields become editable after the previous authentication boundary');
    await ui('login-username').fill(email);
    await ui('login-password').fill(password);
    await ui('login-submit').click();
    if (password === 'Demo-2026!') await ui('overview').waitFor({ state: 'visible' });
  }
  async function logout() {
    await page.locator('[data-action="logout"]').filter({ visible: true }).first().click();
    await ui('login-form').waitFor({ state: 'visible' });
  }
  async function overview(expected) {
    await nav('overview');
    for (const [key, value] of Object.entries(expected)) {
      const field = key === 'expenses' ? page.locator('[data-action="metric"][data-kind="expenses"]') : ui(`metric-${key}`);
      await until(async () => (await field.innerText()).includes(displayMoney(value)), `${key} = ${value}`);
      assert.equal(read('overview')[key], value, `persisted ${key} agrees with visible report`);
    }
    assert.match(await ui('overview-production').innerText(), /TRY/);
  }
  async function party(code, name, kind) {
    await nav('parties');
    await fill(ui('party-form'), { code, name, kind });
    await ui('party-submit').click();
    await until(async () => (await ui('parties-table').innerText()).includes(code), `party ${code}`);
    assert.equal(await ui('parties-table').locator('tbody tr').filter({ hasText: code }).count(), 1);
  }
  async function bank(name) {
    await nav('cash');
    await fill(ui('cash-account-form'), { name, kind: 'bank' });
    await ui('cash-account-submit').click();
    await until(async () => (await ui('cash-accounts-table').innerText()).includes(name), `bank ${name}`);
    const row = ui('cash-accounts-table').locator('tbody tr').filter({ hasText: name });
    assert.equal(await row.locator('td').nth(2).innerText(), '0,00');
  }
  async function documents() { await nav('documents'); await ui('documents-list-tab').click(); }
  async function source(kind, id, number) {
    if (kind === 'document') await documents(); else await nav('payments');
    await ui(`source-link-${id}`).click();
    await title(number);
  }
  function detailValue(label) {
    return dialog.locator('.detail-grid > div').filter({ has: page.locator('.label', { hasText: label }) }).locator('.value').first();
  }
  async function balancedJournal(total) {
    const rows = await dialog.locator('[data-testid="journal-lines"] tbody tr').evaluateAll(elements => elements.map(e => [...e.querySelectorAll('td')].map(td => td.textContent)));
    assert.ok(rows.length >= 2, 'actual journal contains account lines');
    const debit = rows.reduce((sum, row) => sum + cents(row[2]), 0n);
    const credit = rows.reduce((sum, row) => sum + cents(row[3]), 0n);
    assert.equal(debit, credit, 'rendered journal debit and credit balance exactly');
    if (total) assert.equal(debit, BigInt(total.replace('.', '')));
  }
  async function document(kind, number, partyName, price, date = '2026-10-01') {
    progress(`ui-document-${number}`);
    await nav('documents');
    const form = ui('document-form');
    await fill(form, { kind, number, date, dueDate: '2026-10-31' });
    await selectNamed(form.locator('[name="partyId"]'), partyName);
    await fill(form.locator('[data-line]').first(), { description: `Synthetic UI ${kind}`, quantity: '1', unitPrice: price, taxRate: '20' });
    await ui('document-submit').click();
    await title(number);
    const persisted = read('documents').find(d => d.number === number);
    assert.ok(persisted, 'UI submission persists a source document');
    assert.equal(await ui('document-detail-total').innerText(), `${displayMoney(persisted.total)} TRY`);
    await balancedJournal(persisted.total);
    const id = await detailValue('Belge kimliği').innerText();
    const journalId = await dialog.locator('[data-action="journal"]').first().getAttribute('data-id');
    assert.equal(id, persisted.id, 'visible source identifier matches stored source');
    assert.equal(journalId, persisted.journalId);
    await close();
    return { id, journalId, number, total: persisted.total };
  }
  async function paymentForm(documentNumber, amount, number, date = '2026-10-03') {
    await nav('payments');
    const form = ui('payment-form');
    await selectNamed(form.locator('[name="documentId"]'), documentNumber);
    await selectNamed(form.locator('[name="cashAccountId"]'), 'Sentetik TRY Banka');
    await fill(form, { amount, number, date });
    return form;
  }
  async function payment(doc, amount, number) {
    await paymentForm(doc.number, amount, number);
    await ui('payment-submit').click();
    await title(number);
    await balancedJournal(`${amount}.00`);
    const id = await detailValue('İşlem kimliği').innerText();
    const journalId = await dialog.locator('[data-action="journal"]').first().getAttribute('data-id');
    await close();
    return { id, journalId, number };
  }
  async function reverse(kind, record, date, reason, expectedError) {
    await source(kind, record.id, record.number);
    await dialog.locator(`[data-action="reverse-confirm"][data-kind="${kind}"]`).click();
    const form = ui('reverse-form');
    await fill(form, { date, reason });
    await ui('reverse-submit').click();
    if (expectedError) { await error(form, expectedError); await close(); return; }
    await until(async () => (await dialog.innerText()).includes('Ters kayıt bağlantısı'), 'reversal journal opened');
    await balancedJournal();
    const reversal = read(kind === 'document' ? 'document' : 'payment', { id: record.id });
    assert.equal(reversal.journalId, record.journalId, 'original source journal is preserved');
    assert.ok(reversal.reversalJournalId && reversal.reversalJournalId !== record.journalId);
    assert.equal(reversal.reversalReason, reason);
    await close();
    await source(kind, record.id, record.number);
    assert.ok((await dialog.innerText()).includes(reason), 'reversal reason is visible from source');
    assert.equal(await dialog.locator(`[data-testid="journal-link-${reversal.reversalJournalId}"]`).count(), 1);
    await close();
    return reversal;
  }

  progress('ui-login-and-visible-errors');
  await login('admin@demo.local', 'wrong-synthetic-password');
  await error(ui('login-form'), 'INVALID_CREDENTIALS');
  assert.equal(await ui('overview').count(), 0);
  await login('admin@demo.local');
  companyId = await ui('company-select').inputValue();
  const primaryCompany = companyId;
  assert.equal(companyId, 'demo-company');
  await overview({ cashBalance: '20000.00', receivables: '0.00', payables: '0.00' });
  mark('Real login displays invalid-credential error, then authenticated opening balances');

  await nav('audit');
  await fill(ui('company-form'), { name: 'UI İzole Sentetik Şirket' });
  await ui('company-submit').click();
  await ui('overview').waitFor({ state: 'visible' });
  companyId = await ui('company-select').inputValue();
  assert.notEqual(companyId, primaryCompany);
  const isolatedCompany = companyId;
  await overview({ cashBalance: '0.00', receivables: '0.00', payables: '0.00' });
  await party('UI-ISO-C', 'UI İzole Müşteri', 'customer');
  await bank('UI İzole Banka');
  await ui('company-select').selectOption(primaryCompany);
  companyId = primaryCompany;
  await page.locator('#content .loading').waitFor({ state: 'hidden' });
  await nav('parties');
  assert.equal(await ui('parties-table').locator('tbody tr').filter({ hasText: 'UI-ISO-C' }).count(), 0);
  await nav('cash');
  assert.equal(await ui('cash-accounts-table').locator('tbody tr').filter({ hasText: 'UI İzole Banka' }).count(), 0);
  mark('Company, cari and bank creation use UI controls and remain isolated between companies');

  await party('UI-C001', 'UI Ana Müşteri', 'customer');
  await party('UI-S001', 'UI Ana Tedarikçi', 'supplier');
  await fill(ui('party-form'), { code: 'UI-C001', name: 'UI Mükerrer Cari', kind: 'customer' });
  await ui('party-submit').click();
  await error(ui('party-form'), 'DUPLICATE');
  assert.equal(await ui('parties-table').locator('tbody tr').filter({ hasText: 'UI-C001' }).count(), 1);
  await bank('UI Banka Alt Hesabı');
  mark('Visible duplicate-cari rejection preserves the original row; new bank starts at zero');

  const sale = await document('sale', 'UI-SALE-001', 'UI Ana Müşteri', '1000');
  const purchase = await document('purchase', 'UI-BUY-001', 'UI Ana Tedarikçi', '500');
  assert.equal(sale.total, '1200.00');
  assert.equal(purchase.total, '600.00');
  const receipt = await payment(sale, '400', 'UI-RECEIPT-001');
  const paid = await payment(purchase, '250', 'UI-PAYMENT-001');
  const settled = { cashBalance: '20150.00', receivables: '800.00', payables: '350.00', netSales: '1000.00', expenses: '500.00' };
  await overview(settled);
  mark('Sale, purchase and partial settlement UI forms produce exact 20150 / 800 / 350 balances');

  await ui('metric-receivables').click();
  await dialog.locator(`[data-testid="source-link-${sale.id}"]`).click();
  await title(sale.number);
  assert.equal(await detailValue('Açık tutar').innerText(), '800,00');
  await dialog.locator(`[data-testid="journal-link-${sale.journalId}"]`).click();
  await until(async () => (await dialog.innerText()).includes('Fiş kimliği'), 'linked original journal');
  await balancedJournal('1200.00');
  await close();
  await nav('reports');
  await ui('report-trial').click();
  await ui('trial-balance-table').waitFor({ state: 'visible' });
  assert.match(await ui('report-difference').innerText(), /0,00/);
  const report = read('trial-balance');
  assert.equal(report.totalDebit, '22450.00');
  assert.equal(report.totalDebit, report.totalCredit);
  for (const [code, amount] of Object.entries({ '120': '800.00', '320': '-350.00', '600': '-1000.00', '740': '500.00' })) {
    const row = ui('trial-balance-table').locator('tbody tr').filter({ has: page.locator('td:first-child', { hasText: code }) });
    assert.equal(await row.locator('td').nth(4).innerText(), displayMoney(amount));
  }
  await nav('parties');
  await ui('parties-table').locator('tbody tr').filter({ hasText: 'UI-C001' }).locator('[data-action="party-report"]').click();
  await until(async () => (await ui('report-balance').innerText()).includes('800,00'), 'customer ledger 800');
  assert.equal(await ui('ledger-table').locator(`[data-testid="source-link-${sale.id}"]`).count(), 1);
  assert.equal(await ui('ledger-table').locator(`[data-testid="source-link-${receipt.id}"]`).count(), 1);
  await nav('cash');
  await ui('cash-accounts-table').locator('tbody tr').filter({ hasText: 'Sentetik TRY Banka' }).locator('[data-action="cash-report"]').click();
  await until(async () => (await ui('report-balance').innerText()).includes('20.150,00'), 'bank ledger 20150');
  mark('Displayed overview and mizan drill down to sources, original journals, cari and bank ledger rows');

  const overpayForm = await paymentForm(sale.number, '801', 'UI-OVERPAY-001');
  await ui('payment-submit').click();
  await error(overpayForm, 'OVERPAYMENT');
  assert.equal(read('payments').filter(p => p.number === 'UI-OVERPAY-001').length, 0);
  await reverse('document', purchase, '2026-10-05', 'UI active-payment rejection', 'ACTIVE_PAYMENTS');
  await overview(settled);
  mark('UI overpayment and active-payment document reversal show errors without financial effects');

  const receiptReversal = await reverse('payment', receipt, '2026-10-05', 'UI receipt reversal reason');
  await overview({ cashBalance: '19750.00', receivables: '1200.00', payables: '350.00' });
  await reverse('payment', paid, '2026-10-05', 'UI purchase payment reversal reason');
  await overview({ cashBalance: '20000.00', receivables: '1200.00', payables: '600.00' });
  const saleReversal = await reverse('document', sale, '2026-10-07', 'UI sale reversal reason');
  await reverse('document', purchase, '2026-10-07', 'UI purchase reversal reason');
  await overview({ cashBalance: '20000.00', receivables: '0.00', payables: '0.00', netSales: '0.00', expenses: '0.00' });
  mark('Payment reversals reopen balances; document reversals preserve originals and expose linked reasons');

  const cuts = [
    ['2026-09-30', ['20000.00', '0.00', '0.00', '0.00', '0.00']],
    ['2026-10-02', ['20000.00', '1200.00', '600.00', '1000.00', '500.00']],
    ['2026-10-04', ['20150.00', '800.00', '350.00', '1000.00', '500.00']],
    ['2026-10-06', ['20000.00', '1200.00', '600.00', '1000.00', '500.00']],
    ['2026-10-07', ['20000.00', '0.00', '0.00', '0.00', '0.00']],
  ];
  for (const [asOf, values] of cuts) {
    progress(`ui-historical-${asOf}`);
    await nav('overview');
    await ui('scope-as-of').fill(asOf);
    await ui('scope-apply').click();
    await until(async () => (await ui('effective-scope').innerText()).includes(asOf), `inclusive scope ${asOf}`);
    for (const [index, key] of ['cashBalance', 'receivables', 'payables', 'netSales', 'expenses'].entries()) {
      const field = key === 'expenses' ? page.locator('[data-action="metric"][data-kind="expenses"]') : ui(`metric-${key}`);
      assert.ok((await field.innerText()).includes(displayMoney(values[index])), `${asOf} historical ${key}`);
      assert.equal(read('overview', { asOf })[key], values[index]);
    }
    if (asOf !== '2026-09-30') {
      await source('document', sale.id, sale.number);
      assert.ok((await ui('detail-scope').innerText()).includes(asOf));
      if (asOf < '2026-10-07') {
        assert.equal(await dialog.locator('.detail-grid .status').innerText(), 'Kesinleşti');
        assert.equal(await dialog.locator(`[data-testid="journal-link-${saleReversal.reversalJournalId}"]`).count(), 0);
        assert.equal((await dialog.innerText()).includes('UI sale reversal reason'), false);
      } else assert.equal(await dialog.locator('.detail-grid .status').innerText(), 'Ters kayıt');
      if (asOf === '2026-10-02') assert.equal(await dialog.locator('[data-testid="document-linked-payments"]').count(), 0);
      await dialog.locator(`[data-testid="journal-link-${sale.journalId}"]`).click();
      await until(async () => (await dialog.innerText()).includes('Fiş kimliği'), 'historically scoped source journal');
      assert.ok((await ui('detail-scope').innerText()).includes(asOf));
      await balancedJournal('1200.00');
      await close();
    }
    if (asOf === '2026-10-04') {
      await source('payment', receipt.id, receipt.number);
      assert.equal(await dialog.locator('.detail-grid .status').innerText(), 'Kesinleşti');
      assert.equal(await dialog.locator(`[data-testid="journal-link-${receiptReversal.reversalJournalId}"]`).count(), 0);
      assert.equal((await dialog.innerText()).includes('UI receipt reversal reason'), false);
      assert.equal(await dialog.locator('[data-action="reverse-confirm"]').count(), 0);
      await close();
    }
    await nav('documents');
    assert.equal(await ui('document-form').count(), 0, 'historical view hides financial mutations');
  }
  await nav('reports');
  await ui('report-trial').click();
  assert.ok((await ui('effective-scope').innerText()).includes('2026-10-07'));
  assert.match(await ui('report-difference').innerText(), /0,00/);
  await ui('scope-reset').click();
  await until(async () => (await ui('effective-scope').innerText()).includes('Tüm kesinleşmiş tarihler'), 'all dates restored');
  mark('Inclusive historical UI scopes mask later payments/reversals and propagate through source and journal reports');

  const retryDocument = await document('sale', 'UI-RETRY-001', 'UI Ana Müşteri', '100', '2026-10-09');
  async function ambiguousRetry(number, amount, replacement, reload) {
    const captures = [];
    const routePattern = '**/api/companies/*/payments';
    let intercepted = false;
    const handler = async route => {
      const request = route.request();
      if (request.method() !== 'POST') { await route.continue(); return; }
      const body = request.postDataJSON();
      if (body.number !== number) { await route.continue(); return; }
      const headers = await request.allHeaders();
      captures.push({ key: headers['idempotency-key'], body: request.postData() });
      if (!intercepted) {
        intercepted = true;
        const actual = await route.fetch(); // Exactly the unchanged UI request is forwarded once.
        assert.equal(actual.status(), 201);
        const responseHeaders = actual.headers();
        delete responseHeaders['content-length'];
        await route.fulfill({ status: actual.status(), headers: responseHeaders, body: replacement });
      } else await route.continue();
    };
    await page.route(routePattern, handler);
    try {
      const form = await paymentForm(retryDocument.number, amount, number, '2026-10-09');
      await ui('payment-submit').click();
      await error(form, 'AMBIGUOUS_RESPONSE');
      assert.equal(captures.length, 1);
      assert.ok(captures[0].key, 'first UI request carries an actual idempotency key');
      const first = read('payments').filter(p => p.number === number);
      assert.equal(first.length, 1, 'server committed before its response was replaced');
      if (reload) {
        await page.reload({ waitUntil: 'networkidle' });
        await ui('overview').waitFor({ state: 'visible' });
        await paymentForm(retryDocument.number, amount, number, '2026-10-09');
      }
      await ui('payment-submit').click();
      await title(number);
      await close();
      assert.equal(captures.length, 2, 'retry is a second real UI submission');
      assert.equal(captures[1].key, captures[0].key, 'ambiguous response preserves the same actual request key');
      assert.equal(captures[1].body, captures[0].body, 'retry payload is byte-for-byte unchanged');
      const after = read('payments').filter(p => p.number === number);
      assert.equal(after.length, 1);
      assert.equal(after[0].id, first[0].id);
      assert.equal(read('journals').filter(j => j.sourceType === 'payment' && j.sourceId === first[0].id).length, 1);
      assert.equal(read('audit').filter(e => e.action === 'payment.post' && (e.entityId === first[0].id || e.sourceId === first[0].id || JSON.stringify(e.payload).includes(first[0].id))).length, 1);
      assert.equal(await ui('payments-table').locator('tbody tr').filter({ hasText: number }).count(), 1);
    } finally { await page.unroute(routePattern, handler); }
  }
  await ambiguousRetry('UI-RETRY-MALFORMED', '30', '{invalid-json', true);
  await ambiguousRetry('UI-RETRY-SHAPE', '20', '{}', false);
  await overview({ cashBalance: '20050.00', receivables: '70.00', payables: '0.00', netSales: '100.00', expenses: '0.00' });
  await nav('audit');
  assert.match(await page.locator('.integrity-result').innerText(), /doğrulandı/);
  mark('Malformed JSON and missing mutation receipts retain the same UI request key across retry, with one source/journal/audit each');

  progress('ui-pending-logout-login-boundary');
  let releaseLogout;
  let logoutCommitted = false;
  let logoutDelivered = false;
  const logoutGate = new Promise(resolve => { releaseLogout = resolve; });
  const logoutPattern = '**/api/logout';
  const actualLoginRequests = [];
  const observeLogin = request => {
    if (request.method() !== 'POST' || new URL(request.url()).pathname !== '/api/login') return;
    const body = request.postDataJSON();
    // Record public identity only; passwords, cookies and session tokens are never
    // copied into acceptance artifacts.
    actualLoginRequests.push({ username: body.username, passwordSupplied: typeof body.password === 'string' && body.password.length > 0 });
  };
  const heldLogout = async route => {
    if (route.request().method() !== 'POST') { await route.continue(); return; }
    const actual = await route.fetch(); assert.equal(actual.status(), 200, 'server logout commits before its UI response is held');
    logoutCommitted = true;
    await logoutGate;
    await route.fulfill({ response: actual });
    logoutDelivered = true;
  };
  page.on('request', observeLogin);
  await page.route(logoutPattern, heldLogout);
  try {
    await logout(); await until(() => logoutCommitted, 'real logout committed while response remains held');
    assert.equal(await ui('login-form').isVisible(), true);
    assert.equal(await ui('login-form').getAttribute('aria-busy'), 'true');
    assert.equal(await ui('auth-waiting').isVisible(), true);
    for (const control of ['login-username', 'login-password', 'login-submit']) assert.equal(await ui(control).isDisabled(), true,
      `${control} stays disabled until pending logout completes`);
    const demoChoices = page.locator('[data-action="demo-login"]');
    assert.equal(await demoChoices.count(), 0, 'Production login must not offer canned demo account choices');
    await page.keyboard.press('Tab'); await page.keyboard.press('Enter');
    assert.equal(actualLoginRequests.length, 0, 'ordinary keyboard actions cannot start another login while logout is held');
    assert.equal(logoutDelivered, false);
    releaseLogout(); await until(() => logoutDelivered, 'pending logout response delivered');
    const viewerResponse = page.waitForResponse(response => response.request().method() === 'POST' && new URL(response.url()).pathname === '/api/login');
    await login('viewer@demo.local');
    const response = await viewerResponse; assert.equal(response.status(), 200);
    const identity = (await response.json()).user;
    assert.equal(actualLoginRequests.length, 1); assert.equal(actualLoginRequests[0].username, 'viewer@demo.local');
    assert.equal(actualLoginRequests[0].passwordSupplied, true);
    assert.equal(identity.username, 'viewer@demo.local'); assert.equal(identity.role, 'viewer');
    assert.deepEqual(identity.companyIds, [primaryCompany]);
    assert.deepEqual(await ui('company-select').locator('option').evaluateAll(elements => elements.map(element => element.value)), [primaryCompany]);
    reviewRegressions.push({ scenario: 'logout-pending-login-input-boundary', logoutCommittedStatus: 200, logoutResponseHeld: true,
      loginFormVisibleWhileHeld: true, loginInputsSubmitDisabledAndDemoChoicesAbsent: true, loginRequestsWhileHeld: 0,
      actualLoginRequests, authenticatedUsername: identity.username, authenticatedRole: identity.role, authenticatedCompanyIds: identity.companyIds });
  } finally {
    releaseLogout(); page.off('request', observeLogin); await page.unroute(logoutPattern, heldLogout);
  }
  mark('A held real logout disables login inputs, submit and demo choices; the later actual request authenticates the selected viewer without falling back to admin');
  assert.deepEqual(await ui('company-select').locator('option').evaluateAll(elements => elements.map(e => e.value)), [primaryCompany]);
  for (const [section, form] of [['parties','party-form'],['documents','document-form'],['payments','payment-form'],['cash','cash-account-form'],['audit','company-form']]) {
    await nav(section);
    assert.equal(await ui(form).count(), 0, `viewer cannot see ${form}`);
    if (section === 'audit') {
      const readiness = page.locator('[data-action="period-confirm"]').first();
      assert.equal(await readiness.isVisible(), true, 'viewer may inspect period readiness sources');
      await readiness.click(); await ui('period-readiness').waitFor({ state: 'visible' });
      assert.equal(await ui('period-close-submit').count(), 0, 'viewer cannot submit reviewed closure');
      await close();
    } else assert.equal(await page.locator('[data-action="period-confirm"]').count(), 0);
  }
  await source('document', retryDocument.id, retryDocument.number);
  assert.equal(await dialog.locator('[data-action="reverse-confirm"],[data-action="pay-document"]').count(), 0);
  await balancedJournal('120.00');
  await close();
  await nav('overview');
  await ui('scope-as-of').fill('2026-10-04');
  await ui('scope-apply').click();
  await until(async () => (await ui('metric-receivables').innerText()).includes('800,00'), 'viewer historical read');
  await ui('scope-reset').click();
  mark('Viewer UI permits historical/source reads while hiding all business mutation and administrative controls');

  await logout();
  await login('accountant@demo.local');
  assert.deepEqual(await ui('company-select').locator('option').evaluateAll(elements => elements.map(e => e.value)), [primaryCompany]);
  await party('UI-ACC-C', 'UI Muhasebeci Müşteri', 'customer');
  await nav('audit');
  assert.equal(await ui('company-form').count(), 0);
  assert.equal(await page.locator('[data-action="period-confirm"]').first().isVisible(), true, 'accountant may inspect period readiness sources');
  await page.locator('[data-action="period-confirm"]').first().click();
  await ui('period-readiness').waitFor({ state: 'visible' });
  assert.equal(await ui('period-close-submit').count(), 0, 'accountant cannot submit reviewed closure');
  await close();
  assert.ok(!((await ui('company-select').innerText()).includes(isolatedCompany)));
  mark('Accountant creates a cari through UI but has no company creation, period-close or other-company controls');

  await page.setViewportSize({ width: 390, height: 844 });
  await nav('overview');
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth > innerWidth + 1), false);
  mark('Financial overview fits a 390px viewport after the full acceptance workflow');

  // Review regressions: authorized responses may arrive after the user changes
  // session or navigates to another form. All server writes still originate in UI.
  await page.setViewportSize({ width: 1440, height: 1000 });
  await logout();
  await login('admin@demo.local');
  progress('ui-delayed-financial-detail-logout');
  let releaseDetail;
  let detailIntercepted = false;
  let detailDelivered = false;
  const detailGate = new Promise(resolve => { releaseDetail = resolve; });
  const detailPattern = `**/api/companies/${primaryCompany}/journals/${retryDocument.journalId}`;
  const delayedDetail = async route => {
    const actual = await route.fetch();
    assert.equal(actual.status(), 200, 'the delayed response was authorized before logout');
    detailIntercepted = true;
    await detailGate;
    await route.fulfill({ response: actual });
    detailDelivered = true;
  };
  await page.route(detailPattern, delayedDetail);
  try {
    await documents();
    await ui(`journal-link-${retryDocument.journalId}`).click();
    await until(() => detailIntercepted, 'authorized journal GET held by transport');
    await logout();
    assert.equal(await dialog.isVisible(), false);
    assert.equal(await dialog.innerText(), '', 'logout clears previous financial dialog content');
    releaseDetail();
    await until(() => detailDelivered, 'previous session journal response delivered');
    await page.waitForLoadState('networkidle');
    assert.equal(await ui('login-form').isVisible(), true);
    assert.equal(await dialog.isVisible(), false, 'old authorized financial response cannot reopen a logged-out dialog');
    assert.equal(await dialog.innerText(), '', 'old financial content stays cleared after response');
    await login('admin@demo.local');
    assert.equal(await ui('overview').isVisible(), true, 'new authenticated UI remains usable');
  } finally { releaseDetail(); await page.unroute(detailPattern, delayedDetail); }
  reviewRegressions.push({ scenario: 'delayed-authorized-detail-after-logout', authorizedReadStatus: 200,
    releasedAfterLogout: true, dialogReopened: false, privateDialogContentCleared: true, freshLoginUsable: true });
  mark('Delayed authorized journal response after logout cannot reopen or repopulate private financial detail');

  async function transferForm(reference, amount) {
    await nav('cash');
    const form = ui('transfer-form');
    await selectNamed(form.locator('[name="fromCashAccountId"]'), 'Sentetik TRY Banka');
    await selectNamed(form.locator('[name="toCashAccountId"]'), 'UI Banka Alt Hesabı');
    await fill(form, { date: '2026-10-09', amount, reference });
    return form;
  }
  function oneTransfer(reference) {
    const sources = read('transfers').filter(t => t.reference === reference);
    assert.equal(sources.length, 1, `one persisted source for ${reference}`);
    const source = sources[0];
    assert.equal(read('journals').filter(j => j.sourceType === 'transfer' && j.sourceId === source.id).length, 1);
    assert.equal(read('audit').filter(e => e.action === 'transfer.post' && e.entityId === source.id).length, 1);
    return source;
  }
  const transferPattern = '**/api/companies/*/transfers';
  progress('ui-ambiguous-transfer-across-logout');
  const logoutRetryReference = 'UI-LIFECYCLE-RETRY';
  const logoutRetryRequests = [];
  const logoutRetryRoute = async route => {
    const request = route.request();
    if (request.method() !== 'POST' || request.postDataJSON().reference !== logoutRetryReference) { await route.continue(); return; }
    const headers = await request.allHeaders();
    logoutRetryRequests.push({ key: headers['idempotency-key'], body: request.postData() });
    if (logoutRetryRequests.length === 1) {
      const actual = await route.fetch();
      assert.equal(actual.status(), 201);
      const responseHeaders = actual.headers(); delete responseHeaders['content-length'];
      await route.fulfill({ status: 201, headers: responseHeaders, body: '{invalid-transfer-json' });
    } else await route.continue();
  };
  await page.route(transferPattern, logoutRetryRoute);
  try {
    const form = await transferForm(logoutRetryReference, '10');
    await ui('transfer-submit').click();
    await error(form, 'AMBIGUOUS_RESPONSE');
    const first = oneTransfer(logoutRetryReference);
    await logout();
    assert.equal(await dialog.innerText(), '');
    await login('admin@demo.local');
    await transferForm(logoutRetryReference, '10');
    await ui('transfer-submit').click();
    const originalJournal = read('journal', { id: first.journalId });
    await title(originalJournal.number);
    await balancedJournal('10.00');
    await close();
    assert.equal(logoutRetryRequests.length, 2);
    assert.ok(logoutRetryRequests[0].key);
    assert.equal(logoutRetryRequests[1].key, logoutRetryRequests[0].key, 'logout/login preserves unresolved same-user/company financial retry key');
    assert.equal(logoutRetryRequests[1].body, logoutRetryRequests[0].body);
    assert.equal(oneTransfer(logoutRetryReference).id, first.id);
    assert.equal(await ui('transfers-table').locator('tbody tr').filter({ hasText: logoutRetryReference }).count(), 1);
    reviewRegressions.push({ scenario: 'ambiguous-transfer-logout-login-retry', requests: logoutRetryRequests,
      sourceId: first.id, journalId: first.journalId, sourceCount: 1, journalCount: 1, auditCount: 1 });
  } finally { await page.unroute(transferPattern, logoutRetryRoute); }
  mark('Ambiguous transfer retry across logout/login reuses its actual key and creates one source, journal and audit event');

  progress('ui-overlapping-financial-responses');
  const overlapA = 'UI-OVERLAP-A';
  const overlapB = 'UI-OVERLAP-B';
  const overlapRequests = [];
  let releaseOlder;
  let olderIntercepted = false;
  let olderDelivered = false;
  const olderGate = new Promise(resolve => { releaseOlder = resolve; });
  const overlappingRoute = async route => {
    const request = route.request();
    if (request.method() !== 'POST' || ![overlapA, overlapB].includes(request.postDataJSON().reference)) { await route.continue(); return; }
    const reference = request.postDataJSON().reference;
    const headers = await request.allHeaders();
    overlapRequests.push({ reference, key: headers['idempotency-key'], body: request.postData() });
    if (reference === overlapA) {
      const actual = await route.fetch(); assert.equal(actual.status(), 201);
      olderIntercepted = true;
      await olderGate;
      await route.fulfill({ response: actual });
      olderDelivered = true;
    } else if (overlapRequests.filter(r => r.reference === overlapB).length === 1) {
      const actual = await route.fetch(); assert.equal(actual.status(), 201);
      const responseHeaders = actual.headers(); delete responseHeaders['content-length'];
      await route.fulfill({ status: 201, headers: responseHeaders, body: '{invalid-overlap-json' });
    } else await route.continue();
  };
  await page.route(transferPattern, overlappingRoute);
  try {
    await transferForm(overlapA, '11');
    await ui('transfer-submit').click();
    await until(() => olderIntercepted, 'older UI transfer committed while response held');
    const firstA = oneTransfer(overlapA);
    const newerForm = await transferForm(overlapB, '12');
    await ui('transfer-submit').click();
    await error(newerForm, 'AMBIGUOUS_RESPONSE');
    const firstB = oneTransfer(overlapB);
    releaseOlder();
    await until(() => olderDelivered, 'older success response delivered after newer ambiguous response');
    await page.waitForLoadState('networkidle');
    assert.equal(await dialog.isVisible(), false, 'older response does not replace the newer form with its source dialog');
    assert.equal(await ui('transfer-form').locator('[name="reference"]').inputValue(), overlapB);
    await error(ui('transfer-form'), 'AMBIGUOUS_RESPONSE');
    await ui('transfer-submit').click();
    await title(read('journal', { id: firstB.journalId }).number);
    await balancedJournal('12.00');
    await close();
    const bRequests = overlapRequests.filter(r => r.reference === overlapB);
    assert.equal(bRequests.length, 2);
    assert.equal(bRequests[1].key, bRequests[0].key, 'older successful A cannot erase newer ambiguous B retry key');
    assert.equal(bRequests[1].body, bRequests[0].body);
    assert.equal(overlapRequests.filter(r => r.reference === overlapA).length, 1);
    assert.equal(oneTransfer(overlapA).id, firstA.id);
    assert.equal(oneTransfer(overlapB).id, firstB.id);
    reviewRegressions.push({ scenario: 'older-success-after-newer-ambiguous-transfer', requests: overlapRequests,
      olderSourceId: firstA.id, newerSourceId: firstB.id, newerFormPreserved: true,
      olderSourceCount: 1, newerSourceCount: 1, journalsPerSource: 1, auditEventsPerSource: 1 });
    await overview({ cashBalance: '20050.00', receivables: '70.00', payables: '0.00', netSales: '100.00', expenses: '0.00' });
  } finally { releaseOlder(); await page.unroute(transferPattern, overlappingRoute); }
  mark('Older successful transfer response preserves the newer ambiguous form and retry key; both sources have one journal and audit event');
  const closureRegressions = await runClosureUiChecks({ page, read, ui, nav, source, document, fill, selectNamed, until, close,
    overview, mark, reviewRegressions, openDocument: retryDocument });
  const csvRegressions = await runCsvUiChecks({ page, read, ui, nav, fill, until, close, mark, progress, artifacts });
  const stockResult = await runStockRegressions({ page, service, artifacts, mark, progress, ui, nav, fill, selectNamed, until, close });
  const stockRegressions = stockResult.regressions;
  const returnsResult = await runReturnsRegressions({ page, service, artifacts, mark, progress, ui, nav, fill, until, close });
  const returnsRegressions = returnsResult.regressions;
  const ordersResult = await runOrdersRegressions({ page, service, artifacts, mark, progress, ui, nav, fill, selectNamed, until, close });
  const ordersRegressions = ordersResult.regressions;
  // Capture is deliberately a separate phase: WebKit's screenshot helper injects
  // its own inline style, which the application's unchanged CSP correctly blocks.
  async function captureScreenshots(capture) {
    const screenshots = [];
    await page.setViewportSize({ width: 1440, height: 1000 });
    await nav('overview');
    await ui('scope-as-of').fill('2026-10-04');
    await ui('scope-apply').click();
    await until(async () => (await ui('effective-scope').innerText()).includes('2026-10-04'), 'capture scope');
    await capture('acceptance-overview.png'); screenshots.push('acceptance-overview.png');
    await nav('reports'); await ui('report-trial').click();
    await ui('trial-balance-table').waitFor({ state: 'visible' });
    await capture('acceptance-trial-balance.png'); screenshots.push('acceptance-trial-balance.png');
    await capture('acceptance-historical-scope.png'); screenshots.push('acceptance-historical-scope.png');
    await ui('scope-reset').click();
    await nav('audit');
    await capture('acceptance-integrity.png'); screenshots.push('acceptance-integrity.png');
    await page.setViewportSize({ width: 390, height: 844 }); await nav('overview');
    await capture('acceptance-mobile.png'); screenshots.push('acceptance-mobile.png');
    screenshots.push(...await stockResult.captureScreenshots(capture));
    screenshots.push(...await returnsResult.captureScreenshots(capture));
    screenshots.push(...await ordersResult.captureScreenshots(capture));
    return screenshots;
  }
  return { captureScreenshots, reviewRegressions, closureRegressions, csvRegressions, stockRegressions, returnsRegressions, ordersRegressions };
}