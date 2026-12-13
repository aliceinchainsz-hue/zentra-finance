import test from 'node:test';
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {DatabaseSync} from 'node:sqlite';
import {VERIFICATION_BUDGET_FORMAT, VERIFICATION_JSON_COLUMNS, measureVerificationBudget} from '../src/core/verification-budget.mjs';

// Original account-free SQL vectors moved verbatim; broad npm test still includes them.
const bytes = value => BigInt(Buffer.byteLength(value, 'utf8'));
const stringify = value => JSON.stringify(value, (_key, item) => typeof item === 'bigint' ? { integer: item.toString() } : item);
const sha = value => createHash('sha256').update(value).digest('hex');
const table = (measurement, name) => { const found = measurement.tables.find(item => item.name === name); assert.ok(found, `Measured table: ${name}`); return found; };
const asBigInt = value => BigInt(value);

function readers(db) {
  return { all(sql, ...args) { const query = db.prepare(sql); query.setReadBigInts(true); return query.all(...args); },
    get(sql, ...args) { const query = db.prepare(sql); query.setReadBigInts(true); return query.get(...args); } };
}
function measured(db) { return measureVerificationBudget(readers(db)); }
function tablesFingerprint(db) {
  const read = readers(db), catalog = read.all('SELECT type,name,tbl_name,sql FROM sqlite_schema ORDER BY type,name');
  const state = Object.fromEntries(catalog.filter(row => row.type === 'table').map(({ name }) => [name,
    read.all(`SELECT * FROM "${name.replaceAll('"', '""')}"`).map(stringify).sort()]));
  return sha(stringify({ catalog, userVersion: read.get('PRAGMA user_version').user_version, state }));
}

test('normalized verification covers every table and ordered column, including empty tables and previously unselected data', t => {
  const db = new DatabaseSync(':memory:'); t.after(() => db.close());
  db.exec('CREATE TABLE alpha(id INTEGER, ordinary TEXT, final_column TEXT); CREATE TABLE empty_table(empty_value TEXT);');
  db.prepare('INSERT INTO alpha VALUES(?,?,?)').run(7, 'first', 'last');
  const before = tablesFingerprint(db), value = measured(db), alpha = table(value, 'alpha');
  assert.equal(value.format, VERIFICATION_BUDGET_FORMAT); assert.equal(asBigInt(value.registeredRows), 1n);
  assert.deepEqual(alpha.columns, ['id', 'ordinary', 'final_column']); assert.deepEqual(alpha.jsonColumns, []);
  assert.equal(asBigInt(alpha.rawBytes), bytes('7firstlast'));
  assert.equal(asBigInt(alpha.rowVectorBytes), bytes('[7,"first","last"]'));
  const completeEnvelope = '{"format":"CASHFLOW-FULL-PROOF-VECTOR-v1","schemaVersion":0,"tables":[{"name":"alpha","columns":["id","ordinary","final_column"],"rows":[[7,"first","last"]]},{"name":"empty_table","columns":["empty_value"],"rows":[]}]}';
  assert.equal(asBigInt(value.normalizedBytes), bytes(completeEnvelope), 'Complete independently specified envelope includes metadata, separators and all values');
  assert.equal(asBigInt(table(value, 'empty_table').rows), 0n);
  assert.ok(asBigInt(table(value, 'empty_table').metadataBytes) > 0n, 'An empty table still contributes its complete field identity');
  assert.equal(tablesFingerprint(db), before);
  db.prepare('UPDATE alpha SET final_column=?').run('last extended');
  const changed = measured(db);
  assert.equal(asBigInt(changed.rawBytes) - asBigInt(value.rawBytes), bytes(' extended'));
  assert.equal(asBigInt(changed.normalizedBytes) - asBigInt(value.normalizedBytes), bytes(' extended'));
  db.exec('CREATE TABLE additional_empty_table(required_field TEXT);');
  const added = measured(db); assert.equal(asBigInt(added.registeredRows), 1n);
  assert.ok(asBigInt(added.normalizedBytes) > asBigInt(changed.normalizedBytes), 'New metadata cannot disappear because no row exists');
});

