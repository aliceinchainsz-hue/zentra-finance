/**
 * Artifact folder for a browser script: the explicit env path, or a fresh folder under os.tmpdir() that is
 * removed on a successful exit (kept on failure, or always with KEEP_BROWSER_ARTIFACTS=1). The returned path does
 * not exist yet, so scripts can keep their exclusive mkdir(..., {recursive: false}).
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { tmpdir } from 'node:os';

export function browserArtifactDir(explicit, scope) {
  if (explicit) return resolve(explicit);
  const parent = mkdtempSync(join(tmpdir(), 'zentra-browser-' + scope.replace(/[^\w-]/gu, '-') + '-'));
  process.once('exit', code => { if (!code && !process.exitCode && process.env.KEEP_BROWSER_ARTIFACTS !== '1') rmSync(parent, { recursive: true, force: true }); });
  return join(parent, 'artifacts');
}
