import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { stockFixture, stockHttpFixture, expectDomain } from './stock-helpers.mjs';
export { expectDomain, stockHttpFixture };

export async function reconciliationFixture(t) {
  const f = await stockFixture(t);
  const preview = (kind, targetId, asOf = '2026-10-03', user = f.admin, companyId = 'demo-company') =>
    f.service.read(user, companyId, 'reconciliation-preview', { kind, targetId, asOf });
  const create = (kind, targetId, declaredBalance, asOf = '2026-10-03', key = randomUUID(), extra = {}) => {
    const source = preview(kind, targetId, asOf);
    return f.command('reconciliation.create', { kind, targetId, declaredBalance, asOf, expectedSnapshot: source.sourceDigest,
      reason: 'Synthetic independent external statement', ...extra }, key);
  };
  const confirm = (record, key = randomUUID()) => f.command('reconciliation.confirm', {
    id: record.id, reason: 'Synthetic reviewed statement', expectedSnapshot: record.sourceDigest }, key);
  const voidRecord = (record, key = randomUUID()) => f.command('reconciliation.void', { id: record.id, reason: 'Synthetic statement withdrawn' }, key);
  const detail = record => f.read('reconciliation', { id: record.id });
  return { ...f, preview, create, confirm, voidRecord, detail };
}

export function reconciliationCounts(service) {
  return Object.fromEntries(['reconciliation_baselines','reconciliations','reconciliation_events','period_close_reviews',
    'documents','document_lines','payments','refunds','transfers','journals','journal_lines','audit','outbox','idempotency']
    .map(table => [table, service.db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get().n]));
}

// Compatibility setup only. The older tests assert closed-period financial
// behavior, not reconciliation arithmetic. New reconciliation tests use literal
// independent external balances and source identities instead of this helper.
export function preparePeriodReview(service, user, companyId, period) {
  const targets = [
    ...service.read(user, companyId, 'parties').map(item => ({ kind: 'party', targetId: item.id })),
    ...service.read(user, companyId, 'cash-accounts').map(item => ({ kind: 'cash', targetId: item.id })),
  ];
  for (const target of targets) {
    const preview = service.read(user, companyId, 'reconciliation-preview', { ...target, asOf: period.end });
    if (preview.rows.length === 0) continue;
    const created = service.command(user, companyId, 'reconciliation.create', { ...target, asOf: period.end,
      declaredBalance: preview.balance, expectedSnapshot: preview.sourceDigest, reason: 'Synthetic legacy period setup' }, randomUUID());
    service.command(user, companyId, 'reconciliation.confirm', { id: created.id, expectedSnapshot: created.sourceDigest,
      reason: 'Synthetic legacy period confirmation' }, randomUUID());
  }
  const readiness = service.read(user, companyId, 'period-readiness', { id: period.id });
  assert.equal(readiness.ready, true, 'Legacy closed-period scenario has fully reviewed source-bearing targets');
  assert.deepEqual(readiness.blockers, []); assert.match(readiness.snapshotId, /^[a-f0-9]{64}$/);
  return { id: period.id, reason: 'Synthetic reviewed legacy period closure', expectedSnapshot: readiness.snapshotId };
}

export const exactCents = value => {
  assert.equal(typeof value, 'string'); assert.match(value, /^(?:0|[1-9]\d*|-?[1-9]\d*)\.\d{2}$|^-0\.\d{2}$/);
  assert.notEqual(value, '-0.00'); return BigInt(value.replace('.', ''));
};
export function independentLedgerBalance(rows) {
  return rows.reduce((sum, row) => sum + exactCents(row.debit) - exactCents(row.credit), 0n);
}
