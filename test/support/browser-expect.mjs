/**
 * Small local replacement for the expect/expect.poll subset the browser scripts use, on top of plain
 * playwright-core locators. Every matcher polls until it holds or the timeout (default 5 s) expires.
 */
import { isDeepStrictEqual } from 'node:util';

const sleep = ms => new Promise(done => setTimeout(done, ms));
export async function poll(read, check, { timeout = 5000, interval = 50, message = 'condition' } = {}) {
  const deadline = Date.now() + timeout; let last, error;
  for (;;) {
    try { last = await read(); error = undefined; if (await check(last)) return last; } catch (caught) { error = caught; }
    if (Date.now() >= deadline) throw Object.assign(new Error('Timed out after ' + timeout + ' ms waiting for ' + message + (error ? ' (' + error.message + ')' : '; last value: ' + safe(last))), { cause: error });
    await sleep(interval);
  }
}
const safe = value => { try { return JSON.stringify(value)?.slice(0, 200); } catch { return String(value); } };
const isLocator = value => value && typeof value === 'object' && typeof value.isVisible === 'function' && typeof value.evaluate === 'function';
const textMatch = (actual, expected) => expected instanceof RegExp ? expected.test(actual) : actual.includes(String(expected));
const exactMatch = (actual, expected) => expected instanceof RegExp ? expected.test(actual) : actual === String(expected);

function valueMatchers(read, base, negate) {
  const run = (name, check, options = {}) => poll(read, value => negate !== Boolean(check(value)), { timeout: options.timeout ?? base.timeout, message: (base.message ? base.message + ': ' : '') + (negate ? 'not ' : '') + name });
  return {
    toBeTruthy: options => run('truthy', Boolean, options),
    toBeFalsy: options => run('falsy', value => !value, options),
    toBe: (expected, options) => run('toBe ' + safe(expected), value => Object.is(value, expected), options),
    toEqual: (expected, options) => run('toEqual ' + safe(expected), value => isDeepStrictEqual(value, expected), options),
    toBeGreaterThan: (expected, options) => run('> ' + expected, value => value > expected, options),
  };
}
function locatorMatchers(locator, base, negate) {
  const run = (name, read, check, options = {}) => poll(read, value => negate !== Boolean(check(value)), { timeout: options.timeout ?? base.timeout, message: (base.message ? base.message + ': ' : '') + String(locator) + ' ' + (negate ? 'not ' : '') + name });
  const count = () => locator.count();
  return {
    toBeVisible: options => run('visible', () => locator.isVisible(), Boolean, options),
    toBeHidden: options => run('hidden', () => locator.isHidden(), Boolean, options),
    toBeAttached: options => run('attached', count, n => n > 0, options),
    toBeEnabled: options => run('enabled', () => locator.isEnabled({ timeout: 250 }).catch(() => false), Boolean, options),
    toBeDisabled: options => run('disabled', () => locator.isDisabled({ timeout: 250 }).catch(() => false), Boolean, options),
    toBeFocused: options => run('focused', () => locator.evaluate(node => node === node.ownerDocument.activeElement, null, { timeout: 250 }).catch(() => false), Boolean, options),
    toContainText: (expected, options) => run('containing ' + expected, () => locator.first().innerText({ timeout: 250 }).catch(() => locator.first().textContent({ timeout: 250 })).catch(() => ''), text => textMatch(String(text ?? ''), expected), options),
    toHaveText: (expected, options) => run('text ' + expected, () => locator.first().innerText({ timeout: 250 }).catch(() => ''), text => exactMatch(String(text).trim(), expected), options),
    toHaveValue: (expected, options) => run('value ' + expected, () => locator.inputValue({ timeout: 250 }).catch(() => null), value => value !== null && exactMatch(value, expected), options),
    toHaveAttribute: (name, expected, options) => run('attribute ' + name, () => locator.getAttribute(name, { timeout: 250 }).catch(() => null), value => expected === undefined ? value !== null : value !== null && exactMatch(value, expected), options),
    toHaveCount: (expected, options) => run('count ' + expected, count, n => n === expected, options),
  };
}
function build(target, base) {
  const make = negate => isLocator(target) ? locatorMatchers(target, base, negate) : valueMatchers(() => target, base, negate);
  return Object.assign(make(false), { not: make(true) });
}
export function expect(target, message) { return build(target, { message: typeof message === 'string' ? message : message?.message, timeout: message?.timeout ?? 5000 }); }
expect.poll = (read, { message, timeout = 5000 } = {}) => {
  const make = negate => valueMatchers(read, { message, timeout }, negate);
  return Object.assign(make(false), { not: make(true) });
};
