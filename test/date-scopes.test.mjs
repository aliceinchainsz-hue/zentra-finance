import {mkdtemp} from './support/fixture-paths.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { preparePeriodReview } from './reconciliation-helpers.mjs';
import {rm} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, dirname, basename, resolve } from 'node:path';
import { FinanceService, DomainError } from './support/fixture-service.mjs';

const COMPANY = 'demo-company';
const PASSWORD = 'Demo-2026!';

async function fixture(t) {
  const directory = await mkdtemp(join(tmpdir(), 'finance-date-scopes-'));
  const service = new FinanceService(join(directory, 'dates.sqlite'));
  t.after(async () => {
    try { service.close(); }
    finally {
      assert.equal(dirname(resolve(directory)), resolve(tmpdir()));
      assert.ok(basename(directory).startsWith('finance-date-scopes-'));
      await rm(directory, { recursive: true, force: true });
    }
  });
  service.seedDemo();
  const admin = service.authenticate('admin@demo.local', PASSWORD);
  const viewer = service.authenticate('viewer@demo.local', PASSWORD);
  const accountant = service.authenticate('accountant@demo.local', PASSWORD);
  const outsider = service.authenticate('outsider@demo.local', PASSWORD);
  const command = (action, input, key) => service.command(admin, COMPANY, action, input, key);
  const document = command('document.post', {
    kind: 'sale', number: 'DATE-SALE-001', partyId: 'demo-customer',
    date: '2026-10-01', dueDate: '2026-10-31',
    lines: [{ description: 'Synthetic date-scope service', quantity: '1', unitPrice: '1000', taxRate: '20' }],
  }, 'date-document');
  const payment = command('payment.post', {
    documentId: document.id, cashAccountId: 'demo-bank', date: '2026-10-03',
    amount: '400', number: 'DATE-RECEIPT-001',
  }, 'date-payment');
  const transfer = command('transfer.post', {
    fromCashAccountId: 'demo-bank', toCashAccountId: 'demo-cash', date: '2026-10-04',
    amount: '250', reference: 'Synthetic date-scope transfer',
  }, 'date-transfer');
  const paymentReversal = command('payment.reverse', {
    id: payment.id, date: '2026-10-05', reason: 'Synthetic payment correction',
  }, 'date-payment-reversal');
  const documentReversal = command('document.reverse', {
    id: document.id, date: '2026-10-07', reason: 'Synthetic sale cancellation',
  }, 'date-document-reversal');
  const read = (resource, params = {}, user = admin, company = COMPANY) => service.read(user, company, resource, params);
  return { service, admin, viewer, accountant, outsider, document, payment, transfer,
    paymentReversal, documentReversal, read };
}

function rejectDomain(fn, status, code) {
  assert.throws(fn, error => {
    assert.ok(error instanceof DomainError, `Expected DomainError, received ${error?.name}`);
    assert.equal(error.status, status, error.message);
    assert.equal(error.code, code);
    return true;
  });
}

function scoped(value, asOf) {
  assert.equal(value.asOf, asOf);
  assert.equal(value.companyId, COMPANY);
  assert.equal(value.currency, 'TRY');
  assert.equal(value.ruleVersion, 'TRY-LINE-HALF-UP-v1');
  assert.equal(typeof value.generatedAt, 'string');
  assert.ok(Number.isFinite(Date.parse(value.generatedAt)));
  assert.ok(value.scope.includes(asOf));
}

function noReversal(value) {
  assert.equal(value.reversalJournalId, null);
  assert.equal(value.reversalDate, null);
  assert.equal(value.reversalReason, null);
}

function matchesListedFields(detail, listed) {
  for (const field of ['id', 'date', 'status', 'currentStatus', 'journalId', 'reversalJournalId', 'reversalDate', 'reversalReason']) {
    assert.equal(detail[field], listed[field], `Detail/list disagree on ${field}`);
  }
}

