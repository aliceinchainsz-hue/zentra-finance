import { randomUUID } from 'node:crypto';
import { FinanceService, DomainError } from './service.mjs';
import { assertSchema } from './schema.mjs';
import { validateLocalUsername, validateLocalPassword, createLocalCredential } from './local-credentials.mjs';

const messages = Object.freeze({
  SETUP_CLOSED: 'İlk yönetici kurulumu bu profil için kapalı.',
  SETUP_NOT_EMPTY: 'Kurulum yalnız gerçekten boş yeni bir profil için kullanılabilir.',
  SETUP_INPUT_INVALID: 'Yerel kullanıcı adı, ad ve parola alanlarını kontrol edin.',
  SETUP_STORAGE_UNAVAILABLE: 'Kurulumun veri bağlantısı kullanılamıyor; sonuç doğrulanmadan yeniden kurulum yapmayın.',
});
export function firstAdminError(code, status = 409) {
  return new DomainError(status, code, messages[code] || 'Güvenli ilk yönetici kurulumu tamamlanamadı.');
}

export function validateFirstAdminInput(input) {
  const invalid = () => { throw firstAdminError('SETUP_INPUT_INVALID', 400); };
  if (!input || Object.getPrototypeOf(input) !== Object.prototype || Object.keys(input).length !== 3 ||
      !['username', 'name', 'password'].every(key => Object.hasOwn(input, key))) invalid();
  validateLocalUsername(input.username, invalid);
  if (typeof input.name !== 'string' || !input.name.isWellFormed() || !input.name.trim() ||
      input.name !== input.name.trim() || input.name.length > 120 || /[\x00-\x1f\x7f]/u.test(input.name)) invalid();
  validateLocalPassword(input.password, invalid);
  return input;
}

/** Requires a current trusted schema. No prior account, source, or tenant is recoverable through setup. */
export function assertFirstAdminEmpty(service) {
  assertSchema(service.db);
  const tables = service._all("SELECT name FROM sqlite_schema WHERE type='table' AND name NOT LIKE 'sqlite_%' AND name<>'schema_migrations'");
  for (const { name } of tables) {
    const quoted = '"' + name.replaceAll('"', '""') + '"';
    if (service._get(`SELECT count(*) AS n FROM ${quoted}`).n !== 0n) throw firstAdminError('SETUP_NOT_EMPTY');
  }
  if (service._all('PRAGMA integrity_check').some(row => row.integrity_check !== 'ok') ||
      service._all('PRAGMA foreign_key_check').length) throw firstAdminError('SETUP_NOT_EMPTY');
}

/** A local owner supplies the service through the validated new-profile factory; the normal application server has no setup route. */
export function firstAdminSession(service, assertOwner) {
  if (!(service instanceof FinanceService) || typeof assertOwner !== 'function') throw firstAdminError('SETUP_STORAGE_UNAVAILABLE');
  let closed = false;
  return Object.freeze({
    submit(input) {
      if (closed) throw firstAdminError('SETUP_CLOSED');
      assertOwner();
      // Hash before taking the writer lock; operator input never holds a DB transaction.
      validateFirstAdminInput(input);
      const credential = createLocalCredential(input.password, () => { throw firstAdminError('SETUP_INPUT_INVALID', 400); });
      try {
        const result = service._transaction(() => {
          assertOwner(); assertFirstAdminEmpty(service);
          const tenantId = 'tenant-' + randomUUID(), administratorId = 'user-' + randomUUID();
          service._run('INSERT INTO tenants(id,name) VALUES(?,?)', tenantId, 'Yerel çalışma alanı');
          service._run('INSERT INTO users(id,tenant_id,username,name,role,password_salt,password_hash) VALUES(?,?,?,?,?,?,?)',
            administratorId, tenantId, input.username, input.name, 'admin', credential.salt, credential.hash);
          const administrator = service.getUser(administratorId);
          service._audit(administrator, null, 'installation.first-admin', 'user', administratorId,
            { version: 1, administratorId, tenantId, role: 'admin', source: 'explicit-local-setup' });
          service._captureAccessBaselines();
          const verification = service.verifyAll();
          if (!verification.ok) throw firstAdminError('SETUP_STORAGE_UNAVAILABLE', 503);
          return { format: 'finance-first-admin-result-v1', status: 'created', administratorId, tenantId, financialRecordsCreated: 0 };
        });
        closed = true;
        return result;
      } catch (error) {
        if (['SETUP_NOT_EMPTY', 'SCHEMA_INVALID'].includes(error?.code)) throw firstAdminError('SETUP_NOT_EMPTY');
        if (error?.code === 'DATABASE_BUSY') throw firstAdminError('SETUP_DATABASE_BUSY');
        throw firstAdminError('SETUP_STORAGE_UNAVAILABLE', 503);
      }
    },
    close() { closed = true; service.close(); },
  });
}

/** Explicit memory-only adapter: cannot authorize an existing disk database or import a demo seed. */
export function memoryFirstAdminSession(service = new FinanceService(':memory:')) {
  if (service.dbPath !== ':memory:') throw firstAdminError('SETUP_NOT_EMPTY');
  return firstAdminSession(service, () => {
    if (service.dbPath !== ':memory:') throw firstAdminError('SETUP_NOT_EMPTY');
  });
}
