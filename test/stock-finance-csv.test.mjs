import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { stockHttpFixture, COMPANY, journalIsBalanced } from './stock-helpers.mjs';
import { parseCsvBytes, csvObjects, sha256Bytes } from './csv-helpers.mjs';

const BASE = `/api/companies/${COMPANY}`;
const unguard = value => value.replace(/^\t/u, '');
const decimal = value => unguard(value).replace(',', '.');
const cents = value => BigInt(value.replace('.', ''));
function money(value) {
  const sign = value < 0n ? '-' : ''; const magnitude = value < 0n ? -value : value;
  return `${sign}${magnitude / 100n}.${String(magnitude % 100n).padStart(2, '0')}`;
}
function effects(service) {
  return {
    counts: Object.fromEntries(['journals', 'journal_lines', 'stock_movements', 'stock_lines', 'payments', 'audit', 'outbox', 'idempotency']
      .map(table => [table, service._get(`SELECT COUNT(*) AS count FROM ${table}`).count.toString()])),
    auditHead: service._get('SELECT hash FROM audit ORDER BY id DESC LIMIT 1')?.hash ?? null,
  };
}
async function exportFinancial(f, session, resource, report, dimension = {}) {
  const query = new URLSearchParams({ ...dimension, snapshot: report.snapshotId });
  if (report.asOf) query.set('asOf', report.asOf);
  const result = await f.request(`${BASE}/${resource}/export.csv?${query}`, { session });
  assert.equal(result.status, 200, JSON.stringify(result.data));
  assert.match(result.headers.get('content-type'), /^text\/csv\s*;\s*charset=utf-8$/iu);
  assert.match(result.headers.get('content-disposition'), /^attachment; filename=".*\.csv"$/u);
  for (const [header, value] of Object.entries({
    'x-csv-profile': 'FA-CSV-1', 'x-csv-report': resource, 'x-csv-company': COMPANY,
    'x-csv-as-of': report.asOf ?? 'all', 'x-csv-dimension': Object.values(dimension)[0] ?? '',
    'x-csv-snapshot': report.snapshotId, 'x-csv-bytes': String(result.bytes.length),
    'content-length': String(result.bytes.length), 'x-csv-sha256': sha256Bytes(result.bytes),
  })) assert.equal(result.headers.get(header), value);
  const records = parseCsvBytes(result.bytes); const rows = csvObjects(records);
  assert.equal(rows[0]['Kayıt Türü'], 'KAPSAM');
  assert.equal(rows[0]['CSV Profili'], 'FA-CSV-1');
  assert.equal(rows[0]['Tutar Profili'], 'DECIMAL_COMMA_LARGE_AMOUNT_TEXT_TAB');
  assert.equal(rows[0]['Rapor Anlık Görüntüsü'], report.snapshotId);
  assert.equal(rows[0]['Finans Tarihi Kesiti'], report.asOf ?? 'all');
  for (const row of rows) {
    assert.equal(row['Şirket Kimliği'], COMPANY); assert.equal(row['Rapor'], resource);
    assert.equal(row['Rapor Anlık Görüntüsü'], report.snapshotId);
    assert.equal(row['Finans Tarihi Kesiti'], report.asOf ?? 'all');
  }
  if (resource === 'trial-balance') {
    assert.equal(records[0].length, 30);
    assert.equal(decimal(rows[0]['Genel Borç']), report.totalDebit);
    assert.equal(decimal(rows[0]['Genel Alacak']), report.totalCredit);
    assert.equal(decimal(rows[0]['Mizan Farkı']), '0.00');
    assert.deepEqual(rows.filter(row => row['Kayıt Türü'] === 'HESAP ÖZETİ').map(row => [
      row['Hesap Kodu'], decimal(row['Özet Borç']), decimal(row['Özet Alacak']), decimal(row['Özet Bakiye']),
    ]), report.rows.map(row => [row.accountCode, row.debit, row.credit, row.balance]));
    assert.deepEqual(rows.filter(row => row['Kayıt Türü'] === 'KAYNAK HAREKETİ').map(row => [
      row['Hesap Kodu'], row['İşlem Tarihi'], row['Kaynak Türü'], row['Kaynak Kimliği'], row['Fiş Kimliği'],
      row['Fiş Numarası'], row['Ters Kayıt Kaynak Fişi'], decimal(row['Hareket Borç']), decimal(row['Hareket Alacak']),
    ]), report.rows.flatMap(account => account.sources.map(source => [
      account.accountCode, source.date, source.sourceType, source.sourceId, source.journalId,
      source.journalNumber, source.reversalOf ?? '', source.debit, source.credit,
    ])), 'Every scoped journal line, including stock-movement sources, reaches the old CSV profile without filtering');
  } else {
    assert.equal(records[0].length, 29);
    assert.equal(decimal(rows[0]['Son Bakiye']), report.balance);
    assert.deepEqual(rows.slice(1).map(row => [
      row['Kayıt Türü'], row['Hesap Kodu'], row['İşlem Tarihi'], row['Kaynak Türü'], row['Kaynak Kimliği'],
      row['Fiş Kimliği'], row['Fiş Numarası'], decimal(row['Hareket Borç']), decimal(row['Hareket Alacak']),
      decimal(row['Hareket Sonrası Bakiye']),
    ]), report.rows.map(row => [
      'HAREKET', row.accountCode, row.date, row.sourceType, row.sourceId, row.journalId, row.journalNumber,
      row.debit, row.credit, row.balance,
    ]));
  }
  return rows;
}

