import {mkdtemp} from './support/fixture-paths.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import {rm} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { FinanceService, DomainError } from './support/fixture-service.mjs';
import { preparePeriodReview } from './reconciliation-helpers.mjs';

const COMPANY = 'demo-company';
const DATE = '2026-10-03';
const PASSWORD = 'Demo-2026!';

async function fixture(t) {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'finance-core-test-'));
  const dbPath = path.join(directory, 'test.sqlite');
  const service = new FinanceService(dbPath);
  service.seedDemo();
  const additionalServices = [];
  let closed = false;
  const close = () => { if (!closed) { service.close(); closed = true; } };
  const open = file => { const extra = new FinanceService(file); additionalServices.push(extra); return extra; };
  t.after(async () => {
    for (const extra of additionalServices) extra.close();
    close();
    await rm(directory, { recursive: true, force: true });
  });
  const admin = service.authenticate('admin@demo.local', PASSWORD);
  assert.ok(admin && admin.id, 'demo administrator must authenticate');
  const parties = service.read(admin, COMPANY, 'parties');
  const accounts = service.read(admin, COMPANY, 'cash-accounts');
  const customer = parties.find(p => p.kind === 'customer' || p.kind === 'both');
  const supplier = parties.find(p => p.kind === 'supplier' || p.kind === 'both');
  const bank = accounts.find(a => a.kind === 'bank');
  assert.ok(customer && supplier && bank, 'seed must contain parties and a bank');
  return { service, admin, customer, supplier, bank, dbPath, close, open };
}

function documentInput(partyId, overrides = {}) {
  return { kind: 'sale', number: 'SALE-001', partyId, date: DATE, dueDate: '2026-10-31',
    lines: [{ description: 'Synthetic consulting', quantity: '1', unitPrice: '1000', taxRate: '20' }],
    ...overrides };
}

function postDocument(f, overrides = {}, key = 'sale-001') {
  return f.service.command(f.admin, COMPANY, 'document.post', documentInput(f.customer.id, overrides), key);
}

function postPayment(f, documentId, amount, key, overrides = {}) {
  return f.service.command(f.admin, COMPANY, 'payment.post', {
    documentId, cashAccountId: f.bank.id, date: DATE, amount, number: key, ...overrides,
  }, key);
}

function domainReject(fn, statuses = [400, 403, 404, 409, 422]) {
  assert.throws(fn, error => {
    assert.ok(error instanceof DomainError, `expected DomainError, received ${error?.name}`);
    assert.ok(statuses.includes(error.status), `unexpected status ${error.status}: ${error.message}`);
    assert.equal(typeof error.code, 'string');
    return true;
  });
}

function amountsInRows(rows, side) {
  return rows.reduce((sum, row) => {
    assert.match(row[side], /^-?\d+\.\d{2}$/);
    const negative = row[side].startsWith('-');
    const minor = BigInt(row[side].replace('-', '').replace('.', ''));
    return sum + (negative ? -minor : minor);
  }, 0n);
}

