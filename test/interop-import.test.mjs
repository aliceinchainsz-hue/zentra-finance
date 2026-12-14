import {mkdtemp} from './support/fixture-paths.mjs';
import {deferCleanup} from './support/test-cleanup.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import {rm} from 'node:fs/promises';
import {randomUUID} from 'node:crypto';
import os from 'node:os';
import path from 'node:path';
import {FinanceService} from './support/fixture-service.mjs';
import {createApp} from './support/fixture-server.mjs';
import {previewInteropImport, applyInteropImport} from '../src/core/interop.mjs';

const C = 'demo-company';
const bundle = (extra = {}) => ({format: 'zentra-interop', version: 1, products: [{code: 'IMP-001', name: 'İthal Ürün', unit: 'adet'}],
  salesDocuments: [
    {number: 'IMP-SAT-1', date: '2026-10-03', partyCode: 'C001', currency: 'TRY', lines: [{lineNo: 1, description: 'Hizmet', quantity: '2.000', unitPrice: '49.9000', taxRate: '20.00', net: '99.80', tax: '19.96', total: '119.76'}], net: '99.80', tax: '19.96', total: '119.76'},
    {number: 'IMP-SAT-2', date: '2026-10-03', partyCode: 'NOPE', currency: 'TRY', lines: [{lineNo: 1, description: 'Hizmet', quantity: '1.000', unitPrice: '10.0000', taxRate: '20.00', net: '10.00', tax: '2.00', total: '12.00'}], net: '10.00', tax: '2.00', total: '12.00'},
    {number: 'IMP-SAT-3', date: '2026-10-03', partyCode: 'C001', currency: 'TRY', lines: [{lineNo: 1, description: 'Hizmet', quantity: '1.000', unitPrice: '10.0000', taxRate: '20.00', net: '10.00', tax: '2.01', total: '12.01'}], net: '10.00', tax: '2.01', total: '12.01'},
  ], ...extra});
async function service(t) {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'finance-import-')); deferCleanup(t, () => rm(directory, {recursive: true, force: true}));
  const s = new FinanceService(path.join(directory, 'finance.sqlite')); deferCleanup(t, () => s.close()); s.seedDemo();
  return {s, admin: s.getUser('admin-user')};
}
const writes = s => Number(s._get('SELECT (SELECT COUNT(*) FROM audit)+(SELECT COUNT(*) FROM documents)+(SELECT COUNT(*) FROM products) AS n').n);

test('preview is read-only and classifies create, post, unknown party and inexact totals', async t => {
  const {s, admin} = await service(t), before = writes(s);
  const p = previewInteropImport(s, admin, C, bundle());
  assert.equal(writes(s), before);
  assert.deepEqual(p.summary, {productsCreate: 1, productsMatch: 0, productsAmbiguous: 0, productsConflict: 0, documentsPost: 1, documentsSkip: 0, documentsReject: 2, partiesCreate: 0, stockShortfalls: 0});
  assert.deepEqual(p.documents.map(d => d.action), ['post', 'reject', 'reject']);
  assert.match(p.documents[1].reason, /Cari kodu bulunamadı/); assert.match(p.documents[2].reason, /Zentra hesabıyla eşleşmiyor/);
  assert.match(p.previewDigest, /^[a-f0-9]{64}$/);
  assert.throws(() => previewInteropImport(s, s.getUser('viewer-user'), C, bundle()), e => e.code === 'FORBIDDEN');
});

test('apply requires the shown preview digest, posts through idempotent commands and is safe to retry', async t => {
  const {s, admin} = await service(t), p = previewInteropImport(s, admin, C, bundle()), before = writes(s);
  assert.throws(() => applyInteropImport(s, admin, C, bundle(), 'f'.repeat(64)), e => e.code === 'PREVIEW_STALE'); assert.equal(writes(s), before);
  assert.throws(() => applyInteropImport(s, admin, C, bundle()), e => e.code === 'VALIDATION');
  const result = applyInteropImport(s, admin, C, bundle(), p.previewDigest);
  assert.deepEqual(result.documents.map(d => d.action), ['posted', 'reject', 'reject']);
  const doc = s._get("SELECT net,tax,total FROM documents WHERE company_id=? AND number='IMP-SAT-1'", C);
  assert.deepEqual([doc.net, doc.tax, doc.total], [9980n, 1996n, 11976n]);
  assert.equal(Number(s._get("SELECT COUNT(*) AS n FROM products WHERE company_id=? AND code='IMP-001'", C).n), 1);
  assert.equal(s.verifyAll().ok, true);
  // The old digest is stale now (document exists), and a new preview skips it.
  assert.throws(() => applyInteropImport(s, admin, C, bundle(), p.previewDigest), e => e.code === 'PREVIEW_STALE');
  const again = previewInteropImport(s, admin, C, bundle());
  assert.deepEqual(again.documents.map(d => d.action), ['skip', 'reject', 'reject']);
  assert.equal(again.products[0].action, 'match'); assert.equal(again.products[0].rule, 'code');
  const after = writes(s); applyInteropImport(s, admin, C, bundle(), again.previewDigest); assert.equal(writes(s), after);
});