test('only known object/array proof fields are embedded; ordinary JSON-looking text, Unicode and escaping remain strings', t => {
  const db = new DatabaseSync(':memory:'); t.after(() => db.close());
  db.exec('CREATE TABLE audit(id INTEGER,payload TEXT,note TEXT); CREATE TABLE ordinary(payload TEXT,extra TEXT);');
  const proof = '{ "n" : 1, "label" : ' + JSON.stringify('İ"') + ' }', note = '{"name":"İ"}', plain = '{"n":1}', extra = 'x\\"\nİ';
  db.prepare('INSERT INTO audit VALUES(?,?,?)').run(1, proof, note);
  db.prepare('INSERT INTO audit VALUES(?,?,?)').run(2, '[1, { "x" : 2 }]', '[]');
  db.prepare('INSERT INTO ordinary VALUES(?,?)').run(plain, extra);
  const before = tablesFingerprint(db), value = measured(db), audit = table(value, 'audit'), ordinary = table(value, 'ordinary');
  assert.deepEqual(audit.jsonColumns, ['payload']); assert.deepEqual(ordinary.jsonColumns, []);
  // Independently specified transport literals; no production SQL builder is
  // reused to establish the exact expected UTF-8 row-vector size.
  const first = '[1,{"n":1,"label":' + JSON.stringify('İ"') + '},' + JSON.stringify(note) + ']';
  const second = '[2,[1,{"x":2}],"[]"]';
  assert.equal(asBigInt(audit.rowVectorBytes), bytes(first) + bytes(second));
  assert.equal(asBigInt(ordinary.rowVectorBytes), bytes('[' + JSON.stringify(plain) + ',' + JSON.stringify(extra) + ']'));
  assert.equal(asBigInt(audit.rawBytes), bytes('1' + proof + note + '2' + '[1, { "x" : 2 }]' + '[]'));
  assert.equal(asBigInt(audit.invalidJSONCells), 0n); assert.equal(tablesFingerprint(db), before);
  assert.ok(Object.isFrozen(VERIFICATION_JSON_COLUMNS));
});

test('SQL null, textual JSON null/scalars, proof whitespace and SQLite int64 retain distinct raw evidence and exact vector values', t => {
  const db = new DatabaseSync(':memory:'); t.after(() => db.close());
  db.exec('CREATE TABLE audit(id INTEGER,payload TEXT,note TEXT);');
  db.prepare('INSERT INTO audit VALUES(?,?,?)').run(9223372036854775807n, null, 'null');
  db.prepare('INSERT INTO audit VALUES(?,?,?)').run(2, 'null', null);
  db.prepare('INSERT INTO audit VALUES(?,?,?)').run(3, '  { "a" : 1 }  ', '');
  db.prepare('INSERT INTO audit VALUES(?,?,?)').run(4, '  "scalar"  ', 'ordinary');
  const before = tablesFingerprint(db), value = measured(db), audit = table(value, 'audit');
  assert.equal(asBigInt(audit.rowVectorBytes), bytes('[9223372036854775807,null,"null"]') + bytes('[2,"null",null]') + bytes('[3,{"a":1},""]') + bytes('[4,' + JSON.stringify('  "scalar"  ') + ',"ordinary"]'));
  assert.equal(asBigInt(audit.rawBytes), bytes('9223372036854775807null2null3  { "a" : 1 }  4  "scalar"  ordinary'));
  assert.equal(asBigInt(audit.scalarJSONCells), 2n); assert.equal(asBigInt(audit.nullJSONCells), 1n);
  const exact = readers(db).get('SELECT id,payload,note FROM audit WHERE id=9223372036854775807');
  assert.deepEqual([exact.id, exact.payload, exact.note], [9223372036854775807n, null, 'null']);
  assert.equal(tablesFingerprint(db), before);
  db.prepare('UPDATE audit SET payload=? WHERE id=3').run('{"a":1}');
  const compacted = measured(db);
  assert.equal(asBigInt(table(compacted, 'audit').rowVectorBytes), asBigInt(audit.rowVectorBytes));
  assert.ok(asBigInt(compacted.rawBytes) < asBigInt(value.rawBytes), 'Whitespace remains protected by the independent raw-byte guard');
});

