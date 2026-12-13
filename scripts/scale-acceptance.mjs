import {mkdtempSync} from '../test/support/fixture-paths.mjs';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import {appendFileSync, existsSync, mkdirSync, writeFileSync} from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { performance } from 'node:perf_hooks';
import { FinanceService } from '../test/support/fixture-service.mjs';
import { validateCashflowOutcome, validateCashflowPair } from '../public/cashflow-ui.mjs';
import { validateCashComparisonOutcome } from '../public/cash-comparison-ui.mjs';
import { deriveCollectionPriorities } from '../public/collection-priority.mjs';
import { CASH_COMPARISON_TRANSPORT } from '../public/cash-comparison-graph.mjs';
import { checkResources } from './resources.mjs';

export const SCALE_COMPANY = 'demo-company';
export const SCALE_LIMITS = Object.freeze({ minimumDocuments: 32, maximumDocuments: 2048, documentStep: 32, minimumFreeRAMBytes: 4 * 1024 ** 3, maximumCPUPercent: 75 });
const lex = (left, right) => left < right ? -1 : left > right ? 1 : 0;
const json = value => JSON.stringify(value, (_, item) => typeof item === 'bigint' ? { integer: item.toString() } : item);
const fixed = value => (value < 0n ? '-' : '') + String((value < 0n ? -value : value) / 100n) + '.' + String((value < 0n ? -value : value) % 100n).padStart(2, '0');
const cents = value => {
  assert.match(value, /^-?(?:0|[1-9]\d*)\.\d{2}$/u); assert.notEqual(value, '-0.00');
  return BigInt(value.replace('.', ''));
};
const sha = value => createHash('sha256').update(value).digest('hex');
const quoted = name => '"' + name.replaceAll('"', '""') + '"';
const requireDocuments = documents => {
  if (!Number.isSafeInteger(documents) || documents < SCALE_LIMITS.minimumDocuments || documents > SCALE_LIMITS.maximumDocuments || documents % SCALE_LIMITS.documentStep !== 0) throw new Error('documents must be a multiple of 32 between 32 and 2048.');
  return documents;
};

/** Independent cents oracle: intentionally does not import production money/report derivation. */
export function scaleOracle(documents = 512, { year = new Date().getUTCFullYear() } = {}) {
  requireDocuments(documents);
  if (!Number.isSafeInteger(year) || year < 1900 || year > 9998) throw new Error('Unsupported synthetic fixture year.');
  const n = BigInt(documents / 2), reversed = n / 16n, group = n / 4n, open = n - reversed, transferAmount = reversed * 503n;
  const ar = open * 8000n, ap = open * 4001n, inflow = n * 4001n + reversed * 2003n, outflow = n * 2003n + reversed * 4001n;
  const baselineAR = n * 12001n, baselineAP = n * 6004n, cash = 2000000n + inflow - outflow, perDayNet = group * 5997n;
  const dates = { baseline: `${year}-09-30`, payment: `${year}-10-01`, paymentReversal: `${year}-10-02`, actual: `${year}-10-03`, horizon: `${year}-10-04`, periodEnd: `${year}-12-31` };
  const money = { receivables: fixed(ar), payables: fixed(ap), cashBalance: fixed(cash), bankBalance: fixed(cash - transferAmount), cashAccountBalance: fixed(transferAmount), netSales: fixed(open * 10001n), expenses: fixed(open * 5003n), baselineAR: fixed(baselineAR), baselineAP: fixed(baselineAP), actualInflow: fixed(inflow), actualOutflow: fixed(outflow), actualNet: fixed(inflow - outflow), plannedToDateInflow: fixed(group * 3n * 12001n), plannedToDateOutflow: fixed(group * 3n * 6004n), plannedToDateNet: fixed(perDayNet * 3n), plannedHorizonNet: fixed(baselineAR - baselineAP), plannedToDateClosingBalance: fixed(2000000n + perDayNet * 3n), plannedHorizonClosingBalance: fixed(2000000n + baselineAR - baselineAP), closingDifference: fixed(cash - 2000000n - perDayNet * 3n), overdueReceivables: fixed((group * 2n - reversed) * 8000n), overduePayables: fixed((group * 2n - reversed) * 4001n) };
  const buckets = [1, 2, 3, 4].map(day => {
    const actualInflow = day === 1 ? n * 4001n : day === 2 ? reversed * 2003n : 0n, actualOutflow = day === 1 ? n * 2003n : day === 2 ? reversed * 4001n : 0n;
    const actualClosing = day === 1 ? 2000000n + n * 1998n : cash;
    return { date: `${year}-10-0${day}`, plannedInflow: fixed(group * 12001n), plannedOutflow: fixed(group * 6004n), plannedNet: fixed(perDayNet), plannedClosingBalance: fixed(2000000n + BigInt(day) * perDayNet), observed: day <= 3, actualInflow: day <= 3 ? fixed(actualInflow) : null, actualOutflow: day <= 3 ? fixed(actualOutflow) : null, actualNet: day <= 3 ? fixed(actualInflow - actualOutflow) : null, actualClosingBalance: day <= 3 ? fixed(actualClosing) : null, variance: day <= 3 ? fixed(actualInflow - actualOutflow - perDayNet) : null, closingDifference: day <= 3 ? fixed(actualClosing - 2000000n - BigInt(day) * perDayNet) : null };
  });
  return { documents, documentsPerKind: Number(n), reversedPerKind: Number(reversed), activePerKind: Number(open), dates, money, buckets,
    partyBalances: { sale: [fixed((group - reversed) * 8000n), fixed(group * 8000n), fixed(group * 8000n), fixed(group * 8000n)], purchase: [fixed(-(group - reversed) * 4001n), fixed(-group * 4001n), fixed(-group * 4001n), fixed(-group * 4001n)] },
    counts: { documents, document_lines: documents, payments: documents, transfers: Number(reversed), journals: 1 + documents * 2 + Number(reversed) * 5, journal_lines: 2 + documents * 5 + Number(reversed) * 12, audit: 1 + 8 + documents * 2 + Number(reversed) * 5, outbox: 1 + 8 + documents * 2 + Number(reversed) * 5, idempotency: 8 + documents * 2 + Number(reversed) * 5 },
    events: documents + Number(reversed) * 3, overdueActivePerKind: Number(group * 2n - reversed), activeByDueDatePerKind: [Number(group - reversed), Number(group), Number(group), Number(group)] };
}

