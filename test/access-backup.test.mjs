import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile, writeFile, copyFile } from 'node:fs/promises';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { FinanceService } from './support/fixture-service.mjs';
import { SCHEMA_VERSION } from '../src/core/schema.mjs';
import { restoreBackup } from '../scripts/storage.mjs';
import { accessFixture, newUser, updateUser, persisted, sha256, assertSafe, LOCAL_PASSWORD, COMPANY, domain } from './access-helpers.mjs';

function cli(name, args, directory, env = {}, success = true) {
  const result = spawnSync(process.execPath, [fileURLToPath(new URL(`../scripts/${name}.mjs`, import.meta.url)), ...args], {
    cwd: directory, env: { ...process.env, ...env }, encoding: 'utf8', timeout: 20000, windowsHide: true, maxBuffer: 4 * 1024 * 1024,
  });
  assert.equal(result.error, undefined, `${name} CLI must complete`);
  if (!success) { assert.notEqual(result.status, 0); return result; }
  assert.equal(result.status, 0, `${name} CLI failed: ${result.stderr}`); return JSON.parse(result.stdout);
}
function snapshot(service, id) {
  const actor = service.getUser(id), read = (resource, params = {}) => service.read(actor, COMPANY, resource, params);
  return persisted({ roster: service.accessRead(actor), account: service.accountRead(actor),
    documents: read('documents').map(value => read('document', { id: value.id })),
    orders: read('orders').map(value => read('order', { id: value.id })),
    journals: read('journals').map(value => read('journal', { id: value.id })),
    trial: read('trial-balance'), overview: read('overview'), audit: read('audit'),
    security: service.db.prepare('SELECT user_id,auth_version,credential_digest FROM access_security ORDER BY user_id').all(),
    receipts: service.db.prepare('SELECT * FROM access_receipts ORDER BY tenant_id,user_id,action,key').all(),
  });
}

