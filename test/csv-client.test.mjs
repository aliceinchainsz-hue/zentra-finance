import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readCsvResponse } from '../public/csv-download.mjs';

const filename = 'trial-balance_demo-company_2026-10-04.csv';
const context = Object.freeze({
  companyId: 'demo-company', companyName: 'Sentetik Şirket', report: 'trial-balance',
  asOf: '2026-10-04', snapshotId: 'a'.repeat(64), dimensionId: '',
});

// Independent, literal protocol oracle. No application CSV formatter is imported,
// and no money is converted or computed while assembling this synthetic fixture.
const commonHeaders = ['Kayıt Türü', 'CSV Profili', 'Metin Koruması', 'Tutar Profili',
  'Rapor', 'Şirket Kimliği', 'Şirket Adı', 'Para Birimi', 'Finans Tarihi Kesiti',
  'Tarih Kapsamı', 'Üretim Zamanı', 'Kural Sürümü', 'Rapor Anlık Görüntüsü'];
const trialHeaders = ['Hesap Kodu', 'Hesap Adı', 'İşlem Tarihi', 'Kaynak Türü',
  'Kaynak Kimliği', 'Fiş Kimliği', 'Fiş Numarası', 'Ters Kayıt Kaynak Fişi',
  'Açıklama', 'Özet Borç', 'Özet Alacak', 'Özet Bakiye', 'Hareket Borç',
  'Hareket Alacak', 'Genel Borç', 'Genel Alacak', 'Mizan Farkı'];
const common = ['KAPSAM', 'FA-CSV-1', 'TAB_PREFIX_FOR_RISKY_TEXT',
  'DECIMAL_COMMA_LARGE_AMOUNT_TEXT_TAB', 'trial-balance', 'demo-company',
  'Sentetik Şirket', 'TRY', '2026-10-04', 'Financial dates through 2026-10-04',
  '2026-10-03T06:00:00.000Z', 'TRY-LINE-HALF-UP-v1', 'a'.repeat(64)];

function fixture({ large = false, all = false } = {}) {
  const debit = large ? '\t90071992547409,91' : '20000,00';
  const negativeBalance = large ? '\t-90071992547409,91' : '-20000,00';
  const metadata = [...common];
  if (all) { metadata[8] = 'all'; metadata[9] = 'All posted financial dates'; }
  const summary = [...metadata]; summary[0] = 'HESAP ÖZETİ';
  const source = [...metadata]; source[0] = 'KAYNAK HAREKETİ';
  const rows = [
    [...commonHeaders, ...trialHeaders],
    [...metadata, ...Array(14).fill(''), debit, debit, '0,00'],
    [...summary, '102', 'Banka Çekirdek', '', '', '', '', '', '', '', debit, '0,00', debit, '', '', '', '', ''],
    [...source, '102', 'Banka Çekirdek', '2026-01-01', 'opening', 'demo-bank',
      'opening-journal', 'OPENING-001', '', 'Synthetic; "opening"', '', '', '', debit, '0,00', '', '', ''],
    [...summary, '500', 'Açılış sermayesi', '', '', '', '', '', '', '', '0,00', debit, negativeBalance, '', '', '', '', ''],
    [...source, '500', 'Açılış sermayesi', '2026-01-01', 'opening', 'demo-bank',
      'opening-journal', 'OPENING-001', '', 'Synthetic opening capital', '', '', '', '0,00', debit, '', '', ''],
  ];
  assert.ok(rows.every(row => row.length === 30), 'Fixture must have the independently specified 30 columns');
  const text = '\uFEFF' + rows.map(row => row.map(cell => `"${cell.replaceAll('"', '""')}"`).join(';')).join('\r\n') + '\r\n';
  return { text, bytes: new TextEncoder().encode(text) };
}