test('service acceptance: sale, purchase and partial settlements reconcile to source journals', async t => {
  const f = await fixture(t);
  const initial = f.service.read(f.admin, COMPANY, 'overview');
  assert.equal(initial.cashBalance, '20000.00');
  assert.equal(initial.receivables, '0.00');
  assert.equal(initial.payables, '0.00');
  const sale = postDocument(f);
  const purchase = postDocument(f, { kind: 'purchase', number: 'BUY-001', partyId: f.supplier.id,
    lines: [{ description: 'Synthetic service expense', quantity: '1', unitPrice: '500', taxRate: '20' }] }, 'purchase-001');
  const receipt = postPayment(f, sale.id, '400', 'receipt-001');
  const payment = postPayment(f, purchase.id, '250', 'payment-001');
  assert.equal(sale.total, '1200.00');
  assert.equal(purchase.total, '600.00');
  const overview = f.service.read(f.admin, COMPANY, 'overview');
  assert.deepEqual(Object.fromEntries(['cashBalance', 'receivables', 'payables', 'netSales', 'expenses', 'trialBalanceDifference']
    .map(k => [k, overview[k]])), {
    cashBalance: '20150.00', receivables: '800.00', payables: '350.00',
    netSales: '1000.00', expenses: '500.00', trialBalanceDifference: '0.00',
  });
  assert.equal(overview.currency, 'TRY');
  assert.equal(overview.ruleVersion, 'TRY-LINE-HALF-UP-v1');
  assert.ok(overview.generatedAt);
  assert.ok(overview.scope);
  assert.equal(overview.asOf, null);
  const trial = f.service.read(f.admin, COMPANY, 'trial-balance');
  assert.equal(trial.difference, '0.00');
  assert.equal(trial.totalDebit, trial.totalCredit);
  assert.equal(amountsInRows(trial.rows, 'debit'), amountsInRows(trial.rows, 'credit'));
  for (const source of [sale, purchase, receipt, payment]) {
    assert.ok(source.id && source.journalId);
    const journal = f.service.read(f.admin, COMPANY, 'journal', { id: source.journalId });
    assert.equal(journal.sourceId, source.id);
    assert.ok(journal.lines.length >= 2);
    assert.equal(amountsInRows(journal.lines, 'debit'), amountsInRows(journal.lines, 'credit'));
  }
  const saleDetail = f.service.read(f.admin, COMPANY, 'document', { id: sale.id });
  assert.equal(saleDetail.outstanding, '800.00');
  assert.equal(saleDetail.lines[0].description, 'Synthetic consulting');
  assert.ok(saleDetail.journal);
  const customerLedger = f.service.read(f.admin, COMPANY, 'party-ledger', { partyId: f.customer.id });
  assert.equal(customerLedger.balance, '800.00');
  assert.ok(customerLedger.rows.some(row => row.sourceId === sale.id && row.journalId === sale.journalId));
  assert.ok(customerLedger.rows.some(row => row.sourceId === receipt.id && row.journalId === receipt.journalId));
  const cashLedger = f.service.read(f.admin, COMPANY, 'cash-ledger', { cashAccountId: f.bank.id });
  assert.equal(cashLedger.balance, '20150.00');
  assert.ok(cashLedger.rows.some(row => row.sourceId === payment.id));
  assert.equal(f.service.read(f.admin, COMPANY, 'integrity').ok, true);
});

test('decimal strings preserve values beyond the binary floating-point safe integer boundary', async t => {
  const f = await fixture(t);
  const document = postDocument(f, { lines: [{ description: 'Exact large synthetic amount', quantity: '1',
    unitPrice: '90071992547409.91', taxRate: '0' }] });
  assert.equal(document.net, '90071992547409.91');
  assert.equal(document.total, '90071992547409.91');
  assert.equal(f.service.read(f.admin, COMPANY, 'overview').receivables, '90071992547409.91');
  assert.doesNotThrow(() => JSON.stringify(document));
});

test('line rounding applies exact quantity/price scales and half-up at line and tax boundaries', async t => {
  const f = await fixture(t);
  const decimal = postDocument(f, { lines: [{ description: 'Fractional units', quantity: '3.125', unitPrice: '4.5678', taxRate: '20' }] });
  assert.equal(decimal.net, '14.27');
  assert.equal(decimal.tax, '2.85');
  assert.equal(decimal.total, '17.12');
  const halves = postDocument(f, { number: 'ROUND-002', lines: [
    { description: 'Half cent', quantity: '2.5', unitPrice: '0.0020', taxRate: '50' },
  ] }, 'round-002');
  assert.equal(halves.net, '0.01');
  assert.equal(halves.tax, '0.01');
  assert.equal(halves.total, '0.02');
  const perLine = postDocument(f, { number: 'ROUND-003', lines: Array.from({ length: 3 }, (_, i) => ({
    description: `Tiny taxable line ${i + 1}`, quantity: '1', unitPrice: '0.02', taxRate: '20',
  })) }, 'round-003');
  assert.equal(perLine.net, '0.06');
  assert.equal(perLine.tax, '0.00', 'round each 0.004 tax before summing');
  assert.equal(perLine.total, '0.06');
});

test('invalid precision, numeric money, negative amount and overflow reject without financial effects', async t => {
  const f = await fixture(t);
  const before = f.service.read(f.admin, COMPANY, 'journals').length;
  const values = [
    { quantity: '1.0001' }, { unitPrice: '1.00001' }, { taxRate: '20.001' },
    { unitPrice: 1000 }, { quantity: '-1' }, { unitPrice: '-1' },
    { quantity: '999999999999999999', unitPrice: '999999999999999999' },
    { unitPrice: 'NaN' }, { unitPrice: '1e3' },
  ];
  for (const [index, invalid] of values.entries()) {
    domainReject(() => postDocument(f, { number: `INVALID-${index}`, lines: [{ description: 'Invalid synthetic line',
      quantity: '1', unitPrice: '100', taxRate: '20', ...invalid }] }, `invalid-${index}`));
  }
  assert.equal(f.service.read(f.admin, COMPANY, 'journals').length, before);
  assert.equal(f.service.read(f.admin, COMPANY, 'documents').length, 0);
});