test('old financial HTTP CSV reports retain stock source journals and exact paid-sale credit balances in current and pre-return snapshots', async t => {
  const f = await stockHttpFixture(t); const session = await f.login();
  const admin = f.service.getUser('admin-user');
  const post = (action, input) => f.service.command(admin, COMPANY, action, input, randomUUID());
  const read = (resource, params = {}) => f.service.read(admin, COMPANY, resource, params);
  const baseline = read('trial-balance');
  const baselineAccount = code => baseline.rows.find(row => row.accountCode === code)?.balance ?? '0.00';
  const party = post('party.create', { code: 'STOCK-FINANCE-CSV-CUSTOMER', name: 'Synthetic paid stock customer', kind: 'customer' });
  const bank = post('cash-account.create', { name: 'Synthetic stock CSV bank', kind: 'bank' });
  const product = post('product.create', { code: 'STOCK-FINANCE-CSV', name: 'Synthetic finance CSV product', unit: 'adet' });
  const buy = post('document.post', { kind: 'purchase', number: 'STOCK-FINANCE-CSV-BUY', partyId: 'demo-supplier',
    date: '2026-10-01', dueDate: '2026-10-31', lines: [{ productId: product.id, description: 'Synthetic stock purchase', quantity: '2', unitPrice: '5', taxRate: '20' }] });
  const buyLine = read('document', { id: buy.id }).lines[0];
  const receipt = post('stock.receipt.post', { documentId: buy.id, number: 'STOCK-FINANCE-CSV-RECEIPT', date: '2026-10-02',
    lines: [{ documentLineId: buyLine.id, quantity: '2' }] });
  const sale = post('document.post', { kind: 'sale', number: 'STOCK-FINANCE-CSV-SALE', partyId: party.id,
    date: '2026-10-02', dueDate: '2026-10-31', lines: [{ productId: product.id, description: 'Synthetic stock sale', quantity: '2', unitPrice: '10', taxRate: '20' }] });
  const saleLine = read('document', { id: sale.id }).lines[0];
  const delivery = post('stock.delivery.post', { documentId: sale.id, number: 'STOCK-FINANCE-CSV-DELIVERY', date: '2026-10-03',
    lines: [{ documentLineId: saleLine.id, quantity: '2' }] });
  const payment = post('payment.post', { documentId: sale.id, cashAccountId: bank.id, date: '2026-10-03', amount: '24', number: 'STOCK-FINANCE-CSV-PAID' });
  const fullReturn = post('stock.return.post', { deliveryId: delivery.id, number: 'STOCK-FINANCE-CSV-FULL-RETURN', date: '2026-10-04',
    reason: 'Synthetic full return after payment', lines: [{ deliveryLineId: delivery.lines[0].id, quantity: '2' }] });
  assert.deepEqual([receipt.cost, delivery.cost, fullReturn.cost, fullReturn.netCredit, fullReturn.taxCredit, fullReturn.creditTotal],
    ['10.00', '10.00', '10.00', '20.00', '4.00', '24.00']);
  for (const source of [receipt, delivery, fullReturn]) {
    const journal = read('journal', { id: source.journalId });
    assert.equal(journal.sourceType, 'stock-movement'); assert.equal(journal.sourceId, source.id);
    journalIsBalanced(journal);
  }
  const beforeExports = effects(f.service);
  for (const asOf of [null, '2026-10-03']) {
    const params = asOf ? { asOf } : {};
    const current = asOf === null;
    const trial = read('trial-balance', params);
    assert.equal(trial.difference, '0.00');
    assert.equal(trial.totalDebit, money(cents(baseline.totalDebit) + (current ? 11400n : 8000n)));
    assert.equal(trial.totalCredit, trial.totalDebit);
    const expectedDeltas = current
      ? { '120': '-24.00', '153': '10.00', '159': '0.00', '600': '0.00', '621': '0.00', '391': '0.00', '191': '2.00', '320': '-12.00', '102': '24.00' }
      : { '120': '0.00', '153': '0.00', '159': '0.00', '600': '-20.00', '621': '10.00', '391': '-4.00', '191': '2.00', '320': '-12.00', '102': '24.00' };
    for (const [code, delta] of Object.entries(expectedDeltas)) {
      assert.equal(trial.rows.find(row => row.accountCode === code).balance, money(cents(baselineAccount(code)) + cents(delta)));
    }
    const trialRows = await exportFinancial(f, session, 'trial-balance', trial);
    const stockRows = trialRows.filter(row => row['Kayıt Türü'] === 'KAYNAK HAREKETİ' && row['Kaynak Türü'] === 'stock-movement');
    const expectedStock = [
      [receipt.id, receipt.journalId, '153', '10.00', '0.00'], [receipt.id, receipt.journalId, '159', '0.00', '10.00'],
      [delivery.id, delivery.journalId, '621', '10.00', '0.00'], [delivery.id, delivery.journalId, '153', '0.00', '10.00'],
      ...(current ? [
        [fullReturn.id, fullReturn.journalId, '153', '10.00', '0.00'], [fullReturn.id, fullReturn.journalId, '621', '0.00', '10.00'],
        [fullReturn.id, fullReturn.journalId, '600', '20.00', '0.00'], [fullReturn.id, fullReturn.journalId, '391', '4.00', '0.00'],
        [fullReturn.id, fullReturn.journalId, '120', '0.00', '24.00'],
      ] : []),
    ];
    const stockWire = stockRows.map(row => [row['Kaynak Kimliği'], row['Fiş Kimliği'], row['Hesap Kodu'], decimal(row['Hareket Borç']), decimal(row['Hareket Alacak'])]);
    const sort = rows => rows.map(row => JSON.stringify(row)).sort();
    assert.deepEqual(sort(stockWire), sort(expectedStock), 'Physical valuation and full commercial credit share their actual stock journals in the financial CSV');

    const partyReport = read('party-ledger', { ...params, partyId: party.id });
    assert.equal(partyReport.balance, current ? '-24.00' : '0.00');
    const partyRows = await exportFinancial(f, session, 'party-ledger', partyReport, { partyId: party.id });
    assert.deepEqual(partyRows.slice(1).map(row => row['Kaynak Kimliği']), [sale.id, payment.id, ...(current ? [fullReturn.id] : [])]);
    if (current) {
      const credit = partyRows.find(row => row['Kaynak Kimliği'] === fullReturn.id);
      assert.equal(credit['Kaynak Türü'], 'stock-movement'); assert.equal(credit['Fiş Kimliği'], fullReturn.journalId);
      assert.equal(decimal(credit['Hareket Alacak']), '24.00'); assert.equal(decimal(credit['Hareket Sonrası Bakiye']), '-24.00');
    }
    const bankReport = read('cash-ledger', { ...params, cashAccountId: bank.id });
    assert.equal(bankReport.balance, '24.00');
    const bankRows = await exportFinancial(f, session, 'cash-ledger', bankReport, { cashAccountId: bank.id });
    assert.equal(bankRows.length, 2, 'A commercial credit does not invent a cash refund');
    assert.equal(bankRows[1]['Kaynak Kimliği'], payment.id); assert.equal(bankRows[1]['Fiş Kimliği'], payment.journalId);
    assert.equal(decimal(bankRows[1]['Hareket Borç']), '24.00');
    const saleState = read('document', { ...params, id: sale.id });
    assert.equal(saleState.outstanding, current ? '-24.00' : '0.00');
    assert.equal(saleState.customerCredit, current ? '24.00' : '0.00');
    if (!current) {
      for (const rows of [trialRows, partyRows, bankRows]) {
        assert.ok(rows.every(row => row['Kaynak Kimliği'] !== fullReturn.id && row['Fiş Kimliği'] !== fullReturn.journalId),
          'The historical cutoff must mask the later stock journal and customer credit');
      }
    }
  }
  assert.deepEqual(effects(f.service), beforeExports, 'All six HTTP exports and their historical reads leave financial, stock, audit and retry receipts unchanged');
  assert.equal(f.service.verifyAll().ok, true);
});
