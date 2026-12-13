/** GTIN-8/12/13/14 (EAN-8, UPC-A, EAN-13, GTIN-14) with the GS1 mod-10 check digit. */
export const GTIN_LENGTHS = Object.freeze([8, 12, 13, 14]);
export function isValidGtin(value) {
  if (typeof value !== 'string' || !/^[0-9]+$/u.test(value) || !GTIN_LENGTHS.includes(value.length)) return false;
  let sum = 0;
  for (let i = value.length - 2, weight = 3; i >= 0; i--, weight = 4 - weight) sum += (value.charCodeAt(i) - 48) * weight;
  return (10 - (sum % 10)) % 10 === value.charCodeAt(value.length - 1) - 48;
}
export const GTIN_MESSAGE = 'Barkod 8, 12, 13 veya 14 haneli geçerli bir GTIN olmalı (son hane GS1 kontrol hanesi).';