test('idempotency replays identical result once, rejects changed payload and duplicate source number', async t => {
  const f = await fixture(t);
  const before = f.service.read(f.admin, COMPANY, 'journals').length;
  const first = postDocument(f, {}, 'fixed-key');
  const second = postDocument(f, {}, 'fixed-key');
  assert.deepEqual(second, first);
  assert.equal(f.service.read(f.admin, COMPANY, 'documents').length, 1);
  assert.equal(f.service.read(f.admin, COMPANY, 'journals').length, before + 1);
  domainReject(() => postDocument(f, { number: 'CHANGED' }, 'fixed-key'), [409]);
  domainReject(() => postDocument(f, {}, 'new-key-for-same-source'), [409]);
  assert.equal(f.service.read(f.admin, COMPANY, 'journals').length, before + 1);
});

test('overpayment and invalid settlement directions do not create payment or journal effects', async t => {
  const f = await fixture(t);
  const sale = postDocument(f);
  const before = f.service.read(f.admin, COMPANY, 'journals').length;
  for (const [i, amount] of ['1200.01', '-1', '0', '0.001'].entries()) {
    domainReject(() => postPayment(f, sale.id, amount, `bad-payment-${i}`));
  }
  assert.equal(f.service.read(f.admin, COMPANY, 'payments').length, 0);
  assert.equal(f.service.read(f.admin, COMPANY, 'journals').length, before);
  assert.equal(f.service.read(f.admin, COMPANY, 'document', { id: sale.id }).outstanding, '1200.00');
});

test('reversals require reason, preserve original journal and restore balances in dependency order', async t => {
  const f = await fixture(t);
  const sale = postDocument(f);
  const receipt = postPayment(f, sale.id, '400', 'receipt-001');
  const originalJournal = f.service.read(f.admin, COMPANY, 'journal', { id: sale.journalId });
  domainReject(() => f.service.command(f.admin, COMPANY, 'document.reverse', {
    id: sale.id, date: DATE, reason: 'Cancel synthetic test',
  }, 'reverse-sale-before-payment'), [409, 422]);
  domainReject(() => f.service.command(f.admin, COMPANY, 'payment.reverse', {
    id: receipt.id, date: DATE, reason: '',
  }, 'reverse-payment-empty-reason'));
  const reversal = f.service.command(f.admin, COMPANY, 'payment.reverse', {
    id: receipt.id, date: DATE, reason: 'Wrong synthetic settlement',
  }, 'reverse-payment');
  assert.equal(reversal.journalId, receipt.journalId, 'original source journal link is preserved');
  assert.ok(reversal.reversalJournalId);
  assert.notEqual(reversal.reversalJournalId, receipt.journalId);
  const reversalJournal = f.service.read(f.admin, COMPANY, 'journal', { id: reversal.reversalJournalId });
  assert.equal(reversalJournal.reversalOf, receipt.journalId);
  assert.equal(f.service.read(f.admin, COMPANY, 'document', { id: sale.id }).outstanding, '1200.00');
  assert.equal(f.service.read(f.admin, COMPANY, 'overview').cashBalance, '20000.00');
  const saleReversal = f.service.command(f.admin, COMPANY, 'document.reverse', {
    id: sale.id, date: DATE, reason: 'Cancel synthetic sale',
  }, 'reverse-sale');
  assert.equal(saleReversal.journalId, sale.journalId, 'original document journal link is preserved');
  assert.ok(saleReversal.reversalJournalId);
  assert.notEqual(saleReversal.reversalJournalId, sale.journalId);
  assert.equal(f.service.read(f.admin, COMPANY, 'journal', { id: saleReversal.reversalJournalId }).reversalOf, sale.journalId);
  assert.equal(f.service.read(f.admin, COMPANY, 'document', { id: sale.id }).status, 'reversed');
  const overview = f.service.read(f.admin, COMPANY, 'overview');
  assert.equal(overview.receivables, '0.00');
  assert.equal(overview.netSales, '0.00');
  assert.equal(overview.trialBalanceDifference, '0.00');
  const persistedJournal = ({ generatedAt, ...journal }) => journal;
  assert.deepEqual(persistedJournal(f.service.read(f.admin, COMPANY, 'journal', { id: sale.journalId })), persistedJournal(originalJournal));
  domainReject(() => f.service.command(f.admin, COMPANY, 'document.reverse', {
    id: sale.id, date: DATE, reason: 'Another reversal',
  }, 'reverse-sale-again'), [409, 422]);
});

