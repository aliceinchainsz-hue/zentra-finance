import assert from 'node:assert/strict';
import test from 'node:test';
import { existsSync, lstatSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { validateNewFirstAdminProfile } from '../scripts/first-admin-profile.mjs';

test('Windows first-admin preflight reads a public directory ACL and rejects its ownership before creating a profile',
  { skip: process.platform !== 'win32' }, () => {
    const parent = process.env.PUBLIC;
    assert.ok(parent && lstatSync(parent).isDirectory(), 'Windows public user directory must exist');
    const target = join(parent, 'zentra-never-created-' + randomUUID());
    assert.equal(existsSync(target), false);
    // This is an ordinary readable Windows directory with shared access. The
    // ownership policy must reject it; a module-load error must not mask that
    // decision. No account, directory, ACL or financial fixture is created.
    assert.throws(() => validateNewFirstAdminProfile(target), { code: 'SETUP_OWNER_REQUIRED' });
    assert.equal(existsSync(target), false);
  });
