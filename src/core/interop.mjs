/**
 * Zentra interop format v1 — loosely coupled product / sales-document exchange
 * (for example with Zentra Inventory). Pure functions only: nothing here writes
 * to the database. Money is handled as exact decimal strings and scaled BigInt;
 * no value passes through Number. Specification: docs/INTEROP_FORMAT.md.
 */
import { parseFixed, calculateLines } from './money.mjs';
import { isValidGtin } from './gtin.mjs';
import { createHash } from 'node:crypto';

export const INTEROP_FORMAT = 'zentra-interop';
export const INTEROP_VERSION = 1;
export const INTEROP_MAX_PRODUCTS = 10000;
export const INTEROP_MAX_DOCUMENTS = 10000;
export const INTEROP_MAX_LINES = 200;
export const PRODUCT_CSV_HEADER = Object.freeze(['code', 'name', 'unit']);
export const PRODUCT_CSV_HEADER_BARCODE = Object.freeze(['code', 'name', 'unit', 'barcode']);
export const SALES_CSV_HEADER = Object.freeze(['documentNumber', 'date', 'partyCode', 'currency', 'lineNo', 'productCode', 'description', 'quantity', 'unitPrice', 'taxRate', 'net', 'tax', 'total']);

const SCALE = Object.freeze({ quantity: 3, unitPrice: 4, taxRate: 2, amount: 2 });
const invalid = (message, path) => Object.assign(new Error(`${path}: ${message}`), { code: 'INTEROP_INVALID', status: 400, path });
const own = (value, keys, path, optional = []) => {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw invalid('must be a JSON object', path);
  for (const key of Object.keys(value)) if (!keys.includes(key) && !optional.includes(key)) throw invalid(`unknown field "${key}"`, path);
  for (const key of keys) if (!Object.hasOwn(value, key)) throw invalid(`missing field "${key}"`, path);
};
const text = (value, path, max = 200, pattern = null) => {
  if (typeof value !== 'string' || !value.isWellFormed() || value.trim() !== value || value.length < 1 || value.length > max || /[\u0000-\u001f\u007f]/u.test(value)) throw invalid(`must be a trimmed 1-${max} character string without control characters`, path);
  if (pattern && !pattern.test(value)) throw invalid('has an invalid format', path);
  // Spreadsheet formula injection guard for free-text cells exchanged as CSV.
  if (/^[=+@]/u.test(value)) throw invalid('must not start with =, + or @', path);
  return value;
};
const CODE = /^[A-Za-z0-9][A-Za-z0-9._\-/]{0,63}$/u;
const isoDate = (value, path) => {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/u.test(value) || new Date(value + 'T00:00:00Z').toISOString().slice(0, 10) !== value) throw invalid('must be a real ISO date (YYYY-MM-DD)', path);
  return value;
};
const decimal = (value, scale, path, opts = {}) => {
  try { return parseFixed(value, scale, { label: path, ...opts }); }
  catch { throw invalid(`must be a nonnegative decimal string with at most ${scale} decimals`, path); }
};
export const formatFixed = (scaled, scale) => {
  const negative = scaled < 0n, digits = (negative ? -scaled : scaled).toString().padStart(scale + 1, '0');
  return (negative ? '-' : '') + (scale ? digits.slice(0, -scale) + '.' + digits.slice(-scale) : digits);
};