test('company and tenant boundaries apply to reads and referenced parties, accounts and documents', async t => {
  const f = await fixture(t);
  const outsider = f.service.authenticate('outsider@demo.local', PASSWORD);
  assert.deepEqual(f.service.companies(outsider).map(c => c.id), ['other-company']);
  for (const resource of ['overview', 'documents', 'journals', 'parties', 'cash-accounts', 'audit', 'integrity']) {
    domainReject(() => f.service.read(outsider, COMPANY, resource), [403, 404]);
    domainReject(() => f.service.read(f.admin, 'other-company', resource), [403, 404]);
  }
  const sale = postDocument(f);
  domainReject(() => f.service.read(f.admin, 'demo-company-2', 'document', { id: sale.id }), [403, 404]);
  domainReject(() => f.service.read(f.admin, 'demo-company-2', 'journal', { id: sale.journalId }), [403, 404]);
  domainReject(() => f.service.command(f.admin, 'demo-company-2', 'document.post', documentInput(f.customer.id), 'foreign-party'), [403, 404, 422]);
  domainReject(() => f.service.command(f.admin, 'demo-company-2', 'payment.post', {
    documentId: sale.id, cashAccountId: f.bank.id, date: DATE, amount: '1', number: 'FOREIGN',
  }, 'foreign-payment'), [403, 404, 422]);
  assert.equal(f.service.read(f.admin, 'demo-company-2', 'overview').receivables, '0.00');
  assert.equal(f.service.read(f.admin, COMPANY, 'document', { id: sale.id }).outstanding, '1200.00');
});

test('viewer can inspect but cannot mutate; accountant cannot close period or create company', async t => {
  const f = await fixture(t);
  const viewer = f.service.authenticate('viewer@demo.local', PASSWORD);
  const accountant = f.service.authenticate('accountant@demo.local', PASSWORD);
  assert.equal(f.service.read(viewer, COMPANY, 'overview').cashBalance, '20000.00');
  domainReject(() => f.service.command(viewer, COMPANY, 'party.create', { code: 'V1', name: 'Forbidden', kind: 'customer' }, 'viewer-party'), [403]);
  domainReject(() => f.service.command(viewer, COMPANY, 'document.post', documentInput(f.customer.id), 'viewer-sale'), [403]);
  domainReject(() => f.service.createCompany(accountant, { name: 'Forbidden accountant company' }, 'accountant-company'), [403]);
  const period = f.service.read(f.admin, COMPANY, 'periods').find(p => p.start <= DATE && p.end >= DATE);
  assert.ok(period, 'seed must contain open period covering test date');
  domainReject(() => f.service.command(accountant, COMPANY, 'period.close', { id: period.id }, 'accountant-close'), [403]);
  const accepted = f.service.command(accountant, COMPANY, 'party.create', { code: 'A1', name: 'Synthetic accountant party', kind: 'customer' }, 'accountant-party');
  assert.ok(accepted.id);
});

test('invalid calendar dates and closed periods reject documents, payments and reversals', async t => {
  const f = await fixture(t);
  for (const [i, date] of ['2026-02-30', '2026-13-01', '2026-1-01', 'not-a-date'].entries()) {
    domainReject(() => postDocument(f, { number: `BAD-DATE-${i}`, date }, `bad-date-${i}`));
  }
  const sale = postDocument(f);
  const period = f.service.read(f.admin, COMPANY, 'periods').find(p => p.start <= DATE && p.end >= DATE);
  assert.ok(period);
  const closeInput = preparePeriodReview(f.service, f.admin, COMPANY, period);
  f.service.command(f.admin, COMPANY, 'period.review-close', closeInput, 'period-close');
  assert.equal(f.service.read(f.admin, COMPANY, 'periods').find(p => p.id === period.id).status, 'closed');
  domainReject(() => postDocument(f, { number: 'CLOSED-DATE' }, 'closed-document'), [409, 422]);
  domainReject(() => postPayment(f, sale.id, '100', 'closed-payment'), [409, 422]);
  domainReject(() => f.service.command(f.admin, COMPANY, 'document.reverse', {
    id: sale.id, date: DATE, reason: 'Closed period reversal',
  }, 'closed-reversal'), [409, 422]);
  assert.equal(f.service.read(f.admin, COMPANY, 'document', { id: sale.id }).outstanding, '1200.00');
});

