import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { createHash } from 'node:crypto';
import { deflateRawSync } from 'node:zlib';
import { schemaDefinition } from '../src/core/schema.mjs';
import { FinanceService } from './support/fixture-service.mjs';
import { encodeProof, readProof, decodeProofObject, proofReference, measureProofWorkBudget, verifyProofStorage, PROOF_MAX_BYTES } from '../src/core/proof-storage.mjs';

const SHA = value => createHash('sha256').update(value).digest('hex');
const rejected = (code = 'INTEGRITY_FAILED', status = 409) => error => error.code === code && error.status === status;
const owner = { tenantId: 'proof-test-tenant', companyId: 'proof-test-company' };
function fixture() {
  const db = new DatabaseSync(':memory:');
  db.exec(schemaDefinition(7).ddl + 'PRAGMA user_version=7;PRAGMA foreign_keys=ON;');
  db.prepare('INSERT INTO tenants VALUES(?,?)').run(owner.tenantId, 'Synthetic proof tenant');
  db.prepare('INSERT INTO companies VALUES(?,?,?,?,?)').run(owner.companyId, owner.tenantId, 'Synthetic proof company', 'TRY', '2026-10-04T00:00:00.000Z');
  return db;
}
function carrier(db, text, key = 'receipt') {
  db.prepare('INSERT INTO idempotency VALUES(?,?,?,?,?,?,?,?)').run(owner.tenantId, owner.companyId, 'synthetic-actor', 'proof.synthetic', key, 'a'.repeat(64), text, '2026-10-04T00:00:00.000Z');
}
function storedObject(bytes, overrides = {}) {
  const encoded = deflateRawSync(bytes).toString('base64');
  return { tenant_id: owner.tenantId, company_id: owner.companyId, scope_id: `company:${owner.companyId}`, sha256: SHA(bytes), raw_bytes: bytes.length, encoding: 'deflate-raw-base64-v1', encoded, encoded_bytes: Buffer.byteLength(encoded), ...overrides };
}

test('large proofs retain original UTF-8, whitespace, key order and independent receipt bytes while exact repeats share one scoped object', () => {
  const db = fixture();
  try {
    const original = ' { "z": "İstanbul 💳 \\"quoted\\" ' + 'ş'.repeat(10000) + '", "a": 1 } ';
    db.exec('BEGIN');
    const reference = encodeProof(db, original, owner); assert.ok(proofReference(reference));
    carrier(db, reference); carrier(db, encodeProof(db, original, owner), 'exact-repeat');
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM proof_objects').get().n, 1);
    assert.equal(readProof(db, reference, owner), original);
    const reordered = JSON.stringify({ a: 1, z: JSON.parse(original).z });
    const second = encodeProof(db, reordered, owner); carrier(db, second, 'separate-original-order');
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM proof_objects').get().n, 2);
    assert.equal(readProof(db, second, owner), reordered); assert.notEqual(readProof(db, second, owner), original);
    const object = db.prepare('SELECT * FROM proof_objects WHERE sha256=?').get(SHA(original));
    assert.ok(Buffer.byteLength(JSON.stringify({ object, reference })) < Buffer.byteLength(original));
    assert.equal(verifyProofStorage(db).ok, true); db.exec('COMMIT');
    assert.throws(() => encodeProof(db, original, owner), rejected());
  } finally { db.close(); }
});

test('small or incompressible proofs stay inline and new object writes require a transaction', () => {
  const db = fixture();
  try {
    assert.equal(encodeProof(db, '{"small":1}', owner), '{"small":1}');
    const large = JSON.stringify({ text: 'proof'.repeat(3000) });
    assert.throws(() => encodeProof(db, large, owner), rejected());
    db.exec('BEGIN');
    const short = '{"x":"abc"}'; assert.equal(encodeProof(db, short, owner, { minimumBytes: 1 }), short);
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM proof_objects').get().n, 0); db.exec('ROLLBACK');
  } finally { db.close(); }
});