/** Strictly validate a v1 bundle. Returns a normalized deep copy; throws INTEROP_INVALID. */
export function validateInteropBundle(bundle) {
  own(bundle, ['format', 'version', 'products', 'salesDocuments'], '$', ['generatedAt', 'source']);
  if (bundle.format !== INTEROP_FORMAT) throw invalid(`must be "${INTEROP_FORMAT}"`, '$.format');
  if (bundle.version !== INTEROP_VERSION) throw invalid(`unsupported version; this reader supports ${INTEROP_VERSION}`, '$.version');
  if (bundle.generatedAt !== undefined && (typeof bundle.generatedAt !== 'string' || Number.isNaN(Date.parse(bundle.generatedAt)))) throw invalid('must be an ISO timestamp', '$.generatedAt');
  if (bundle.source !== undefined) text(bundle.source, '$.source', 100);
  if (!Array.isArray(bundle.products) || bundle.products.length > INTEROP_MAX_PRODUCTS) throw invalid(`must be an array of at most ${INTEROP_MAX_PRODUCTS}`, '$.products');
  if (!Array.isArray(bundle.salesDocuments) || bundle.salesDocuments.length > INTEROP_MAX_DOCUMENTS) throw invalid(`must be an array of at most ${INTEROP_MAX_DOCUMENTS}`, '$.salesDocuments');
  const codes = new Set(), barcodes = new Set();
  const products = bundle.products.map((product, i) => {
    const path = `$.products[${i}]`; own(product, ['code', 'name', 'unit'], path, ['barcode']);
    const code = text(product.code, path + '.code', 64, CODE);
    if (codes.has(code)) throw invalid('duplicate product code', path + '.code'); codes.add(code);
    let barcode = null;
    if (product.barcode !== undefined && product.barcode !== null) {
      if (!isValidGtin(product.barcode)) throw invalid('must be a valid GTIN-8/12/13/14 string (GS1 check digit)', path + '.barcode');
      if (barcodes.has(product.barcode)) throw invalid('duplicate barcode', path + '.barcode'); barcodes.add(product.barcode); barcode = product.barcode;
    }
    return { code, name: text(product.name, path + '.name', 200), unit: text(product.unit, path + '.unit', 20), ...(barcode ? { barcode } : {}) };
  });
  const numbers = new Set();
  const salesDocuments = bundle.salesDocuments.map((doc, d) => {
    const path = `$.salesDocuments[${d}]`; own(doc, ['number', 'date', 'partyCode', 'currency', 'lines', 'net', 'tax', 'total'], path, ['partyName']);
    const number = text(doc.number, path + '.number', 64, CODE);
    if (numbers.has(number)) throw invalid('duplicate document number', path + '.number'); numbers.add(number);
    if (doc.currency !== 'TRY') throw invalid('only TRY is supported in v1', path + '.currency');
    if (!Array.isArray(doc.lines) || doc.lines.length < 1 || doc.lines.length > INTEROP_MAX_LINES) throw invalid(`must contain 1-${INTEROP_MAX_LINES} lines`, path + '.lines');
    let net = 0n, tax = 0n, total = 0n;
    const lines = doc.lines.map((line, l) => {
      const lp = `${path}.lines[${l}]`; own(line, ['lineNo', 'description', 'quantity', 'unitPrice', 'taxRate', 'net', 'tax', 'total'], lp, ['productCode']);
      if (line.lineNo !== l + 1) throw invalid(`must be ${l + 1} (1-based, consecutive)`, lp + '.lineNo');
      let productCode = null;
      if (line.productCode !== undefined && line.productCode !== null) { productCode = text(line.productCode, lp + '.productCode', 64, CODE); if (!codes.has(productCode)) throw invalid('refers to a product not present in $.products', lp + '.productCode'); }
      const q = decimal(line.quantity, SCALE.quantity, lp + '.quantity', { positive: true });
      const p = decimal(line.unitPrice, SCALE.unitPrice, lp + '.unitPrice');
      const r = decimal(line.taxRate, SCALE.taxRate, lp + '.taxRate');
      if (r > 10000n) throw invalid('must be at most 100.00', lp + '.taxRate');
      const ln = decimal(line.net, SCALE.amount, lp + '.net'), lt = decimal(line.tax, SCALE.amount, lp + '.tax'), lg = decimal(line.total, SCALE.amount, lp + '.total');
      if (ln + lt !== lg) throw invalid('total must equal net + tax exactly', lp + '.total');
      net += ln; tax += lt; total += lg;
      return { lineNo: l + 1, ...(productCode ? { productCode } : {}), description: text(line.description, lp + '.description', 200), quantity: formatFixed(q, 3), unitPrice: formatFixed(p, 4), taxRate: formatFixed(r, 2), net: formatFixed(ln, 2), tax: formatFixed(lt, 2), total: formatFixed(lg, 2) };
    });
    const dn = decimal(doc.net, 2, path + '.net'), dt = decimal(doc.tax, 2, path + '.tax'), dg = decimal(doc.total, 2, path + '.total', { positive: true });
    if (dn !== net || dt !== tax || dg !== total || dn + dt !== dg) throw invalid('document net/tax/total must equal the exact sum of its lines', path);
    const partyName = doc.partyName === undefined || doc.partyName === null ? null : text(doc.partyName, path + '.partyName', 160);
    return { number, date: isoDate(doc.date, path + '.date'), partyCode: text(doc.partyCode, path + '.partyCode', 64, CODE), ...(partyName ? { partyName } : {}), currency: 'TRY', lines, net: formatFixed(dn, 2), tax: formatFixed(dt, 2), total: formatFixed(dg, 2) };
  });
  return { format: INTEROP_FORMAT, version: INTEROP_VERSION, ...(bundle.generatedAt ? { generatedAt: bundle.generatedAt } : {}), ...(bundle.source ? { source: bundle.source } : {}), products, salesDocuments };
}

