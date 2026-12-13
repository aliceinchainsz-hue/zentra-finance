/** Exact fixed-point arithmetic. No financial value passes through Number. */
export const MONEY_MAX = 9223372036854775807n;

function invalid(message) {
  const error = new Error(message);
  error.code = 'VALIDATION';
  error.status = 400;
  return error;
}

function checkedScale(scale) {
  if (!Number.isInteger(scale) || scale < 0 || scale > 18) {
    throw invalid('Decimal scale must be an integer from 0 to 18.');
  }
  return scale;
}

function bounded(value, label = 'value') {
  if (typeof value !== 'bigint' || value > MONEY_MAX || value < -MONEY_MAX) {
    throw invalid(`${label} is outside the supported amount range.`);
  }
  return value;
}

/** Parse an exact nonnegative decimal string into its scaled integer. */
export function parseFixed(value, scale, { positive = false, nonnegative = false, label = 'value' } = {}) {
  checkedScale(scale);
  if (typeof value !== 'string' || value.length === 0 || value.length > 64 || !/^\d+(?:\.\d+)?$/.test(value)) {
    throw invalid(`${label} must be a nonnegative decimal string.`);
  }
  const [whole, fraction = ''] = value.split('.');
  if (fraction.length > scale) {
    throw invalid(`${label} supports at most ${scale} decimal places.`);
  }
  const digits = `${whole}${fraction.padEnd(scale, '0')}`.replace(/^0+(?=\d)/, '');
  if (digits.length > 19) {
    throw invalid(`${label} is outside the supported amount range.`);
  }
  const amount = bounded(BigInt(digits), label);
  if ((positive && amount <= 0n) || (nonnegative && amount < 0n)) {
    throw invalid(`${label} must be ${positive ? 'positive' : 'nonnegative'}.`);
  }
  return amount;
}

/** Format any BigInt, including unbounded report aggregates, without floating-point conversion. */
export function formatFixed(value, scale = 2) {
  checkedScale(scale);
  if (typeof value !== 'bigint') {
    throw invalid('Formatted amount must be a BigInt.');
  }
  const negative = value < 0n;
  const digits = (negative ? -value : value).toString().padStart(scale + 1, '0');
  const formatted = scale === 0 ? digits : `${digits.slice(0, -scale)}.${digits.slice(-scale)}`;
  return `${negative ? '-' : ''}${formatted}`;
}

export function money(value, options) {
  return parseFixed(value, 2, options);
}

/** Enforce the storage limit on operands and every accumulated balance. */
export function addBounded(...values) {
  let total = 0n;
  for (const value of values) {
    total = bounded(total + bounded(value));
  }
  return total;
}

/** Round a nonnegative rational number to the nearest integer, with ties rounding up. */
export function roundHalfUp(numerator, denominator) {
  if (typeof numerator !== 'bigint' || typeof denominator !== 'bigint' || numerator < 0n || denominator <= 0n) {
    throw invalid('Rounding requires a nonnegative integer numerator and a positive integer denominator.');
  }
  const quotient = numerator / denominator;
  const remainder = numerator % denominator;
  return quotient + (remainder * 2n >= denominator ? 1n : 0n);
}

/** Calculate invoice lines in cents, rounding net and tax once for each line. */
export function calculateLines(inputLines) {
  if (!Array.isArray(inputLines) || inputLines.length === 0 || inputLines.length > 100) {
    throw invalid('A transaction requires between 1 and 100 lines.');
  }
  let net = 0n;
  let tax = 0n;
  let total = 0n;
  const lines = inputLines.map((line, index) => {
    const label = `Line ${index + 1}`;
    if (line === null || typeof line !== 'object' || Array.isArray(line)) {
      throw invalid(`${label} must be an object.`);
    }
    if (typeof line.description !== 'string' || !line.description.isWellFormed() || /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/u.test(line.description) || line.description.trim().length === 0 || line.description.length > 200) {
      throw invalid(`${label} description must contain between 1 and 200 characters.`);
    }
    const quantity = parseFixed(line.quantity, 3, { positive: true, label: `${label} quantity` });
    const unitPrice = parseFixed(line.unitPrice, 4, { nonnegative: true, label: `${label} unit price` });
    const taxRate = parseFixed(line.taxRate ?? '0', 2, { nonnegative: true, label: `${label} tax rate` });
    if (taxRate > 10000n) {
      throw invalid(`${label} tax rate cannot exceed 100 percent.`);
    }
    const lineNet = bounded(roundHalfUp(quantity * unitPrice, 100000n), `${label} net amount`);
    const lineTax = bounded(roundHalfUp(lineNet * taxRate, 10000n), `${label} tax amount`);
    const lineTotal = addBounded(lineNet, lineTax);
    net = addBounded(net, lineNet);
    tax = addBounded(tax, lineTax);
    total = addBounded(total, lineTotal);
    return {
      description: line.description.trim(),
      quantity: formatFixed(quantity, 3),
      unitPrice: formatFixed(unitPrice, 4),
      taxRate: formatFixed(taxRate, 2),
      net: lineNet,
      tax: lineTax,
      total: lineTotal,
    };
  });
  if (total <= 0n) {
    throw invalid('Transaction total must be positive.');
  }
  return { lines, net, tax, total };
}
