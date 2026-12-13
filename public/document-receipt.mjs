// Check a document creation receipt before the caller clears its draft/retry key.
// This mirrors the frozen TRY-LINE-HALF-UP-v1 outcome contract in core/money;
// the server still owns authorization, posting and the saved idempotent receipt.
const MAX = 9223372036854775807n;
const object = value => value !== null && typeof value === 'object' && !Array.isArray(value);
function bounded(value) {
  if (value < 0n || value > MAX) throw new Error('Unsupported amount');
  return value;
}
function decimal(value, scale) {
  if (typeof value !== 'string' || value.length === 0 || value.length > 64 || !/^\d+(?:\.\d+)?$/.test(value)) throw new Error('Invalid decimal');
  const [whole, fraction = ''] = value.split('.');
  if (fraction.length > scale) throw new Error('Unsupported precision');
  const digits = (whole + fraction.padEnd(scale, '0')).replace(/^0+(?=\d)/, '');
  if (digits.length > 19) throw new Error('Unsupported amount');
  return bounded(BigInt(digits));
}
function fixed(value, scale = 2) {
  const digits = value.toString().padStart(scale + 1, '0');
  return digits.slice(0, -scale) + '.' + digits.slice(-scale);
}
function round(numerator, denominator) {
  return bounded(numerator / denominator + (numerator % denominator * 2n >= denominator ? 1n : 0n));
}
function product(value) {
  if (value === undefined || value === null) return null;
  if (typeof value !== 'string' || value.length > 100 || !value.isWellFormed()
    || /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/u.test(value) || !value.trim()) throw new Error('Invalid product');
  return value.trim();
}
export function documentReceiptMatches(receipt, body) {
  try {
    if(typeof body?.invoiceUuid==='string'&&body.invoiceUuid.trim()&&receipt?.invoiceUuid!==body.invoiceUuid.trim().toUpperCase())return false;
    if (!object(receipt) || !object(body) || receipt.status !== 'posted' || receipt.currentStatus !== 'posted'
      || receipt.ruleVersion !== 'TRY-LINE-HALF-UP-v1' || receipt.currency !== 'TRY'
      || !Array.isArray(body.lines) || body.lines.length < 1 || body.lines.length > 100
      || !Array.isArray(receipt.lines) || receipt.lines.length !== body.lines.length) return false;
    let net = 0n, tax = 0n, total = 0n;
    for (let index = 0; index < body.lines.length; index++) {
      const input = body.lines[index], line = receipt.lines[index];
      if (!object(input) || !object(line) || typeof input.description !== 'string' || input.description.length > 200
        || !input.description.isWellFormed() || /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/u.test(input.description) || !input.description.trim()) return false;
      const quantity = decimal(input.quantity, 3), unitPrice = decimal(input.unitPrice, 4), taxRate = decimal(input.taxRate ?? '0', 2);
      if (quantity === 0n || taxRate > 10000n) return false;
      const lineNet = round(quantity * unitPrice, 100000n), lineTax = round(lineNet * taxRate, 10000n), lineTotal = bounded(lineNet + lineTax);
      if (line.description !== input.description.trim() || line.quantity !== fixed(quantity, 3)
        || line.unitPrice !== fixed(unitPrice, 4) || line.taxRate !== fixed(taxRate, 2) || line.productId !== product(input.productId)
        || line.net !== fixed(lineNet) || line.tax !== fixed(lineTax) || line.total !== fixed(lineTotal)
        || (Object.hasOwn(line, 'lineNo') && line.lineNo !== index + 1)) return false;
      net = bounded(net + lineNet); tax = bounded(tax + lineTax); total = bounded(total + lineTotal);
    }
    // POST replays the ORIGINAL creation receipt, even after later settlements
    // or reversals. Do not compare it with a fresh GET or a current balance.
    return total > 0n && receipt.net === fixed(net) && receipt.tax === fixed(tax)
      && receipt.total === fixed(total) && receipt.outstanding === fixed(total);
  } catch { return false; }
}