/** Read-only export of one company's products and posted sale documents. */
export function exportInteropBundle(service, user, companyId, { generatedAt = new Date().toISOString() } = {}) {
  return service._readTransaction(() => {
    service._authorize(user, companyId);
    const products = service._all('SELECT code,name,unit,barcode FROM products WHERE company_id=? ORDER BY code', companyId).map(p => ({ code: p.code, name: p.name, unit: p.unit, ...(p.barcode ? { barcode: p.barcode } : {}) }));
    const docs = service._all("SELECT d.id,d.number,d.date,d.net,d.tax,d.total,p.code AS party_code FROM documents d JOIN parties p ON p.id=d.party_id AND p.company_id=d.company_id WHERE d.company_id=? AND d.kind='sale' AND d.status='posted' ORDER BY d.date,d.number", companyId);
    const salesDocuments = docs.map(doc => ({
      number: doc.number, date: doc.date, partyCode: doc.party_code, currency: 'TRY',
      lines: service._all('SELECT l.line_no,l.description,l.quantity,l.unit_price,l.tax_rate,l.net,l.tax,l.total,pr.code AS product_code FROM document_lines l LEFT JOIN products pr ON pr.id=l.product_id WHERE l.document_id=? ORDER BY l.line_no', doc.id).map(l => ({
        lineNo: Number(l.line_no), ...(l.product_code ? { productCode: l.product_code } : {}), description: l.description,
        quantity: formatFixed(parseFixed(l.quantity, 3), 3), unitPrice: formatFixed(parseFixed(l.unit_price, 4), 4), taxRate: formatFixed(parseFixed(l.tax_rate, 2), 2),
        net: formatFixed(BigInt(l.net), 2), tax: formatFixed(BigInt(l.tax), 2), total: formatFixed(BigInt(l.total), 2) })),
      net: formatFixed(BigInt(doc.net), 2), tax: formatFixed(BigInt(doc.tax), 2), total: formatFixed(BigInt(doc.total), 2),
    }));
    return validateInteropBundle({ format: INTEROP_FORMAT, version: INTEROP_VERSION, generatedAt, source: 'zentra-finance', products, salesDocuments });
  });
}