test('historical document detail excludes later payments and reversal metadata while preserving its then-current balance', async t => {
  const f = await fixture(t);
  const expectations = [
    ['2026-10-01', 'posted', '1200.00', 0],
    ['2026-10-02', 'posted', '1200.00', 0],
    ['2026-10-03', 'posted', '800.00', 1],
    ['2026-10-04', 'posted', '800.00', 1],
    ['2026-10-05', 'posted', '1200.00', 1],
    ['2026-10-06', 'posted', '1200.00', 1],
    ['2026-10-07', 'reversed', '0.00', 1],
  ];
  for (const [asOf, status, outstanding, paymentCount] of expectations) {
    const detail = f.read('document', { id: f.document.id, asOf });
    scoped(detail, asOf);
    scoped(detail.journal, asOf);
    assert.equal(detail.status, status, asOf);
    assert.equal(detail.currentStatus, 'reversed', asOf);
    assert.equal(detail.outstanding, outstanding, asOf);
    assert.equal(detail.total, '1200.00');
    assert.equal(detail.payments.length, paymentCount, asOf);
    assert.equal(detail.journal.id, f.document.journalId);
    assert.equal(detail.journal.date, '2026-10-01');
    assert.equal(detail.journal.sourceId, f.document.id);
    if (asOf < '2026-10-07') {
      noReversal(detail);
      assert.equal(detail.reversalJournal, null);
    } else {
      assert.equal(detail.reversalJournalId, f.documentReversal.reversalJournalId);
      assert.equal(detail.reversalDate, '2026-10-07');
      assert.equal(detail.reversalReason, 'Synthetic sale cancellation');
      scoped(detail.reversalJournal, asOf);
      assert.equal(detail.reversalJournal.date, '2026-10-07');
      assert.equal(detail.reversalJournal.reversalOf, detail.journalId);
    }
    const listed = f.read('documents', { asOf }).find(row => row.id === detail.id);
    assert.ok(listed);
    matchesListedFields(detail, listed);
    assert.equal(listed.outstanding, outstanding);
    assert.doesNotThrow(() => JSON.stringify(detail));
  }
  const latest = f.read('document', { id: f.document.id });
  assert.equal(latest.asOf, null);
  assert.equal(latest.status, 'reversed');
  assert.equal(latest.reversalJournalId, f.documentReversal.reversalJournalId);
});

test('payment detail, payment list and document attachments project the same historical reversal state', async t => {
  const f = await fixture(t);
  assert.deepEqual(f.read('payments', { asOf: '2026-10-02' }), []);
  for (const asOf of ['2026-10-03', '2026-10-04', '2026-10-05', '2026-10-06']) {
    const detail = f.read('payment', { id: f.payment.id, asOf });
    const listed = f.read('payments', { asOf }).find(row => row.id === f.payment.id);
    const embedded = f.read('document', { id: f.document.id, asOf }).payments[0];
    scoped(detail, asOf);
    scoped(detail.journal, asOf);
    matchesListedFields(detail, listed);
    matchesListedFields(detail, embedded);
    assert.equal(detail.amount, '400.00');
    assert.equal(detail.currentStatus, 'reversed');
    assert.equal(detail.journal.id, f.payment.journalId);
    assert.equal(detail.journal.date, '2026-10-03');
    if (asOf < '2026-10-05') {
      assert.equal(detail.status, 'posted');
      noReversal(detail);
      noReversal(embedded);
      assert.equal(detail.reversalJournal, null);
    } else {
      assert.equal(detail.status, 'reversed');
      assert.equal(detail.reversalJournalId, f.paymentReversal.reversalJournalId);
      assert.equal(detail.reversalDate, '2026-10-05');
      assert.equal(detail.reversalReason, 'Synthetic payment correction');
      scoped(detail.reversalJournal, asOf);
      assert.equal(detail.reversalJournal.date, '2026-10-05');
      assert.equal(detail.reversalJournal.reversalOf, f.payment.journalId);
    }
  }
});

