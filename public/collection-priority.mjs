// A transient display projection of an already source-validated settlement list.
// This helper neither fetches data nor establishes source or user authority.
const ruleVersion = 'CASHFLOW-DUE-SOURCE-v1';
const filterKeys = ['sort', 'dueState', 'partyId', 'minimumRemaining', 'horizonScope'];
const defaults = Object.freeze({ sort: 'due-first', dueState: 'all', partyId: 'all', minimumRemaining: '0.00', horizonScope: 'plan' });
const listKeys = ['companyId', 'asOf', 'referenceDate', 'currency', 'ruleVersion', 'rows', 'totals', 'sourceSnapshot', 'snapshotId', 'generatedAt'];
const rowKeys = ['documentId', 'number', 'kind', 'partyId', 'partyName', 'date', 'dueDate', 'total', 'paidAmount', 'commercialReturnCredit', 'refundedAmount', 'outstanding', 'status', 'settlementStatus', 'dueStatus', 'overdueDays', 'journalId', 'reversalJournalId', 'reversalDate', 'sourceRefs'];
const sourceKeys = ['companyId', 'asOf', 'currency', 'ruleVersion', 'documents', 'payments', 'returns', 'refunds', 'ledger'];
const ledgerKeys = ['companyId', 'kind', 'targetId', 'asOf', 'currency', 'ruleVersion', 'balance', 'rows'];
const totalKeys = ['receivables', 'payables', 'customerCredits', 'supplierCredits'];
const referenceKeys = ['sourceType', 'sourceId', 'journalId', 'reversalJournalId'];
const plain = value => value !== null && typeof value === 'object' && [Object.prototype, null].includes(Object.getPrototypeOf(value));
const fields = (value, allowed, required = allowed) => plain(value)
  && Reflect.ownKeys(value).every(key => typeof key === 'string' && allowed.includes(key) && Object.hasOwn(Object.getOwnPropertyDescriptor(value, key), 'value'))
  && required.every(key => Object.hasOwn(value, key));
const id = value => typeof value === 'string' && value.length <= 256 && value.isWellFormed() && value.trim().length > 0 && !/[\u0000-\u001f\u007f]/u.test(value);
const human = value => typeof value === 'string' && value.isWellFormed() && value.trim().length > 0 && !/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/u.test(value);
const nullableId = value => value === null || id(value);
const money = value => typeof value === 'string' && value.length <= 256 && /^-?(?:0|[1-9]\d*)\.\d{2}$/.test(value) && value !== '-0.00';
const cents = value => BigInt(value.replace('.', ''));
const decimal = value => {
  const negative = value < 0n, absolute = negative ? -value : value;
  return (negative ? '-' : '') + String(absolute / 100n) + '.' + String(absolute % 100n).padStart(2, '0');
};
const date = value => typeof value === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(value) && value >= '1900-01-01' && value <= '9999-12-31'
  && Number.isFinite(Date.parse(value + 'T00:00:00.000Z')) && new Date(value + 'T00:00:00.000Z').toISOString().slice(0, 10) === value;
const iso = value => typeof value === 'string' && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(value)
  && Number.isFinite(Date.parse(value)) && new Date(value).toISOString() === value;
const days = (from, to) => (Date.parse(to + 'T00:00:00.000Z') - Date.parse(from + 'T00:00:00.000Z')) / 86400000;
const lexical = (left, right) => left < right ? -1 : left > right ? 1 : 0;
const invalid = detail => Object.assign(new Error('Tahsilat önceliği verisi doğrulanamadı. Kaynak listesini yeniden yükleyin.'), { code: 'INVALID_RESPONSE', detail });
const validation = detail => Object.assign(new Error('Tahsilat önceliği filtrelerini kontrol edin.'), { code: 'VALIDATION', detail });