test('cash transfer preserves combined cash and exposes both source-linked ledgers', async t => {
  const f = await fixture(t);
  const cash = f.service.command(f.admin, COMPANY, 'cash-account.create', { name: 'Synthetic petty cash', kind: 'cash' }, 'petty-cash');
  const before = f.service.read(f.admin, COMPANY, 'overview').cashBalance;
  const transfer = f.service.command(f.admin, COMPANY, 'transfer.post', {
    fromCashAccountId: f.bank.id, toCashAccountId: cash.id, date: DATE, amount: '750.25', reference: 'Synthetic float',
  }, 'float-transfer');
  assert.ok(transfer.id && transfer.journalId);
  assert.equal(f.service.read(f.admin, COMPANY, 'overview').cashBalance, before);
  assert.equal(f.service.read(f.admin, COMPANY, 'cash-ledger', { cashAccountId: cash.id }).balance, '750.25');
  assert.equal(f.service.read(f.admin, COMPANY, 'cash-ledger', { cashAccountId: f.bank.id }).balance, '19249.75');
  domainReject(() => f.service.command(f.admin, COMPANY, 'transfer.post', {
    fromCashAccountId: f.bank.id, toCashAccountId: f.bank.id, date: DATE, amount: '1', reference: 'Invalid self-transfer',
  }, 'self-transfer'));
});

test('new companies start isolated and permit scoped master data without changing existing books', async t => {
  const f = await fixture(t);
  const company = f.service.createCompany(f.admin, { name: 'Synthetic isolated company' }, 'new-company');
  assert.ok(company.id);
  const refreshedAdmin = f.service.getUser(f.admin.id);
  assert.ok(f.service.companies(refreshedAdmin).some(c => c.id === company.id));
  const party = f.service.command(refreshedAdmin, company.id, 'party.create', { code: 'NEW-001', name: 'Isolated customer', kind: 'customer' }, 'new-party');
  const account = f.service.command(refreshedAdmin, company.id, 'cash-account.create', { name: 'Isolated bank', kind: 'bank' }, 'new-bank');
  assert.ok(party.id && account.id);
  assert.equal(f.service.read(refreshedAdmin, company.id, 'overview').cashBalance, '0.00');
  assert.equal(f.service.read(f.admin, COMPANY, 'overview').cashBalance, '20000.00');
  domainReject(() => f.service.read(f.admin, COMPANY, 'cash-ledger', { cashAccountId: account.id }), [403, 404, 422]);
});

test('restart retains source documents, payments, journals, idempotency and reconciliation', async t => {
  const f = await fixture(t);
  const sale = postDocument(f);
  postPayment(f, sale.id, '400', 'receipt-001');
  const before = f.service.read(f.admin, COMPANY, 'overview');
  const documents = f.service.read(f.admin, COMPANY, 'documents');
  const journals = f.service.read(f.admin, COMPANY, 'journals');
  f.close();
  const reopened = f.open(f.dbPath);
  const admin = reopened.authenticate('admin@demo.local', PASSWORD);
  const after = reopened.read(admin, COMPANY, 'overview');
  for (const key of ['receivables', 'payables', 'cashBalance', 'netSales', 'expenses', 'trialBalanceDifference']) assert.equal(after[key], before[key]);
  assert.deepEqual(reopened.read(admin, COMPANY, 'documents'), documents);
  assert.deepEqual(reopened.read(admin, COMPANY, 'journals'), journals);
  assert.deepEqual(reopened.command(admin, COMPANY, 'document.post', documentInput(f.customer.id), 'sale-001'), sale);
  assert.equal(reopened.read(admin, COMPANY, 'integrity').ok, true);
});

