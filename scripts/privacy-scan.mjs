/**
 * Privacy gate: scans every tracked text file for private traces before publishing.
 * Usage: node scripts/privacy-scan.mjs   (npm run privacy). Exit 1 on findings.
 * Legacy private names are stored only as SHA-256 hashes so the scanner itself contains no trace.
 * Extra private terms may be supplied outside the repository via PRIVACY_EXTRA_TERMS_FILE (one term per line).
 * Synthetic examples that must stay are listed with a reason in scripts/privacy-allowlist.json.
 * The project's own public repository reference is exempt for any owner: github.com/<owner>/zentra-finance, with or without
 * .git and sub paths, and <owner>@users.noreply.github.com (also <id>+<owner>@...). Any other occurrence is still reported.
 */
import { createHash } from 'node:crypto';
import { readFileSync, existsSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { resolve, dirname } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
export const LEGACY_TERM_HASHES = new Set(["c638da1f1470e5c5b71f35592c22c6b6fbbfe77b625473c60ac2dff47188f776","94d8ad76075b3bc75a987b4dfe864d7a03502fbca5fadb80343e984cc142825b","2bd806c97f0e00af1a1fc3328fa763a9269723c8db8fac4f93af71db186d6e90","0a3a0e8e3ccfdc951adadfaa2102bedc3977c6df1e160bf275ca612242bef71a","c440ab10f504ef626ce376410e476211cfe07d85e7862282c78338ccec315c44","34875d3a84a3dbd643363967515bc9e7c790ffdf41ce91d80fe64fc2ddcf9370"]);
const sha = text => createHash('sha256').update(text).digest('hex');
const ALLOWED_USERS = new Set(['<user>', '<kullanıcı>', '<username>', 'public', 'default', 'runneradmin', 'runner', '%username%', '$env:username', 'user', 'kullanici']);
export const RULES = [
  { id: 'codex-workdir', re: /(?:Documents[\\/]+Codex|[\\/]Codex[\\/]|%USERPROFILE%[\\/]|\btask-\d+[\\/]|_compact_verification_)/iu, message: 'developer work-folder path' },
  { id: 'user-home', re: /\b[A-Za-z]:[\\/]+Users[\\/]+([^\\/\s"'`<>|]+|<[^>]+>)|\/(?:home|Users)\/([A-Za-z][\w.-]*)/u, message: 'personal home directory', check: m => !ALLOWED_USERS.has(String(m[1] ?? m[2]).toLowerCase()) },
  { id: 'tr-mobile', re: /(?<![\d.\-])(?:\+90[\s-]?|0)5\d{2}[\s-]?\d{3}[\s-]?\d{2}[\s-]?\d{2}(?![\d.\-])/u, message: 'Turkish mobile phone number' },
  { id: 'personal-email', re: /[\w.+-]+@(?:gmail|googlemail|hotmail|outlook|live|yandex|icloud|yahoo)\.[a-z.]+/iu, message: 'personal e-mail address' },
  // Legacy prefixed identifiers and the bare two-letter token, built from parts so this file never matches itself.
  { id: 'legacy-prefixed-identifier', re: new RegExp('(?:^|[^A-Za-z])(?:' + ['n','h'].join('') + '[A-Z_-]|' + ['N','h'].join('') + '[A-Z]|' + ['N','H'].join('') + '[A-Z_])' + '|[A-Za-z](?:' + ['n','h'].join('') + '|' + ['N','h'].join('') + ')[A-Z]' + '|(?:^|[^A-Za-z0-9_])(?:' + ['n','h'].join('') + '|' + ['N','H'].join('') + '|' + ['N','h'].join('') + '|' + ['n','H'].join('') + ')(?![A-Za-z0-9_])', 'u'), message: 'legacy prefixed identifier or bare legacy token', check: m => !insideIntegrityHash(m.input, m.index, m[0].length) },
  { id: 'seller-id', re: /\b(?:seller|supplier|brand|merchant|store|vendor)_?id\b["']?\s*[:=]\s*["']?\d{4,}/iu, message: 'hard-coded seller/brand id' },
];
// npm integrity values ("integrity": "sha512-<base64>") are random base64 text and can contain any letter pair.
function insideIntegrityHash(line, index, length) {
  for (const m of line.matchAll(/"integrity":\s*"sha(?:1|256|384|512)-[A-Za-z0-9+/=]+"/g)) if (index >= m.index && index + length <= m.index + m[0].length) return true;
  return false;
}
function legacyHit(line, extraHashes) {
  const tokens = line.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [];
  const lengths = [5, 6, 7, 11];
  for (let i = 0; i < tokens.length; i++) {
    for (const candidate of [tokens[i], tokens[i] + (tokens[i + 1] ?? '')]) {
      if (LEGACY_TERM_HASHES.has(sha(candidate)) || extraHashes.has(sha(candidate))) return true;
      for (const n of lengths) for (let k = 0; k + n <= candidate.length && candidate.length <= 64; k++) if (LEGACY_TERM_HASHES.has(sha(candidate.slice(k, k + n)))) return true;
    }
  }
  return false;
}
// Own public repository reference, any owner handle (owner names are never stored in this repository).
export const OWN_REPOSITORY_REFERENCE = /(?:github\.com[\/:][A-Za-z0-9](?:[A-Za-z0-9-]{0,37}[A-Za-z0-9])?\/zentra-finance(?:\.git)?(?![\w-])|(?:\d+\+)?[A-Za-z0-9](?:[A-Za-z0-9-]{0,37}[A-Za-z0-9])?@users\.noreply\.github\.com(?![\w.-]))/giu;
export function maskOwnRepositoryReferences(line) { return line.replace(OWN_REPOSITORY_REFERENCE, 'repository-reference'); }
export function scanText(text, file = '<text>', { allow = [], extraHashes = new Set() } = {}) {
  const findings = [];
  text.split(/\r?\n/u).forEach((rawLine, index) => {
    const line = maskOwnRepositoryReferences(rawLine);
    const hits = [];
    for (const rule of RULES) {
      // Rules with a check look at every match on the line, so an exempt match (an integrity hash) cannot hide a later real one.
      const ms = rule.check ? [...line.matchAll(new RegExp(rule.re.source, rule.re.flags.includes('g') ? rule.re.flags : rule.re.flags + 'g'))] : [rule.re.exec(line)].filter(Boolean);
      if (ms.some(m => !rule.check || rule.check(m))) hits.push(rule);
    }
    if (legacyHit(line, extraHashes)) hits.push({ id: 'legacy-name', message: 'private legacy name/id' });
    for (const hit of hits) {
      if (allow.some(a => a.rule === hit.id && (a.file === file || a.file === '*') && line.includes(a.text))) continue;
      findings.push({ file, line: index + 1, rule: hit.id, message: hit.message });
    }
  });
  return findings;
}
export function scanRepository({ cwd = root } = {}) {
  const allow = JSON.parse(readFileSync(resolve(cwd, 'scripts/privacy-allowlist.json'), 'utf8')).entries;
  const extraFile = process.env.PRIVACY_EXTRA_TERMS_FILE, extraHashes = new Set();
  if (extraFile && existsSync(extraFile)) for (const term of readFileSync(extraFile, 'utf8').split(/\r?\n/u)) { const t = term.trim().toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ''); if (t) extraHashes.add(sha(t)); }
  const files = execFileSync('git', ['ls-files', '-z', '--cached', '--others', '--exclude-standard'], { cwd, encoding: 'utf8' }).split('\0').filter(Boolean);
  const findings = [];
  for (const file of files) {
    if (!existsSync(resolve(cwd, file))) continue;
    const buffer = readFileSync(resolve(cwd, file));
    if (buffer.includes(0)) continue;
    findings.push(...scanText(buffer.toString('utf8'), file, { allow, extraHashes }));
  }
  return { files: files.length, findings };
}
if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const { files, findings } = scanRepository();
  for (const f of findings) process.stderr.write(f.file + ':' + f.line + ' [' + f.rule + '] ' + f.message + '\n');
  if (findings.length) { process.stderr.write(findings.length + ' gizlilik bulgusu / privacy findings.\n'); process.exitCode = 1; }
  else console.log(files + ' dosya gizlilik taramasından geçti / privacy scan clean.');
}