export function normalizeCollectionPriorityFilters(filters = {}) {
  if (!fields(filters, filterKeys, [])) throw validation('Unexpected filter fields or filter type');
  const result = { ...defaults, ...filters };
  if (!['due-first', 'amount-first'].includes(result.sort) || !['all', 'overdue', 'due', 'future'].includes(result.dueState)
    || !['plan', 'outside', 'all'].includes(result.horizonScope) || !id(result.partyId)) throw validation('Invalid filter selection');
  const input = result.minimumRemaining;
  if (typeof input !== 'string' || input.length > 256 || !input.isWellFormed() || /[\u0000-\u001f\u007f]/u.test(input)) throw validation('Invalid minimum remaining amount');
  const trimmed = input.trim();
  if (trimmed === '') result.minimumRemaining = '0.00';
  else {
    if (!/^\d+(?:\.\d{1,2})?$/.test(trimmed)) throw validation('Minimum amount requires unsigned decimal notation with at most two decimal places');
    const [whole, fraction = ''] = trimmed.split('.');
    result.minimumRemaining = decimal(BigInt(whole) * 100n + BigInt(fraction.padEnd(2, '0')));
  }
  return result;
}

function validateEnvelope(list) {
  if (!fields(list, listKeys) || !id(list.companyId) || !date(list.asOf) || !date(list.referenceDate) || list.referenceDate < list.asOf
    || list.currency !== 'TRY' || list.ruleVersion !== ruleVersion || typeof list.snapshotId !== 'string' || !/^[a-f0-9]{64}$/.test(list.snapshotId)
    || !iso(list.generatedAt) || !Array.isArray(list.rows) || !fields(list.totals, totalKeys)) throw invalid('Invalid settlement list envelope');
  const source = list.sourceSnapshot;
  if (!fields(source, sourceKeys) || source.companyId !== list.companyId || source.asOf !== list.asOf || source.currency !== 'TRY' || source.ruleVersion !== ruleVersion
    || !['documents', 'payments', 'returns', 'refunds'].every(name => Array.isArray(source[name])) || source.documents.length !== list.rows.length) throw invalid('Invalid source snapshot envelope');
  const ledger = source.ledger;
  if (!fields(ledger, ledgerKeys) || ledger.companyId !== list.companyId || ledger.targetId !== list.companyId || ledger.kind !== 'company'
    || ledger.asOf !== list.asOf || ledger.currency !== 'TRY' || ledger.ruleVersion !== 'RECONCILIATION-LEDGER-PREFIX-v1'
    || ledger.balance !== '0.00' || !Array.isArray(ledger.rows)) throw invalid('Invalid ledger envelope');
  if (!totalKeys.every(name => money(list.totals[name]) && cents(list.totals[name]) >= 0n)) throw invalid('Invalid settlement totals');
}

function validateRow(row, list, ids, parties) {
  if (!fields(row, rowKeys) || !['documentId', 'partyId', 'journalId'].every(name => id(row[name])) || ids.has(row.documentId)
    || !human(row.number) || !human(row.partyName) || !['sale', 'purchase'].includes(row.kind)
    || !date(row.date) || row.date > list.asOf || !date(row.dueDate) || row.dueDate < row.date
    || !['total', 'paidAmount', 'commercialReturnCredit', 'refundedAmount', 'outstanding'].every(name => money(row[name]))
    || cents(row.total) <= 0n || ['paidAmount', 'commercialReturnCredit', 'refundedAmount'].some(name => cents(row[name]) < 0n)
    || !['posted', 'reversed'].includes(row.status) || !nullableId(row.reversalJournalId) || !Array.isArray(row.sourceRefs)) throw invalid('Invalid settlement row');
  ids.add(row.documentId);
  if (parties.has(row.partyId) && parties.get(row.partyId) !== row.partyName) throw invalid('Inconsistent party label');
  parties.set(row.partyId, row.partyName);
  if (row.status === 'posted' ? row.reversalJournalId !== null || row.reversalDate !== null
    : !id(row.reversalJournalId) || !date(row.reversalDate) || row.reversalDate < row.date || row.reversalDate > list.asOf) throw invalid('Invalid reversal projection');
  const remaining = cents(row.outstanding);
  const expectedRemaining = row.status === 'reversed' ? 0n : cents(row.total) - cents(row.paidAmount) - cents(row.commercialReturnCredit) + cents(row.refundedAmount);
  const settlement = row.status === 'reversed' ? 'reversed' : remaining > 0n ? 'open' : remaining < 0n ? 'credit' : 'settled';
  const due = settlement !== 'open' ? 'none' : row.dueDate < list.referenceDate ? 'overdue' : row.dueDate === list.referenceDate ? 'due' : 'future';
  if (remaining !== expectedRemaining || row.settlementStatus !== settlement || row.dueStatus !== due || !Number.isSafeInteger(row.overdueDays)
    || row.overdueDays !== (due === 'overdue' ? days(row.dueDate, list.referenceDate) : 0)) throw invalid('Inconsistent settlement or due state');
  const references = new Set();
  for (const reference of row.sourceRefs) {
    if (!fields(reference, referenceKeys) || !['document', 'payment', 'stock-movement', 'refund'].includes(reference.sourceType) || !id(reference.sourceId)
      || !nullableId(reference.journalId) || !nullableId(reference.reversalJournalId) || references.has(reference.sourceType + ':' + reference.sourceId)) throw invalid('Invalid source reference');
    references.add(reference.sourceType + ':' + reference.sourceId);
  }
  if (row.sourceRefs.filter(reference => reference.sourceType === 'document').length !== 1
    || !row.sourceRefs.some(reference => reference.sourceType === 'document' && reference.sourceId === row.documentId && reference.journalId === row.journalId && reference.reversalJournalId === row.reversalJournalId)) throw invalid('Missing document source reference');
  return remaining;
}

