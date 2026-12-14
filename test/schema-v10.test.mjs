import {mkdtemp} from './support/fixture-paths.mjs';
import {deferCleanup} from './support/test-cleanup.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import {rm, readdir} from 'node:fs/promises';
import {randomUUID} from 'node:crypto';
import os from 'node:os';
import path from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import {FinanceService} from './support/fixture-service.mjs';
import {seedSyntheticDemo} from './support/synthetic-demo.mjs';
import {EXPECTED_SCHEMA_VERSION, MIGRATION_CHAIN} from './support/schema-version.mjs';
import {SCHEMA_VERSION, verifySchema, migrate, schemaDefinition} from '../src/core/schema.mjs';
import {isValidGtin} from '../src/core/gtin.mjs';
import {createBackup, restoreBackup} from '../scripts/storage.mjs';
// Frozen 0.14.0-rc.1 (schema v9) writer and reader, used to create genuine v9 profiles and to
// observe how a v9 installation reacts to a v10 file. See SOURCE_MANIFEST.json in that folder.
import {FinanceService as V9Service} from './artifacts/schema-v9-baseline-v0140rc1/src/core/service.mjs';
import {SCHEMA_VERSION as V9_VERSION} from './artifacts/schema-v9-baseline-v0140rc1/src/core/schema.mjs';
import {createBackup as v9CreateBackup, restoreBackup as v9RestoreBackup} from './artifacts/schema-v9-baseline-v0140rc1/scripts/storage.mjs';

const C = 'demo-company';
async function dir(t) { const d = await mkdtemp(path.join(os.tmpdir(), 'finance-v10-')); deferCleanup(t, () => rm(d, {recursive: true, force: true})); return d; }
function v9Profile(file) {
  const old = new V9Service(file); seedSyntheticDemo(old);
  const admin = old.getUser('admin-user');
  old.command(admin, C, 'product.create', {code: 'V9-P', name: 'Eski ürün', unit: 'adet'}, 'v9-product');
  assert.equal(old.verifyAll().ok, true); assert.equal(Number(old.db.prepare('PRAGMA user_version').get().user_version), 9);
  const counts = Object.fromEntries(['documents', 'journals', 'audit', 'products'].map(n => [n, Number(old.db.prepare('SELECT count(*) AS n FROM ' + n).get().n)]));
  return {old, admin, counts};
}

test('the current schema is the expected one and registers v10 with a hashed migration', () => {
  assert.equal(SCHEMA_VERSION, EXPECTED_SCHEMA_VERSION); assert.equal(V9_VERSION, 9);
  assert.match(schemaDefinition(10).ddl, /ADD COLUMN barcode/); assert.notEqual(schemaDefinition(10).sha256, schemaDefinition(9).sha256);
});

test('GTIN validation: GS1 check digit and lengths 8/12/13/14', () => {
  for (const ok of ['96385074', '036000291452', '4006381333931', '10012345678902']) assert.equal(isValidGtin(ok), true, ok);
  for (const bad of ['8690000000017', '12345678', '1234567', '123456789', '40063813339310000', '40063813339a1', '', null]) assert.equal(isValidGtin(bad), false, String(bad));
});

test('product barcode: optional, GTIN-validated, unique per company, absent key keeps the old receipt shape', async t => {
  const s = new FinanceService(path.join(await dir(t), 'p.sqlite')); deferCleanup(t, () => s.close()); s.seedDemo();
  const admin = s.getUser('admin-user');
  const plain = s.command(admin, C, 'product.create', {code: 'P-1', name: 'Barkodsuz', unit: 'adet'}, randomUUID());
  assert.equal(Object.hasOwn(plain, 'barcode'), false);
  const coded = s.command(admin, C, 'product.create', {code: 'P-2', name: 'Barkodlu', unit: 'adet', barcode: '4006381333931'}, randomUUID());
  assert.equal(coded.barcode, '4006381333931');
  assert.throws(() => s.command(admin, C, 'product.create', {code: 'P-3', name: 'x', unit: 'adet', barcode: '4006381333932'}, randomUUID()), e => e.code === 'VALIDATION');
  assert.throws(() => s.command(admin, C, 'product.create', {code: 'P-4', name: 'x', unit: 'adet', barcode: '4006381333931'}, randomUUID()), e => e.code === 'BARCODE_DUPLICATE' && e.status === 409);
  assert.throws(() => s.db.exec("UPDATE products SET barcode='96385074' WHERE code='P-1'"), /PRODUCT_IMMUTABLE/);
  assert.equal(s.verifyAll().ok, true);
});

test('v9 -> v10 upgrade: verified pre-upgrade backup first, rows unchanged, manifest extended', async t => {
  const d = await dir(t), file = path.join(d, 'finance.sqlite'), {old, counts} = v9Profile(file); old.close();
  const current = new FinanceService(file); deferCleanup(t, () => current.close());
  assert.equal(Number(current.db.prepare('PRAGMA user_version').get().user_version), EXPECTED_SCHEMA_VERSION);
  assert.equal(verifySchema(current.db).ok, true); assert.equal(current.verifyAll().ok, true);
  for (const [n, c] of Object.entries(counts)) assert.equal(Number(current.db.prepare('SELECT count(*) AS n FROM ' + n).get().n), c, n);
  assert.equal(current._get("SELECT barcode FROM products WHERE code='V9-P'").barcode, null);
  assert.deepEqual(current._all('SELECT version,from_version FROM schema_migrations ORDER BY version').map(r => ({...r})), MIGRATION_CHAIN.map(r => ({...r})));
  const backups = await readdir(path.join(d, 'backups')); assert.equal(backups.filter(f => /^pre-upgrade-v9-to-v10-.*\.sqlite$/.test(f)).length, 1);
  const probe = new DatabaseSync(current.preUpgradeBackup, {readOnly: true}); try { assert.equal(Number(probe.prepare('PRAGMA user_version').get().user_version), 9); } finally { probe.close(); }
});

