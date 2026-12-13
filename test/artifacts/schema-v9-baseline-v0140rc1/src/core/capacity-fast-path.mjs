import { Buffer } from 'node:buffer';
import { PROFILE_CAPACITY_BYTES, PROFILE_CAPACITY_ROWS } from './capacity-limits.mjs';
import { TextDecoder } from 'node:util';
import { PROOF_COLUMNS, proofReference } from './proof-storage.mjs';
import { verifySchema, SCHEMA_VERSION } from './schema.mjs';
import { VERIFICATION_ENVELOPE_V2, selectPool } from './verification-envelope-v2.mjs';

// Optional O(changed rows) capacity gate for new commands. It may only ACCEPT a
// write whose complete verification envelope is provably below 90 % of every
// unchanged limit; any doubt falls back to the existing full scan, so accept /
// reject decisions and error codes stay identical. See docs/PERFORMANCE.md.
export const CAPACITY_FAST_PATH_FLAG = 'ZENTRA_CAPACITY_FAST_PATH';
export const CAPACITY_FAST_PATH_MARGIN = 0.9;
export const CAPACITY_FULL_SCAN_EVERY = 500;
const MAX_ROWS = PROFILE_CAPACITY_ROWS, MAX_BYTES = PROFILE_CAPACITY_BYTES;
const STRICT_UTF8 = new TextDecoder('utf8', { fatal: true, ignoreBOM: true });
const quote = name => '"' + name.replaceAll('"', '""') + '"';
const realSyntax = value => typeof value === 'string' && /^-?(?:0|[1-9]\d*)(?:\.\d+)?(?:e[+-]?\d+)?$/i.test(value) && Number.isFinite(Number(value));
class Decline extends Error {}
const decline = reason => { throw new Decline(reason); };

export function capacityFastPathEnabled(option) {
  if (option !== undefined) { if (typeof option !== 'boolean') throw new TypeError('capacityFastPath must be a boolean.'); return option; }
  const value = globalThis.process?.env?.[CAPACITY_FAST_PATH_FLAG];
  if (value === undefined || value === '' || value === '1') return true; // default on since round 5
  if (value === '0') return false;
  throw new RangeError(CAPACITY_FAST_PATH_FLAG + ' must be 0 or 1.');
}

/** Parse the table names and primary-key tuples touched by an SQLite changeset. */
export function changedKeys(changeset) {
  const buf = Buffer.from(changeset.buffer, changeset.byteOffset, changeset.byteLength), out = new Map();
  let pos = 0;
  const varint = () => { let v = 0; for (let i = 0; i < 9; i++) { const b = buf[pos++]; if (b === undefined) decline('truncated changeset'); if (i === 8) return v * 256 + b; v = v * 128 + (b & 127); if (!(b & 128)) return v; } return v; };
  const value = () => {
    const type = buf[pos++];
    if (type === 0) return { undef: true };
    if (type === 5) return { v: null };
    if (type === 1) { const v = buf.readBigInt64BE(pos); pos += 8; return { v }; }
    if (type === 2) { const v = buf.readDoubleBE(pos); pos += 8; return { v }; }
    if (type === 3 || type === 4) { const n = varint(), slice = buf.subarray(pos, pos + n); pos += n; if (slice.length !== n) decline('truncated changeset value'); return { v: type === 3 ? slice.toString('utf8') : new Uint8Array(slice) }; }
    decline('unknown changeset value type');
  };
  let table = null, pk = null, nCol = 0;
  while (pos < buf.length) {
    const op = buf[pos++];
    if (op === 0x54) { nCol = varint(); pk = [...buf.subarray(pos, pos + nCol)]; pos += nCol; const end = buf.indexOf(0, pos); if (end < 0) decline('bad table header'); table = buf.subarray(pos, end).toString('utf8'); pos = end + 1; if (!out.has(table)) out.set(table, { pk, keys: new Map() }); continue; }
    if (op === 0x50 || table === null) decline('patchset or missing table header');
    pos++; // indirect flag
    const record = () => { const vals = []; for (let i = 0; i < nCol; i++) vals.push(value()); return vals; };
    const take = vals => { const key = pk.map((flag, i) => flag ? vals[i] : null).filter((_, i) => pk[i]); if (key.some(k => k.undef || k.v === null)) decline('undefined or NULL key in changeset'); const values = key.map(k => k.v); out.get(table).keys.set(JSON.stringify(values, (_, x) => typeof x === 'bigint' ? 'i' + x : x instanceof Uint8Array ? 'b' + Buffer.from(x).toString('hex') : x), values); };
    if (op === 18) take(record());
    else if (op === 9) take(record());
    else if (op === 23) { const old = record(), neu = record(); take(old); take(old.map((v, i) => pk[i] && !neu[i].undef ? neu[i] : v)); }
    else decline('unknown changeset operation');
  }
  return out;
}