// ---- CSV (RFC 4180, UTF-8, comma, CRLF, header row required) ----
const csvCell = value => '"' + String(value ?? '').replaceAll('"', '""') + '"';
export function toCsv(header, rows) { return [header, ...rows].map(row => row.map(csvCell).join(',')).join('\r\n') + '\r\n'; }
export function parseCsv(input) {
  if (typeof input !== 'string') throw invalid('CSV must be a string', 'csv');
  const s = input.startsWith('\uFEFF') ? input.slice(1) : input, rows = []; let row = [], cell = '', i = 0, quoted = false, started = false;
  while (i < s.length) {
    const ch = s[i];
    if (quoted) { if (ch === '"') { if (s[i + 1] === '"') { cell += '"'; i += 2; continue; } quoted = false; i++; continue; } cell += ch; i++; continue; }
    if (ch === '"' && !started) { quoted = true; started = true; i++; continue; }
    if (ch === '"') throw invalid(`unexpected quote in row ${rows.length + 1}`, 'csv');
    if (ch === ',') { row.push(cell); cell = ''; started = false; i++; continue; }
    if (ch === '\r' || ch === '\n') { row.push(cell); rows.push(row); row = []; cell = ''; started = false; i += ch === '\r' && s[i + 1] === '\n' ? 2 : 1; continue; }
    cell += ch; started = true; i++;
  }
  if (quoted) throw invalid('unterminated quoted cell', 'csv');
  if (started || cell || row.length) { row.push(cell); rows.push(row); }
  return rows;
}
const csvRecords = (input, header) => {
  const [head, ...rows] = parseCsv(input);
  if (!head || head.join(',') !== header.join(',')) throw invalid(`header must be exactly: ${header.join(',')}`, 'csv[1]');
  return rows.map((row, i) => { if (row.length !== header.length) throw invalid(`expected ${header.length} cells`, `csv[${i + 2}]`); return Object.fromEntries(header.map((key, k) => [key, row[k]])); });
};
export function productsToCsv(bundle) { const b = validateInteropBundle(bundle), header = b.products.some(p => p.barcode) ? PRODUCT_CSV_HEADER_BARCODE : PRODUCT_CSV_HEADER; return toCsv(header, b.products.map(p => header.map(k => p[k] ?? ''))); }
export function salesToCsv(bundle) {
  const b = validateInteropBundle(bundle);
  return toCsv(SALES_CSV_HEADER, b.salesDocuments.flatMap(d => d.lines.map(l => [d.number, d.date, d.partyCode, d.currency, l.lineNo, l.productCode ?? '', l.description, l.quantity, l.unitPrice, l.taxRate, l.net, l.tax, l.total])));
}
/** Build and validate a bundle from the two CSV files. Document totals are the exact sum of lines. */
export function bundleFromCsv({ productsCsv, salesCsv, source }) {
  const productHeader = (parseCsv(productsCsv)[0] ?? []).length === 4 ? PRODUCT_CSV_HEADER_BARCODE : PRODUCT_CSV_HEADER;
  const products = csvRecords(productsCsv, productHeader).map(p => p.barcode ? p : { code: p.code, name: p.name, unit: p.unit }), byNumber = new Map();
  for (const r of csvRecords(salesCsv, SALES_CSV_HEADER)) {
    let doc = byNumber.get(r.documentNumber);
    if (!doc) { doc = { number: r.documentNumber, date: r.date, partyCode: r.partyCode, currency: r.currency, lines: [] }; byNumber.set(r.documentNumber, doc); }
    else if (doc.date !== r.date || doc.partyCode !== r.partyCode || doc.currency !== r.currency) throw invalid('date/partyCode/currency differ between lines of one document', 'csv:' + r.documentNumber);
    if (!/^[1-9]\d{0,3}$/u.test(r.lineNo)) throw invalid('lineNo must be a positive integer', 'csv:' + r.documentNumber);
    doc.lines.push({ lineNo: Number(r.lineNo), ...(r.productCode ? { productCode: r.productCode } : {}), description: r.description, quantity: r.quantity, unitPrice: r.unitPrice, taxRate: r.taxRate, net: r.net, tax: r.tax, total: r.total });
  }
  const sum = (lines, key) => { let n = 0n; for (const l of lines) n += decimal(l[key], 2, 'csv.' + key); return formatFixed(n, 2); };
  const salesDocuments = [...byNumber.values()].map(d => ({ ...d, net: sum(d.lines, 'net'), tax: sum(d.lines, 'tax'), total: sum(d.lines, 'total') }));
  return validateInteropBundle({ format: INTEROP_FORMAT, version: INTEROP_VERSION, ...(source ? { source } : {}), products, salesDocuments });
}

// ---- Import (dry-run preview, then confirmed idempotent apply) ----
const digestOf = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const fold = value => value.normalize('NFC').toLocaleLowerCase('tr-TR').replace(/\s+/gu, ' ').trim();

/**
 * Product matching rule (schema v10): barcode (stored, unique per company) > code (SKU) exact >
 * name (case/space-insensitive, Turkish locale). A barcode that belongs to another product than the
 * code, or a code whose product carries a different barcode, is a conflict; a name that matches more
 * than one product is ambiguous. Both stop the whole import. Unmatched products are planned for creation.
 */
