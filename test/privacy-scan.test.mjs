import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { scanText, scanRepository } from '../scripts/privacy-scan.mjs';

// Samples are assembled at runtime so this test file itself stays clean for the repository scan.
const j = (...parts) => parts.join('');
const rules = text => scanText(text).map(f => f.rule);

test('privacy scanner detects each private trace category', () => {
  assert.deepEqual(rules(j('C:', '\\Users\\', 'mehmet', '\\Desktop')), ['user-home']);
  assert.deepEqual(rules(j('/ho', 'me/', 'ayse', '/proj')), ['user-home']);
  assert.deepEqual(rules(j('x\\Documents\\', 'Co', 'dex\\2026')), ['codex-workdir']);
  assert.deepEqual(rules(j('tel: 0', '532 123 45 67')), ['tr-mobile']);
  assert.deepEqual(rules(j('tel: +90 ', '532-123-45-67')), ['tr-mobile']);
  assert.deepEqual(rules(j('mail: someone@', 'gmail', '.com')), ['personal-email']);
  assert.deepEqual(rules(j('seller', 'Id: ', '123456')), ['seller-id']);
});

test('privacy scanner accepts placeholders, synthetic domains, ordinary numbers and explicit allowlist entries', () => {
  assert.deepEqual(rules(j('C:', '\\Users\\', '<user>', '\\AppData')), []);
  assert.deepEqual(rules('admin@demo.local contributors@zentra.example.com'), []);
  assert.deepEqual(rules('amount 05321234567890 sha 0532123456a'), []);
  const sample = j('0', '532 123 45 67');
  assert.deepEqual(scanText(sample, 'f.md', { allow: [{ file: 'f.md', rule: 'tr-mobile', text: sample }] }), []);
});

test('legacy and extra private terms are matched by hash, including joined and embedded forms', () => {
  const extraHashes = new Set([createHash('sha256').update('acmeprivate').digest('hex')]);
  assert.equal(scanText('Acme Private Ltd', 'f', { extraHashes })[0]?.rule, 'legacy-name');
  assert.deepEqual(scanText('Acme Public Ltd', 'f', { extraHashes }), []);
});

test('the repository itself is clean', () => {
  const result = scanRepository();
  assert.ok(result.files > 100);
  assert.deepEqual(result.findings, []);
});

test('own repository references are exempt for any owner; other traces on the same line and other repositories are still reported', async () => {
  const {scanText} = await import('../scripts/privacy-scan.mjs');
  const o = 'synthetic' + 'owner', d = 'synthetic-' + 'owner';
  const extraHashes = new Set([createHash('sha256').update(o).digest('hex')]);
  for (const ok of ['https://github.com/' + o + '/zentra-finance', 'git clone https://github.com/' + d + '/zentra-finance.git x',
    'https://github.com/' + o + '/zentra-finance/compare/v1...v2', 'git@github.com:' + o + '/zentra-finance.git',
    o + '@users.noreply.github.com', '12345+' + d + '@users.noreply.github.com', '(https://github.com/' + o + '/zentra-finance/security/advisories/new)'])
    assert.equal(scanText(ok, 'x', {extraHashes}).length, 0, ok);
  assert.equal(scanText('https://github.com/' + o + '/zentra-finance and mail ' + o + ' here', 'x', {extraHashes}).length, 1);
  assert.equal(scanText(o + '@users.noreply.github.com ' + o, 'x', {extraHashes}).length, 1);
  assert.equal(scanText('https://github.com/' + o + '/zentra-inventory', 'x', {extraHashes}).length, 1);
  assert.equal(scanText('https://github.com/' + o + '/zentra-financex', 'x', {extraHashes}).length, 1);
  assert.equal(scanText('mail ' + o + ' here', 'x', {extraHashes}).length, 1);
});