const refBytes = index => Buffer.byteLength(JSON.stringify(['t', index]), 'utf8');
/**
 * Baseline facts for the tighter bound: the actual envelope N0 of the last full scan, the
 * dictionary references it used (count and summed bytes) and D2, the number of distinct TEXT
 * values occurring at least twice. Recomputed with the same selection as the encoder and
 * cross-checked against the full scan; any difference disables the tighter bound.
 */
function tightBound(full, frequencies) {
  const { textPool, lookup } = selectPool(frequencies);
  if (textPool.length !== full.dictionaryEntries || Buffer.byteLength(JSON.stringify(textPool), 'utf8') !== full.dictionaryBytes) return null;
  let references = 0, referenceBytes = 0, repeated = 0;
  for (const [text, count] of frequencies) { if (count >= 2) repeated++; const index = lookup.get(text); if (index !== undefined) { references += count; referenceBytes += count * refBytes(index); } }
  return { normalizedBytes: full.normalizedBytes, references, referenceBytes, repeated };
}
/**
 * Upper bound after changes since the last full scan: N0 + every old reference widened to the
 * longest possible new reference + changed/new rows dictionary-free + one separator per such row.
 * A new dictionary has at most D2 + (new TEXT cells) entries; per TEXT the encoder takes the
 * cheaper of inline and pooled, so it never exceeds this envelope (see docs/PERFORMANCE.md).
 */
function tightUpper(baseline, added) {
  const tight = baseline.tight; if (!tight) return Infinity;
  const maxPool = tight.repeated + added.texts, widest = refBytes(Math.max(0, maxPool - 1));
  return tight.normalizedBytes + (tight.references * widest - tight.referenceBytes) + added.env + added.rows;
}