test('database rejects posted journal, source, audit and outbox changes even outside the service API', async t => {
  const f = await fixture(t);
  const sale = postDocument(f);
  const queries = [
    ['UPDATE journals SET description=? WHERE id=?', ['tampered', sale.journalId], /POSTED_JOURNAL_IMMUTABLE/],
    ['DELETE FROM journals WHERE id=?', [sale.journalId], /POSTED_JOURNAL_IMMUTABLE/],
    ['UPDATE journal_lines SET debit=debit+1 WHERE journal_id=?', [sale.journalId], /POSTED_JOURNAL_IMMUTABLE/],
    ['DELETE FROM journal_lines WHERE journal_id=?', [sale.journalId], /POSTED_JOURNAL_IMMUTABLE/],
    ['UPDATE documents SET number=? WHERE id=?', ['tampered', sale.id], /SOURCE_IMMUTABLE/],
    ['DELETE FROM documents WHERE id=?', [sale.id], /SOURCE_IMMUTABLE/],
    ['UPDATE document_lines SET description=? WHERE document_id=?', ['tampered', sale.id], /SOURCE_IMMUTABLE/],
    ['DELETE FROM document_lines WHERE document_id=?', [sale.id], /SOURCE_IMMUTABLE/],
    ['UPDATE audit SET payload=? WHERE id=(SELECT MAX(id) FROM audit)', ['{}'], /AUDIT_APPEND_ONLY/],
    ['DELETE FROM audit WHERE id=(SELECT MAX(id) FROM audit)', [], /AUDIT_APPEND_ONLY/],
    ['UPDATE outbox SET payload=?', ['{}'], /OUTBOX_APPEND_ONLY/],
    ['DELETE FROM outbox', [], /OUTBOX_APPEND_ONLY/],
    ['UPDATE idempotency SET response=?', ['{}'], /IDEMPOTENCY_IMMUTABLE/],
    ['DELETE FROM idempotency', [], /IDEMPOTENCY_IMMUTABLE/],
  ];
  for (const [sql, parameters, expected] of queries) {
    assert.throws(() => f.service.db.prepare(sql).run(...parameters), expected, sql);
  }
  assert.equal(f.service.read(f.admin, COMPANY, 'document', { id: sale.id }).total, '1200.00');
  assert.equal(f.service.read(f.admin, COMPANY, 'integrity').ok, true);
});

test('historical report cutoffs use financial dates and preserve balances before later settlement reversal', async t => {
  const f = await fixture(t);
  const sale = postDocument(f, { date: '2026-10-01' });
  const receipt = postPayment(f, sale.id, '400', 'historical-receipt', { date: '2026-10-03' });
  f.service.command(f.admin, COMPANY, 'payment.reverse', {
    id: receipt.id, date: '2026-10-05', reason: 'Synthetic later correction',
  }, 'historical-reversal');
  const expectations = [
    ['2026-09-30', '0.00', '20000.00'],
    ['2026-10-02', '1200.00', '20000.00'],
    ['2026-10-04', '800.00', '20400.00'],
    ['2026-10-05', '1200.00', '20000.00'],
  ];
  for (const [asOf, receivables, cashBalance] of expectations) {
    const overview = f.service.read(f.admin, COMPANY, 'overview', { asOf });
    assert.equal(overview.asOf, asOf);
    assert.equal(overview.receivables, receivables);
    assert.equal(overview.cashBalance, cashBalance);
    assert.ok(overview.generatedAt && overview.scope);
    const ledger = f.service.read(f.admin, COMPANY, 'party-ledger', { partyId: f.customer.id, asOf });
    assert.equal(ledger.balance, receivables);
    assert.equal(f.service.read(f.admin, COMPANY, 'trial-balance', { asOf }).difference, '0.00');
  }
});