test('product matching uses code before name and stops on an ambiguous name', async t => {
  const {s, admin} = await service(t);
  s.command(admin, C, 'product.create', {code: 'A-1', name: 'Mavi  Kalem', unit: 'adet'}, randomUUID());
  let p = previewInteropImport(s, admin, C, bundle({products: [{code: 'X-1', name: 'mavi kalem', unit: 'adet'}]}));
  assert.deepEqual([p.products[0].action, p.products[0].rule], ['match', 'name']);
  s.command(admin, C, 'product.create', {code: 'A-2', name: 'MAVİ KALEM', unit: 'adet'}, randomUUID());
  s.command(admin, C, 'product.create', {code: 'A-3', name: 'Mavi Kalem', unit: 'adet'}, randomUUID());
  p = previewInteropImport(s, admin, C, bundle({products: [{code: 'X-1', name: 'mavi kalem', unit: 'adet'}]}));
  assert.equal(p.ambiguous, true); assert.equal(p.products[0].action, 'ambiguous');
  const before = writes(s);
  assert.throws(() => applyInteropImport(s, admin, C, bundle({products: [{code: 'X-1', name: 'mavi kalem', unit: 'adet'}]}), p.previewDigest), e => e.code === 'INTEROP_AMBIGUOUS');
  assert.equal(writes(s), before);
  p = previewInteropImport(s, admin, C, bundle({products: [{code: 'A-1', name: 'mavi kalem', unit: 'adet'}]}));
  assert.deepEqual([p.products[0].action, p.products[0].rule], ['match', 'code']);
});

test('HTTP export/preview/apply follow session, CSRF and role rules', async t => {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'finance-import-http-'));
  const app = createApp({dbPath: path.join(directory, 'finance.sqlite'), seed: true});
  t.after(async () => { try { await app.close(); } finally { await rm(directory, {recursive: true, force: true}); } });
  await new Promise((resolve, reject) => { app.server.once('error', reject); app.server.listen(0, '127.0.0.1', resolve); });
  const origin = `http://127.0.0.1:${app.server.address().port}`;
  const request = async (url, {session, method = 'GET', body, csrf = true} = {}) => {
    const headers = {...(session ? {Cookie: session.cookie} : {})};
    if (method !== 'GET') Object.assign(headers, {Origin: origin, 'Content-Type': 'application/json', 'X-CSRF-Token': csrf ? session?.csrfToken ?? '' : 'wrong', 'Idempotency-Key': randomUUID()});
    const response = await fetch(origin + url, {method, headers, body: body === undefined ? undefined : JSON.stringify(body)});
    return {status: response.status, data: await response.json()};
  };
  const login = async username => { const r = await fetch(origin + '/api/login', {method: 'POST', headers: {Origin: origin, 'Content-Type': 'application/json'}, body: JSON.stringify({username, password: 'Demo-2026!'})}); return {cookie: r.headers.get('set-cookie').split(';')[0], csrfToken: (await r.json()).csrfToken}; };
  const admin = await login('admin@demo.local'), viewer = await login('viewer@demo.local');
  assert.equal((await request(`/api/companies/${C}/interop/export`)).status, 401);
  const exported = await request(`/api/companies/${C}/interop/export`, {session: viewer});
  assert.equal(exported.status, 200); assert.equal(exported.data.format, 'zentra-interop');
  assert.equal((await request(`/api/companies/${C}/interop/preview`, {session: admin, method: 'POST', body: {bundle: bundle()}, csrf: false})).status, 403);
  assert.equal((await request(`/api/companies/${C}/interop/preview`, {session: viewer, method: 'POST', body: {bundle: bundle()}})).status, 403);
  const preview = await request(`/api/companies/${C}/interop/preview`, {session: admin, method: 'POST', body: {bundle: bundle()}});
  assert.equal(preview.status, 200); assert.equal(preview.data.summary.documentsPost, 1);
  const applied = await request(`/api/companies/${C}/interop/apply`, {session: admin, method: 'POST', body: {bundle: bundle(), expectedPreviewDigest: preview.data.previewDigest}});
  assert.equal(applied.status, 201); assert.equal(applied.data.documents[0].action, 'posted');
  const stale = await request(`/api/companies/${C}/interop/apply`, {session: admin, method: 'POST', body: {bundle: bundle(), expectedPreviewDigest: preview.data.previewDigest}});
  assert.equal(stale.status, 409); assert.equal(stale.data.error.code, 'PREVIEW_STALE');
  assert.equal((await request(`/api/companies/${C}/interop/unknown`, {session: admin})).status, 404);
});