export function previewInteropImport(service, user, companyId, bundle, options = {}) {
  const valid = validateInteropBundle(bundle);
  if (!options || typeof options !== 'object' || Array.isArray(options) || Object.keys(options).some(k => !['createMissingParties', 'requireStock'].includes(k)) || Object.values(options).some(v => typeof v !== 'boolean')) throw Object.assign(new Error('Seçenekler yalnız createMissingParties/requireStock (boolean) olabilir.'), { code: 'VALIDATION', status: 400 });
  const opts = { createMissingParties: options.createMissingParties === true, requireStock: options.requireStock === true };
  return service._readTransaction(() => {
    service._authorize(user, companyId, ['admin', 'accountant']);
    const existing = service._all('SELECT id,code,name,unit,barcode FROM products WHERE company_id=? ORDER BY code', companyId);
    const byCode = new Map(existing.map(p => [p.code, p])), byBarcode = new Map(existing.filter(p => p.barcode).map(p => [p.barcode, p])), byName = new Map();
    for (const p of existing) { const k = fold(p.name); byName.set(k, [...(byName.get(k) ?? []), p]); }
    const products = valid.products.map(p => {
      const code = byCode.get(p.code), barcode = p.barcode ? byBarcode.get(p.barcode) : null;
      if (barcode) {
        if (code && code.id !== barcode.id) return { code: p.code, action: 'conflict', rule: 'barcode', candidates: [barcode.code, code.code], reason: `Barkod ${p.barcode} mevcut ${barcode.code} ürününe ait, ürün kodu ${p.code} ise başka bir ürüne; içe aktarma durduruldu.` };
        return { code: p.code, action: 'match', rule: 'barcode', productId: barcode.id };
      }
      if (code) {
        if (p.barcode && code.barcode && code.barcode !== p.barcode) return { code: p.code, action: 'conflict', rule: 'code', candidates: [code.code], reason: `Ürün ${p.code} kayıtlı barkodu ${code.barcode} taşıyor, pakette ${p.barcode} geliyor; içe aktarma durduruldu.` };
        return { code: p.code, action: 'match', rule: 'code', productId: code.id };
      }
      const named = byName.get(fold(p.name)) ?? [];
      if (named.length === 1) return { code: p.code, action: 'match', rule: 'name', productId: named[0].id };
      if (named.length > 1) return { code: p.code, action: 'ambiguous', rule: 'name', candidates: named.map(n => n.code), reason: 'Ad birden fazla ürünle eşleşiyor; içe aktarma durduruldu.' };
      return { code: p.code, action: 'create', name: p.name, unit: p.unit, ...(p.barcode ? { barcode: p.barcode } : {}) };
    });
    const ambiguous = products.some(p => p.action === 'ambiguous' || p.action === 'conflict');
    // Stock: Finance posts sale invoices without consuming stock (delivery is a separate movement),
    // so a shortfall is a warning unless requireStock is set, in which case the document is rejected.
    const productOf = new Map(products.map(p => [p.code, p])), available = new Map();
    const availableFor = productId => { if (!available.has(productId)) available.set(productId, service._stockState(companyId, productId).quantity); return available.get(productId); };
    const requested = new Map();
    for (const d of valid.salesDocuments) for (const l of d.lines) if (l.productCode) requested.set(l.productCode, (requested.get(l.productCode) ?? 0n) + parseFixed(l.quantity, 3));
    const stock = [...requested].map(([code, quantity]) => { const p = productOf.get(code), have = p?.action === 'match' ? availableFor(p.productId) : 0n; return { code, requested: formatFixed(quantity, 3), available: formatFixed(have, 3), shortfall: quantity > have ? formatFixed(quantity - have, 3) : '0.000' }; });
    const short = new Map(stock.filter(x => x.shortfall !== '0.000').map(x => [x.code, x]));
    const shortfallFor = d => d.lines.filter(l => l.productCode && short.has(l.productCode)).map(l => `${l.productCode} (eksik ${short.get(l.productCode).shortfall})`).join(', ');
    const documents = valid.salesDocuments.map(d => {
      const base = { number: d.number, date: d.date, total: d.total };
      if (service._get("SELECT id FROM documents WHERE company_id=? AND number=?", companyId, d.number)) return { ...base, action: 'skip', reason: 'Bu belge numarası zaten kayıtlı.' };
      const party = service._get('SELECT id,kind FROM parties WHERE company_id=? AND code=?', companyId, d.partyCode);
      if (!party && !opts.createMissingParties) return { ...base, action: 'reject', reason: `Cari kodu bulunamadı: ${d.partyCode}. Önce cariyi oluşturun veya cari oluşturmayı açıkça onaylayın (createMissingParties).` };
      if (party?.kind === 'supplier') return { ...base, action: 'reject', reason: 'Cari türü satış belgesiyle uyumlu değil.' };
      let calc;
      try { calc = calculateLines(d.lines.map(l => ({ description: l.description, quantity: l.quantity, unitPrice: l.unitPrice, taxRate: l.taxRate }))); }
      catch (error) { return { ...base, action: 'reject', reason: 'Satırlar hesaplanamadı: ' + error.message }; }
      const finance = { net: formatFixed(calc.net, 2), tax: formatFixed(calc.tax, 2), total: formatFixed(calc.total, 2) };
      if (finance.net !== d.net || finance.tax !== d.tax || finance.total !== d.total) return { ...base, action: 'reject', reason: `Tutarlar Zentra hesabıyla eşleşmiyor (beklenen ${finance.net}/${finance.tax}/${finance.total}).` };
      if (opts.requireStock && shortfallFor(d)) return { ...base, action: 'reject', reason: 'Stok yetersiz: ' + shortfallFor(d) };
      return { ...base, action: 'post', ...(party ? { partyId: party.id } : { createParty: { code: d.partyCode, name: d.partyName ?? d.partyCode } }) };
    });
    const plan = { format: 'zentra-interop-import-preview', version: 1, companyId, options: opts, bundleDigest: digestOf(valid), ambiguous, products, documents, stock,
      summary: { productsCreate: products.filter(p => p.action === 'create').length, productsMatch: products.filter(p => p.action === 'match').length, productsAmbiguous: products.filter(p => p.action === 'ambiguous').length, productsConflict: products.filter(p => p.action === 'conflict').length,
        documentsPost: documents.filter(d => d.action === 'post').length, documentsSkip: documents.filter(d => d.action === 'skip').length, documentsReject: documents.filter(d => d.action === 'reject').length, partiesCreate: new Set(documents.filter(d => d.createParty).map(d => d.createParty.code)).size, stockShortfalls: short.size } };
    return { ...plan, previewDigest: digestOf(plan) };
  });
}

