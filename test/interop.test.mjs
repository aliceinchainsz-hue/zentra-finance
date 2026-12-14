import {mkdtemp} from './support/fixture-paths.mjs';
import {deferCleanup} from './support/test-cleanup.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import {rm, readFile} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {FinanceService} from './support/fixture-service.mjs';
import {validateInteropBundle, exportInteropBundle, productsToCsv, salesToCsv, bundleFromCsv, parseCsv, INTEROP_FORMAT, INTEROP_VERSION} from '../src/core/interop.mjs';

const example = JSON.parse(await readFile(new URL('../docs/examples/interop-v1.json', import.meta.url), 'utf8'));
const clone = value => structuredClone(value);
const rejects = (bundle, pattern) => assert.throws(() => validateInteropBundle(bundle), error => error.code === 'INTEROP_INVALID' && pattern.test(error.message));

test('documented example bundle validates and normalizes without changing values', () => {
  const normalized = validateInteropBundle(example);
  assert.equal(normalized.format, INTEROP_FORMAT); assert.equal(normalized.version, INTEROP_VERSION);
  assert.deepEqual(normalized, example);
});

test('validation rejects unknown fields, versions, inexact totals, duplicates, dangling products and formula cells', () => {
  let b = clone(example); b.extra = 1; rejects(b, /unknown field/);
  b = clone(example); b.version = 2; rejects(b, /unsupported version/);
  b = clone(example); b.salesDocuments[0].lines[0].total = '360.01'; rejects(b, /net \+ tax/);
  b = clone(example); b.salesDocuments[0].total = '419.89'; rejects(b, /exact sum/);
  b = clone(example); b.products[1].code = 'PRD-001'; rejects(b, /duplicate product code/);
  b = clone(example); b.salesDocuments[0].lines[0].productCode = 'PRD-404'; rejects(b, /not present/);
  b = clone(example); b.products[0].name = '=HYPERLINK("x")'; rejects(b, /must not start/);
  b = clone(example); b.salesDocuments[0].lines[0].quantity = '1e3'; rejects(b, /decimal/);
  b = clone(example); b.salesDocuments[0].lines[0].unitPrice = 150; rejects(b, /decimal/);
  b = clone(example); b.salesDocuments[0].date = '2026-02-30'; rejects(b, /ISO date/);
  b = clone(example); b.salesDocuments[0].currency = 'USD'; rejects(b, /TRY/);
  b = clone(example); b.salesDocuments[0].lines[1].lineNo = 3; rejects(b, /consecutive/);
  b = clone(example); b.salesDocuments[0].lines[1].description = 'a\nb'; rejects(b, /control characters/);
});

test('large exact amounts never pass through Number', () => {
  const b = clone(example), line = b.salesDocuments[0].lines[1];
  Object.assign(line, {net: '90071992547409.93', tax: '0.00', total: '90071992547409.93', taxRate: '0.00'});
  Object.assign(b.salesDocuments[0], {net: '90071992547709.93', tax: '60.00', total: '90071992547769.93'});
  assert.equal(validateInteropBundle(b).salesDocuments[0].total, '90071992547769.93');
});

test('CSV export round-trips to the identical bundle, including quotes and commas', () => {
  const b = clone(example); b.salesDocuments[0].lines[1].description = 'Kargo, "hızlı" teslim';
  const rebuilt = bundleFromCsv({productsCsv: productsToCsv(b), salesCsv: salesToCsv(b), source: 'example'});
  const expected = validateInteropBundle(b); delete expected.generatedAt;
  assert.deepEqual(rebuilt, expected);
  assert.deepEqual(parseCsv('\uFEFF"a","b"\r\n"1",""\r\n'), [['a', 'b'], ['1', '']]);
  assert.throws(() => bundleFromCsv({productsCsv: 'code,name\r\n', salesCsv: ''}), /header must be exactly/);
  assert.throws(() => parseCsv('"open'), /unterminated/);
});

test('export from a Finance profile is read-only, authorized and valid', async t => {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'finance-interop-')); deferCleanup(t, () => rm(directory, {recursive: true, force: true}));
  const service = new FinanceService(path.join(directory, 'finance.sqlite')); deferCleanup(t, () => service.close());
  service.seedDemo(); const admin = service.getUser('admin-user');
  service.command(admin, 'demo-company', 'product.create', {code: 'PRD-001', name: 'Sentetik Ürün', unit: 'adet'}, 'interop-product');
  service.command(admin, 'demo-company', 'document.post', {kind: 'sale', number: 'INTEROP-1', partyId: 'demo-customer', date: '2026-10-03', dueDate: '2026-10-03', lines: [{description: 'Hizmet', quantity: '1.500', unitPrice: '10.0000', taxRate: '20.00'}]}, 'interop-sale');
  const count = () => Number(service._get('SELECT (SELECT COUNT(*) FROM audit)+(SELECT COUNT(*) FROM idempotency)+(SELECT COUNT(*) FROM outbox) AS n').n);
  const before = count();
  const bundle = exportInteropBundle(service, admin, 'demo-company', {generatedAt: '2026-10-03T00:00:00.000Z'});
  assert.equal(count(), before);
  assert.deepEqual(bundle.products, [{code: 'PRD-001', name: 'Sentetik Ürün', unit: 'adet'}]);
  const doc = bundle.salesDocuments.find(d => d.number === 'INTEROP-1');
  assert.deepEqual({net: doc.net, tax: doc.tax, total: doc.total, quantity: doc.lines[0].quantity, partyCode: doc.partyCode}, {net: '15.00', tax: '3.00', total: '18.00', quantity: '1.500', partyCode: 'C001'});
  assert.deepEqual(validateInteropBundle(bundle), bundle);
  assert.throws(() => exportInteropBundle(service, service.getUser('outsider-user'), 'demo-company'), error => error.code === 'FORBIDDEN');
});
