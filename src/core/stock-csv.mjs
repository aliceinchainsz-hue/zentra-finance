import {
  CSV_HEADERS, CSV_MAX_BYTES, CSV_MAX_RECORDS, CSV_TEXT_GUARD, csvFormatPrimitives,
} from './csv.mjs';

const { Output, rawText, textCell, financialDate, scopeCells, object, invalid, cellSize } = csvFormatPrimitives;

export const STOCK_CSV_PROFILE = 'FA-STOCK-CSV-2';
export const STOCK_CSV_MONEY_PROFILE = 'DECIMAL_COMMA_LARGE_EXACT_TEXT_TAB';
export const STOCK_CSV_HEADERS = Object.freeze([
  ...CSV_HEADERS['trial-balance'].slice(0, 13),
  'Ürün Kimliği', 'Ürün Kodu', 'Ürün Adı', 'Ölçü Birimi', 'Maliyet Kuralı', 'Kural Durumu',
  'İşlem Tarihi', 'Hareket Türü', 'Stok Hareket Kimliği', 'Hareket Numarası',
  'Kaynak Belge Kimliği', 'Kaynak Belge Satırı', 'Kaynak Teslim Kimliği', 'Kaynak Teslim Satırı',
  'Mali Fiş Kimliği', 'Kaynak Belge Fişi', 'Ters Hareket Kimliği',
  'Miktar Değişimi', 'Hareket Sonrası Miktar', 'Stok Değeri Değişimi', 'Hareket Sonrası Stok Değeri',
  'İade Net Kredisi', 'İade Vergi Kredisi', 'Son Stok Miktarı', 'Son Stok Değeri', 'Birim Maliyet',
  'Kaynak Alış Kabul Kimliği', 'Kaynak Alış Kabul Satırı', 'Özgün Alış Kabul Maliyet Payı',
  'İade Değerleme Farkı', 'İade Tahsis Kalıntısı',
]);

const COST_RULE = 'STOCK-MWA-HALF-UP-v1';
const RULE_STATUS = 'TASLAK';
const KINDS = new Set(['receipt', 'delivery', 'customer-return', 'supplier-return', 'reversal']);
const DECIMALS = Object.freeze({
  2: /^-?(?:0|[1-9]\d*)\.\d{2}$/u,
  3: /^-?(?:0|[1-9]\d*)\.\d{3}$/u,
  4: /^-?(?:0|[1-9]\d*)\.\d{4}$/u,
});

function requiredText(value, label) {
  const original = rawText(value, label);
  if (!original) invalid(`${label}: boş metin desteklenmez.`);
  return original;
}

function exact(value, scale, label, { nonnegative = false } = {}) {
  if (typeof value !== 'string' || !DECIMALS[scale].test(value)) invalid(`${label}: kanonik kesin ondalık gerekli.`);
  if (nonnegative && value.startsWith('-')) invalid(`${label}: negatif değer desteklenmez.`);
  cellSize(value, label);
  const scaled = BigInt(value.replace('.', ''));
  if (scaled === 0n && value.startsWith('-')) invalid(`${label}: negatif sıfır desteklenmez.`);
  const unsigned = value.startsWith('-') ? value.slice(1) : value;
  const wholeDigits = unsigned.slice(0, -(scale + 1)).replace(/^0+/u, '').length;
  const formatted = value.replace('.', ',');
  return {
    scaled,
    cell: cellSize(wholeDigits + scale > 15 ? '\t' + formatted : formatted, label),
  };
}

function stockDate(value, label, asOf) {
  const result = financialDate(value, label);
  if (result < '1900-01-01' || result > '9999-12-31' || (asOf && result > asOf)) invalid(`${label}: rapor tarih kapsamı dışında.`);
  return result;
}

function optionalReference(value, label) {
  if (value === '') invalid(`${label}: boş kimlik yerine null kullanın.`);
  return textCell(value, label, { optional: true });
}

