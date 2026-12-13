import assert from 'node:assert/strict';
import { parseCsvBytes, csvObjects, sha256Bytes } from './csv-helpers.mjs';

// Literal wire oracle shared by HTTP and native-file tests. It is deliberately
// independent of both the server formatter and the browser response validator.
export const STOCK_HEADERS = [
  'Kayıt Türü', 'CSV Profili', 'Metin Koruması', 'Tutar Profili', 'Rapor', 'Şirket Kimliği', 'Şirket Adı', 'Para Birimi',
  'Finans Tarihi Kesiti', 'Tarih Kapsamı', 'Üretim Zamanı', 'Kural Sürümü', 'Rapor Anlık Görüntüsü',
  'Ürün Kimliği', 'Ürün Kodu', 'Ürün Adı', 'Ölçü Birimi', 'Maliyet Kuralı', 'Kural Durumu',
  'İşlem Tarihi', 'Hareket Türü', 'Stok Hareket Kimliği', 'Hareket Numarası', 'Kaynak Belge Kimliği', 'Kaynak Belge Satırı',
  'Kaynak Teslim Kimliği', 'Kaynak Teslim Satırı', 'Mali Fiş Kimliği', 'Kaynak Belge Fişi', 'Ters Hareket Kimliği',
  'Miktar Değişimi', 'Hareket Sonrası Miktar', 'Stok Değeri Değişimi', 'Hareket Sonrası Stok Değeri',
  'İade Net Kredisi', 'İade Vergi Kredisi', 'Son Stok Miktarı', 'Son Stok Değeri', 'Birim Maliyet',
  'Kaynak Alış Kabul Kimliği', 'Kaynak Alış Kabul Satırı', 'Özgün Alış Kabul Maliyet Payı', 'İade Değerleme Farkı', 'İade Tahsis Kalıntısı',
];
export const rawExact = value => value.replace(/^\t/, '').replace(',', '.');

export function assertStockCsv(bytes, report) {
  const records = parseCsvBytes(bytes);
  assert.deepEqual(records[0], STOCK_HEADERS);
  const rows = csvObjects(records);
  const metadata = rows[0];
  assert.equal(metadata['Kayıt Türü'], 'KAPSAM');
  assert.equal(metadata['CSV Profili'], 'FA-STOCK-CSV-2');
  assert.equal(metadata['Metin Koruması'], 'TAB_PREFIX_FOR_RISKY_TEXT');
  assert.equal(metadata['Tutar Profili'], 'DECIMAL_COMMA_LARGE_EXACT_TEXT_TAB');
  assert.equal(metadata['Rapor'], 'stock-ledger');
  assert.equal(metadata['Şirket Kimliği'], report.companyId);
  assert.equal(metadata['Finans Tarihi Kesiti'], report.asOf ?? 'all');
  assert.equal(metadata['Rapor Anlık Görüntüsü'], report.snapshotId);
  assert.equal(metadata['Kural Sürümü'], report.ruleVersion);
  assert.equal(metadata['Maliyet Kuralı'], 'STOCK-MWA-HALF-UP-v1');
  assert.equal(metadata['Kural Durumu'], 'TASLAK');
  assert.equal(metadata['Ürün Kimliği'], report.productId);
  assert.equal(metadata['Ürün Kodu'], report.productCode);
  assert.equal(metadata['Ölçü Birimi'], report.unit);
  assert.equal(rawExact(metadata['Son Stok Miktarı']), report.quantity);
  assert.equal(rawExact(metadata['Son Stok Değeri']), report.value);
  assert.equal(rawExact(metadata['Birim Maliyet']), report.unitCost);
  assert.match(metadata['Üretim Zamanı'], /^\d{4}-\d{2}-\d{2}T.*Z$/);
  assert.equal(rows.length, report.rows.length + 1);
  const movements = rows.slice(1);
  assert.deepEqual(movements.map(row => [
    row['Kayıt Türü'], row['İşlem Tarihi'], row['Hareket Türü'], row['Stok Hareket Kimliği'], row['Kaynak Belge Kimliği'],
    row['Kaynak Belge Satırı'], row['Kaynak Teslim Kimliği'], row['Kaynak Teslim Satırı'], row['Mali Fiş Kimliği'],
    row['Kaynak Belge Fişi'], row['Ters Hareket Kimliği'], rawExact(row['Miktar Değişimi']), rawExact(row['Hareket Sonrası Miktar']),
    rawExact(row['Stok Değeri Değişimi']), rawExact(row['Hareket Sonrası Stok Değeri']), rawExact(row['İade Net Kredisi']), rawExact(row['İade Vergi Kredisi']),
    row['Kaynak Alış Kabul Kimliği'], row['Kaynak Alış Kabul Satırı'], rawExact(row['Özgün Alış Kabul Maliyet Payı']), rawExact(row['İade Değerleme Farkı']), rawExact(row['İade Tahsis Kalıntısı']),
  ]), report.rows.map(row => [
    'HAREKET', row.date, row.kind, row.movementId, row.documentId, row.documentLineId, row.deliveryId ?? '', row.deliveryLineId ?? '',
    row.journalId ?? '', row.sourceJournalId, row.reversalMovementId ?? '', row.quantityDelta, row.quantityAfter,
    row.valueDelta, row.valueAfter, row.netCredit, row.taxCredit,
    row.receiptId ?? '', row.receiptLineId ?? '', row.originalReceiptCost, row.valuationVariance, row.allocationResidual,
  ]), 'Every native stock record retains its exact physical, valuation, commercial-credit and source-journal snapshot');
  return { records, rows, sha256: sha256Bytes(bytes) };
}