export function deriveCollectionPriorities(list, options) {
  if (!fields(options, ['horizonEnd', 'filters'], ['horizonEnd'])) throw validation('Unexpected priority options');
  const filters = normalizeCollectionPriorityFilters(Object.hasOwn(options, 'filters') ? options.filters : {});
  validateEnvelope(list);
  const horizonEnd = options.horizonEnd;
  if (!date(horizonEnd) || horizonEnd < list.referenceDate || days(list.referenceDate, horizonEnd) > 366) throw validation('Invalid planning horizon');
  const ids = new Set(), parties = new Map(), totals = Object.fromEntries(totalKeys.map(name => [name, 0n]));
  const eligible = []; let eligibleRemaining = 0n, planCount = 0, planRemaining = 0n, outsideCount = 0, outsideRemaining = 0n;
  for (const row of list.rows) {
    const remaining = validateRow(row, list, ids, parties);
    totals[row.kind === 'sale' ? remaining < 0n ? 'customerCredits' : 'receivables' : remaining < 0n ? 'supplierCredits' : 'payables'] += remaining < 0n ? -remaining : remaining;
    if (row.kind !== 'sale' || row.status !== 'posted' || row.settlementStatus !== 'open' || remaining <= 0n) continue;
    const withinHorizon = row.dueDate <= horizonEnd;
    eligible.push({ row, remaining, withinHorizon }); eligibleRemaining += remaining;
    if (withinHorizon) { planCount++; planRemaining += remaining; }
    else { outsideCount++; outsideRemaining += remaining; }
  }
  if (totalKeys.some(name => list.totals[name] !== decimal(totals[name]))) throw invalid('Settlement totals do not match all rows');
  const minimum = cents(filters.minimumRemaining);
  const visible = eligible.filter(({ row, remaining, withinHorizon }) => (filters.horizonScope === 'all' || withinHorizon === (filters.horizonScope === 'plan'))
    && (filters.dueState === 'all' || row.dueStatus === filters.dueState) && (filters.partyId === 'all' || row.partyId === filters.partyId) && remaining >= minimum);
  visible.sort((left, right) => {
    const byDate = lexical(left.row.dueDate, right.row.dueDate), byRemaining = left.remaining > right.remaining ? -1 : left.remaining < right.remaining ? 1 : 0;
    return (filters.sort === 'due-first' ? byDate || byRemaining : byRemaining || byDate) || lexical(left.row.documentId, right.row.documentId);
  });
  let visibleRemaining = 0n;
  const rows = visible.map(({ row, remaining, withinHorizon }, index) => {
    visibleRemaining += remaining;
    return { position: index + 1, documentId: row.documentId, number: row.number, partyId: row.partyId, partyName: row.partyName,
      date: row.date, dueDate: row.dueDate, outstanding: row.outstanding, dueStatus: row.dueStatus, overdueDays: row.overdueDays, withinHorizon };
  });
  return { companyId: list.companyId, asOf: list.asOf, referenceDate: list.referenceDate, horizonEnd, currency: 'TRY', sourceSnapshotId: list.snapshotId, filters,
    eligibleCount: eligible.length, eligibleRemaining: decimal(eligibleRemaining), planCount, planRemaining: decimal(planRemaining), outsideCount, outsideRemaining: decimal(outsideRemaining),
    visibleCount: rows.length, visibleRemaining: decimal(visibleRemaining), rows };
}