test('authorization rechecks stored role, membership and active status instead of trusting stale user objects', async t => {
  const f = await fixture(t);
  const viewer = f.service.authenticate('viewer@demo.local', PASSWORD);
  domainReject(() => f.service.command({ ...viewer, role: 'admin' }, COMPANY, 'party.create', {
    code: 'FORGED', name: 'Forged role attempt', kind: 'customer',
  }, 'forged-role'), [403]);
  const guardianId=f.service.accessCommand(f.admin,'user.create',{username:'core-guardian@synthetic.local',name:'Synthetic second administrator',role:'admin',
    password:'Synthetic-Guardian-2026',companyIds:[COMPANY],reason:'Preserve an active administrator during role revocation'},'core-create-guardian').event.targetUserId;
  const update=(id,patch)=>{
    const target=f.service._safeAccessUser(f.service._get('SELECT * FROM users WHERE id=?',id));
    return f.service.accessCommand(f.service.getUser(guardianId),'user.update',{id,name:target.name,role:target.role,active:target.active,
      expectedRevision:target.revision,reason:'Synthetic stored authority change',...patch},'core-update-'+id+'-'+target.revision);
  };
  update(f.admin.id,{role:'viewer'});
  domainReject(() => f.service.command(f.admin, COMPANY, 'party.create', {
    code: 'STALE', name: 'Stale administrator attempt', kind: 'customer',
  }, 'stale-role'), [401]);
  domainReject(()=>f.service.command(f.service.getUser(f.admin.id),COMPANY,'party.create',{
    code:'FRESH-VIEWER',name:'Fresh downgraded user cannot write',kind:'customer'},'fresh-viewer-role'),[403]);
  update(f.admin.id,{role:'admin'});
  const restored=f.service.getUser(f.admin.id);
  f.service.accessCommand(f.service.getUser(guardianId),'membership.set',{id:restored.id,companyId:COMPANY,granted:false,
    expectedRevision:restored.revision,reason:'Synthetic company access withdrawal'},'core-withdraw-membership');
  domainReject(() => f.service.read(restored, COMPANY, 'overview'), [401]);
  domainReject(() => f.service.read(f.service.getUser(f.admin.id), COMPANY, 'overview'), [403]);
  update(viewer.id,{active:false});
  domainReject(() => f.service.read(viewer, COMPANY, 'overview'), [401]);
  assert.equal(f.service.verifyAll().ok,true);
});

test('two int64-limit documents and their reversals retain exact aggregate reports beyond the storage limit', async t => {
  const f = await fixture(t);
  const lines = [{ description: 'Synthetic integer-boundary stress', quantity: '100', unitPrice: '922337203685477.5807', taxRate: '0' }];
  const first = postDocument(f, { number: 'BOUNDARY-001', lines }, 'boundary-001');
  const second = postDocument(f, { number: 'BOUNDARY-002', lines }, 'boundary-002');
  assert.equal(first.total, '92233720368547758.07');
  assert.equal(second.total, '92233720368547758.07');
  const before = f.service.read(f.admin, COMPANY, 'overview');
  assert.equal(before.receivables, '184467440737095516.14');
  assert.equal(before.netSales, '184467440737095516.14');
  const initialTrial = f.service.read(f.admin, COMPANY, 'trial-balance');
  assert.equal(initialTrial.totalDebit, '184467440737115516.14');
  assert.equal(initialTrial.totalCredit, initialTrial.totalDebit);
  assert.equal(initialTrial.difference, '0.00');
  for (const document of [first, second]) {
    f.service.command(f.admin, COMPANY, 'document.reverse', {
      id: document.id, date: DATE, reason: 'Reverse synthetic boundary stress',
    }, `reverse-${document.number}`);
  }
  const after = f.service.read(f.admin, COMPANY, 'overview');
  assert.equal(after.receivables, '0.00');
  assert.equal(after.netSales, '0.00');
  assert.equal(after.cashBalance, '20000.00');
  const finalTrial = f.service.read(f.admin, COMPANY, 'trial-balance');
  assert.equal(finalTrial.totalDebit, '368934881474211032.28');
  assert.equal(finalTrial.totalCredit, finalTrial.totalDebit);
  assert.equal(finalTrial.difference, '0.00');
  assert.equal(f.service.verifyAll().ok, true);
});

test('raw SQL cannot reverse a source with mismatched date, blank reason, foreign source identity or active settlement', async t => {
  const f = await fixture(t);
  const sale = postDocument(f);
  const db = f.service.db;
  const originalCount = f.service.read(f.admin, COMPANY, 'journals').length;
  function attempt(overrides) {
    db.exec('BEGIN IMMEDIATE');
    try {
      assert.throws(() => {
        const reversalId = f.service._reverseJournal(f.admin, COMPANY, sale.journalId, DATE, 'Synthetic database guard test',
          overrides.sourceType ?? 'document-reversal', overrides.sourceId ?? sale.id);
        db.prepare("UPDATE documents SET status='reversed',reversal_journal_id=?,reversal_date=?,reversal_reason=? WHERE id=?")
          .run(reversalId, overrides.date ?? DATE, overrides.reason ?? 'Synthetic database guard test', sale.id);
      }, /SOURCE_IMMUTABLE|REVERSAL|JOURNAL/, 'the database must enforce source reversal semantics');
    } finally { db.exec('ROLLBACK'); }
    assert.equal(f.service.read(f.admin, COMPANY, 'journals').length, originalCount);
    assert.equal(f.service.read(f.admin, COMPANY, 'document', { id: sale.id }).status, 'posted');
  }
  attempt({ date: '2026-10-04' });
  attempt({ reason: '' });
  attempt({ sourceType: 'payment-reversal' });
  attempt({ sourceId: 'different-source' });
  postPayment(f, sale.id, '400', 'active-settlement');
  db.exec('BEGIN IMMEDIATE');
  try {
    const reversalId = f.service._reverseJournal(f.admin, COMPANY, sale.journalId, DATE, 'Synthetic active payment guard', 'document-reversal', sale.id);
    assert.throws(() => db.prepare("UPDATE documents SET status='reversed',reversal_journal_id=?,reversal_date=?,reversal_reason=? WHERE id=?")
      .run(reversalId, DATE, 'Synthetic active payment guard', sale.id), /SOURCE_IMMUTABLE/);
  } finally { db.exec('ROLLBACK'); }
  assert.equal(f.service.read(f.admin, COMPANY, 'document', { id: sale.id }).outstanding, '800.00');
  assert.equal(f.service.verifyAll().ok, true);
});

