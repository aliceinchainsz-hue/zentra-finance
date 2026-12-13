import { createHash } from 'node:crypto';
import { PROFILE_CAPACITY_BYTES, PROFILE_CAPACITY_MIB } from './capacity-limits.mjs';
import { deflateRawSync, inflateRawSync } from 'node:zlib';
import { TextDecoder } from 'node:util';

export const PROOF_STORAGE_VERSION = 1;
export const PROOF_MAX_BYTES = 16 * 1024 * 1024;
// Per-object limit stays 16 MiB; the whole-profile work budget follows the profile capacity.
export const PROOF_WORK_MAX_BYTES = PROFILE_CAPACITY_BYTES;
export const PROOF_MIN_BYTES = 8192;
export const PROOF_COLUMNS = Object.freeze(Object.fromEntries(Object.entries({
  audit: ['payload'], outbox: ['payload'], idempotency: ['response'],
  access_baselines: ['snapshot'], access_events: ['before_state', 'after_state'],
  access_receipts: ['public_input', 'response'], reconciliation_baselines: ['snapshot'],
  reconciliations: ['source_snapshot'], period_close_reviews: ['readiness_snapshot'],
}).map(([table, columns]) => [table, Object.freeze(columns)])));
const MARKER = '$financeProof';
const sha = bytes => createHash('sha256').update(bytes).digest('hex');
const quote = name => '"' + name.replaceAll('"', '""') + '"';
const hashPattern = /^[0-9a-f]{64}$/u;
const base64Pattern = /^[A-Za-z0-9+/]+={0,2}$/u;
const ownShape = (value, keys) => value && typeof value === 'object' && !Array.isArray(value) && Object.keys(value).length === keys.length && keys.every(key => Object.hasOwn(value, key));
const bytesOf = value => Buffer.byteLength(value, 'utf8');
function invalid(message) { const error = new Error(message); error.code = 'INTEGRITY_FAILED'; error.status = 409; throw error; }
function oversized(message, budget) { const error = new Error(message); error.code = 'CASHFLOW_SOURCE_TOO_LARGE'; error.status = 413; error.budget = budget; throw error; }
function checkedText(text) {
  if (typeof text !== 'string' || !text.isWellFormed()) invalid('Proof text must contain well-formed original UTF-8.');
  return text;
}
export function proofScope({ tenantId, companyId = null }) {
  if (typeof tenantId !== 'string' || !tenantId || !tenantId.isWellFormed() || (companyId !== null && (typeof companyId !== 'string' || !companyId || !companyId.isWellFormed()))) invalid('Proof owner scope is missing or invalid.');
  return { tenantId, companyId, scopeId: companyId === null ? 'tenant' : `company:${companyId}` };
}
export function proofReference(text) {
  if (text === null) return null;
  checkedText(text);
  // Normal inline JSON never uses this reserved top-level key. Malformed
  // candidates are rejected rather than silently reclassified as inline data.
  if (!text.includes(MARKER) && !text.includes('\\u')) return null;
  let value;
  try { value = JSON.parse(text); } catch { invalid('Malformed proof JSON or reference candidate.'); }
  if (!value || typeof value !== 'object' || !Object.hasOwn(value, MARKER)) return null;
  const ref = value[MARKER];
  if (!ownShape(value, [MARKER]) || !ownShape(ref, ['version', 'tenantId', 'companyId', 'scopeId', 'sha256', 'bytes']) || ref.version !== PROOF_STORAGE_VERSION || !hashPattern.test(ref.sha256) || !Number.isSafeInteger(ref.bytes) || ref.bytes < 0 || ref.bytes > PROOF_MAX_BYTES) invalid('Unsupported or malformed proof reference.');
  const scope = proofScope(ref);
  if (ref.scopeId !== scope.scopeId) invalid('Proof reference scope metadata differs.');
  if (JSON.stringify(value) !== text) invalid('Proof reference is not a canonical storage carrier.');
  return ref;
}
function getObject(db, ref) {
  return db.prepare('SELECT * FROM proof_objects WHERE tenant_id=? AND scope_id=? AND sha256=?').get(ref.tenantId, ref.scopeId, ref.sha256);
}
export function decodeProofObject(object, { maxBytes = PROOF_MAX_BYTES } = {}) {
  if (!object || !hashPattern.test(object.sha256) || object.encoding !== 'deflate-raw-base64-v1' || typeof object.encoded !== 'string' || !object.encoded) invalid('Malformed stored proof object.');
  const rawBytes = Number(object.raw_bytes), encodedBytes = Number(object.encoded_bytes);
  if (object.encoded.length > PROOF_MAX_BYTES || encodedBytes > PROOF_MAX_BYTES) invalid('Stored proof encoded carrier exceeds the 16 MiB byte budget.');
  if (!Number.isSafeInteger(rawBytes) || rawBytes < 0 || rawBytes > PROOF_MAX_BYTES || rawBytes > maxBytes || !Number.isSafeInteger(encodedBytes) || encodedBytes < 1 || encodedBytes !== bytesOf(object.encoded) || object.encoded.length % 4 !== 0 || !base64Pattern.test(object.encoded)) invalid('Stored proof length, carrier or work budget is invalid.');
  const compressed = Buffer.from(object.encoded, 'base64');
  if (compressed.toString('base64') !== object.encoded) invalid('Stored proof base64 is not canonical.');
  let inflated;
  try { inflated = inflateRawSync(compressed, { maxOutputLength: Math.max(1, Math.min(PROOF_MAX_BYTES, maxBytes, rawBytes)), info: true }); }
  catch { invalid('Stored proof could not be decompressed within its byte budget.'); }
  if (inflated.engine.bytesWritten !== compressed.length || inflated.buffer.length !== rawBytes || sha(inflated.buffer) !== object.sha256) invalid('Stored proof stream, SHA256 or original length mismatch.');
  let text;
  try { text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(inflated.buffer); }
  catch { invalid('Stored proof contains invalid UTF-8.'); }
  if (!text.isWellFormed() || bytesOf(text) !== rawBytes) invalid('Stored proof UTF-8 length mismatch.');
  return text;
}
export function readProof(db, text, owner) {
  const ref = proofReference(text);
  if (!ref) return text;
  const scope = proofScope(owner);
  if (ref.tenantId !== scope.tenantId || ref.companyId !== scope.companyId || ref.scopeId !== scope.scopeId) invalid('Proof reference differs from its owner tenant/company scope.');
  const object = getObject(db, ref);
  if (!object || object.tenant_id !== scope.tenantId || object.company_id !== scope.companyId || object.scope_id !== scope.scopeId || Number(object.raw_bytes) !== ref.bytes) invalid('Proof reference has no matching immutable object.');
  return decodeProofObject(object);
}
export function encodeProof(db, text, owner, { minimumBytes = PROOF_MIN_BYTES } = {}) {
  if (!Number.isSafeInteger(minimumBytes) || minimumBytes < 1) throw new TypeError('A positive proof encoding threshold is required.');
  checkedText(text);
  if (proofReference(text)) invalid('An original proof cannot already be a storage reference.');
  const rawBytes = bytesOf(text);
  if (rawBytes > PROOF_MAX_BYTES) oversized('An original proof exceeds the 16 MiB byte budget.', { stage: 'proof-object', bytes: rawBytes, maximumBytes: PROOF_MAX_BYTES });
  if (Number(db.prepare('PRAGMA user_version').get().user_version) < 7 || rawBytes < minimumBytes) return text;
  const scope = proofScope(owner), digest = sha(Buffer.from(text, 'utf8'));
  const reference = JSON.stringify({ [MARKER]: { version: PROOF_STORAGE_VERSION, ...scope, sha256: digest, bytes: rawBytes } });
  const existing = getObject(db, { ...scope, sha256: digest });
  if (existing) {
    if (existing.company_id !== scope.companyId || decodeProofObject(existing) !== text) invalid('Existing proof object identity differs from its original text.');
    if (bytesOf(reference) >= rawBytes) return text;
    if (!db.isTransaction) invalid('Proof reference and owning source must be written in one transaction.');
    return reference;
  }
  const encoded = deflateRawSync(Buffer.from(text, 'utf8'), { level: 1 }).toString('base64');
  const object = { tenant_id: scope.tenantId, company_id: scope.companyId, scope_id: scope.scopeId, sha256: digest, raw_bytes: rawBytes, encoding: 'deflate-raw-base64-v1', encoded, encoded_bytes: bytesOf(encoded) };
  // Include every field name/value, both carriers and structural JSON bytes.
  // This conservative estimate guarantees a positive physical saving; it is
  // not a replacement for the complete registered-table budget preflight.
  if (bytesOf(JSON.stringify({ object, reference })) >= rawBytes) return text;
  if (!db.isTransaction) invalid('Proof object and owning source must be written in one transaction.');
  db.prepare('INSERT INTO proof_objects(tenant_id,company_id,scope_id,sha256,raw_bytes,encoding,encoded,encoded_bytes) VALUES(?,?,?,?,?,?,?,?)').run(object.tenant_id, object.company_id, object.scope_id, object.sha256, object.raw_bytes, object.encoding, object.encoded, object.encoded_bytes);
  return reference;
}
export function proofOwner(db, table, row) {
  const tenantOnly = table.startsWith('access_');
  const companyId = tenantOnly || row.company_id === 'tenant' ? null : (row.company_id ?? null);
  const tenantId = row.tenant_id ?? (companyId === null ? undefined : db.prepare('SELECT tenant_id FROM companies WHERE id=?').get(companyId)?.tenant_id);
  return proofScope({ tenantId, companyId });
}
export function decodeProofRow(db, table, row) {
  if (!row) return row;
  let result = row;
  for (const column of PROOF_COLUMNS[table] ?? []) if (Object.hasOwn(row, column) && proofReference(row[column])) {
    if (result === row) result = { ...row };
    result[column] = readProof(db, row[column], proofOwner(db, table, row));
  }
  return result;
}
/** Validate a selected proof batch and count its ORIGINAL output bytes before
 * opening any compressed object. A small physical query must not inflate a
 * repeated valid reference into an unbounded audit/access response. */