function csvHeaders(bytes, overrides = {}) {
  return {
    'Content-Type': 'text/csv; charset=utf-8',
    'Content-Disposition': `attachment; filename="${filename}"`,
    'Content-Length': String(bytes.byteLength),
    'X-CSV-Profile': 'FA-CSV-1',
    'X-CSV-Bytes': String(bytes.byteLength),
    'X-CSV-SHA256': createHash('sha256').update(bytes).digest('hex'),
    'X-CSV-Report': context.report,
    'X-CSV-Company': context.companyId,
    'X-CSV-As-Of': context.asOf,
    'X-CSV-Dimension': '',
    'X-CSV-Snapshot': context.snapshotId,
    ...overrides,
  };
}

function csvResponse(bytes, headers = {}) {
  return new Response(bytes, { status: 200, headers: csvHeaders(bytes, headers) });
}

function invalid(error) {
  assert.ok(error instanceof Error);
  assert.equal(error.code, 'CSV_INVALID_RESPONSE');
  assert.equal(typeof error.detail, 'string');
  return true;
}

test('a valid CSV preserves exact UTF-8/BOM bytes, quoted text, large decimal text and its requested filename/context', async () => {
  for (const large of [false, true]) {
    const { bytes } = fixture({ large });
    const result = await readCsvResponse(csvResponse(bytes), context);
    assert.ok(result.bytes instanceof Uint8Array);
    assert.deepEqual(result.bytes, bytes);
    assert.equal(result.filename, filename);
    assert.deepEqual([...result.bytes.subarray(0, 3)], [0xEF, 0xBB, 0xBF]);
  }
  const allBytes = fixture({ all: true }).bytes;
  const allFilename = 'trial-balance_demo-company_all.csv';
  const allResult = await readCsvResponse(csvResponse(allBytes, {
    'X-CSV-As-Of': 'all', 'Content-Disposition': `attachment; filename="${allFilename}"`,
  }), { ...context, asOf: null });
  assert.deepEqual(allResult.bytes, allBytes);
  assert.equal(allResult.filename, allFilename);
});

test('corrupt successful responses fail validation without returning a partial download', async () => {
  const { text, bytes } = fixture();
  const invalidUtf8 = new Uint8Array(bytes);
  const marker = Buffer.from(bytes).indexOf(Buffer.from('Çekirdek', 'utf8'));
  assert.ok(marker > 3);
  invalidUtf8[marker] = 0xFF; // Invalid UTF-8 inside a free-text data cell, not a metadata header.
  const cases = [
    ['wrong MIME', bytes, { 'Content-Type': 'application/json' }],
    ['unsafe filename', bytes, { 'Content-Disposition': 'attachment; filename="../unsafe.csv"' }],
    ['wrong response profile', bytes, { 'X-CSV-Profile': 'FA-CSV-9' }],
    ['wrong company', bytes, { 'X-CSV-Company': 'other-company' }],
    ['wrong report', bytes, { 'X-CSV-Report': 'cash-ledger' }],
    ['wrong date scope', bytes, { 'X-CSV-As-Of': 'all' }],
    ['wrong dimension', bytes, { 'X-CSV-Dimension': 'foreign-account' }],
    ['wrong snapshot', bytes, { 'X-CSV-Snapshot': 'b'.repeat(64) }],
    ['wrong hash', bytes, { 'X-CSV-SHA256': '0'.repeat(64) }],
    ['wrong declared byte count', bytes, { 'X-CSV-Bytes': String(bytes.byteLength + 1), 'Content-Length': String(bytes.byteLength + 1) }],
    ['missing BOM with coherent integrity headers', bytes.subarray(3), {}],
    ['wrong body profile with coherent integrity headers', new TextEncoder().encode(text.replaceAll('FA-CSV-1', 'FA-CSV-9')), {}],
    ['unsupported body amount profile with coherent headers', new TextEncoder().encode(text.replaceAll('DECIMAL_COMMA_LARGE_AMOUNT_TEXT_TAB', 'UNSAFE_BINARY_FLOAT')), {}],
    ['foreign company in body with matching transport headers', new TextEncoder().encode(text.replaceAll('"demo-company"', '"other-company"')), {}],
    ['changed body snapshot with matching transport headers', new TextEncoder().encode(text.replaceAll('a'.repeat(64), 'b'.repeat(64))), {}],
    ['money uses a dot separator despite a declared comma profile', new TextEncoder().encode(text.replaceAll('20000,00', '20000.00')), {}],
    ['large money loses its precision-preserving TAB', new TextEncoder().encode(fixture({ large: true }).text.replaceAll('\t90071992547409,91', '90071992547409,91').replaceAll('\t-90071992547409,91', '-90071992547409,91')), {}],
    ['invalid UTF-8 with coherent integrity headers', invalidUtf8, {}],
    ['unterminated final quoted cell with coherent headers', bytes.subarray(0, bytes.byteLength - 4), {}],
    ['NUL inside free text with coherent headers', new TextEncoder().encode(text.replaceAll('Banka Çekirdek', 'Banka\u0000Çekirdek')), {}],
  ];
  for (const [label, content, headers] of cases) {
    await assert.rejects(readCsvResponse(csvResponse(content, headers), context), error => {
      try { return invalid(error); }
      catch (assertion) { assertion.message = `${label}: ${assertion.message}`; throw assertion; }
    }, label);
  }
  const missingHeader = new Headers(csvHeaders(bytes));
  missingHeader.delete('X-CSV-SHA256');
  await assert.rejects(readCsvResponse(new Response(bytes, { headers: missingHeader }), context), invalid);
});