/**
 * Apply a previously shown preview. The caller must send back previewDigest; if the profile or the
 * bundle changed since the preview, the digest differs and nothing is written. Every write goes
 * through service.command with a key derived from the bundle digest, so a retry is idempotent.
 */
export function applyInteropImport(service, user, companyId, bundle, expectedPreviewDigest, options = {}) {
  if (typeof expectedPreviewDigest !== 'string' || !/^[a-f0-9]{64}$/u.test(expectedPreviewDigest)) throw Object.assign(new Error('Önizleme özeti (expectedPreviewDigest) gerekli.'), { code: 'VALIDATION', status: 400 });
  const preview = previewInteropImport(service, user, companyId, bundle, options);
  if (preview.previewDigest !== expectedPreviewDigest) throw Object.assign(new Error('Önizlemeden sonra veri veya paket değişti. Yeniden önizleyin; hiçbir kayıt yazılmadı.'), { code: 'PREVIEW_STALE', status: 409 });
  if (preview.products.some(p => p.action === 'conflict')) throw Object.assign(new Error('Barkod/ürün kodu çakışması var; içe aktarma durduruldu, hiçbir kayıt yazılmadı.'), { code: 'INTEROP_BARCODE_CONFLICT', status: 409 });
  if (preview.ambiguous) throw Object.assign(new Error('Belirsiz ürün eşlemesi var; içe aktarma durduruldu.'), { code: 'INTEROP_AMBIGUOUS', status: 409 });
  const valid = validateInteropBundle(bundle), prefix = 'interop-' + preview.bundleDigest.slice(0, 24), productIds = new Map();
  for (const p of preview.products) {
    if (p.action === 'match') productIds.set(p.code, p.productId);
    else productIds.set(p.code, service.command(user, companyId, 'product.create', { code: p.code, name: p.name, unit: p.unit, ...(p.barcode ? { barcode: p.barcode } : {}) }, `${prefix}-p-${p.code}`.slice(0, 128)).id);
  }
  const partyIds = new Map();
  for (const plan of preview.documents) if (plan.createParty && !partyIds.has(plan.createParty.code))
    partyIds.set(plan.createParty.code, service.command(user, companyId, 'party.create', { code: plan.createParty.code, name: plan.createParty.name, kind: 'customer' }, `${prefix}-c-${plan.createParty.code}`.slice(0, 128)).id);
  const results = [];
  for (const [index, plan] of preview.documents.entries()) {
    if (plan.action !== 'post') { results.push({ number: plan.number, action: plan.action, reason: plan.reason }); continue; }
    const d = valid.salesDocuments[index];
    try {
      const posted = service.command(user, companyId, 'document.post', { kind: 'sale', number: d.number, partyId: plan.partyId ?? partyIds.get(plan.createParty.code), date: d.date, dueDate: d.date,
        lines: d.lines.map(l => ({ description: l.description, quantity: l.quantity, unitPrice: l.unitPrice, taxRate: l.taxRate, ...(l.productCode ? { productId: productIds.get(l.productCode) } : {}) })) }, `${prefix}-d-${d.number}`.slice(0, 128));
      results.push({ number: d.number, action: 'posted', documentId: posted.id });
    } catch (error) { results.push({ number: d.number, action: 'failed', code: error.code ?? 'FAILED', reason: error.message }); }
  }
  return { format: 'zentra-interop-import-result', version: 1, bundleDigest: preview.bundleDigest, products: preview.summary, documents: results };
}
