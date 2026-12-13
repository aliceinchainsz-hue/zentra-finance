import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { releaseNotes } from '../scripts/release-notes.mjs';

const changelog = readFileSync(new URL('../CHANGELOG.md', import.meta.url), 'utf8');
const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));

test('package.json version has a dated CHANGELOG section and notes are generated from it', () => {
  const notes = releaseNotes(changelog, pkg.version);
  assert.match(notes.date, /^\d{4}-\d{2}-\d{2}$/u);
  assert.ok(notes.markdown.startsWith('# Zentra Finance ' + pkg.version));
  assert.match(notes.markdown, /### Added/u);
  assert.doesNotMatch(notes.markdown, /^## \[/mu);
});

test('release notes refuse unknown or malformed versions', () => {
  assert.throws(() => releaseNotes(changelog, '9.9.9'), e => e.code === 'VERSION_NOT_FOUND');
  assert.throws(() => releaseNotes(changelog, 'latest'), e => e.code === 'VERSION_INVALID');
  assert.equal(releaseNotes('## [1.0.0] - 2026-01-01\n- a\n## [0.9.0]\n- b\n', '1.0.0').markdown, '# Zentra Finance 1.0.0 (2026-01-01)\n\n- a\n');
});