test('strict references reject altered scopes, hashes, lengths, extra keys, unsupported versions and dangling objects', () => {
  const db = fixture();
  try {
    db.exec('BEGIN'); const original = JSON.stringify({ text: 'synthetic'.repeat(2000) }), reference = encodeProof(db, original, owner); carrier(db, reference);
    assert.throws(() => readProof(db, reference, { ...owner, companyId: 'another-company' }), rejected());
    for (const mutate of [r => r.version = 2, r => r.bytes++, r => r.sha256 = 'b'.repeat(64), r => r.scopeId = 'tenant', r => r.extra = true]) {
      const altered = JSON.parse(reference); mutate(altered.$financeProof); assert.throws(() => readProof(db, JSON.stringify(altered), owner), rejected());
    }
    assert.throws(() => readProof(db, '{"$financeProof":', owner), rejected());
    const escaped=reference.replace('$financeProof','\\u0024financeProof');
    assert.throws(()=>readProof(db,escaped,owner),rejected());
    assert.throws(()=>readProof(db,'{"\\u0024financeProof":',owner),rejected());
    assert.throws(() => readProof(db, JSON.stringify({ ...JSON.parse(reference), extra: true }), owner), rejected());
    assert.equal(verifyProofStorage(db).ok, true); db.exec('ROLLBACK');
  } finally { db.close(); }
});

test('decoding refuses corrupt, noncanonical, trailing or concatenated streams, invalid UTF-8 and declared-length bombs', () => {
  const original = Buffer.from('Original proof '.repeat(100)), good = storedObject(original);
  assert.equal(decodeProofObject(good), original.toString());
  const trailing = Buffer.concat([Buffer.from(good.encoded, 'base64'), Buffer.from('trailing')]).toString('base64');
  const concatenated = Buffer.concat([Buffer.from(good.encoded, 'base64'), deflateRawSync(Buffer.from('other'))]).toString('base64');
  for (const object of [
    { ...good, sha256: 'f'.repeat(64) }, { ...good, raw_bytes: original.length - 1 },
    { ...good, encoded: good.encoded + '\n', encoded_bytes: good.encoded_bytes + 1 },
    { ...good, encoded: trailing, encoded_bytes: Buffer.byteLength(trailing) },
    { ...good, encoded: concatenated, encoded_bytes: Buffer.byteLength(concatenated) },
    storedObject(Buffer.from([0xc3, 0x28])), storedObject(Buffer.alloc(1024, 65), { raw_bytes: 1 }),
    { ...good, raw_bytes: PROOF_MAX_BYTES + 1 },
  ]) assert.throws(() => decodeProofObject(object), rejected());
  assert.throws(()=>decodeProofObject({...good,encoded_bytes:PROOF_MAX_BYTES+1}),error=>rejected()(error)&&/encoded carrier exceeds/u.test(error.message));
  const oversizedCarrier='A'.repeat(PROOF_MAX_BYTES+4);
  assert.throws(()=>decodeProofObject({...good,encoded:oversizedCarrier,encoded_bytes:oversizedCarrier.length}),error=>rejected()(error)&&/encoded carrier exceeds/u.test(error.message));
  const bom = Buffer.from('\uFEFForiginal'); assert.equal(decodeProofObject(storedObject(bom)), '\uFEFForiginal');
});

test('unowned objects fail validation and source/object rollback leaves no durable evidence', () => {
  const db = fixture();
  try {
    db.exec('BEGIN'); encodeProof(db, JSON.stringify({ text: 'orphan'.repeat(3000) }), owner);
    const orphan = verifyProofStorage(db); assert.equal(orphan.ok, false); assert.equal(orphan.code, 'INTEGRITY_FAILED'); assert.match(orphan.errors[0], /no owning source/u);
    db.exec('ROLLBACK'); assert.equal(db.prepare('SELECT COUNT(*) AS n FROM proof_objects').get().n, 0);
    db.exec('BEGIN'); const ref = encodeProof(db, JSON.stringify({ text: 'rollback'.repeat(3000) }), owner); carrier(db, ref);
    assert.equal(verifyProofStorage(db).ok, true); db.exec('ROLLBACK');
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM proof_objects').get().n, 0); assert.equal(db.prepare('SELECT COUNT(*) AS n FROM idempotency').get().n, 0);
  } finally { db.close(); }
});