/** Format one authorized stock-ledger snapshot; no database reads or mutations. */
export function renderStockCsv(report, options = {}) {
  object(report, 'report');
  object(options, 'options');
  const { maxBytes = CSV_MAX_BYTES, maxRecords = CSV_MAX_RECORDS } = options;
  if (!Number.isSafeInteger(maxBytes) || maxBytes < 0 || maxBytes > CSV_MAX_BYTES
    || !Number.isSafeInteger(maxRecords) || maxRecords < 0 || maxRecords > CSV_MAX_RECORDS) invalid('CSV çıktı sınırları geçersiz.');
  if (!Array.isArray(report.rows)) invalid('report.rows: stok hareket satırları gerekli.');
  if (report.costRuleVersion !== COST_RULE) invalid('costRuleVersion: desteklenen taslak maliyet kuralı gerekli.');
  if (report.asOf !== null) stockDate(report.asOf, 'asOf');

  const common = scopeCells('stock-ledger', report);
  common[1] = STOCK_CSV_PROFILE;
  common[3] = STOCK_CSV_MONEY_PROFILE;
  const product = {
    id: requiredText(report.productId, 'productId'),
    code: requiredText(report.productCode, 'productCode'),
    name: requiredText(report.name, 'name'),
    unit: requiredText(report.unit, 'unit'),
  };
  const dimension = [
    textCell(product.id, 'productId'), textCell(product.code, 'productCode'),
    textCell(product.name, 'name'), textCell(product.unit, 'unit'), COST_RULE, RULE_STATUS,
  ];
  const quantity = exact(report.quantity, 3, 'quantity', { nonnegative: true });
  const value = exact(report.value, 2, 'value', { nonnegative: true });
  const unitCost = exact(report.unitCost, 4, 'unitCost', { nonnegative: true });
  if (quantity.scaled === 0n && (value.scaled !== 0n || unitCost.scaled !== 0n)) invalid('Boş stok miktarının değeri ve birim maliyeti sıfır olmalı.');
  if (quantity.scaled > 0n) {
    const numerator = value.scaled * 100000n;
    const expectedUnitCost = numerator / quantity.scaled
      + (numerator % quantity.scaled * 2n >= quantity.scaled ? 1n : 0n);
    if (unitCost.scaled !== expectedUnitCost) invalid('Birim maliyet miktar/değer half-up hesabıyla uyuşmuyor.');
  }

  const output = new Output(maxBytes, maxRecords);
  output.append('\uFEFF');
  output.header(STOCK_CSV_HEADERS);
  const record = (type, extra) => output.record([type, ...common.slice(1), ...extra]);
  record('KAPSAM', [...dimension, ...Array(17).fill(''), quantity.cell, value.cell, unitCost.cell, ...Array(5).fill('')]);

  let runningQuantity = 0n;
  let runningValue = 0n;
  let previousDate = null;
  const sourceLines = new Map();
  for (const [index, row] of report.rows.entries()) {
    const label = `rows[${index}]`;
    object(row, label);
    const lineId = requiredText(row.id, `${label}.id`);
    if (sourceLines.has(lineId)) invalid(`${label}: stok hareket satırı kimliği yinelenemez.`);
    if (!Number.isSafeInteger(row.lineNo) || row.lineNo < 1) invalid(`${label}.lineNo: pozitif satır numarası gerekli.`);
    if (row.productId !== product.id || row.productCode !== product.code || row.productName !== product.name || row.unit !== product.unit) invalid(`${label}: seçilen ürün kapsamı uyuşmuyor.`);
    if ((row.companyId !== undefined && row.companyId !== report.companyId)
      || (row.snapshotId !== undefined && row.snapshotId !== report.snapshotId)) invalid(`${label}: rapor kapsamı uyuşmuyor.`);
    if (row.sourceType !== 'stock-movement' || !KINDS.has(row.kind)) invalid(`${label}: stok hareket türü desteklenmiyor.`);
    const movementId = requiredText(row.movementId, `${label}.movementId`);
    if (row.sourceId !== movementId) invalid(`${label}: kaynak ve hareket kimliği uyuşmuyor.`);
    if (row.kind === 'customer-return') {
      requiredText(row.deliveryId, `${label}.deliveryId`);
      requiredText(row.deliveryLineId, `${label}.deliveryLineId`);
    }
    let original = null;
    if (row.kind === 'reversal') {
      const originalLineId = requiredText(row.originalLineId, `${label}.originalLineId`);
      original = sourceLines.get(originalLineId);
      if (!original || original.kind === 'reversal') invalid(`${label}: ters hareketin özgün stok satırı gerekli.`);
    }
    const supplierReturn = row.kind === 'supplier-return' || original?.kind === 'supplier-return';
    if (supplierReturn) {
      requiredText(row.receiptId, `${label}.receiptId`);
      requiredText(row.receiptLineId, `${label}.receiptLineId`);
      if (row.deliveryId != null || row.deliveryLineId != null) invalid(`${label}: alış iadesinde teslim kaynağı desteklenmez.`);
    } else if (row.receiptId != null || row.receiptLineId != null) invalid(`${label}: bu hareket türünde alış kabul kaynağı desteklenmez.`);
    const movementDate = stockDate(row.date, `${label}.date`, report.asOf);
    if (previousDate !== null && movementDate < previousDate) invalid(`${label}: stok hareket tarih sırası uyuşmuyor.`);
    const beforeQuantity = exact(row.quantityBefore, 3, `${label}.quantityBefore`, { nonnegative: true });
    const afterQuantity = exact(row.quantityAfter, 3, `${label}.quantityAfter`, { nonnegative: true });
    const deltaQuantity = exact(row.quantityDelta, 3, `${label}.quantityDelta`);
    const beforeValue = exact(row.valueBefore, 2, `${label}.valueBefore`, { nonnegative: true });
    const afterValue = exact(row.valueAfter, 2, `${label}.valueAfter`, { nonnegative: true });
    const deltaValue = exact(row.valueDelta, 2, `${label}.valueDelta`);
    const netCredit = exact(row.netCredit, 2, `${label}.netCredit`, { nonnegative: row.kind !== 'reversal' });
    const taxCredit = exact(row.taxCredit, 2, `${label}.taxCredit`, { nonnegative: row.kind !== 'reversal' });
    const originalReceiptCost = exact(row.originalReceiptCost, 2, `${label}.originalReceiptCost`, { nonnegative: row.kind !== 'reversal' });
    const valuationVariance = exact(row.valuationVariance, 2, `${label}.valuationVariance`);
    const allocationResidual = exact(row.allocationResidual, 2, `${label}.allocationResidual`);
    if (afterQuantity.scaled === 0n && afterValue.scaled !== 0n) invalid(`${label}: boş stok miktarının değeri sıfır olmalı.`);
    if (deltaQuantity.scaled === 0n
      || (['receipt', 'customer-return'].includes(row.kind) && deltaQuantity.scaled < 0n)
      || (['delivery', 'supplier-return'].includes(row.kind) && deltaQuantity.scaled > 0n)
      || (deltaQuantity.scaled > 0n && deltaValue.scaled < 0n)
      || (deltaQuantity.scaled < 0n && deltaValue.scaled > 0n)) invalid(`${label}: stok hareket miktar/değer yönü uyuşmuyor.`);
    if (beforeQuantity.scaled !== runningQuantity || beforeValue.scaled !== runningValue
      || beforeQuantity.scaled + deltaQuantity.scaled !== afterQuantity.scaled
      || beforeValue.scaled + deltaValue.scaled !== afterValue.scaled) invalid(`${label}: miktar veya stok değeri hareket zinciri uyuşmuyor.`);
    if ((row.quantityBalance !== undefined && row.quantityBalance !== row.quantityAfter)
      || (row.valueBalance !== undefined && row.valueBalance !== row.valueAfter)) invalid(`${label}: hareket sonrası bakiye uyuşmuyor.`);
    if (['receipt', 'delivery'].includes(row.kind) && (netCredit.scaled !== 0n || taxCredit.scaled !== 0n)) invalid(`${label}: kabul/teslim satırında iade kredisi desteklenmez.`);
    if (supplierReturn) {
      if (valuationVariance.scaled !== -deltaValue.scaled - originalReceiptCost.scaled
        || allocationResidual.scaled !== originalReceiptCost.scaled - netCredit.scaled) invalid(`${label}: alış iadesi maliyet/değerleme/tahsis ayrımı uyuşmuyor.`);
    } else if (originalReceiptCost.scaled !== 0n || valuationVariance.scaled !== 0n || allocationResidual.scaled !== 0n) invalid(`${label}: bu hareket türünde alış iadesi maliyet ayrımı desteklenmez.`);
    if (original) {
      if (deltaQuantity.scaled !== -original.deltaQuantity || deltaValue.scaled !== -original.deltaValue
        || netCredit.scaled !== -original.netCredit || taxCredit.scaled !== -original.taxCredit
        || originalReceiptCost.scaled !== -original.originalReceiptCost
        || valuationVariance.scaled !== -original.valuationVariance || allocationResidual.scaled !== -original.allocationResidual
        || row.documentId !== original.documentId || row.documentLineId !== original.documentLineId
        || row.sourceJournalId !== original.sourceJournalId
        || (row.receiptId ?? null) !== original.receiptId || (row.receiptLineId ?? null) !== original.receiptLineId
        || (row.deliveryId ?? null) !== original.deliveryId || (row.deliveryLineId ?? null) !== original.deliveryLineId) invalid(`${label}: ters hareket özgün satırın tutarları ve kaynaklarıyla uyuşmuyor.`);
    }
    if ((row.journalId === null || row.journalId === undefined)
      && (deltaValue.scaled !== 0n || netCredit.scaled !== 0n || taxCredit.scaled !== 0n
        || originalReceiptCost.scaled !== 0n || valuationVariance.scaled !== 0n || allocationResidual.scaled !== 0n)) invalid(`${label}: sıfır olmayan mali hareket fişi gerekli.`);

    record('HAREKET', [...dimension,
      movementDate, row.kind,
      textCell(movementId, `${label}.movementId`), textCell(requiredText(row.number, `${label}.number`), `${label}.number`),
      textCell(requiredText(row.documentId, `${label}.documentId`), `${label}.documentId`),
      textCell(requiredText(row.documentLineId, `${label}.documentLineId`), `${label}.documentLineId`),
      optionalReference(row.deliveryId, `${label}.deliveryId`), optionalReference(row.deliveryLineId, `${label}.deliveryLineId`),
      optionalReference(row.journalId, `${label}.journalId`),
      textCell(requiredText(row.sourceJournalId, `${label}.sourceJournalId`), `${label}.sourceJournalId`),
      optionalReference(row.reversalMovementId, `${label}.reversalMovementId`),
      deltaQuantity.cell, afterQuantity.cell, deltaValue.cell, afterValue.cell, netCredit.cell, taxCredit.cell,
      '', '', '',
      optionalReference(row.receiptId, `${label}.receiptId`), optionalReference(row.receiptLineId, `${label}.receiptLineId`),
      originalReceiptCost.cell, valuationVariance.cell, allocationResidual.cell,
    ]);
    sourceLines.set(lineId, {
      kind: row.kind, deltaQuantity: deltaQuantity.scaled, deltaValue: deltaValue.scaled,
      netCredit: netCredit.scaled, taxCredit: taxCredit.scaled,
      originalReceiptCost: originalReceiptCost.scaled, valuationVariance: valuationVariance.scaled, allocationResidual: allocationResidual.scaled,
      documentId: row.documentId, documentLineId: row.documentLineId, sourceJournalId: row.sourceJournalId,
      receiptId: row.receiptId ?? null, receiptLineId: row.receiptLineId ?? null,
      deliveryId: row.deliveryId ?? null, deliveryLineId: row.deliveryLineId ?? null,
    });
    runningQuantity = afterQuantity.scaled;
    runningValue = afterValue.scaled;
    previousDate = movementDate;
  }
  if (runningQuantity !== quantity.scaled || runningValue !== value.scaled) invalid('Son stok miktarı/değeri rapor hareketleriyle uyuşmuyor.');
  const company = report.companyId.replace(/[^A-Za-z0-9_-]/gu, '_').slice(0, 100) || 'company';
  return {
    ...output.finish(), filename: `stock-ledger_${company}_${report.asOf ?? 'all'}.csv`,
    contentType: 'text/csv; charset=utf-8', profile: STOCK_CSV_PROFILE,
    textGuard: CSV_TEXT_GUARD, moneyProfile: STOCK_CSV_MONEY_PROFILE, snapshotId: report.snapshotId,
  };
}
