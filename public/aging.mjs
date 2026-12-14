// Receivables / payables aging: a pure, read-only projection of a validated
// settlement list (GET .../settlement-list). It creates no financial model and
// performs no I/O; the server report and the browser view share this module so
// both always bucket the same source rows the same way.
export const AGING_RULE_VERSION = 'AGING-DUE-BUCKETS-v1';

// Overdue days are whole calendar days after the due date at the reference date.
export const AGING_BUCKETS = Object.freeze([
  Object.freeze({ key: 'current', label: 'Vadesi gelmemiş', minDays: null, maxDays: 0 }),
  Object.freeze({ key: 'days1to30', label: '1-30 gün', minDays: 1, maxDays: 30 }),
  Object.freeze({ key: 'days31to60', label: '31-60 gün', minDays: 31, maxDays: 60 }),
  Object.freeze({ key: 'days61to90', label: '61-90 gün', minDays: 61, maxDays: 90 }),
  Object.freeze({ key: 'over90', label: '90 günden fazla', minDays: 91, maxDays: null }),
]);
const KEYS = AGING_BUCKETS.map(bucket => bucket.key);

const invalid = message => Object.assign(new Error(message), { code: 'VALIDATION', status: 400 });
const cents = value => {
  if (typeof value !== 'string' || !/^-?(?:0|[1-9]\d*)\.\d{2}$/u.test(value) || value === '-0.00') throw invalid('Aging source amount must be an exact two-decimal string.');
  return value.startsWith('-') ? -BigInt(value.slice(1).replace('.', '')) : BigInt(value.replace('.', ''));
};
const decimal = value => {
  const negative = value < 0n, absolute = negative ? -value : value;
  return (negative ? '-' : '') + String(absolute / 100n) + '.' + String(absolute % 100n).padStart(2, '0');
};

/** Bucket key for one open row; dueStatus/overdueDays come from the settlement list. */
export function agingBucket(row) {
  if (row.dueStatus === 'future' || row.dueStatus === 'due') return 'current';
  if (row.dueStatus !== 'overdue' || !Number.isSafeInteger(row.overdueDays) || row.overdueDays < 1) throw invalid('Aging source row has an invalid due state.');
  const days = row.overdueDays;
  return days <= 30 ? 'days1to30' : days <= 60 ? 'days31to60' : days <= 90 ? 'days61to90' : 'over90';
}

function side(rows) {
  const parties = new Map(), totals = Object.fromEntries([...KEYS, 'total'].map(key => [key, 0n]));
  let documentCount = 0;
  for (const row of rows) {
    const amount = cents(row.outstanding), bucket = agingBucket(row);
    const party = parties.get(row.partyId) ?? { partyId: row.partyId, partyName: row.partyName, ...Object.fromEntries([...KEYS, 'total'].map(key => [key, 0n])), oldestOverdueDays: 0, documentIds: [] };
    party[bucket] += amount; party.total += amount; totals[bucket] += amount; totals.total += amount;
    if (bucket !== 'current' && row.overdueDays > party.oldestOverdueDays) party.oldestOverdueDays = row.overdueDays;
    party.documentIds.push(row.documentId); parties.set(row.partyId, party); documentCount++;
  }
  const format = record => Object.fromEntries(Object.entries(record).map(([key, value]) => [key, typeof value === 'bigint' ? decimal(value) : value]));
  const ordered = [...parties.values()].sort((a, b) => (a.total < b.total ? 1 : a.total > b.total ? -1 : 0) || a.partyName.localeCompare(b.partyName, 'tr') || (a.partyId < b.partyId ? -1 : a.partyId > b.partyId ? 1 : 0));
  return { parties: ordered.map(party => ({ ...format(party), documentIds: [...party.documentIds].sort() })), totals: format(totals), documentCount };
}

/**
 * Derive aging from a settlement list. Only open (positive outstanding, not
 * reversed) documents are aged; credit balances are reported as totals only,
 * exactly as the list reports them.
 */
export function deriveAging(list) {
  if (!list || typeof list !== 'object' || !Array.isArray(list.rows) || !list.totals) throw invalid('Aging needs a settlement list.');
  const open = list.rows.filter(row => row.status !== 'reversed' && row.settlementStatus === 'open');
  for (const row of open) if (cents(row.outstanding) <= 0n) throw invalid('Open aging source must carry a positive outstanding amount.');
  const receivables = side(open.filter(row => row.kind === 'sale')), payables = side(open.filter(row => row.kind === 'purchase'));
  if (receivables.totals.total !== list.totals.receivables || payables.totals.total !== list.totals.payables) throw invalid('Aging totals do not match the settlement list totals.');
  return {
    agingRuleVersion: AGING_RULE_VERSION,
    buckets: AGING_BUCKETS.map(bucket => ({ ...bucket })),
    receivables, payables,
    customerCredits: list.totals.customerCredits, supplierCredits: list.totals.supplierCredits,
  };
}