export class CapacityFastPath {
  constructor(service, { fullScanEvery = CAPACITY_FULL_SCAN_EVERY } = {}) {
    this.service = service; this.db = service.db; this.fullScanEvery = fullScanEvery;
    this.baseline = null; this.session = null; this.disabled = false;
    this.stats = { accepted: 0, declined: 0, rebuilds: 0, mismatches: 0, lastDecline: null };
  }
  close() { try { this.session?.close(); } catch {} this.session = null; }
  _pragma(name) { return this.db.prepare('PRAGMA ' + name).get()[name]; }
  _tables() {
    const out = [];
    for (const { name } of this.db.prepare("SELECT name FROM sqlite_schema WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name").all()) {
      const info = this.db.prepare('PRAGMA table_info(' + quote(name) + ')').all(), columns = info.map(c => c.name);
      const pk = info.filter(c => Number(c.pk) > 0).sort((a, b) => Number(a.pk) - Number(b.pk)).map(c => c.name);
      if (!pk.length) decline('table without primary key: ' + name);
      const proof = columns.filter(c => (PROOF_COLUMNS[name] ?? []).includes(c));
      const cells = columns.map(column => { const f = quote(column); return 'json(CASE typeof(' + f + ") WHEN 'null' THEN 'null' WHEN 'text' THEN json_array('u',hex(CAST(" + f + " AS BLOB))) WHEN 'integer' THEN json_array('i',CAST(" + f + " AS TEXT)) WHEN 'real' THEN json_array('r',printf('%!.17g'," + f + ")) WHEN 'blob' THEN json_array('b',hex(" + f + ')) ELSE NULL END)'; });
      const reals = columns.map((c, i) => "CASE WHEN typeof(" + quote(c) + ")='real' THEN " + quote(c) + ' ELSE NULL END AS r' + i);
      const ordinary = columns.filter(c => !proof.includes(c)).map(c => 'COALESCE(length(CAST(' + quote(c) + ' AS BLOB)),0)').join('+') || '0';
      const raw = columns.map(c => 'COALESCE(length(CAST(' + quote(c) + ' AS BLOB)),0)').join('+') || '0';
      const select = 'SELECT ' + [...pk.map((c, i) => quote(c) + ' AS k' + i), 'json_array(' + cells.join(',') + ') AS cells', ...reals, '(' + raw + ') AS raw', '(' + ordinary + ') AS ordinary', ...proof.map((c, i) => quote(c) + ' AS p' + i)].join(',') + ' FROM ' + quote(name);
      const one = this.db.prepare(select + ' WHERE ' + pk.map(c => quote(c) + '=?').join(' AND '));
      const nulls = this.db.prepare('SELECT 1 AS x FROM ' + quote(name) + ' WHERE ' + pk.map(c => quote(c) + ' IS NULL').join(' OR ') + ' LIMIT 1');
      for (const st of [one]) st.setReadBigInts(true);
      out.push({ name, columns, pk, proof, select, one, nulls });
    }
    return out;
  }
  _metric(t, row) {
    const cells = JSON.parse(row.cells).map((cell, index) => {
      if (Array.isArray(cell) && cell[0] === 'r') { if (!realSyntax(cell[1]) || !Object.is(Number(cell[1]), Number(row['r' + index]))) decline('non-exact REAL'); return cell; }
      if (!Array.isArray(cell) || cell[0] !== 'u') return cell;
      try { return STRICT_UTF8.decode(Buffer.from(cell[1], 'hex')); } catch { decline('invalid UTF-8'); }
    });
    let logical = Number(row.ordinary), refs = 0;
    t.proof.forEach((_, i) => { const v = row['p' + i]; if (v === null) return; if (typeof v !== 'string') decline('non-text proof field'); const ref = proofReference(v); if (ref) { refs++; logical += ref.bytes; } else logical += Buffer.byteLength(v, 'utf8'); });
    let texts = 0; for (const cell of cells) if (typeof cell === 'string') texts++;
    return { env: Buffer.byteLength(JSON.stringify(cells), 'utf8'), raw: Number(row.raw), logical: t.name === 'proof_objects' ? 0 : logical, refs, texts, cells };
  }
  _keyOf(t, row) { const values = t.pk.map((_, i) => row['k' + i]); return JSON.stringify(values, (_, x) => typeof x === 'bigint' ? 'i' + x : x instanceof Uint8Array ? 'b' + Buffer.from(x).toString('hex') : x); }
  _totals(baseline, added = { env: 0, rows: 0, texts: 0 }) {
    let rows = 0, raw = 0, env = 0, logical = 0, separators = 0;
    for (const t of baseline.tables) { const s = baseline.sums.get(t.name); rows += s.rows; raw += s.raw; env += s.env; logical += s.logical; separators += Math.max(0, s.rows - 1); }
    const inline = baseline.headerBytes + env + separators;
    return { rows, raw, upper: Math.min(inline, tightUpper(baseline, added)), inline, logical };
  }
  /** Full rebuild outside a transaction; compares the incremental cache with a fresh full count. */
  rebuild() {
    if (this.disabled || this.db.isTransaction) return;
    const previous = this.baseline; this.baseline = null; this.close();
    this.session = this.db.createSession();
    try {
      this.db.exec('BEGIN');
      try {
        const full = this.service._cashflowVerificationBudget();
        const tables = this._tables(), rows = new Map(), sums = new Map(), frequencies = new Map();
        for (const t of tables) {
          const map = new Map(), sum = { rows: 0, raw: 0, env: 0, logical: 0 };
          const st = this.db.prepare(t.select); st.setReadBigInts(true);
          for (const row of st.iterate()) { const m = this._metric(t, row); for (const cell of m.cells) if (typeof cell === 'string') frequencies.set(cell, (frequencies.get(cell) ?? 0) + 1); delete m.cells; map.set(this._keyOf(t, row), m); sum.rows++; sum.raw += m.raw; sum.env += m.env; sum.logical += m.logical; }
          rows.set(t.name, map); sums.set(t.name, sum);
        }
        const headerBytes = Buffer.byteLength(JSON.stringify({ format: VERIFICATION_ENVELOPE_V2, schemaVersion: full.schemaVersion, textPool: [], tables: tables.map(t => ({ name: t.name, columns: t.columns, rows: [] })) }), 'utf8');
        const baseline = { tables, rows, sums, headerBytes, proofWork: full.proofWork, dataVersion: this._pragma('data_version'), schemaCookie: this._pragma('schema_version'), writes: 0, tight: tightBound(full, frequencies), since: { env: 0, rows: 0, texts: 0 } };
        frequencies.clear();
        const fresh = this._totals(baseline);
        if (fresh.rows !== full.registeredRows || fresh.raw !== full.rawBytes || fresh.inline < full.normalizedBytes || fresh.logical !== full.proofWork.logicalBytes) decline('fresh counters differ from full scan');
        if (previous) { const old = this._totals(previous); if (old.rows !== fresh.rows || old.raw !== fresh.raw || old.inline !== fresh.inline || old.logical !== fresh.logical) { this.stats.mismatches++; this.disabled = true; this.mismatch = { incremental: old, full: fresh }; } }
        this.db.exec('COMMIT');
        if (!this.disabled) { this.baseline = baseline; this.stats.rebuilds++; }
        else this._auditMismatch();
      } catch (error) { if (this.db.isTransaction) this.db.exec('ROLLBACK'); throw error; }
    } catch (error) { this.baseline = null; this.close(); this.stats.lastDecline = String(error?.message ?? error); }
  }
  _delta(baseline) {
    if (this.disabled || !baseline || !this.session) decline('no baseline');
    if (this._pragma('data_version') !== baseline.dataVersion) decline('another connection changed the database');
    if (this._pragma('schema_version') !== baseline.schemaCookie) decline('schema changed');
    const changes = changedKeys(this.session.changeset()), sums = new Map(), updates = [], added = { env: 0, rows: 0, texts: 0 };
    for (const [name, { keys }] of changes) {
      const t = baseline.tables.find(x => x.name === name); if (!t) decline('unknown table ' + name);
      if (name === 'proof_objects') decline('pooled proof object changed');
      const sum = { ...baseline.sums.get(name) }, map = baseline.rows.get(name);
      if (t.nulls.get()) decline('NULL primary key row in ' + name);
      for (const [key, values] of keys) {
        const old = map.get(key), row = t.one.get(...values), neu = row ? this._metric(t, row) : null;
        if (old?.refs || neu?.refs) decline('proof reference changed');
        for (const [m, sign] of [[old, -1], [neu, 1]]) if (m) { sum.rows += sign; sum.raw += sign * m.raw; sum.env += sign * m.env; sum.logical += sign * m.logical; }
        if (neu) { delete neu.cells; added.env += neu.env; added.rows++; added.texts += neu.texts; }
        updates.push([map, key, neu]);
      }
      sums.set(name, sum);
    }
    return { sums, updates, added };
  }
  /** Separate transaction after the read pass: the counter mismatch becomes a hash-chained audit event. */
  _auditMismatch() {
    const actor = this.lastActor; if (!actor) return;
    try { this.service._transaction(() => this.service._audit(actor.user, actor.companyId, 'capacity.counter-mismatch', 'capacity', 'fast-path', { incremental: this.mismatch.incremental, full: this.mismatch.full, action: 'fast path disabled; full scans only' })); this.stats.mismatchAudited = true; }
    catch (error) { this.stats.mismatchAuditError = String(error?.message ?? error); }
  }
  /** In the write transaction: true only when the full scan would certainly accept. */
  tryAccept() {
    try {
      if (this.service._proofStorageWritten) decline('pooled proof written');
      // Inline source-snapshot control writes (reconciliation, period review) always keep the full guard.
      if (this.service._sourceContractWritten) decline('source snapshot contract written');
      if (!verifySchema(this.db, { version: SCHEMA_VERSION }).ok) decline('schema verification');
      const baseline = this.baseline, { sums, added } = this._delta(baseline);
      const since = baseline.since, totals = this._totals({ ...baseline, sums: new Map([...baseline.sums, ...sums]) }, { env: since.env + added.env, rows: since.rows + added.rows, texts: since.texts + added.texts }), cap = CAPACITY_FAST_PATH_MARGIN;
      if (totals.rows > cap * MAX_ROWS || totals.raw > cap * MAX_BYTES || totals.upper > cap * MAX_BYTES || totals.logical > cap * MAX_BYTES) decline('within 10 % of a limit');
      if (baseline.proofWork.uniqueExpandedBytes > cap * MAX_BYTES || baseline.proofWork.referenceFanoutBytes > cap * MAX_BYTES) decline('proof work near limit');
      this.stats.accepted++; return true;
    } catch (error) { if (!(error instanceof Decline)) throw error; this.stats.declined++; this.stats.lastDecline = error.message; return false; }
  }
  /** After a committed command: fold committed changes in, or rebuild every N writes. */
  afterCommit(actor) {
    if (actor) this.lastActor = actor;
    if (this.disabled || this.db.isTransaction) return;
    const baseline = this.baseline;
    if (baseline) {
      try {
        const { sums, updates, added } = this._delta(baseline);
        for (const [name, sum] of sums) baseline.sums.set(name, sum);
        for (const k of ['env', 'rows', 'texts']) baseline.since[k] += added[k];
        for (const [map, key, neu] of updates) neu ? map.set(key, neu) : map.delete(key);
        this.close(); this.session = this.db.createSession(); baseline.writes++;
        if (baseline.writes < this.fullScanEvery) return;
      } catch (error) { if (!(error instanceof Decline)) throw error; this.stats.lastDecline = error.message; this.baseline = null; this.rebuild(); return; }
    }
    this.rebuild();
  }
}