test('each source and journal detail enforces an inclusive financial-date boundary with precise errors', async t => {
  const f = await fixture(t);
  const cases = [
    ['document', f.document.id, '2026-09-30', '2026-10-01'],
    ['payment', f.payment.id, '2026-10-02', '2026-10-03'],
    ['transfer', f.transfer.id, '2026-10-03', '2026-10-04'],
    ['journal', f.document.journalId, '2026-09-30', '2026-10-01'],
    ['journal', f.payment.journalId, '2026-10-02', '2026-10-03'],
    ['journal', f.transfer.journalId, '2026-10-03', '2026-10-04'],
    ['journal', f.paymentReversal.reversalJournalId, '2026-10-04', '2026-10-05'],
    ['journal', f.documentReversal.reversalJournalId, '2026-10-06', '2026-10-07'],
  ];
  for (const [resource, id, before, onDate] of cases) {
    rejectDomain(() => f.read(resource, { id, asOf: before }), 404, 'OUTSIDE_DATE_SCOPE');
    const visible = f.read(resource, { id, asOf: onDate });
    scoped(visible, onDate);
    assert.equal(visible.id, id);
    assert.equal(visible.date, onDate);
    assert.doesNotThrow(() => JSON.stringify(visible));
  }
  assert.deepEqual(f.read('documents', { asOf: '2026-09-30' }), []);
  assert.deepEqual(f.read('transfers', { asOf: '2026-10-03' }), []);
  const transfer = f.read('transfer', { id: f.transfer.id, asOf: '2026-10-04' });
  scoped(transfer.journal, '2026-10-04');
  assert.equal(transfer.amount, '250.00');
  assert.equal(transfer.journal.sourceId, f.transfer.id);
  for (const [resource, id] of cases.slice(0, 4)) {
    rejectDomain(() => f.read(resource, { id, asOf: '2026-02-30' }), 400, 'VALIDATION');
    rejectDomain(() => f.read(resource, { id: 'nonexistent-source', asOf: '2026-10-07' }), 404, 'NOT_FOUND');
  }
});

test('historical report amounts and all source drilldowns agree with the same cutoff after later reversals', async t => {
  const f = await fixture(t);
  const expectations = [
    ['2026-10-02', '1200.00', '20000.00', '20000.00', '0.00', '1000.00'],
    ['2026-10-04', '800.00', '20400.00', '20150.00', '250.00', '1000.00'],
    ['2026-10-05', '1200.00', '20000.00', '19750.00', '250.00', '1000.00'],
    ['2026-10-07', '0.00', '20000.00', '19750.00', '250.00', '0.00'],
  ];
  for (const [asOf, receivables, cashBalance, bankBalance, pettyBalance, netSales] of expectations) {
    const overview = f.read('overview', { asOf });
    const document = f.read('document', { id: f.document.id, asOf });
    const party = f.read('party-ledger', { partyId: 'demo-customer', asOf });
    const bank = f.read('cash-ledger', { cashAccountId: 'demo-bank', asOf });
    const pettyCash = f.read('cash-ledger', { cashAccountId: 'demo-cash', asOf });
    const trial = f.read('trial-balance', { asOf });
    for (const report of [overview, party, bank, pettyCash, trial]) scoped(report, asOf);
    assert.equal(overview.receivables, receivables);
    assert.equal(document.outstanding, receivables);
    assert.equal(party.balance, receivables);
    assert.equal(trial.rows.find(row => row.accountCode === '120').balance, receivables);
    assert.equal(overview.cashBalance, cashBalance);
    assert.equal(bank.balance, bankBalance);
    assert.equal(pettyCash.balance, pettyBalance);
    assert.equal(overview.netSales, netSales);
    assert.equal(trial.difference, '0.00');
    assert.equal(trial.totalDebit, trial.totalCredit);
    for (const row of [...party.rows, ...bank.rows, ...pettyCash.rows]) {
      assert.ok(row.date <= asOf);
      const journal = f.read('journal', { id: row.journalId, asOf });
      assert.equal(journal.sourceId, row.sourceId);
      assert.equal(journal.date, row.date);
    }
    for (const source of overview.sources) {
      const sourceDetail = f.read('document', { id: source.sourceId, asOf });
      assert.equal(sourceDetail.outstanding, source.outstanding);
      assert.equal(sourceDetail.journalId, source.journalId);
    }
  }
  assert.equal(f.service.verifyAll().ok, true);
});

