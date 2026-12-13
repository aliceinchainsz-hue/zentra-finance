// Money lint: financial values must stay exact decimal strings / scaled BigInt. Converting a money-named
// value with Number()/parseFloat()/parseInt() is refused unless the line carries 'money-lint-allow: <reason>'
// or its file:line is listed in MONEY_LINT_ALLOW (keep this list short and reviewed).
// Math.round() and .toFixed() are refused everywhere in src/ and public/: rounding must use the exact
// decimal helpers in src/core/money.mjs.
export const MONEY_LINT_ALLOW = new Set([]);
const MONEY_NAMES = 'amount|price|unitPrice|unit_price|total|net|tax|taxRate|tax_rate|balance|debit|credit|money|cents|declaredBalance';
const MONEY_CALL = new RegExp('\\b(?:Number|parseFloat|parseInt)\\s*\\([^)]*\\b(?:' + MONEY_NAMES + ')\\b', 'u');
export function moneyLintViolations(source, file = '<source>') {
  const found = [];
  source.split(/\r?\n/u).forEach((line, index) => {
    const location = file + ':' + (index + 1);
    if (/money-lint-allow:\s*\S/u.test(line) || MONEY_LINT_ALLOW.has(location)) return;
    if (/\bparseFloat\s*\(/u.test(line) || MONEY_CALL.test(line) || /\bMath\.round\s*\(|\.toFixed\s*\(/u.test(line)) found.push(location);
  });
  return found;
}