export function measureProofQueryBudget(db, columns, rows, { maxBytes = PROOF_WORK_MAX_BYTES } = {}) {
  if (!Number.isSafeInteger(maxBytes) || maxBytes < 1 || maxBytes > PROOF_WORK_MAX_BYTES) throw new TypeError('A positive proof query budget no greater than the profile capacity is required.');
  const proofColumns = columns.filter(column => column.database === 'main' && (PROOF_COLUMNS[column.table] ?? []).includes(column.column));
  let originalBytes = 0, references = 0;
  for (const row of rows) for (const column of proofColumns) {
    const value = row[column.name]; if (value === null) continue;
    checkedText(value);
    // Reject an oversized inline cell before attempting JSON interpretation.
    const physicalBytes = bytesOf(value);
    if (physicalBytes > maxBytes) oversized(`Selected proof cells exceed the ${PROFILE_CAPACITY_MIB} MiB query work budget before decoding.`, { stage: 'proof-query', originalBytes: physicalBytes, maximumBytes: maxBytes });
    const ref = proofReference(value);
    if (!ref) { originalBytes += physicalBytes; }
    else {
      const ownerRow = {};
      for (const ownerColumn of columns) if (ownerColumn.database === 'main' && ownerColumn.table === column.table) ownerRow[ownerColumn.column] = row[ownerColumn.name];
      const owner = proofOwner(db, column.table, ownerRow), object = db.prepare('SELECT tenant_id,company_id,scope_id,raw_bytes FROM proof_objects WHERE tenant_id=? AND scope_id=? AND sha256=?').get(ref.tenantId,ref.scopeId,ref.sha256);
      if (ref.tenantId !== owner.tenantId || ref.companyId !== owner.companyId || ref.scopeId !== owner.scopeId || !object || object.tenant_id !== owner.tenantId || object.company_id !== owner.companyId || object.scope_id !== owner.scopeId || Number(object.raw_bytes) !== ref.bytes) invalid('Selected proof reference differs from its trusted owner/object scope.');
      originalBytes += ref.bytes; references++;
    }
    if (originalBytes > maxBytes) oversized(`Selected proof cells exceed the ${PROFILE_CAPACITY_MIB} MiB query work budget before decoding.`, { stage: 'proof-query', originalBytes, references, maximumBytes: maxBytes });
  }
  return { originalBytes, references, maximumBytes: maxBytes, checkedBeforeDecompression: true };
}
function poolAvailable(db) { return Number(db.prepare('PRAGMA user_version').get().user_version) >= 7; }
export function measureProofWorkBudget(db, { maxBytes = PROOF_WORK_MAX_BYTES } = {}) {
  if (!Number.isSafeInteger(maxBytes) || maxBytes < 1 || maxBytes > PROOF_WORK_MAX_BYTES) throw new TypeError(`A positive proof work budget no greater than ${PROFILE_CAPACITY_MIB} MiB is required.`);
  // Statements are prepared once per measurement (not per object/row); a prepare hook still sees each SQL once.
  const statements = new Map(), prepare = sql => { let st = statements.get(sql); if (!st) { st = db.prepare(sql); statements.set(sql, st); } return st; };
  const names = prepare("SELECT name FROM sqlite_schema WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name").all().map(row => row.name);
  const decoded = new Map(), referenced = new Set(), tables = [];
  let logicalBytes = 0, uniqueExpandedBytes = 0, referenceFanoutBytes = 0, references = 0;
  if (poolAvailable(db)) {
    const declared = prepare('SELECT COALESCE(SUM(raw_bytes),0) AS raw_bytes,COALESCE(SUM(encoded_bytes),0) AS encoded_bytes FROM proof_objects').get();
    if (Number(declared.raw_bytes) > maxBytes) oversized(`Unique expanded proof objects exceed the ${PROFILE_CAPACITY_MIB} MiB work budget before decoding.`, { stage: 'proof-unique-expanded', uniqueExpandedBytes: Number(declared.raw_bytes), maximumBytes: maxBytes });
    if (Number(declared.encoded_bytes) > maxBytes) oversized(`Stored proof encoded carriers exceed the ${PROFILE_CAPACITY_MIB} MiB work budget before decoding.`, { stage: 'proof-pool-encoded', encodedBytes: Number(declared.encoded_bytes), maximumBytes: maxBytes });
  }
  if (poolAvailable(db)) for (const object of prepare('SELECT * FROM proof_objects ORDER BY tenant_id,scope_id,sha256').iterate()) {
    const scope = proofScope({ tenantId: object.tenant_id, companyId: object.company_id });
    if (scope.scopeId !== object.scope_id || (scope.companyId !== null && prepare('SELECT tenant_id FROM companies WHERE id=?').get(scope.companyId)?.tenant_id !== scope.tenantId) || !prepare('SELECT id FROM tenants WHERE id=?').get(scope.tenantId)) invalid('Stored proof object has invalid tenant/company scope.');
    const text = decodeProofObject(object, { maxBytes }), key = JSON.stringify([scope.tenantId, scope.scopeId, object.sha256]);
    uniqueExpandedBytes += bytesOf(text);
    if (uniqueExpandedBytes > maxBytes) oversized(`Unique expanded proof objects exceed the ${PROFILE_CAPACITY_MIB} MiB work budget.`, { stage: 'proof-unique-expanded', uniqueExpandedBytes, maximumBytes: maxBytes });
    decoded.set(key, { text, object });
  }
  for (const name of names) {
    if (name === 'proof_objects') continue; // Its physical fields are counted by the independent storage gate.
    const fields = prepare(`PRAGMA table_info(${quote(name)})`).all().map(row => row.name), proofFields = fields.filter(field => (PROOF_COLUMNS[name] ?? []).includes(field));
    const ordinary = fields.filter(field => !proofFields.includes(field)), expression = ordinary.map(field => `COALESCE(length(CAST(${quote(field)} AS BLOB)),0)`).join('+') || '0';
    const measured = prepare(`SELECT COALESCE(SUM(${expression}),0) AS bytes FROM ${quote(name)}`).get();
    let tableBytes = Number(measured.bytes), tableReferences = 0;
    if (proofFields.length) for (const row of prepare(`SELECT * FROM ${quote(name)}`).iterate()) for (const field of proofFields) {
      const value = row[field]; if (value === null) continue;
      const ref = proofReference(value);
      if (!ref) { tableBytes += bytesOf(value); continue; }
      const owner = proofOwner(db, name, row), key = JSON.stringify([ref.tenantId, ref.scopeId, ref.sha256]), saved = decoded.get(key);
      if (ref.tenantId !== owner.tenantId || ref.companyId !== owner.companyId || ref.scopeId !== owner.scopeId || !saved || Number(saved.object.raw_bytes) !== ref.bytes || saved.object.company_id !== owner.companyId) invalid('Stored proof owner/reference relationship differs.');
      tableBytes += ref.bytes; referenceFanoutBytes += ref.bytes; references++; tableReferences++; referenced.add(key);
      if (referenceFanoutBytes > maxBytes) oversized(`Proof reference fanout exceeds the ${PROFILE_CAPACITY_MIB} MiB work budget.`, { stage: 'proof-reference-fanout', referenceFanoutBytes, maximumBytes: maxBytes });
    }
    logicalBytes += tableBytes; tables.push({ name, logicalBytes: tableBytes, references: tableReferences });
    if (logicalBytes > maxBytes) oversized(`Original logical proof/source fields exceed the ${PROFILE_CAPACITY_MIB} MiB work budget.`, { stage: 'proof-logical', logicalBytes, maximumBytes: maxBytes });
  }
  for (const key of decoded.keys()) if (!referenced.has(key)) invalid('An immutable proof object has no owning source reference.');
  return { logicalBytes, uniqueExpandedBytes, referenceFanoutBytes, objects: decoded.size, references, maximumBytes: maxBytes, tables, includesOriginalProofTextAndOrdinaryFields: true, poolPhysicalFieldsCountedBySeparateStorageGate: true };
}
export function verifyProofStorage(db) {
  if (!poolAvailable(db)) return { ok: true, objects: 0, references: 0, errors: [] };
  try { const budget = measureProofWorkBudget(db); return { ok: true, ...budget, errors: [] }; }
  catch (error) { return { ok: false, objects: null, references: null, errors: [error.message], code: error.code, status: error.status }; }
}
