import { lstatSync, realpathSync, mkdirSync, openSync, closeSync } from 'node:fs';
import { resolve, dirname, join } from 'node:path';
import { execFileSync } from 'node:child_process';
import { FinanceService } from '../src/core/service.mjs';
import { firstAdminError, firstAdminSession } from '../src/core/first-admin.mjs';

const sameFile = (left, right) => left.dev === right.dev && left.ino === right.ino;
const aclScript = `$ErrorActionPreference='Stop'
$sid=[System.Security.Principal.WindowsIdentity]::GetCurrent().User.Value
$path=$env:ZENTRA_SETUP_ACL_TARGET
$attributes=[System.IO.File]::GetAttributes($path)
$acl=if (($attributes -band [System.IO.FileAttributes]::Directory) -ne 0) { [System.IO.Directory]::GetAccessControl($path) } else { [System.IO.File]::GetAccessControl($path) }
$rules=@($acl.GetAccessRules($true,$true,[System.Security.Principal.SecurityIdentifier]) | ForEach-Object {
  @{sid=$_.IdentityReference.Value;allow=($_.AccessControlType -eq 'Allow');rights=[int]$_.FileSystemRights}
})
@{currentSid=$sid;ownerSid=$acl.GetOwner([System.Security.Principal.SecurityIdentifier]).Value;rules=$rules} | ConvertTo-Json -Depth 4 -Compress`;

export function privateWindowsAcl(value) {
  if (!value || typeof value.currentSid !== 'string' || !/^S-1-5-\d+(?:-\d+)+$/.test(value.currentSid) ||
      value.ownerSid !== value.currentSid || !Array.isArray(value.rules)) return false;
  const allowed = new Set([value.currentSid, 'S-1-5-18', 'S-1-5-32-544']);
  return value.rules.length > 0 && value.rules.some(rule => rule.allow === true && rule.sid === value.currentSid && rule.rights > 0) &&
    value.rules.every(rule => typeof rule.sid === 'string' && typeof rule.allow === 'boolean' && Number.isSafeInteger(rule.rights) && rule.rights >= 0 &&
      (!rule.allow || rule.rights === 0 || allowed.has(rule.sid)));
}

function ownedPrivate(path, stat) {
  if (stat.isSymbolicLink() || realpathSync(path) !== resolve(path)) throw firstAdminError('SETUP_OWNER_REQUIRED');
  if (process.platform === 'win32') {
    let acl;
    try {
      const output = execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(aclScript, 'utf16le').toString('base64')],
        { env: { ...process.env, ZENTRA_SETUP_ACL_TARGET: path }, encoding: 'utf8', windowsHide: true, timeout: 8000, maxBuffer: 128 * 1024, stdio: ['ignore', 'pipe', 'pipe'] });
      acl = JSON.parse(output.replace(/^\uFEFF/, ''));
    } catch { throw firstAdminError('SETUP_OWNER_UNVERIFIED'); }
    if (!privateWindowsAcl(acl)) throw firstAdminError('SETUP_OWNER_REQUIRED');
  } else if (typeof process.getuid !== 'function' || stat.uid !== BigInt(process.getuid()) || (stat.mode & 0o077n) !== 0n) {
    throw firstAdminError('SETUP_OWNER_REQUIRED');
  }
}

export function validateNewFirstAdminProfile(profilePath) {
  if (typeof profilePath !== 'string' || !profilePath || profilePath === ':memory:' || profilePath.includes('\0')) throw firstAdminError('SETUP_PROFILE_REQUIRED');
  const directory = resolve(profilePath), parent = dirname(directory);
  if (directory === parent) throw firstAdminError('SETUP_PROFILE_REQUIRED');
  let parentIdentity;
  try {
    parentIdentity = lstatSync(parent, { bigint: true });
    if (!parentIdentity.isDirectory()) throw firstAdminError('SETUP_OWNER_REQUIRED');
    ownedPrivate(parent, parentIdentity);
    try { lstatSync(directory); throw firstAdminError('SETUP_PROFILE_EXISTS'); }
    catch (error) { if (error?.code !== 'ENOENT') throw error; }
  } catch (error) {
    if (error?.code?.startsWith('SETUP_')) throw error;
    throw firstAdminError('SETUP_OWNER_UNVERIFIED');
  }
  return { directory, parent, parentIdentity };
}

/** Create-new only. The directory and database are never recovered, reset, chmodded, or removed. */
export function prepareNewFirstAdminProfile(profilePath) {
  const prepared = validateNewFirstAdminProfile(profilePath);
  let service;
  try {
    const parentNow = lstatSync(prepared.parent, { bigint: true });
    if (!sameFile(parentNow, prepared.parentIdentity)) throw firstAdminError('SETUP_OWNER_REQUIRED');
    ownedPrivate(prepared.parent, parentNow);
    mkdirSync(prepared.directory, { mode: 0o700 });
    const directoryIdentity = lstatSync(prepared.directory, { bigint: true });
    ownedPrivate(prepared.directory, directoryIdentity);
    const dbPath = join(prepared.directory, 'finance.sqlite');
    const descriptor = openSync(dbPath, 'wx', 0o600);
    closeSync(descriptor);
    const databaseIdentity = lstatSync(dbPath, { bigint: true });
    const assertOwner = () => {
      const directoryNow = lstatSync(prepared.directory, { bigint: true }), databaseNow = lstatSync(dbPath, { bigint: true });
      if (!sameFile(directoryNow, directoryIdentity) || !sameFile(databaseNow, databaseIdentity) || !directoryNow.isDirectory() ||
          !databaseNow.isFile() || databaseNow.nlink !== 1n) throw firstAdminError('SETUP_OWNER_REQUIRED');
      ownedPrivate(prepared.directory, directoryNow); ownedPrivate(dbPath, databaseNow);
    };
    assertOwner();
    service = new FinanceService(dbPath);
    assertOwner();
    const session = firstAdminSession(service, assertOwner);
    return Object.freeze({ dbPath, session });
  } catch (error) {
    try { service?.close(); } catch { /* This factory owns only this service. */ }
    if (error?.code === 'EEXIST') throw firstAdminError('SETUP_PROFILE_EXISTS');
    if (error?.code?.startsWith('SETUP_')) throw error;
    throw firstAdminError('SETUP_STORAGE_UNAVAILABLE', 503);
  }
}