test('CSV error responses preserve definite domain rejection status, code and message', async () => {
  const payload = { error: { code: 'REPORT_CHANGED', message: 'Synthetic displayed report changed; refresh it first' } };
  const response = new Response(JSON.stringify(payload), { status: 409, headers: { 'Content-Type': 'application/json' } });
  await assert.rejects(readCsvResponse(response, context), error => {
    assert.equal(error.status, 409);
    assert.equal(error.code, 'REPORT_CHANGED');
    assert.equal(error.message, payload.error.message);
    assert.notEqual(error.code, 'CSV_INVALID_RESPONSE');
    return true;
  });
});

test('real response streams enforce the actual byte cap and cancel active aborted reads', { timeout: 5000 }, async () => {
  const { bytes } = fixture();
  const oversized = new Uint8Array(bytes.byteLength + 32);
  oversized.set(bytes); oversized.fill(0x78, bytes.byteLength);
  let capPulls = 0;
  let capCancellations = 0;
  const capStream = new ReadableStream({
    pull(controller) {
      capPulls++;
      if (capPulls === 1) controller.enqueue(bytes);
      else if (capPulls === 2) controller.enqueue(oversized.subarray(bytes.byteLength));
      // Remain open so the cancellation callback proves the reader is released.
    },
    cancel() { capCancellations++; },
  }, { highWaterMark: 0 });
  const cappedResponse = new Response(capStream, { headers: csvHeaders(bytes) });
  await assert.rejects(readCsvResponse(cappedResponse, { ...context, maxBytes: bytes.byteLength + 8 }), error => {
    assert.equal(error.code, 'CSV_TOO_LARGE');
    return true;
  });
  assert.equal(capPulls, 2, 'Actual streamed bytes must cross the cap even though declared bytes are below it');
  assert.equal(capCancellations, 1, 'Oversized open stream must be canceled');

  const abortController = new AbortController();
  let abortPulls = 0;
  let abortCancellations = 0;
  const abortStream = new ReadableStream({
    pull(controller) {
      abortPulls++;
      if (abortPulls === 1) {
        controller.enqueue(bytes.subarray(0, 32));
        queueMicrotask(() => abortController.abort());
      }
    },
    cancel() { abortCancellations++; },
  }, { highWaterMark: 0 });
  const abortedResponse = new Response(abortStream, { headers: csvHeaders(bytes) });
  await assert.rejects(readCsvResponse(abortedResponse, { ...context, signal: abortController.signal }), error => {
    assert.equal(error.name, 'AbortError');
    return true;
  });
  assert.equal(abortController.signal.aborted, true);
  assert.ok(abortPulls >= 1, 'Abort must occur during an actual body read');
  assert.equal(abortCancellations, 1, 'Aborted open stream must be canceled');
});