test('schema v10: barcode matches first, then code; conflicts stop the import; created products keep their barcode', async t => {
  const {s, admin} = await service(t);
  s.command(admin, C, 'product.create', {code: 'SKU-A', name: 'Barkodlu Ürün', unit: 'adet', barcode: '4006381333931'}, randomUUID());
  s.command(admin, C, 'product.create', {code: 'SKU-B', name: 'Diğer Ürün', unit: 'adet', barcode: '96385074'}, randomUUID());
  const byBarcode = previewInteropImport(s, admin, C, bundle({products: [{code: 'INV-SKU-9', name: 'Başka Ad', unit: 'adet', barcode: '4006381333931'}]}));
  assert.deepEqual([byBarcode.products[0].action, byBarcode.products[0].rule], ['match', 'barcode']);
  const conflict = bundle({products: [{code: 'SKU-B', name: 'x', unit: 'adet', barcode: '4006381333931'}]}), cp = previewInteropImport(s, admin, C, conflict);
  assert.equal(cp.products[0].action, 'conflict'); assert.equal(cp.summary.productsConflict, 1); assert.equal(cp.ambiguous, true);
  assert.throws(() => applyInteropImport(s, admin, C, conflict, cp.previewDigest), e => e.code === 'INTEROP_BARCODE_CONFLICT');
  const codeConflict = previewInteropImport(s, admin, C, bundle({products: [{code: 'SKU-A', name: 'x', unit: 'adet', barcode: '036000291452'}]}));
  assert.equal(codeConflict.products[0].action, 'conflict'); assert.equal(codeConflict.products[0].rule, 'code');
  const create = bundle({products: [{code: 'NEW-1', name: 'Yeni', unit: 'adet', barcode: '036000291452'}], salesDocuments: []}), pp = previewInteropImport(s, admin, C, create);
  assert.equal(pp.products[0].action, 'create'); applyInteropImport(s, admin, C, create, pp.previewDigest);
  assert.equal(s._get("SELECT barcode FROM products WHERE company_id=? AND code='NEW-1'", C).barcode, '036000291452');
  assert.throws(() => previewInteropImport(s, admin, C, bundle({products: [{code: 'X', name: 'Y', unit: 'adet', barcode: '12AB'}]})), e => e.code === 'INTEROP_INVALID');
  assert.throws(() => previewInteropImport(s, admin, C, bundle({products: [{code: 'X', name: 'Y', unit: 'adet', barcode: '8690000000017'}]})), e => e.code === 'INTEROP_INVALID', 'GS1 check digit is enforced');
});

test('stock shortfall is reported in preview and rejects documents only when requireStock is set', async t => {
  const {s, admin} = await service(t);
  const withProduct = bundle({products: [{code: 'IMP-001', name: 'İthal Ürün', unit: 'adet'}]});
  withProduct.salesDocuments[0].lines[0].productCode = 'IMP-001';
  const warn = previewInteropImport(s, admin, C, withProduct);
  assert.deepEqual(warn.stock, [{code: 'IMP-001', requested: '2.000', available: '0.000', shortfall: '2.000'}]);
  assert.equal(warn.documents[0].action, 'post'); assert.equal(warn.summary.stockShortfalls, 1);
  const strict = previewInteropImport(s, admin, C, withProduct, {requireStock: true});
  assert.equal(strict.documents[0].action, 'reject'); assert.match(strict.documents[0].reason, /Stok yetersiz: IMP-001 \(eksik 2\.000\)/);
  assert.notEqual(strict.previewDigest, warn.previewDigest);
  assert.throws(() => previewInteropImport(s, admin, C, withProduct, {requireStock: 'yes'}), e => e.code === 'VALIDATION');
  const result = applyInteropImport(s, admin, C, withProduct, warn.previewDigest);
  assert.equal(result.documents[0].action, 'posted');
});

test('missing parties are created only with explicit createMissingParties consent, bound into the digest', async t => {
  const {s, admin} = await service(t);
  const b = bundle(); b.salesDocuments[1].partyName = 'Yeni Müşteri A.Ş.';
  const plain = previewInteropImport(s, admin, C, b), consent = previewInteropImport(s, admin, C, b, {createMissingParties: true});
  assert.equal(plain.documents[1].action, 'reject');
  assert.deepEqual(consent.documents[1].createParty, {code: 'NOPE', name: 'Yeni Müşteri A.Ş.'}); assert.equal(consent.summary.partiesCreate, 1);
  assert.throws(() => applyInteropImport(s, admin, C, b, consent.previewDigest), e => e.code === 'PREVIEW_STALE');
  const result = applyInteropImport(s, admin, C, b, consent.previewDigest, {createMissingParties: true});
  assert.deepEqual(result.documents.map(d => d.action), ['posted', 'posted', 'reject']);
  const party = s._get("SELECT name,kind FROM parties WHERE company_id=? AND code='NOPE'", C);
  assert.deepEqual([party.name, party.kind], ['Yeni Müşteri A.Ş.', 'customer']);
  assert.equal(s.verifyAll().ok, true);
});