test('database validates balancing and requires a building-to-posted journal transition', async t => {
  const f = await fixture(t);
  const sale = postDocument(f);
  const db = f.service.db;
  db.exec('BEGIN IMMEDIATE');
  try {
    const cloneHeader = db.prepare(`INSERT INTO journals(id,company_id,number,date,description,source_type,source_id,
      reversal_of,status,rule_version,created_at,created_by)
      SELECT ?,company_id,?,date,description,'test',?,NULL,?,rule_version,created_at,created_by FROM journals WHERE id=?`);
    assert.throws(() => cloneHeader.run('direct-post', 'TEST-DIRECT', 'direct-source', 'posted', sale.journalId), /JOURNAL_REQUIRES_VALIDATED_TRANSITION/);
    cloneHeader.run('unbalanced', 'TEST-UNBALANCED', 'unbalanced-source', 'building', sale.journalId);
    const cloneLine = db.prepare(`INSERT INTO journal_lines(id,journal_id,company_id,line_no,account_code,debit,credit,
      party_id,cash_account_id,description) SELECT ?,?,company_id,?,account_code,?,?,party_id,cash_account_id,description
      FROM journal_lines WHERE journal_id=? ORDER BY line_no LIMIT 1`);
    cloneLine.run('unbalanced-debit', 'unbalanced', 1, 1n, 0n, sale.journalId);
    assert.throws(() => db.prepare("UPDATE journals SET status='posted' WHERE id='unbalanced'").run(), /JOURNAL_NEEDS_TWO_LINES/);
    cloneLine.run('unbalanced-credit', 'unbalanced', 2, 0n, 2n, sale.journalId);
    assert.throws(() => db.prepare("UPDATE journals SET status='posted' WHERE id='unbalanced'").run(), /UNBALANCED_JOURNAL/);
  } finally { db.exec('ROLLBACK'); }
  assert.equal(f.service.read(f.admin, COMPANY, 'integrity').ok, true);
});

test('failure after source and journal creation rolls back all financial, audit, outbox and idempotency writes', async t => {
  const f = await fixture(t);
  const tables = ['documents', 'document_lines', 'journals', 'journal_lines', 'audit', 'outbox', 'idempotency'];
  const counts = () => Object.fromEntries(tables.map(name => [name, f.service.db.prepare(`SELECT COUNT(*) AS count FROM ${name}`).get().count]));
  for (const sideEffect of ['audit', 'outbox']) {
    const before = counts();
    f.service.db.exec(`CREATE TEMP TRIGGER test_fail_side_effect BEFORE INSERT ON ${sideEffect} BEGIN SELECT RAISE(ABORT, 'TEST_INJECTED_SIDE_EFFECT_FAILURE'); END;`);
    assert.throws(() => postDocument(f, { number: `ATOMIC-${sideEffect}` }, `atomic-${sideEffect}`));
    assert.deepEqual(counts(), before, 'no partial financial effects or consumed idempotency key may survive');
    f.service.db.exec('DROP TRIGGER test_fail_side_effect');
    const retry = postDocument(f, { number: `ATOMIC-${sideEffect}` }, `atomic-${sideEffect}`);
    assert.equal(retry.total, '1200.00');
  }
  assert.equal(f.service.read(f.admin, COMPANY, 'documents').length, 2);
  assert.equal(f.service.read(f.admin, COMPANY, 'integrity').ok, true);
});
