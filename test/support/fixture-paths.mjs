/** Physical boundaries for task-owned fixtures; no service or seed imports. */
import { lstatSync, realpathSync, mkdtempSync as nativeMkdtempSync } from 'node:fs';
import { mkdtemp as nativeMkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const project = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const ownedRoots = new Map();
const denied = () => Object.assign(new Error('Fixture path is not physically confined to an owned test directory.'), { code: 'FIXTURE_PATH_REJECTED' });
const samePath = (a, b) => process.platform === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b;
const below = (root, candidate) => {
  const relative = path.relative(root, candidate);
  return relative !== '' && relative !== '..' && !relative.startsWith('..' + path.sep) && !path.isAbsolute(relative);
};
function resolved(value) {
  if (typeof value !== 'string' || !value || value.includes('\0') || value.split(/[\\/]/u).includes('..')) throw denied();
  return path.resolve(value);
}
function ordinary(candidate, kind, owned = false) {
  const stat = lstatSync(candidate, { bigint: true });
  if (stat.isSymbolicLink() || !samePath(realpathSync(candidate), candidate) ||
      (kind === 'directory' ? !stat.isDirectory() : !stat.isFile() || stat.nlink !== 1n)) throw denied();
  if (owned && typeof process.getuid === 'function' && stat.uid !== BigInt(process.getuid())) throw denied();
  return { dev: stat.dev.toString(), ino: stat.ino.toString(), uid: stat.uid.toString() };
}
function directoryChain(candidate, ownedRoot) {
  let current = candidate;
  while (true) {
    ordinary(current, 'directory', Boolean(ownedRoot && (current === ownedRoot || below(ownedRoot, current))));
    const parent = path.dirname(current);
    if (parent === current) break;
    current = parent;
  }
}
function permittedParent(candidate) {
  const roots = [realpathSync(tmpdir()), path.join(project, 'test-artifacts'), path.join(project, 'test', 'artifacts')];
  if (!roots.some(root => samePath(root, candidate) || below(root, candidate))) throw denied();
  directoryChain(candidate);
}
function registerCreated(directory) {
  directory = resolved(directory);
  const identity = ordinary(directory, 'directory', true);
  directoryChain(directory, directory);
  ownedRoots.set(directory, Object.freeze({ root: directory, ...identity }));
  return directory;
}
export function mkdtempSync(prefix) {
  prefix = resolved(prefix);
  permittedParent(path.dirname(prefix));
  return registerCreated(nativeMkdtempSync(prefix));
}
export async function mkdtemp(prefix) {
  prefix = resolved(prefix);
  permittedParent(path.dirname(prefix));
  return registerCreated(await nativeMkdtemp(prefix));
}
function ownedRoot(candidate) {
  const proof = [...ownedRoots.values()].filter(proof => below(proof.root, candidate)).sort((a, b) => b.root.length - a.root.length)[0];
  if (!proof) throw denied();
  const current = ordinary(proof.root, 'directory', true);
  if (['dev', 'ino', 'uid'].some(key => current[key] !== proof[key])) throw denied();
  return proof;
}
export function assertFixtureDatabasePath(dbPath) {
  if (dbPath === ':memory:') return dbPath;
  try {
    const candidate = resolved(dbPath), proof = ownedRoot(candidate);
    directoryChain(path.dirname(candidate), proof.root);
    for (const suffix of ['', '-wal', '-shm', '-journal']) {
      try { ordinary(candidate + suffix, 'file', true); }
      catch (error) { if (error.code !== 'ENOENT') throw error; }
    }
    return candidate;
  } catch { throw denied(); }
}
/** Trusted parent-to-worker metadata, never accepted from env or HTTP input. */
export function fixtureRootProof(dbPath) {
  const candidate = assertFixtureDatabasePath(dbPath);
  if (candidate === ':memory:') throw denied();
  return { ...ownedRoot(candidate) };
}
export function adoptFixtureRootProof(proof) {
  try {
    if (!proof || Object.keys(proof).length !== 4 || !['root', 'dev', 'ino', 'uid'].every(key => typeof proof[key] === 'string')) throw denied();
    const root = resolved(proof.root);
    permittedParent(path.dirname(root));
    directoryChain(root, root);
    const current = ordinary(root, 'directory', true);
    if (['dev', 'ino', 'uid'].some(key => current[key] !== proof[key])) throw denied();
    ownedRoots.set(root, Object.freeze({ root, ...current }));
    return root;
  } catch { throw denied(); }
}
