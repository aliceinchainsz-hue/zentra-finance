/**
 * Print the release notes for one version from CHANGELOG.md (Keep a Changelog format).
 * Usage: node scripts/release-notes.mjs [version]   (default: package.json version)
 */
import { readFileSync } from 'node:fs';
import { resolve, dirname } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');

export function releaseNotes(changelog, version) {
  if (typeof version !== 'string' || !/^\d+\.\d+\.\d+(?:-[0-9A-Za-z.]+)?$/u.test(version)) throw Object.assign(new Error('Geçersiz sürüm / invalid version: ' + version), { code: 'VERSION_INVALID' });
  const lines = changelog.split(/\r?\n/u), escaped = version.replace(/[.]/gu, '\\.');
  const start = lines.findIndex(line => new RegExp('^## \\[' + escaped + '\\](?:\\s|$)', 'u').test(line));
  if (start < 0) throw Object.assign(new Error('CHANGELOG.md içinde sürüm bulunamadı / version not found: ' + version), { code: 'VERSION_NOT_FOUND' });
  let end = lines.findIndex((line, index) => index > start && (/^## \[/u.test(line) || /^\[[^\]]+\]: /u.test(line)));
  if (end < 0) end = lines.length;
  const body = lines.slice(start + 1, end).join('\n').trim();
  if (!body) throw Object.assign(new Error('Sürüm bölümü boş / empty section: ' + version), { code: 'VERSION_EMPTY' });
  const date = /\] - (\d{4}-\d{2}-\d{2})/u.exec(lines[start])?.[1] ?? null;
  return { version, date, markdown: '# Zentra Finance ' + version + (date ? ' (' + date + ')' : '') + '\n\n' + body + '\n' };
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const version = process.argv[2] ?? JSON.parse(readFileSync(resolve(root, 'package.json'), 'utf8')).version;
  try { process.stdout.write(releaseNotes(readFileSync(resolve(root, 'CHANGELOG.md'), 'utf8'), version).markdown); }
  catch (error) { process.stderr.write(error.message + '\n'); process.exitCode = 1; }
}
