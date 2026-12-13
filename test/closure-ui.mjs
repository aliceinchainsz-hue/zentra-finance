import assert from 'node:assert/strict';

// These regressions extend the existing real UI acceptance; no business request
// is issued by an API shortcut. The auxiliary client shares the owned browser,
// uses isolated cookies, and closes normally after its visible settlement.
export async function runClosureUiChecks(context) {
  const { page, read, ui, nav, source, document, fill, selectNamed, until, close,
    overview, mark, reviewRegressions, openDocument } = context;
  const firstClosureEvidence = reviewRegressions.length;
  const dialog = page.locator('#detail-dialog');
  await close();
  const closedDocument = await document('sale', 'UI-CLOSED-001', 'UI Ana Müşteri', '50', '2026-10-09');
  await source('document', closedDocument.id, closedDocument.number);
  assert.equal(await dialog.locator('[data-action="pay-document"]').count(), 1, 'payable source offers its own settlement action');
  assert.equal(read('document', { id: openDocument.id }).outstanding, '70.00', 'a distinct source remains open for the fallback regression');
  let auxiliaryContext;
  const auxiliaryProblems = [];
  const auxiliaryConsole = [];
  const auxiliaryNetwork = [];
  const auxiliaryCsp = [];
  const auxiliaryResponses = [];
  try {
    auxiliaryContext = await page.context().browser().newContext({ viewport: { width: 1200, height: 900 } });
    const auxiliaryPage = await auxiliaryContext.newPage();
    auxiliaryPage.setDefaultTimeout(10000);
    auxiliaryPage.setDefaultNavigationTimeout(15000);
    await auxiliaryPage.exposeBinding('__recordClosureCsp', (_, event) => auxiliaryCsp.push(event));
    await auxiliaryPage.addInitScript(() => addEventListener('securitypolicyviolation', event => globalThis.__recordClosureCsp({
      blockedURI: event.blockedURI, effectiveDirective: event.effectiveDirective, disposition: event.disposition,
    })));
    auxiliaryPage.on('pageerror', error => auxiliaryProblems.push(error.message));
    auxiliaryPage.on('console', message => {
      if (['error', 'warning'].includes(message.type())) auxiliaryConsole.push({ type: message.type(), text: message.text(), url: message.location().url });
    });
    auxiliaryPage.on('response', response => {
      if (response.status() < 400) return;
      auxiliaryResponses.push((async () => {
        let data; try { data = await response.json(); } catch {}
        const event = { path: new URL(response.url()).pathname, status: response.status(), method: response.request().method(), code: data?.error?.code };
        event.expected = event.path === '/api/session' && event.method === 'GET' && event.status === 401 && event.code === 'AUTH_REQUIRED';
        auxiliaryNetwork.push(event);
      })());
    });
    const aui = name => auxiliaryPage.locator(`[data-testid="${name}"], #${name}`).first();
    await auxiliaryPage.goto(new URL(page.url()).origin, { waitUntil: 'networkidle' });
    await aui('login-username').fill('admin@demo.local');
    await aui('login-password').fill('Demo-2026!');
    await aui('login-submit').click();
    await aui('overview').waitFor({ state: 'visible' });
    await aui('nav-payments').click();
    await aui('payment-form').waitFor({ state: 'visible' });
    const form = aui('payment-form');
    await selectNamed(form.locator('[name="documentId"]'), closedDocument.number);
    await selectNamed(form.locator('[name="cashAccountId"]'), 'Sentetik TRY Banka');
    await fill(form, { date: '2026-10-09', amount: '60', number: 'UI-CLOSED-RECEIPT' });
    await aui('payment-submit').click();
    await auxiliaryPage.locator('#detail-dialog').getByRole('heading', { name: 'UI-CLOSED-RECEIPT', exact: true }).waitFor({ state: 'visible' });
    assert.equal(read('document', { id: closedDocument.id }).outstanding, '0.00', 'second real UI client fully settles the requested source');
    await Promise.all(auxiliaryResponses);
    assert.deepEqual(auxiliaryProblems, []);
    assert.deepEqual(auxiliaryCsp, [], 'auxiliary financial actions must not weaken or violate CSP');
    assert.deepEqual(auxiliaryNetwork.filter(event => !event.expected), []);
    assert.deepEqual(auxiliaryConsole.filter(event => !(event.text === 'Failed to load resource: the server responded with a status of 401 (Unauthorized)' && new URL(event.url).pathname === '/api/session')), []);
  } finally { if (auxiliaryContext) await auxiliaryContext.close(); }

  const beforePayments = read('payments');
  const beforeAmounts = read('overview');
  const unintendedRequests = [];
  const recordPaymentRequest = request => {
    if (request.method() === 'POST' && /\/payments$/.test(new URL(request.url()).pathname)) unintendedRequests.push(request.postData());
  };
  page.on('request', recordPaymentRequest);
  try {
    // Main client still displays the earlier payable detail: click that actual
    // stale CTA, then let normal navigation load the newly settled source list.
    await dialog.locator(`[data-action="pay-document"][data-id="${closedDocument.id}"]`).click();
    const form = ui('payment-form');
    await form.waitFor({ state: 'visible' });
    await ui('payment-target-unavailable').waitFor({ state: 'visible' });
    assert.equal(await form.locator('[name="documentId"]').inputValue(), '', 'explicit unavailable source must never default to another open invoice');
    assert.equal(await form.locator('[name="amount"]').inputValue(), '');
    assert.equal(await form.locator(`[name="documentId"] option[value="${openDocument.id}"]`).count(), 1, 'other source exists but requires an explicit user choice');
    await fill(form, { date: '2026-10-09', number: 'UI-UNINTENDED-OTHER-PAYMENT' });
    assert.equal(await ui('payment-submit').isEnabled(), false, 'explicit unavailable source blocks submission');
    await form.locator('[name="number"]').press('Enter');
    assert.equal(await form.evaluate(element => element.checkValidity()), false);
    await page.waitForTimeout(100);
    assert.deepEqual(unintendedRequests, [], 'invalid target cannot send any payment request');
    assert.deepEqual(read('payments'), beforePayments);
    for (const key of ['cashBalance', 'receivables', 'payables', 'netSales', 'expenses']) assert.equal(read('overview')[key], beforeAmounts[key]);
    assert.equal(read('document', { id: openDocument.id }).outstanding, '70.00');
    await close();
    await source('document', closedDocument.id, closedDocument.number);
    assert.equal(await dialog.locator('[data-action="pay-document"]').count(), 0, 'fresh fully settled source has no settlement CTA');
    await close();
    await source('document', openDocument.id, openDocument.number);
    assert.equal(await dialog.locator('[data-action="pay-document"]').count(), 1, 'the other still-open source retains only its own settlement action');
    await close();
  } finally { page.off('request', recordPaymentRequest); }
  await overview({ cashBalance: '20110.00', receivables: '70.00', payables: '0.00', netSales: '150.00', expenses: '0.00' });
  reviewRegressions.push({ scenario: 'requested-source-settled-by-another-ui-client', requestedDocumentId: closedDocument.id,
    otherOpenDocumentId: openDocument.id, otherOutstanding: '70.00', targetBlank: true, unintendedPaymentRequests: 0,
    freshSettlementCtaAbsent: true, auxiliaryContextClosedNormally: true,
    auxiliaryDiagnostics: { pageErrors: auxiliaryProblems, console: auxiliaryConsole, network: auxiliaryNetwork, csp: auxiliaryCsp } });
  mark('A source settled by another UI client stays unavailable; no unrelated payment is selected or posted, and its fresh CTA is absent');

  await nav('overview');
  await ui('scope-as-of').fill('1900-01-01');
  await ui('scope-apply').click();
  await until(async () => (await ui('effective-scope').innerText()).includes('1900-01-01'), 'inclusive minimum financial date');
  for (const metric of ['cashBalance', 'receivables', 'payables', 'netSales']) assert.ok((await ui(`metric-${metric}`).innerText()).includes('0,00'));
  const emptyOverview = read('overview', { asOf: '1900-01-01' });
  for (const key of ['cashBalance', 'receivables', 'payables', 'netSales', 'expenses']) assert.equal(emptyOverview[key], '0.00');
  await ui('metric-cashBalance').click();
  assert.equal(await dialog.locator('[data-testid="metric-sources-table"]').count(), 0);
  assert.ok((await dialog.innerText()).includes('Bu kapsamda hareket yok'));
  await close();
  await nav('reports'); await ui('report-trial').click();
  await until(async () => (await ui('report-difference').innerText()).includes('0,00'), 'empty minimum-date mizan balances');
  const emptyTrial = read('trial-balance', { asOf: '1900-01-01' });
  assert.equal(emptyTrial.totalDebit, '0.00'); assert.equal(emptyTrial.totalCredit, '0.00');
  const zeroRows = await ui('trial-balance-table').locator('tbody tr').evaluateAll(rows => rows.map(row => [...row.querySelectorAll('td')].slice(2, 5).map(cell => cell.textContent.trim())));
  assert.equal(zeroRows.length, emptyTrial.rows.length);
  assert.ok(zeroRows.length > 0, 'mizan retains the account chart even without movements');
  assert.ok(zeroRows.every(row => row.every(value => value === '0,00')));
  assert.ok(emptyTrial.rows.every(row => row.sources.length === 0));
  await page.locator('[data-action="account-sources"][data-code="102"]').click();
  assert.equal(await dialog.locator('[data-testid="account-source-table"]').count(), 0);
  assert.ok((await dialog.innerText()).includes('Bu hesapta hareket yok'));
  await close();
  await nav('overview');
  const invalidReads = [];
  let dateControl;
  let dateRejectionMechanism;
  const recordInvalidRead = request => {
    if (request.method() === 'GET' && new URL(request.url()).searchParams.get('asOf') === '1899-12-31') invalidReads.push(request.url());
  };
  page.on('request', recordInvalidRead);
  try {
    assert.equal(await ui('scope-as-of').getAttribute('min'), '1900-01-01');
    assert.equal(await ui('scope-as-of').getAttribute('max'), '9999-12-31');
    await ui('scope-as-of').fill('1899-12-31');
    await ui('scope-apply').click();
    dateControl = await ui('scope-as-of').evaluate(element => ({ type: element.type, typeAttribute: element.getAttribute('type'),
      value: element.value, rangeUnderflow: element.validity.rangeUnderflow, valid: element.checkValidity(),
      validationMessage: element.validationMessage }));
    assert.equal(dateControl.value, '1899-12-31');
    if (dateControl.rangeUnderflow) {
      assert.equal(dateControl.valid, false);
      assert.ok(dateControl.validationMessage);
      dateRejectionMechanism = 'native-date-constraint';
    } else {
      await until(async () => (await ui('scope-form').locator('.form-error').innerText()).includes('Rapor kapsamı değiştirilmedi'), 'visible application date-range rejection');
      assert.ok((await ui('scope-form').locator('.form-error').innerText()).includes('Geçerli bir tarih seçin'));
      dateRejectionMechanism = 'application-date-guard';
    }
    assert.ok((await ui('effective-scope').innerText()).includes('1900-01-01'));
    assert.ok((await ui('metric-cashBalance').innerText()).includes('0,00'), 'invalid date preserves the prior accepted financial report');
    assert.equal(await ui('scope-reset').isVisible(), true);
    await ui('scope-reset').click();
    await until(async () => (await ui('scope-as-of').inputValue()) === '', 'invalid native date reset');
    assert.deepEqual(invalidReads, [], 'unsupported year must not be committed to working scope or sent to financial reads');
  } finally { page.off('request', recordInvalidRead); }
  let injected = false;
  const failedReadPattern = '**/api/companies/*/overview?asOf=2026-10-04';
  const failedReadRoute = async route => {
    if (injected) { await route.continue(); return; }
    injected = true;
    const actual = await route.fetch(); assert.equal(actual.status(), 200);
    await route.fulfill({ status: 503, contentType: 'application/json', body: JSON.stringify({ error: { code: 'ACCEPTANCE_READ_FAILURE', message: 'Sentetik okuma tekrar denemesi' } }) });
  };
  await page.route(failedReadPattern, failedReadRoute);
  try {
    await ui('scope-as-of').fill('2026-10-04');
    await ui('scope-apply').click();
    await page.locator('.screen-error').waitFor({ state: 'visible' });
    assert.ok((await page.locator('.screen-error').innerText()).includes('Sentetik okuma tekrar denemesi'));
    assert.equal(await ui('scope-form').isVisible(), true, 'failed read retains editable scope and recovery controls');
    assert.equal(await ui('scope-as-of').inputValue(), '2026-10-04');
    assert.equal(await ui('scope-reset').isVisible(), true);
    await page.locator('.screen-error [data-action="refresh"]').click();
    await ui('overview').waitFor({ state: 'visible' });
    assert.ok((await ui('metric-cashBalance').innerText()).includes('20.150,00'));
    assert.ok((await ui('effective-scope').innerText()).includes('2026-10-04'));
    await ui('scope-reset').click();
    await until(async () => (await ui('metric-cashBalance').innerText()).includes('20.110,00'), 'read recovery resets to current financial view');
  } finally { await page.unroute(failedReadPattern, failedReadRoute); }
  reviewRegressions.push({ scenario: 'invalid-cutoff-and-failed-read-recovery', invalidYearRejected: true, dateControl, dateRejectionMechanism,
    acceptedInclusiveMinimum: '1900-01-01', emptyMetricsAndMizanExactZero: true, emptySourceRows: true,
    invalidYearRequests: 0, originalReadStatus: 200, controlledReadFailureStatus: 503,
    scopeControlsRetained: true, refreshRecovered: true, resetRecovered: true });
  mark('Invalid date scope preserves the prior view; a failed financial read retains date/reset controls and retries successfully');

  await close();
  await page.setViewportSize({ width: 390, height: 844 });
  const mobileNavigationGeometry = [];
  for (const target of ['parties', 'overview']) {
    await ui(`nav-${target}`).focus();
    await page.keyboard.press('Enter');
    await ui(target === 'parties' ? 'party-form' : 'overview').waitFor({ state: 'visible' });
    await until(() => page.evaluate(() => document.activeElement?.id === 'content'), `${target} mobile keyboard navigation focuses main content`);
    await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
    const geometry = await page.evaluate(() => {
      const title = document.querySelector('#page-title');
      const titleRect = title.getBoundingClientRect();
      const sidebarRect = document.querySelector('.sidebar').getBoundingClientRect();
      const hit = document.elementFromPoint(titleRect.left + titleRect.width / 2, titleRect.top + 2);
      const skip = document.querySelector('.skip-link');
      return {
        scrollY, viewportWidth: innerWidth, activeElementId: document.activeElement?.id,
        titleTop: titleRect.top, titleBottom: titleRect.bottom, sidebarBottom: sidebarRect.bottom,
        titleTopExposed: hit === title || title.contains(hit),
        skipFocused: skip.matches(':focus'), skipBottom: skip.getBoundingClientRect().bottom,
      };
    });
    assert.equal(geometry.viewportWidth, 390);
    assert.equal(geometry.activeElementId, 'content');
    assert.equal(geometry.scrollY, 0, `${target}: actual navigation keeps the heading at the page origin`);
    assert.ok(geometry.titleTop >= geometry.sidebarBottom, `${target}: the heading clears sticky navigation`);
    assert.equal(geometry.titleTopExposed, true, `${target}: hit testing exposes the heading, not the navigation`);
    assert.equal(geometry.skipFocused, false);
    assert.ok(geometry.skipBottom <= 0, `${target}: unfocused skip link remains outside the viewport`);
    mobileNavigationGeometry.push({ page: target, ...geometry });
  }
  await page.setViewportSize({ width: 1440, height: 1000 });
  await ui('nav-parties').focus();
  await page.keyboard.press('Enter');
  await ui('party-form').waitFor({ state: 'visible' });
  await until(() => page.evaluate(() => document.activeElement?.id === 'content'), 'keyboard navigation focuses replacement main content');
  await page.keyboard.press('Tab');
  assert.equal(await page.evaluate(() => document.querySelector('#content').contains(document.activeElement)), true, 'Tab proceeds into the newly loaded content');
  await ui('nav-documents').focus();
  await page.keyboard.press('Enter');
  await ui('document-form').waitFor({ state: 'visible' });
  await ui('documents-list-tab').click();
  const sourceButton = ui(`source-link-${closedDocument.id}`);
  await sourceButton.focus();
  await page.keyboard.press('Enter');
  await dialog.getByRole('heading', { name: closedDocument.number, exact: true }).waitFor({ state: 'visible' });
  assert.equal(await page.evaluate(() => document.querySelector('#detail-dialog').contains(document.activeElement)), true);
  await page.keyboard.press('Escape');
  await until(() => dialog.isVisible().then(visible => !visible), 'native dialog closes with Escape');
  assert.equal(await page.evaluate(() => document.activeElement?.dataset.testid), `source-link-${closedDocument.id}`, 'Escape restores focus to its source button');
  reviewRegressions.push({ scenario: 'keyboard-navigation-and-dialog-focus', navigationFocus: 'content', tabStaysInContent: true, mobileNavigationGeometry,
    escapeClosesDialog: true, focusReturnedToSourceButton: true });
  mark('Keyboard navigation focuses unobscured main content at 390px; source dialogs accept Enter, close with Escape and restore source-button focus');
  return reviewRegressions.slice(firstClosureEvidence);
}