/** Hash every persisted table, including metadata/session/sequence tables, incrementally. */
export function allTablesFingerprint(service) {
  const hash = createHash('sha256'), counts = {}, tableHashes = {};
  for (const { name } of service.db.prepare("SELECT name FROM sqlite_schema WHERE type='table' ORDER BY name").all()) {
    const tableHash = createHash('sha256'), statement = service.db.prepare(`SELECT * FROM ${quoted(name)} ORDER BY rowid`); statement.setReadBigInts(true);
    let count = 0;
    for (const row of statement.iterate()) { tableHash.update(json(row) + '\n'); count++; }
    const digest = tableHash.digest('hex'); counts[name] = count; tableHashes[name] = digest; hash.update(json([name, count, digest]) + '\n');
  }
  const catalogHash = sha(json(service.db.prepare('SELECT type,name,tbl_name,sql FROM sqlite_schema ORDER BY type,name').all())), schemaVersion = service.db.prepare('PRAGMA user_version').get().user_version;
  hash.update(json({ catalogHash, schemaVersion }));
  return { digest: hash.digest('hex'), catalogHash, schemaVersion, counts, tableHashes };
}

/** Actual registered SQL bytes/rows; these measurements are not the report's repeated-field preflight. */
export function registeredBudgets(service) {
  let rows = 0n, rawBytes = 0n, jsonBytes = 0n;
  const tables = [];
  for (const { name } of service.db.prepare("SELECT name FROM sqlite_schema WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name").all()) {
    const columns = service.db.prepare(`PRAGMA table_info(${quoted(name)})`).all().map(field => field.name), statement = service.db.prepare(`SELECT COUNT(*) AS count,COALESCE(SUM(${columns.map(column => `COALESCE(length(CAST(${quoted(column)} AS BLOB)),0)`).join('+')}),0) AS bytes,COALESCE(SUM(length(CAST(json_object(${columns.map(column => `'${column.replaceAll("'", "''")}',${quoted(column)}`).join(',')}) AS BLOB))),0) AS json_bytes FROM ${quoted(name)}`); statement.setReadBigInts(true);
    const result = statement.get(); rows += result.count; rawBytes += result.bytes; jsonBytes += result.json_bytes + result.count + 2n;
    tables.push({ name, rows: Number(result.count), rawBytes: Number(result.bytes), serializedBytes: Number(result.json_bytes + result.count + 2n) });
  }
  return { rows: Number(rows), rawBytes: Number(rawBytes), serializedBytes: Number(jsonBytes), limits: { rows: 100000, bytes: 16777216 }, tables, excludesRepeatedDisplayFieldsAndFinalDTO: true };
}

/** All valid data enters through the existing public command interface. No SQL fixture shortcuts. */
export function buildScaleFixture(service, { documents = 512, progress = () => {} } = {}) {
  requireDocuments(documents); service.seedDemo();
  const admin = service.getUser('admin-user'), year = Number(service.read(admin, SCALE_COMPANY, 'periods')[0].start.slice(0, 4)), oracle = scaleOracle(documents, { year });
  const command = (action, input, key) => service.command(admin, SCALE_COMPANY, action, input, key), parties = { sale: [], purchase: [] }, sources = { sale: [], purchase: [], transfers: [] }, receipts = [];
  for (const kind of ['sale', 'purchase']) for (let index = 0; index < 4; index++) parties[kind].push(command('party.create', { code: `SCALE-${kind}-${index}`, name: `Synthetic ${kind} party ${index}`, kind: kind === 'sale' ? 'customer' : 'supplier' }, `scale-party-${kind}-${index}`));
  for (const kind of ['sale', 'purchase']) {
    for (let index = 0; index < oracle.documentsPerKind; index++) {
      const input = { kind, number: `SCALE-${kind}-${String(index).padStart(4, '0')}`, partyId: parties[kind][index % 4].id, date: oracle.dates.baseline, dueDate: `${year}-10-0${index % 4 + 1}`, lines: [{ description: 'Synthetic scale source', quantity: '1', unitPrice: kind === 'sale' ? '100.01' : '50.03', taxRate: '20' }] }, key = `scale-document-${kind}-${index}`, document = command('document.post', input, key);
      assert.equal(document.net, kind === 'sale' ? '100.01' : '50.03'); assert.equal(document.tax, kind === 'sale' ? '20.00' : '10.01'); assert.equal(document.total, kind === 'sale' ? '120.01' : '60.04');
      sources[kind].push({ document, index, shouldReverse: index % 16 === 0 });
      if (index === 0) receipts.push({ action: 'document.post', input, key, result: document });
      if ((index + 1) % 64 === 0) progress({ step: 'document-generation', kind, done: index + 1, total: oracle.documentsPerKind });
    }
  }
  for (const kind of ['sale', 'purchase']) for (const source of sources[kind]) {
    const input = { documentId: source.document.id, cashAccountId: 'demo-bank', date: oracle.dates.payment, amount: kind === 'sale' ? '40.01' : '20.03', number: `SCALE-PAY-${kind}-${String(source.index).padStart(4, '0')}` }, key = `scale-payment-${kind}-${source.index}`;
    source.payment = command('payment.post', input, key); if (source.index === 0) receipts.push({ action: 'payment.post', input, key, result: source.payment });
    if ((source.index + 1) % 64 === 0) progress({ step: 'payment-generation', kind, done: source.index + 1, total: oracle.documentsPerKind });
  }
  for (const kind of ['sale', 'purchase']) for (const source of sources[kind].filter(item => item.shouldReverse)) source.paymentReversal = command('payment.reverse', { id: source.payment.id, date: oracle.dates.paymentReversal, reason: 'Synthetic scale payment correction' }, `scale-payment-reverse-${kind}-${source.index}`);
  for (const kind of ['sale', 'purchase']) for (const source of sources[kind].filter(item => item.shouldReverse)) source.documentReversal = command('document.reverse', { id: source.document.id, date: oracle.dates.actual, reason: 'Synthetic scale document correction' }, `scale-document-reverse-${kind}-${source.index}`);
  for (let index = 0; index < oracle.reversedPerKind; index++) {
    const input = { fromCashAccountId: 'demo-bank', toCashAccountId: 'demo-cash', amount: '5.03', date: oracle.dates.paymentReversal, reference: `Synthetic scale transfer ${index}` }, key = `scale-transfer-${index}`, result = command('transfer.post', input, key); sources.transfers.push(result);
    if (index === 0) receipts.push({ action: 'transfer.post', input, key, result });
  }
  const targets = ['sale', 'purchase'].flatMap(kind => parties[kind].map((party, index) => ({ kind: 'party', targetId: party.id, declaredBalance: oracle.partyBalances[kind][index] }))).concat([{ kind: 'cash', targetId: 'demo-bank', declaredBalance: oracle.money.bankBalance }, { kind: 'cash', targetId: 'demo-cash', declaredBalance: oracle.money.cashAccountBalance }]);
  return { service, admin, viewer: service.getUser('viewer-user'), accountant: service.getUser('accountant-user'), outsider: service.getUser('outsider-user'), oracle, parties, sources, receipts, targets, command, read: (resource, params = {}, actor = admin, companyId = SCALE_COMPANY) => service.read(actor, companyId, resource, params) };
}

export function assertScaleFinancialSources(fixture) {
  const { service, oracle, read, sources, targets, command, receipts, viewer, outsider } = fixture, before = allTablesFingerprint(service), overview = read('overview', { asOf: oracle.dates.actual });
  for (const key of ['receivables', 'payables', 'cashBalance', 'netSales', 'expenses']) assert.equal(overview[key], oracle.money[key], key);
  assert.equal(overview.documentCount, oracle.documents); assert.equal(overview.trialBalanceDifference, '0.00');
  for (const [table, count] of Object.entries(oracle.counts)) assert.equal(before.counts[table], count, `literal source count ${table}`);
  const trial = read('trial-balance', { asOf: oracle.dates.actual }); assert.equal(trial.difference, '0.00'); assert.equal(trial.totalDebit, trial.totalCredit);
  for (const target of targets) {
    const ledger = read(target.kind === 'party' ? 'party-ledger' : 'cash-ledger', { [target.kind === 'party' ? 'partyId' : 'cashAccountId']: target.targetId, asOf: oracle.dates.actual });
    assert.equal(ledger.balance, target.declaredBalance); assert.equal(fixed(ledger.rows.reduce((sum, row) => sum + cents(row.debit) - cents(row.credit), 0n)), target.declaredBalance);
  }
  const journalStatement = service.db.prepare('SELECT * FROM journals ORDER BY id'), lineStatement = service.db.prepare('SELECT * FROM journal_lines WHERE company_id=? AND journal_id=? ORDER BY line_no'); lineStatement.setReadBigInts(true);
  let journals = 0, lines = 0, inverses = 0;
  for (const journal of journalStatement.iterate()) {
    const current = lineStatement.all(journal.company_id, journal.id), debit = current.reduce((sum, row) => sum + row.debit, 0n), credit = current.reduce((sum, row) => sum + row.credit, 0n);
    assert.ok(current.length >= 2); assert.ok(debit > 0n); assert.equal(debit, credit); assert.equal(journal.status, 'posted'); journals++; lines += current.length;
    if (journal.reversal_of) {
      const original = lineStatement.all(journal.company_id, journal.reversal_of); assert.equal(original.length, current.length);
      for (const [index, row] of current.entries()) for (const key of ['account_code', 'party_id', 'cash_account_id']) assert.equal(row[key], original[index][key]);
      for (const [index, row] of current.entries()) { assert.equal(row.debit, original[index].credit); assert.equal(row.credit, original[index].debit); } inverses++;
    }
  }
  assert.equal(journals, oracle.counts.journals); assert.equal(lines, oracle.counts.journal_lines); assert.equal(inverses, oracle.reversedPerKind * 4);
  const fail = (fn, code, status) => assert.throws(fn, error => { assert.equal(error.code, code); assert.equal(error.status, status); return true; });
  for (const receipt of receipts) assert.deepEqual(command(receipt.action, receipt.input, receipt.key), receipt.result, 'A genuine receipt replays its original immutable response even after source reversal');
  const firstReceipt = receipts[0]; fail(() => command(firstReceipt.action, { ...firstReceipt.input, number: 'DIFFERENT-SCALE-PAYLOAD' }, firstReceipt.key), 'IDEMPOTENCY_CONFLICT', 409);
  const sample = sources.sale[1].document;
  fail(() => service.command(viewer, SCALE_COMPANY, 'document.reverse', { id: sample.id, date: oracle.dates.actual, reason: 'Synthetic forbidden viewer write' }, 'scale-viewer-denied'), 'FORBIDDEN', 403);
  fail(() => read('documents', {}, outsider), 'FORBIDDEN', 403);
  fail(() => read('document', { id: sample.id }, fixture.admin, 'demo-company-2'), 'NOT_FOUND', 404);
  assert.deepEqual(read('documents', {}, fixture.admin, 'demo-company-2'), []); assert.deepEqual(read('documents', {}, outsider, 'other-company'), []);
  const selectedJournal = sample.journalId;
  assert.throws(() => service.db.prepare('UPDATE journal_lines SET description=? WHERE journal_id=?').run('Synthetic mutation refusal', selectedJournal));
  assert.throws(() => service.db.prepare('UPDATE documents SET total=total+1 WHERE id=?').run(sample.id));
  const after = allTablesFingerprint(service); assert.deepEqual(after, before, 'Every persisted table is unchanged by reports, receipt replays and rejected commands/SQL writes.');
  const verification = service.verifyAll(); assert.equal(verification.ok, true, JSON.stringify(verification.errors)); assert.deepEqual(allTablesFingerprint(service), before);
  return { monetaryOracle: oracle.money, counts: oracle.counts, journalCount: journals, journalLineCount: lines, inverseCount: inverses, sourceAuditVerified: verification.audit.ok, sourceVerifyAll: verification.ok, beforeFingerprint: before.digest, afterFingerprint: after.digest };
}

function nativeCut(fixture, asOf) {
  const read = (resource, params = {}) => fixture.read(resource, params, fixture.viewer), cut = { asOf };
  return { companyId: SCALE_COMPANY, asOf, cashAsOf: asOf, documents: read('documents', cut), payments: read('payments', cut), 'stock-movements': read('stock-movements', cut), refunds: read('refunds', cut), parties: read('parties'), 'cash-accounts': read('cash-accounts', cut), transfers: read('transfers', cut), journals: read('journals', cut), 'trial-balance': read('trial-balance', cut) };
}

/** Assertions here use the fixed/parametric oracle, not production-derived expected values. */
export function assertScaleReportOracles(fixture, { baseline, actual, flow, comparison, priority }, { comparisonRequired = true } = {}) {
  const { oracle, sources } = fixture, n = oracle.documentsPerKind;
  if (comparisonRequired) assert.ok(comparison, 'Full comparison monetary acceptance requires a real comparison DTO.');
  assert.equal(baseline.rows.length, oracle.documents); assert.deepEqual(baseline.totals, { receivables: oracle.money.baselineAR, payables: oracle.money.baselineAP, customerCredits: '0.00', supplierCredits: '0.00' });
  assert.equal(baseline.sourceSnapshot.payments.length, 0); assert.equal(baseline.sourceSnapshot.ledger.rows.length, 2 + oracle.documents * 3);
  assert.equal(actual.rows.length, oracle.documents); assert.deepEqual(actual.totals, { receivables: oracle.money.receivables, payables: oracle.money.payables, customerCredits: '0.00', supplierCredits: '0.00' });
  const actualRows = new Map(actual.rows.map(row => [row.documentId, row])), baselineRows = new Map(baseline.rows.map(row => [row.documentId, row])); assert.equal(actualRows.size, oracle.documents); assert.equal(baselineRows.size, oracle.documents);
  for (const kind of ['sale', 'purchase']) for (const source of sources[kind]) {
    const row = actualRows.get(source.document.id), original = baselineRows.get(source.document.id);
    assert.ok(row); assert.equal(row.journalId, source.document.journalId); assert.equal(row.partyId, source.document.partyId); assert.equal(row.dueDate, source.document.dueDate); assert.equal(row.sourceRefs.length, 2);
    assert.equal(row.sourceRefs[1].sourceId, source.payment.id); assert.equal(original.reversalJournalId, null); assert.equal(original.outstanding, kind === 'sale' ? '120.01' : '60.04');
    if (source.shouldReverse) { assert.equal(row.status, 'reversed'); assert.equal(row.outstanding, '0.00'); assert.equal(row.reversalJournalId, source.documentReversal.reversalJournalId); assert.equal(row.sourceRefs[1].reversalJournalId, source.paymentReversal.reversalJournalId); }
    else { assert.equal(row.status, 'posted'); assert.equal(row.outstanding, kind === 'sale' ? '80.00' : '40.01'); assert.equal(row.paidAmount, kind === 'sale' ? '40.01' : '20.03'); }
  }
  assert.equal(flow.openingBalance, oracle.money.cashBalance); assert.equal(flow.forecastInflow, oracle.money.receivables); assert.equal(flow.forecastOutflow, oracle.money.payables); assert.equal(flow.closingBalance, fixed(cents(oracle.money.cashBalance) + cents(oracle.money.receivables) - cents(oracle.money.payables)));
  assert.equal(flow.scheduledRows.length, oracle.activePerKind * 2); assert.equal(flow.overdueInflow, oracle.money.overdueReceivables); assert.equal(flow.overdueOutflow, oracle.money.overduePayables); assert.equal(flow.outsideHorizonInflow, '0.00'); assert.equal(flow.outsideHorizonOutflow, '0.00');
  assert.deepEqual(flow.buckets.map(bucket => ({ date: bucket.date, inflow: bucket.inflow, outflow: bucket.outflow })), [{ date: oracle.dates.actual, inflow: fixed(BigInt(n / 4 * 3 - oracle.reversedPerKind) * 8000n), outflow: fixed(BigInt(n / 4 * 3 - oracle.reversedPerKind) * 4001n) }, { date: oracle.dates.horizon, inflow: fixed(BigInt(n / 4) * 8000n), outflow: fixed(BigInt(n / 4) * 4001n) }]);
  if (comparison) {
  for (const key of ['actualInflow', 'actualOutflow', 'actualNet', 'plannedToDateInflow', 'plannedToDateOutflow', 'plannedToDateNet', 'plannedHorizonNet', 'plannedToDateClosingBalance', 'plannedHorizonClosingBalance', 'closingDifference']) assert.equal(comparison.totals[key], oracle.money[key], `comparison literal ${key}`);
  assert.equal(comparison.totals.openingBalance, '20000.00'); assert.equal(comparison.totals.actualClosingBalance, oracle.money.cashBalance); assert.equal(comparison.totals.matchedInflow, oracle.money.actualInflow); assert.equal(comparison.totals.matchedOutflow, oracle.money.actualOutflow); for (const key of ['outsideInflow', 'outsideOutflow', 'outsideNet']) assert.equal(comparison.totals[key], '0.00'); assert.equal(comparison.totals.neutralEventCount, oracle.reversedPerKind); assert.equal(comparison.totals.plannedHorizonInflow, oracle.money.baselineAR); assert.equal(comparison.totals.plannedHorizonOutflow, oracle.money.baselineAP);
  assert.equal(comparison.events.length, oracle.events); assert.equal(new Set(comparison.events.map(event => event.journalId)).size, oracle.events);
  const expectedCashJournals = [...sources.sale, ...sources.purchase].flatMap(source => [source.payment.journalId, ...(source.shouldReverse ? [source.paymentReversal.reversalJournalId] : [])]).concat(sources.transfers.map(source => source.journalId)).sort(lex);
  assert.deepEqual(comparison.events.map(event => event.journalId).sort(lex), expectedCashJournals, 'Source identity coverage, including every neutral transfer leg.');
  assert.equal(comparison.documents.filter(document => document.nonCashChanged).length, oracle.reversedPerKind * 2);
  for (const [index, bucket] of comparison.buckets.entries()) for (const [key, value] of Object.entries(oracle.buckets[index])) assert.equal(bucket[key], value, `bucket ${index} ${key}`);
  assert.equal(comparison.buckets.length, 4);
  }
  assert.equal(priority.eligibleCount, oracle.activePerKind); assert.equal(priority.visibleCount, oracle.activePerKind); assert.equal(priority.visibleRemaining, oracle.money.receivables); assert.equal(priority.outsideCount, 0);
  const expectedPriorityIds = sources.sale.filter(source => !source.shouldReverse).map(source => ({ id: source.document.id, dueDate: source.document.dueDate })).sort((left, right) => lex(left.dueDate, right.dueDate) || lex(left.id, right.id)).map(source => source.id);
  assert.deepEqual(priority.rows.map(row => row.documentId), expectedPriorityIds);
  const countsByDueDate = [1, 2, 3, 4].map(day => priority.rows.filter(row => row.dueDate.endsWith(`10-0${day}`)).length); assert.deepEqual(countsByDueDate, oracle.activeByDueDatePerKind);
}

export async function collectScaleReports(fixture, progress = () => {}, {transport} = {}) {
  if(transport!==undefined&&transport!==CASH_COMPARISON_TRANSPORT)throw new TypeError('Unsupported comparison transport.');
  const { oracle, read, service } = fixture, before = allTablesFingerprint(service), raw = {}, capacities = [], sizeCandidates = [];
  let semanticComparison;
  const originalSize = service._cashflowSize;
  service._cashflowSize = function(value) { sizeCandidates.push({ keys: Object.keys(value), bytes: Buffer.byteLength(JSON.stringify(value)) }); return originalSize.call(this, value); };
  const reportRead = (name, resource, params) => {
    progress({ step: name });
    try { raw[name] = read(resource, params, fixture.viewer); capacities.push({ resource, availability: 'accepted', bytes: Buffer.byteLength(JSON.stringify(raw[name])) }); }
    catch (error) {
      if (error.code !== 'CASHFLOW_SOURCE_TOO_LARGE' || error.status !== 413) throw error;
      capacities.push({ resource, availability: 'bounded-rejection', code: error.code, status: error.status, message: error.message, oversizedCandidates: sizeCandidates.filter(item => item.bytes > 16777216) });
    }
  };
  try {
  reportRead('baseline', 'settlement-list', { asOf: oracle.dates.baseline, referenceDate: oracle.dates.payment });
  reportRead('actual', 'settlement-list', { asOf: oracle.dates.actual, referenceDate: oracle.dates.actual });
  reportRead('flow', 'cash-flow', { asOf: oracle.dates.actual, referenceDate: oracle.dates.actual, horizonEnd: oracle.dates.horizon });
  const comparisonParams={asOf:oracle.dates.baseline,actualAsOf:oracle.dates.actual,horizonEnd:oracle.dates.horizon,...(transport?{transport}:{})};
  reportRead('comparison', 'cash-comparison', comparisonParams);
  } finally { service._cashflowSize = originalSize; }
  assert.deepEqual(allTablesFingerprint(service), before, 'Accepted and bounded-rejected report reads must leave every table unchanged.');
  const rejected = capacities.filter(item => item.availability === 'bounded-rejection');
  if(transport)assert.equal(rejected.length,0,'The compact transport acceptance requires all four real reports; a 413 remains a failed acceptance.');
  if (rejected.length) {
    assert.ok(oracle.documents > 512, 'Default 512-document acceptance requires complete usable reports; a 413 is a real unresolved default-profile failure.');
    assert.equal(rejected.length, 1, 'Normalization fix requires all individual settlement and cash-flow reports to be usable.');
    assert.equal(rejected[0].resource, 'cash-comparison'); assert.equal(rejected[0].message, 'Cash-flow source or report exceeds the 16 MiB JSON budget.');
    assert.ok(rejected[0].oversizedCandidates.some(item => ['plan', 'actual', 'events', 'documents', 'totals'].every(key => item.keys.includes(key))), 'A real final compound DTO must reach its preserved16MiB boundary; global preflight rejection is not acceptance.');
  }
  progress({ step: 'native-cut-witness-validation' });
  const baselineWitness = nativeCut(fixture, oracle.dates.baseline), actualWitness = nativeCut(fixture, oracle.dates.actual), path = resource => `/api/companies/${SCALE_COMPANY}/${resource}?`;
  await validateCashflowOutcome(path('settlement-list') + new URLSearchParams({ asOf: oracle.dates.baseline, referenceDate: oracle.dates.payment }), raw.baseline, { expectedCashflowSources: baselineWitness });
  await validateCashflowOutcome(path('settlement-list') + new URLSearchParams({ asOf: oracle.dates.actual, referenceDate: oracle.dates.actual }), raw.actual, { expectedCashflowSources: actualWitness });
  await validateCashflowOutcome(path('cash-flow') + new URLSearchParams({ asOf: oracle.dates.actual, referenceDate: oracle.dates.actual, horizonEnd: oracle.dates.horizon }), raw.flow, { expectedCashflowSources: actualWitness });
  validateCashflowPair(raw.actual, raw.flow);
  if (raw.comparison) {
    semanticComparison=await validateCashComparisonOutcome(path('cash-comparison') + new URLSearchParams({ asOf: oracle.dates.baseline, actualAsOf: oracle.dates.actual, horizonEnd: oracle.dates.horizon,...(transport?{transport}:{}) }), raw.comparison, { expectedActor: fixture.viewer, expectedComparisonSources: { baseline: baselineWitness, actual: actualWitness } });
  }
  const inputHash = sha(json(raw.actual)); raw.priority = deriveCollectionPriorities(raw.actual, { horizonEnd: oracle.dates.horizon });
  assertScaleReportOracles(fixture, {...raw,comparison:semanticComparison}, { comparisonRequired: rejected.length === 0 });
  const overdue = deriveCollectionPriorities(raw.actual, { horizonEnd: oracle.dates.horizon, filters: { dueState: 'overdue' } }); assert.equal(overdue.visibleCount, oracle.overdueActivePerKind); assert.equal(overdue.visibleRemaining, oracle.money.overdueReceivables);
  assert.equal(deriveCollectionPriorities(raw.actual, { horizonEnd: oracle.dates.horizon, filters: { minimumRemaining: '80.01' } }).visibleCount, 0);
  const outside = deriveCollectionPriorities(raw.actual, { horizonEnd: oracle.dates.actual, filters: { horizonScope: 'outside' } }); assert.equal(outside.visibleCount, oracle.documentsPerKind / 4); assert.equal(outside.visibleRemaining, fixed(BigInt(oracle.documentsPerKind / 4) * 8000n));
  assert.equal(sha(json(raw.actual)), inputHash, 'Local sorting/filtering preserves the complete validated source DTO.'); assert.deepEqual(allTablesFingerprint(service), before);
  return { availability: rejected.length ? 'accepted-individual-reports-final-comparison-boundary' : 'accepted', capacities, monetaryAssertionsExecuted: true, comparisonMonetaryAssertionsExecuted: rejected.length === 0, nativeSourceValidation: true, readonly: true, beforeFingerprint: before.digest, afterFingerprint: before.digest, raw };
}

function errorRecord(error) { return { name: error?.name ?? 'Error', code: error?.code ?? null, status: error?.status ?? null, message: error?.message ?? String(error), stack: error?.stack ?? null }; }
function createOutputDirectory(out) {
  if (typeof out !== 'string' || out.trim() === '') throw new Error('--out requires a new directory.');
  out = resolve(out);
  if (existsSync(out)) throw new Error('Output directory already exists; prior acceptance evidence will not be overwritten.');
  mkdirSync(dirname(out), { recursive: true });
  mkdirSync(out, { recursive: false });
  return resolve(out);
}

export function parseScaleArgs(args) {
  const options = { documents: 512, guardOnly: false }; const seen = new Set();
  for (let index = 0; index < args.length; index++) {
    const flag = args[index]; if (!['--out', '--documents', '--guard-only','--transport'].includes(flag) || seen.has(flag)) throw new Error(`Unknown or duplicate argument ${flag}.`); seen.add(flag);
    if (flag === '--guard-only') { options.guardOnly = true; continue; }
    const value = args[++index]; if (value === undefined || value.startsWith('--')) throw new Error(`A value is required for ${flag}.`);
    if (flag === '--out') options.out = value;
    else if(flag==='--transport'){if(value!==CASH_COMPARISON_TRANSPORT)throw new Error('Unsupported comparison transport.');options.transport=value;}
    else { if (!/^[1-9]\d*$/u.test(value)) throw new Error('--documents requires an unsigned integer.'); options.documents = requireDocuments(Number(value)); }
  }
  if (!options.out || options.out.trim() === '') throw new Error('--out requires a new directory.'); options.out = resolve(options.out);
  if (options.guardOnly && seen.has('--documents')) throw new Error('--guard-only and --documents are separate acceptance modes.');
  return options;
}

function assertGuard(service, actor, actualCount, kind) {
  const originalAll = service._all, originalIntegrity = service._cashflowIntegrity, originalPreflight = service._cashflowVerificationBudget;
  let sourceLoads = 0, integrityCalls = 0, preflightCalls = 0;
  const before = allTablesFingerprint(service), failures = [];
  service._all = function(sql, ...args) { if (/^SELECT d\.\*,p\.name AS party_name FROM documents d /u.test(sql)) sourceLoads++; return originalAll.call(this, sql, ...args); };
  service._cashflowIntegrity = function(...args) { integrityCalls++; return originalIntegrity.apply(this, args); };
  service._cashflowVerificationBudget = function(...args) { preflightCalls++; return originalPreflight.apply(this, args); };
  try {
    for (const [resource, params] of [['settlement-list', { asOf: '1900-01-01' }], ['cash-flow', { asOf: '1900-01-01', horizonEnd: '1900-01-01' }], ['cash-comparison', { asOf: '1900-01-01', actualAsOf: '1900-01-01', horizonEnd: '1900-01-02' }], ['settlement-preview', { documentId: 'no-source-materialization' }]]) {
      assert.throws(() => service.read(actor, SCALE_COMPANY, resource, params), error => { assert.equal(error.code, 'CASHFLOW_SOURCE_TOO_LARGE'); assert.equal(error.status, 413); failures.push({ resource, code: error.code, status: error.status }); return true; });
    }
    assert.equal(preflightCalls, 4); assert.equal(sourceLoads, 0); assert.equal(integrityCalls, 0);
    assert.throws(() => service.read(service.getUser('outsider-user'), SCALE_COMPANY, 'settlement-list', { asOf: '1900-01-01' }), error => { assert.equal(error.code, 'FORBIDDEN'); assert.equal(error.status, 403); return true; }); assert.equal(preflightCalls, 4);
  } finally { service._all = originalAll; service._cashflowIntegrity = originalIntegrity; service._cashflowVerificationBudget = originalPreflight; }
  const after = allTablesFingerprint(service); assert.deepEqual(after, before);
  return { fixtureKind: kind, financialSourceValid: false, proves: 'Actual SQL budget rejects before financial materialization/replay; fresh authority precedes preflight.', actualIdempotencyRows: actualCount, registered: registeredBudgets(service), typedRejections: failures, sourceLoads, integrityCalls, beforeFingerprint: before.digest, afterFingerprint: after.digest };
}

export async function runScaleAcceptance(options) {
  const documents = requireDocuments(options.documents ?? 512), out = createOutputDirectory(options.out), started = new Date().toISOString(), wallStart = performance.now();
  const result = { format: 'finance-synthetic-scale-acceptance-v1', started, finished: null, ok: false, checks: [], metrics: {}, scope: { syntheticOnly: true, databaseMode: 'new-isolated-owned-files', generation: options.guardOnly ? 'explicitly-financial-source-invalid-SQL-budget-sentinels' : 'existing-public-financial-commands', documents: options.guardOnly ? null : documents, productionCapacityClaim: false, externalServices: false, policiesChanged: false }, failures: [] };
  const services = [], stages = [];
  const progress = event => { const item = { at: new Date().toISOString(), elapsedMs: Math.round(performance.now() - wallStart), memory: process.memoryUsage(), ...event }; stages.push(item); appendFileSync(join(out, 'stages.jsonl'), json(item) + '\n', { encoding: 'utf8' }); console.log(json(item)); };
  const owned = name => { const directory = mkdtempSync(join(out, name + '-')); const databasePath = join(directory, 'synthetic.sqlite'), service = new FinanceService(databasePath); services.push(service); return { service, databasePath }; };
  const check = (name, evidence) => { result.checks.push({ name, passed: true, evidence }); };
  try {
    const resources = await checkResources(); result.metrics.resourcesBefore = resources;
    if (resources.freeRAMBytes < SCALE_LIMITS.minimumFreeRAMBytes || resources.cpuPercent >= SCALE_LIMITS.maximumCPUPercent) throw Object.assign(new Error('Resource gate requires at least 4 GiB free RAM and CPU below 75%; no threshold was relaxed.'), { code: 'RESOURCE_GATE' });
    if (options.guardOnly) {
      progress({ step: 'actual-count-sentinel' }); const countFixture = owned('row-guard'); countFixture.service.seedDemo();
      countFixture.service.db.exec("WITH RECURSIVE series(n) AS (SELECT 0 UNION ALL SELECT n+1 FROM series WHERE n<100000) INSERT INTO idempotency(tenant_id,company_id,user_id,action,key,payload_hash,response,created_at) SELECT 'demo-tenant','demo-company','admin-user','guard.synthetic',CAST(n AS TEXT),'" + 'a'.repeat(64) + "','{}','2026-10-04T00:00:00.000Z' FROM series");
      const count = countFixture.service.db.prepare('SELECT COUNT(*) AS n FROM idempotency').get().n; assert.equal(count, 100001);
      const countBudgets = registeredBudgets(countFixture.service); assert.ok(countBudgets.rawBytes < 16777216, 'The independent actual row guard is reached without a preceding raw-byte overrun.');
      check('actual-100001-SQL-row-guard', assertGuard(countFixture.service, countFixture.service.getUser('admin-user'), count, '100001 actual invalid receipt sentinels'));
      progress({ step: 'actual-byte-sentinel' }); const byteFixture = owned('byte-guard'); byteFixture.service.seedDemo(); const response = JSON.stringify({ explicitlyInvalidSyntheticSentinel: 'X'.repeat(16777216) });
      byteFixture.service.db.prepare('INSERT INTO idempotency(tenant_id,company_id,user_id,action,key,payload_hash,response,created_at) VALUES(?,?,?,?,?,?,?,?)').run('demo-tenant', SCALE_COMPANY, 'admin-user', 'guard.synthetic', 'oversized-byte-source', 'b'.repeat(64), response, '2026-10-04T00:00:00.000Z');
      assert.ok(byteFixture.service.db.prepare('SELECT length(CAST(response AS BLOB)) AS bytes FROM idempotency').get().bytes > 16777216);
      check('actual-16MiB-SQL-byte-guard', assertGuard(byteFixture.service, byteFixture.service.getUser('admin-user'), 1, 'one actual oversized invalid receipt sentinel'));
      result.scope.acceptanceMode = 'budget-guard-only'; result.metrics.databasePaths = [countFixture.databasePath, byteFixture.databasePath];
    } else {
      progress({ step: 'public-command-generation', documents }); const ownedFixture = owned('command-fixture'), fixture = buildScaleFixture(ownedFixture.service, { documents, progress });
      result.metrics.databasePaths = [ownedFixture.databasePath]; result.metrics.registeredBeforeReports = registeredBudgets(fixture.service); writeFileSync(join(out, 'independent-oracle.json'), json(fixture.oracle) + '\n', { flag: 'wx' });
      result.metrics.normalizedBeforeReports = fixture.service._cashflowVerificationBudget();
      progress({ step: 'exact-ledger-source-and-authority-checks' }); check('exact-command-ledger-source-authority-idempotency', assertScaleFinancialSources(fixture));
      const reports = await collectScaleReports(fixture, progress,{transport:options.transport}); const { raw, ...reportEvidence } = reports; writeFileSync(join(out, 'report-availability.json'), json(reportEvidence) + '\n', { flag: 'wx' });
      for (const [name, value] of Object.entries(raw)) writeFileSync(join(out, `${name}.json`), JSON.stringify(value) + '\n', { flag: 'wx' });
      if (reports.availability === 'accepted') check('source-validated-cashflow-comparison-priority-literal-cuts-buckets-readonly', reportEvidence);
      else check('source-validated-individual-reports-priority-and-real-final-comparison-boundary', reportEvidence);
      result.scope.acceptanceMode = reports.availability === 'accepted' ? 'usable-valid-command-volume' : 'usable-individual-reports-with-final-comparison-boundary'; result.scope.reportAvailability = reports.availability; result.scope.reportMonetaryAssertionsExecuted = reports.monetaryAssertionsExecuted; result.scope.comparisonMonetaryAssertionsExecuted = reports.comparisonMonetaryAssertionsExecuted;
      result.metrics.registeredAfterReports = registeredBudgets(fixture.service); assert.deepEqual(result.metrics.registeredAfterReports, result.metrics.registeredBeforeReports);
      result.metrics.normalizedAfterReports = fixture.service._cashflowVerificationBudget(); assert.deepEqual(result.metrics.normalizedAfterReports, result.metrics.normalizedBeforeReports);
    }
    result.ok = true;
  } catch (error) { const failure = errorRecord(error); result.failures.push(failure); writeFileSync(join(out, 'failure.json'), JSON.stringify(failure, null, 2) + '\n', { flag: 'wx' }); progress({ step: 'failed', error: failure }); }
  finally {
    for (const service of services) try { service.close(); } catch (error) { result.ok = false; result.failures.push(errorRecord(error)); }
    result.finished = new Date().toISOString(); result.metrics.elapsedMs = Math.round(performance.now() - wallStart); result.metrics.stageCount = stages.length; result.metrics.finalMemory = process.memoryUsage(); result.metrics.resourceUsage = process.resourceUsage(); result.metrics.resourcesAfter = await checkResources();
    result.metrics.sourceFiles = [new URL(import.meta.url).pathname, '../test/support/fixture-service.mjs', '../src/core/cashflow.mjs', '../src/core/cash-comparison.mjs', '../public/collection-priority.mjs'];
    writeFileSync(join(out, 'result.json'), JSON.stringify(result, null, 2) + '\n', { encoding: 'utf8', flag: 'wx' });
  }
  console.log(JSON.stringify({ out, ok: result.ok, scope: result.scope, checks: result.checks.length, failures: result.failures.length, elapsedMs: result.metrics.elapsedMs }));
  return result;
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  try { const result = await runScaleAcceptance(parseScaleArgs(process.argv.slice(2))); if (!result.ok) process.exitCode = 1; }
  catch (error) { console.error(JSON.stringify(errorRecord(error))); process.exitCode = 1; }
}
