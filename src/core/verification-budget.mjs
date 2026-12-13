import { Buffer } from 'node:buffer';
import { PROFILE_CAPACITY_BYTES, PROFILE_CAPACITY_ROWS, PROFILE_CAPACITY_MIB } from './capacity-limits.mjs';
import { measureLosslessEnvelopeV2 } from './verification-envelope-v2.mjs';

export const VERIFICATION_BUDGET_FORMAT = 'CASHFLOW-FULL-PROOF-VECTOR-v1';
export const VERIFICATION_MAX_SOURCE_ROWS = PROFILE_CAPACITY_ROWS;
export const VERIFICATION_MAX_BYTES = PROFILE_CAPACITY_BYTES;
export const VERIFICATION_JSON_COLUMNS = Object.freeze(Object.fromEntries(Object.entries({
  audit: ['payload'], outbox: ['payload'], idempotency: ['response'],
  access_baselines: ['snapshot'], access_events: ['before_state', 'after_state'],
  access_receipts: ['public_input', 'response'], reconciliation_baselines: ['snapshot'],
  reconciliations: ['source_snapshot'], period_close_reviews: ['readiness_snapshot'],
}).map(([name, columns]) => [name, Object.freeze(columns)])));

const quoted = name => '"' + name.replaceAll('"', '""') + '"';
const asCount = value => typeof value === 'bigint' ? value : BigInt(value);
const sum = expressions => expressions.length ? expressions.join('+') : '0';
const limit = (stage, partial) => {
  const error = new Error(stage === 'normalized'
    ? `Cash-flow full-field verification envelope exceeds the ${PROFILE_CAPACITY_MIB} MiB normalized JSON budget before loading.`
    : `Cash-flow full verification scope exceeds ${PROFILE_CAPACITY_ROWS} records or ${PROFILE_CAPACITY_MIB} MiB raw bytes before loading.`);
  error.code = 'CASHFLOW_SOURCE_TOO_LARGE'; error.status = 413; error.budget = { stage, ...partial }; throw error;
};

/**
 * Measure every registered table and column without loading its rows into JS.
 * The measurement envelope lists column names once and represents every row as
 * an ordered value vector. Object/array proof JSON is embedded semantically;
 * ordinary TEXT, invalid proof JSON and scalar proof JSON retain their original
 * quoted TEXT values. SQL NULL remains distinct from a TEXT value of "null".
 * Nothing here replaces the existing integrity verifiers or hashes raw data.
 */