test('historical source reads preserve tenant/company boundaries and recheck current membership and active state', async t => {
  const f = await fixture(t);
  const resources = [['document', f.document.id], ['payment', f.payment.id],
    ['transfer', f.transfer.id], ['journal', f.document.journalId]];
  for (const [resource, id] of resources) {
    assert.equal(f.read(resource, { id, asOf: '2026-10-04' }, f.viewer).id, id);
    // Authorization runs before financial-date existence checks, preventing scope probing.
    rejectDomain(() => f.read(resource, { id, asOf: '2026-09-30' }, f.outsider), 403, 'FORBIDDEN');
    rejectDomain(() => f.read(resource, { id, asOf: '2026-10-04' }, f.accountant, 'demo-company-2'), 403, 'FORBIDDEN');
  }
  f.service.accessCommand(f.admin,'membership.set',{id:f.viewer.id,companyId:COMPANY,granted:false,expectedRevision:f.viewer.revision,
    reason:'Synthetic historical access withdrawal'},'date-withdraw-viewer');
  for (const [resource, id] of resources) {
    rejectDomain(() => f.read(resource, { id, asOf: '2026-10-04' }, f.viewer), 401, 'UNAUTHENTICATED');
    rejectDomain(() => f.read(resource, { id, asOf: '2026-10-04' }, f.service.getUser(f.viewer.id)), 403, 'FORBIDDEN');
  }
  f.service.accessCommand(f.admin,'user.update',{id:f.accountant.id,name:f.accountant.name,role:f.accountant.role,active:false,
    expectedRevision:f.accountant.revision,reason:'Synthetic account deactivation'},'date-deactivate-accountant');
  rejectDomain(() => f.read('document', { id: f.document.id, asOf: '2026-10-04' }, f.accountant), 401, 'UNAUTHENTICATED');
  assert.equal(f.service.verifyAll().ok,true);
});

test('period closure uses current roles even for cached commands and keeps historical reads available', async t => {
  const f = await fixture(t);
  const period = f.read('periods').find(row => row.start <= '2026-10-01' && row.end >= '2026-10-07');
  assert.ok(period);
  const beforeAudit = f.read('audit');
  for (const user of [f.viewer, f.accountant, { ...f.viewer, role: 'admin' }]) {
    rejectDomain(() => f.service.command(user, COMPANY, 'period.close', { id: period.id }, `forbidden-close-${user.id}`), 403, 'FORBIDDEN');
  }
  assert.equal(f.read('periods').find(row => row.id === period.id).status, 'open');
  assert.deepEqual(f.read('audit'), beforeAudit);
  const closeInput = preparePeriodReview(f.service, f.admin, COMPANY, period);
  const closed = f.service.command(f.admin, COMPANY, 'period.review-close', closeInput, 'date-period-close');
  assert.equal(closed.status, 'closed');
  const guardianId=f.service.accessCommand(f.admin,'user.create',{username:'date-guardian@synthetic.local',name:'Synthetic second administrator',role:'admin',
    password:'Synthetic-Guardian-2026',companyIds:[COMPANY],reason:'Preserve administrator access while checking period closure'},'date-create-guardian').event.targetUserId;
  f.service.accessCommand(f.service.getUser(guardianId),'user.update',{id:f.admin.id,name:f.admin.name,role:'viewer',active:true,
    expectedRevision:f.admin.revision,reason:'Synthetic role downgrade after period closure'},'date-downgrade-admin');
  const downgraded=f.service.getUser(f.admin.id),afterCloseAudit=f.read('audit',{},downgraded);
  rejectDomain(() => f.service.command(f.admin, COMPANY, 'period.review-close', closeInput, 'date-period-close'), 401, 'UNAUTHENTICATED');
  rejectDomain(() => f.service.command(downgraded, COMPANY, 'period.review-close', closeInput, 'date-period-close'), 403, 'FORBIDDEN');
  assert.equal(f.read('document', { id: f.document.id, asOf: '2026-10-04' }, downgraded).outstanding, '800.00');
  assert.deepEqual(f.read('audit',{},downgraded), afterCloseAudit);
  f.service.accessCommand(f.service.getUser(guardianId),'user.update',{id:downgraded.id,name:downgraded.name,role:'admin',active:true,
    expectedRevision:downgraded.revision,reason:'Synthetic restore administrator role'},'date-restore-admin');
  const restored=f.service.getUser(f.admin.id),journalsBefore=f.read('journals',{},restored);
  rejectDomain(() => f.service.command(restored, COMPANY, 'document.post', {
    kind: 'sale', number: 'CLOSED-DATE-SALE', partyId: 'demo-customer', date: '2026-10-02', dueDate: '2026-10-31',
    lines: [{ description: 'Rejected backdated synthetic sale', quantity: '1', unitPrice: '100', taxRate: '20' }],
  }, 'closed-date-document'), 409, 'PERIOD_CLOSED');
  assert.deepEqual(f.read('journals',{},restored), journalsBefore);
  assert.equal(f.read('document', { id: f.document.id, asOf: '2026-10-04' }, f.viewer).outstanding, '800.00');
  assert.equal(f.service.verifyAll().ok, true);
});
