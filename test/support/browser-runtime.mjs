/**
 * Browser runtime for the *-browser.mjs scripts: chromium from plain playwright-core plus the local expect
 * helper (test/support/browser-expect.mjs). PLAYWRIGHT_CORE_PATH may point at this file (npm run test:browser
 * does), at playwright-core's index.mjs or at its directory; PLAYWRIGHT_REAL_CORE_PATH overrides the core used here.
 */
import { createRequire } from 'node:module';
import { dirname, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { expect } from './browser-expect.mjs';

const root = resolve(import.meta.dirname, '..', '..');
function corePath() {
  const explicit = process.env.PLAYWRIGHT_REAL_CORE_PATH;
  if (explicit) return /\.m?js$/u.test(explicit) ? explicit : join(explicit, 'index.mjs');
  return join(dirname(createRequire(join(root, 'package.json')).resolve('playwright-core/package.json')), 'index.mjs');
}
const core = await import(pathToFileURL(resolve(corePath())).href);
export const chromium = core.chromium, firefox = core.firefox, webkit = core.webkit, devices = core.devices;
export { expect };
export default { ...core, expect };
