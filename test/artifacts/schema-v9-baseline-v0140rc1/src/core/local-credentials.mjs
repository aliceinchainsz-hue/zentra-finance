import { randomBytes, scryptSync } from 'node:crypto';

export function validateLocalUsername(value, fail) {
  if (typeof value !== 'string' || value.length < 3 || value.length > 100 ||
      !/^[a-z0-9][a-z0-9._-]*(?:@[a-z0-9][a-z0-9.-]*\.local)?$/u.test(value)) {
    fail('VALIDATION', 'A lowercase local username is required.');
  }
  return value;
}

export function validateLocalPassword(value, fail, label = 'password') {
  if (typeof value !== 'string' || !value.isWellFormed() || value.length < 10 || value.length > 128 ||
      /[\x00-\x1f\x7f]/u.test(value)) {
    fail('VALIDATION', `${label}: 10-128 well-formed characters without controls are required.`);
  }
  return value;
}

export function createLocalCredential(value, fail) {
  validateLocalPassword(value, fail);
  const salt = randomBytes(16).toString('hex');
  return { salt, hash: scryptSync(value, salt, 64).toString('hex') };
}