export function measureVerificationBudget({ all, get }) {
  if (typeof all !== 'function' || typeof get !== 'function') throw new TypeError('Read-only SQL all/get functions are required.');
  const schemaVersion = Number(get('PRAGMA user_version').user_version), names = all("SELECT name FROM sqlite_schema WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name"), definitions = [];
  let registeredRows = 0n, rawBytes = 0n;
  // Preserve the original aggregate guard and its precedence. A real oversized
  // source, including an invalid receipt, is rejected before JSON normalization.
  for (const { name } of names) {
    const table = quoted(name), columns = all(`PRAGMA table_info(${table})`).map(field => field.name), rawSize = sum(columns.map(column => `COALESCE(length(CAST(${quoted(column)} AS BLOB)),0)`));
    const raw = get(`SELECT COUNT(*) AS count,COALESCE(SUM(${rawSize}),0) AS bytes FROM ${table}`), count = asCount(raw.count), bytes = asCount(raw.bytes);
    registeredRows += count; rawBytes += bytes;
    const partial = { table: name, registeredRows: Number(registeredRows), rawBytes: Number(rawBytes), maximumRows: VERIFICATION_MAX_SOURCE_ROWS, maximumBytes: VERIFICATION_MAX_BYTES };
    if (registeredRows > BigInt(VERIFICATION_MAX_SOURCE_ROWS)) limit('rows', partial);
    if (rawBytes > BigInt(VERIFICATION_MAX_BYTES)) limit('raw', partial);
    definitions.push({ name, table, columns, count, rawBytes: bytes });
  }
  if(schemaVersion>=8)return measureLosslessEnvelopeV2({all,get},definitions,schemaVersion);
  const envelopeBytes = Buffer.byteLength(JSON.stringify({ format: VERIFICATION_BUDGET_FORMAT, schemaVersion, tables: [] }), 'utf8') + Math.max(0, definitions.length - 1);
  let normalizedBytes = BigInt(envelopeBytes), metadataBytes = 0n;
  const tables = [];
  for (const definition of definitions) {
    const { name, table, columns, count } = definition, jsonColumns = columns.filter(column => (VERIFICATION_JSON_COLUMNS[name] ?? []).includes(column)), proof = new Set(jsonColumns);
    const values = columns.map(column => {
      const field = quoted(column);
      if (!proof.has(column)) return field;
      // CASE short-circuits invalid JSON. Scalar JSON is kept as raw TEXT so
      // normalization cannot conflate SQL NULL, JSON null or an invalid string.
      return `CASE WHEN ${field} IS NULL THEN NULL WHEN json_valid(${field},1) THEN CASE WHEN json_type(${field}) IN ('object','array') THEN json(${field}) ELSE ${field} END ELSE ${field} END`;
    });
    const invalid = jsonColumns.map(column => `CASE WHEN ${quoted(column)} IS NOT NULL AND NOT json_valid(${quoted(column)},1) THEN 1 ELSE 0 END`);
    const scalar = jsonColumns.map(column => `CASE WHEN ${quoted(column)} IS NOT NULL AND json_valid(${quoted(column)},1) THEN CASE WHEN json_type(${quoted(column)}) NOT IN ('object','array') THEN 1 ELSE 0 END ELSE 0 END`);
    const nullable = jsonColumns.map(column => `CASE WHEN ${quoted(column)} IS NULL THEN 1 ELSE 0 END`);
    const result = get(`SELECT COALESCE(SUM(length(CAST(json_array(${values.join(',')}) AS BLOB))),0) AS bytes,COALESCE(SUM(${sum(invalid)}),0) AS invalid_json_cells,COALESCE(SUM(${sum(scalar)}),0) AS scalar_json_cells,COALESCE(SUM(${sum(nullable)}),0) AS null_json_cells FROM ${table}`);
    const rowVectorBytes = asCount(result.bytes), separatorBytes = count > 0n ? count - 1n : 0n, tableMetadataBytes = Buffer.byteLength(JSON.stringify({ name, columns, rows: [] }), 'utf8');
    const tableBytes = rowVectorBytes + separatorBytes + BigInt(tableMetadataBytes);
    normalizedBytes += tableBytes; metadataBytes += BigInt(tableMetadataBytes);
    tables.push({ name, columns, jsonColumns, rows: Number(count), rawBytes: Number(definition.rawBytes), rowVectorBytes: Number(rowVectorBytes), separatorBytes: Number(separatorBytes), metadataBytes: tableMetadataBytes, normalizedBytes: Number(tableBytes), invalidJSONCells: Number(result.invalid_json_cells), scalarJSONCells: Number(result.scalar_json_cells), nullJSONCells: Number(result.null_json_cells) });
    if (normalizedBytes > BigInt(VERIFICATION_MAX_BYTES)) limit('normalized', { table: name, registeredRows: Number(registeredRows), rawBytes: Number(rawBytes), normalizedBytes: Number(normalizedBytes), maximumRows: VERIFICATION_MAX_SOURCE_ROWS, maximumBytes: VERIFICATION_MAX_BYTES });
  }
  return { format: VERIFICATION_BUDGET_FORMAT, schemaVersion, registeredRows: Number(registeredRows), rawBytes: Number(rawBytes), normalizedBytes: Number(normalizedBytes), envelopeBytes, metadataBytes: Number(metadataBytes), maximumRows: VERIFICATION_MAX_SOURCE_ROWS, maximumBytes: VERIFICATION_MAX_BYTES, tables, includesAllRegisteredFieldsAndRows: true, excludesSQLiteInternalTables: true, estimateOnlyDoesNotRewriteSource: true };
}