test('a failing v10 upgrade rolls back completely and leaves a valid v9 file', async t => {
  const d = await dir(t), file = path.join(d, 'finance.sqlite'), {old} = v9Profile(file); old.close();
  const db = new DatabaseSync(file);
  try {
    assert.throws(() => migrate(db, {validateLegacy: version => { if (version === 10) throw new Error('synthetic final validation failure'); }}), /synthetic final validation failure/);
    assert.equal(Number(db.prepare('PRAGMA user_version').get().user_version), 9);
    assert.equal(verifySchema(db, {version: 9}).ok, true);
    assert.equal(db.prepare("SELECT count(*) AS n FROM pragma_table_info('products') WHERE name='barcode'").get().n, 0);
  } finally { db.close(); }
});

test('a v9 backup restores into v10; a v10 backup is refused by v9 and too-new files by v10 with a clear error', async t => {
  const d = await dir(t), {old} = v9Profile(path.join(d, 'v9.sqlite'));
  const v9backup = v9CreateBackup(old, {directory: path.join(d, 'v9-backups')}); old.close();
  const restored = restoreBackup({backupPath: v9backup.backupPath, manifestPath: v9backup.manifestPath, targetPath: path.join(d, 'restored', 'finance.sqlite')});
  assert.equal(restored.ok, true); assert.equal(restored.sourceSchemaVersion, 9); assert.equal(restored.restoredSchemaVersion, EXPECTED_SCHEMA_VERSION);
  const opened = new FinanceService(path.join(d, 'restored', 'finance.sqlite'));
  try { assert.equal(opened.verifyAll().ok, true); } finally { opened.close(); }

  const current = new FinanceService(path.join(d, 'v10.sqlite')); current.seedDemo();
  const v10backup = createBackup(current, {directory: path.join(d, 'v10-backups')}); current.close();
  // Behaviour of the released v9 reader (documented in docs/PUBLISHING.md / CHANGELOG): manifest refusal, no target.
  assert.throws(() => v9RestoreBackup({backupPath: v10backup.backupPath, manifestPath: v10backup.manifestPath, targetPath: path.join(d, 'v9-target.sqlite')}), /Desteklenmeyen veya eşleşmeyen yedek manifesti/);
  await assert.rejects(readdir(path.join(d, 'v9-target.sqlite')));
  assert.throws(() => new V9Service(path.join(d, 'v10.sqlite')), /Only a new empty database may receive the initial schema/);

  // From v10 on, a newer file or manifest gets an explicit SCHEMA_TOO_NEW error.
  const future = path.join(d, 'future.sqlite'), db = new DatabaseSync(future); db.exec('CREATE TABLE x(a); PRAGMA user_version=11;'); db.close();
  assert.throws(() => new FinanceService(future), e => e.code === 'SCHEMA_TOO_NEW' && /daha yeni bir Zentra Finance sürümüyle/.test(e.message));
});

// Cross-test with a bundle produced by the Inventory exporter (buildInteropBundle, generated once and frozen
// in test/artifacts/inventory-interop/, see SOURCE.json). All barcodes carry a valid GS1 check digit; the broken digit is synthetic.
test('Inventory barcode bundle (current exporter, GS1 check digit): accepted, creates with barcodes; a synthetic wrong check digit is refused', async t => {
  const {readFile} = await import('node:fs/promises');
  const {previewInteropImport, applyInteropImport} = await import('../src/core/interop.mjs');
  const bundle = JSON.parse(await readFile(new URL('./artifacts/inventory-interop/barcode-bundle-v1.json', import.meta.url), 'utf8'));
  assert.equal(bundle.source, 'zentra-inventory');
  const s = new FinanceService(path.join(await dir(t), 'x.sqlite')); deferCleanup(t, () => s.close()); s.seedDemo();
  const admin = s.getUser('admin-user'), options = {createMissingParties: true};
  const broken = structuredClone(bundle); broken.products[1].barcode = '8690000000017';
  assert.throws(() => previewInteropImport(s, admin, C, broken, options), e => e.code === 'INTEROP_INVALID' && /products\[1\]\.barcode/.test(e.message));
  const first = previewInteropImport(s, admin, C, bundle, options);
  assert.deepEqual(first.products.map(p => [p.code, p.action, p.barcode ?? null]), [['TSHIRT-RED-M', 'create', '4006381333931'], ['TSHIRT-RED-L', 'create', '8690000000012'], ['MUG-01', 'create', null]]);
  assert.equal(first.summary.productsConflict, 0);
  applyInteropImport(s, admin, C, bundle, first.previewDigest, options);
  assert.equal(s._get("SELECT barcode FROM products WHERE company_id=? AND code='TSHIRT-RED-L'", C).barcode, '8690000000012');
  const fixed = bundle;
  const renamed = {...fixed, products: [{...fixed.products[0], code: 'RENAMED-SKU'}], salesDocuments: []};
  const again = previewInteropImport(s, admin, C, renamed, options);
  assert.deepEqual([again.products[0].action, again.products[0].rule], ['match', 'barcode']);
  assert.equal(s.verifyAll().ok, true);
});