test('logical work counts every ordinary field and exact reference fanout while unique expanded objects have their own hard cap', () => {
  const db = fixture();
  try {
    const first = JSON.stringify({ text: 'a'.repeat(6000) }); db.exec('BEGIN');
    const ref = encodeProof(db, first, owner, { minimumBytes: 1 }); carrier(db, ref);
    const measured = measureProofWorkBudget(db, { maxBytes: 8192 });
    assert.equal(measured.uniqueExpandedBytes, Buffer.byteLength(first)); assert.equal(measured.referenceFanoutBytes, Buffer.byteLength(first)); assert.equal(measured.references, 1);
    const table = measured.tables.find(row => row.name === 'idempotency');
    const row = db.prepare('SELECT * FROM idempotency').get();
    const ordinary = Object.entries(row).filter(([field]) => field !== 'response').reduce((sum, [, value]) => sum + Buffer.byteLength(String(value)), 0);
    assert.equal(table.logicalBytes, ordinary + Buffer.byteLength(first));
    carrier(db, ref, 'fanout'); assert.throws(() => measureProofWorkBudget(db, { maxBytes: 8192 }), error => rejected('CASHFLOW_SOURCE_TOO_LARGE', 413)(error) && error.budget.stage === 'proof-reference-fanout');
    db.exec('ROLLBACK'); db.exec('BEGIN');
    const second = JSON.stringify({ text: 'b'.repeat(6000) }); carrier(db, encodeProof(db, first, owner, { minimumBytes: 1 })); carrier(db, encodeProof(db, second, owner, { minimumBytes: 1 }), 'unique');
    assert.throws(() => measureProofWorkBudget(db, { maxBytes: 8192 }), error => rejected('CASHFLOW_SOURCE_TOO_LARGE', 413)(error) && error.budget.stage === 'proof-unique-expanded'); db.exec('ROLLBACK');
  } finally { db.close(); }
});

test('pool SQL guards preserve immutable objects and reject a company under another tenant', () => {
  const db = fixture();
  try {
    db.exec('BEGIN'); const ref = encodeProof(db, JSON.stringify({ text: 'immutable'.repeat(2000) }), owner); carrier(db, ref); db.exec('COMMIT');
    assert.throws(() => db.prepare('UPDATE proof_objects SET encoded=encoded').run(), /PROOF_OBJECT_IMMUTABLE/u);
    assert.throws(() => db.prepare('DELETE FROM proof_objects').run(), /PROOF_OBJECT_IMMUTABLE/u);
    db.prepare('INSERT INTO tenants VALUES(?,?)').run('other-tenant', 'Synthetic other tenant');
    const object = db.prepare('SELECT * FROM proof_objects').get();
    assert.throws(() => db.prepare('INSERT INTO proof_objects VALUES(?,?,?,?,?,?,?,?)').run('other-tenant', owner.companyId, object.scope_id, object.sha256, object.raw_bytes, object.encoding, object.encoded, object.encoded_bytes), /PROOF_TENANT_SCOPE/u);
  } finally { db.close(); }
});

test('live selected audit/receipt fanout and repeated projected proof cells are rejected before any row can decompress', () => {
  const db = fixture();
  try {
    // A small physical query can expose two owner-valid references to one
    // genuine nine-MiB object. Corrupt its stream after insertion so a decode
    // would return 409; the required pre-decode aggregate refusal is 413.
    const original = JSON.stringify({ synthetic: 'x'.repeat(9 * 1024 * 1024) });
    db.exec('BEGIN'); const ref = encodeProof(db, original, owner); carrier(db, ref); carrier(db, ref, 'live-fanout'); db.exec('COMMIT');
    const guard = db.prepare("SELECT sql FROM sqlite_schema WHERE name='proof_object_no_update'").get().sql;
    db.exec('DROP TRIGGER proof_object_no_update'); db.prepare('UPDATE proof_objects SET encoded=?,encoded_bytes=?').run('AA==', 4); db.exec(guard);
    const service = Object.create(FinanceService.prototype); service.db = db;
    let decodes = 0; service._decodeStatementRow = () => { decodes++; throw new Error('A proof row was opened before the aggregate query guard.'); };
    const refusal = error => rejected('CASHFLOW_SOURCE_TOO_LARGE', 413)(error) && error.budget.stage === 'proof-query' && error.budget.originalBytes > PROOF_MAX_BYTES;
    assert.throws(() => service._all('SELECT * FROM idempotency'), refusal); assert.equal(decodes, 0);
    assert.throws(() => service._get('SELECT tenant_id,company_id,response,response AS repeated FROM idempotency WHERE key=?', 'receipt'), refusal); assert.equal(decodes, 0);
  } finally { db.close(); }
});