test('real access CLI backup, isolated restore and restart preserve epochs, safe replay, credentials and old financial/order actor provenance after actor deactivation', async t => {
  const f = await accessFixture(t), original = f.admin(), product = f.service.command(original, COMPANY, 'product.create',
    { code: 'ACCESS-BACKUP-PRODUCT', name: 'Synthetic historical actor product', unit: 'adet' }, 'access-backup-product');
  const doc = f.service.command(original, COMPANY, 'document.post', { kind: 'sale', number: 'ACCESS-BACKUP-INVOICE', partyId: 'demo-customer',
    date: '2026-10-03', dueDate: '2026-10-31', lines: [{ description: 'Synthetic immutable access provenance', quantity: '1', unitPrice: '10', taxRate: '20' }] }, 'access-backup-invoice');
  const order = f.service.command(original, COMPANY, 'order.create', { kind: 'sale', number: 'ACCESS-BACKUP-ORDER', partyId: 'demo-customer',
    date: '2026-10-03', expectedDate: '2026-10-31', lines: [{ productId: product.id, description: 'Synthetic historic actor order', quantity: '1', unitPrice: '10', taxRate: '20' }] }, 'access-backup-order');
  const replacement = f.create('backup-admin', { role: 'admin', companyIds: [COMPANY] }), actor = f.service.getUser(replacement.id);
  const target = f.create('backup-reader', { companyIds: [COMPANY] }), resetPassword = 'Synthetic-Backup-Credential-2026!';
  f.service.accessCommand(actor, 'user.password.reset', { id: target.id, password: resetPassword, expectedRevision: '0', reason: 'Synthetic backup password' }, 'access-backup-reset');
  const editBody = updateUser(f.user(target.id), { name: 'Synthetic replay preserved' });
  const receipt = f.service.accessCommand(actor, 'user.update', editBody, 'access-backup-safe-retry');
  f.service.accessCommand(actor, 'membership.set', { id: original.id, companyId: COMPANY, granted: false, expectedRevision: '0', reason: 'Synthetic historical membership removal' }, 'access-backup-membership');
  const old = f.service.accessRead(actor).users.find(user => user.id === original.id);
  f.service.accessCommand(actor, 'user.update', updateUser(old, { active: false, role: 'viewer' }), 'access-backup-old-actor-inactive');
  assert.throws(() => f.service.read(original, COMPANY, 'document', { id: doc.id }), domain('UNAUTHENTICATED', 401));
  assert.equal(f.service.read(actor, COMPANY, 'document', { id: doc.id }).total, '12.00');
  assert.equal(f.service.db.prepare('SELECT created_by FROM orders WHERE id=?').get(order.id).created_by, original.id);
  assert.equal(f.service.db.prepare("SELECT actor_id FROM audit WHERE entity_id=? AND action='order.create'").get(order.id).actor_id, original.id);
  assert.equal(f.service.verifyAll().ok, true); const expected = snapshot(f.service, replacement.id); assertSafe(expected.roster, [LOCAL_PASSWORD, resetPassword]);
  // Close the source before byte comparisons: a read-only CLI must not upgrade it.
  f.closeService(f.service); const before = sha256(await readFile(f.dbPath));
  const backup = cli('backup', [], f.directory, { FINANCE_DB: f.dbPath });
  assert.equal(backup.schemaVersion, SCHEMA_VERSION); assert.equal(backup.verificationSchemaVersion, SCHEMA_VERSION); assert.equal(backup.integrity.ok, true);
  assert.equal(sha256(await readFile(f.dbPath)), before); assert.equal(sha256(await readFile(backup.backupPath)), backup.sha256);
  const restoredPath = path.join(f.directory, 'isolated-access.sqlite'), result = cli('restore', [backup.backupPath, backup.manifestPath, restoredPath], f.directory);
  assert.equal(result.ok, true); assert.equal(result.integrity.ok, true);
  for (let restart = 0; restart < 2; restart++) {
    const restored = new FinanceService(restoredPath);
    try {
      assert.deepEqual(snapshot(restored, replacement.id), expected); assert.equal(restored.getUser(original.id), null);
      assert.equal(restored.authenticate(target.username, LOCAL_PASSWORD), null); assert.ok(restored.authenticate(target.username, resetPassword));
      assert.deepEqual(restored.accessCommand(restored.getUser(replacement.id), 'user.update', editBody, 'access-backup-safe-retry'), receipt);
      assert.equal(restored.verifyAll().ok, true);
    } finally { restored.close(); }
  }
  assert.equal(sha256(await readFile(f.dbPath)), before); assert.equal(sha256(await readFile(backup.backupPath)), backup.sha256);
});

test('canonical schema alone cannot bless an unrecorded role change: open, readonly CLI backup and checksum-recomputed restore reject it without rewriting source', async t => {
  const f = await accessFixture(t); f.create('tamper-proof', { companyIds: [COMPANY] }); f.closeService(f.service);
  const valid = cli('backup', [], f.directory, { FINANCE_DB: f.dbPath }), damagedPath = path.join(f.directory, 'damaged-access.sqlite');
  await copyFile(valid.backupPath, damagedPath);
  const db = new DatabaseSync(damagedPath);
  try { db.prepare("UPDATE users SET role='accountant' WHERE id='viewer-user'").run(); } finally { db.close(); }
  const damagedHash = sha256(await readFile(damagedPath));
  assert.throws(() => new FinanceService(damagedPath));
  assert.equal(sha256(await readFile(damagedPath)), damagedHash);
  cli('backup', [], f.directory, { FINANCE_DB: damagedPath }, false); assert.equal(sha256(await readFile(damagedPath)), damagedHash);
  const manifest = JSON.parse(await readFile(valid.manifestPath, 'utf8')), manifestPath = path.join(f.directory, 'damaged-access.manifest.json');
  await writeFile(manifestPath, JSON.stringify({ ...manifest, file: path.basename(damagedPath), sha256: damagedHash }));
  const targetPath = path.join(f.directory, 'rejected-access.sqlite');
  assert.throws(() => restoreBackup({ backupPath: damagedPath, manifestPath, targetPath }));
  await assert.rejects(readFile(targetPath), { code: 'ENOENT' }); assert.equal(sha256(await readFile(damagedPath)), damagedHash);
});
