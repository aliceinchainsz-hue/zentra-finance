/**
 * Optional (opt-in) password encryption for verified backups.
 *
 * Format zentra-finance-encrypted-backup-v1 (one file, *.sqlite.zfenc):
 *   bytes 0..7   ASCII magic "ZFBKENC1"
 *   bytes 8..11  header length H (uint32, big endian), 64 <= H <= 65536
 *   next H bytes UTF-8 JSON header: {format, kdf:{name:'scrypt',N,r,p,salt}, cipher:'aes-256-gcm', iv,
 *                passwordCheck, manifest} (salt/iv/passwordCheck base64; manifest = the plain backup manifest)
 *   then         AES-256-GCM ciphertext of the verified SQLite snapshot
 *   last 16      GCM authentication tag
 * The header bytes are the GCM additional authenticated data, so any change to the header, the ciphertext or the
 * tag is rejected. scrypt(password, salt) gives 64 bytes: the first 32 are the AES key, the last 32 key an
 * HMAC-SHA256 password check, so a wrong password is reported as such before decryption is attempted.
 * Passwords are never logged, stored, put in argv/env or returned; callers pass them in memory only.
 */
import { createCipheriv, createDecipheriv, createHmac, randomBytes, scryptSync, timingSafeEqual } from 'node:crypto';

export const ENCRYPTED_BACKUP_FORMAT = 'zentra-finance-encrypted-backup-v1';
export const ENCRYPTED_BACKUP_EXTENSION = '.zfenc';
const MAGIC = Buffer.from('ZFBKENC1', 'ascii'), TAG_BYTES = 16;
export const DEFAULT_KDF = Object.freeze({ name: 'scrypt', N: 2 ** 17, r: 8, p: 1 });
const MIN_PASSWORD = 12, MAX_PASSWORD = 1024;

function backupError(code, message, status = 400) { return Object.assign(new Error(message), { code, status }); }

export function assertBackupPassword(password) {
  if (typeof password !== 'string' || [...password].length < MIN_PASSWORD || password.length > MAX_PASSWORD)
    throw backupError('BACKUP_PASSWORD_WEAK', 'Yedek parolası en az ' + MIN_PASSWORD + ' karakter olmalıdır.');
}
function derive(password, salt, { N, r, p }) {
  const out = scryptSync(password.normalize('NFC'), salt, 64, { N, r, p, maxmem: 256 * N * r + 1024 * 1024 });
  return { key: out.subarray(0, 32), check: createHmac('sha256', out.subarray(32)).update(ENCRYPTED_BACKUP_FORMAT + ':password-check').digest() };
}
function validKdf(kdf) {
  return kdf && kdf.name === 'scrypt' && Number.isInteger(kdf.N) && kdf.N >= 2 ** 14 && kdf.N <= 2 ** 20 && (kdf.N & (kdf.N - 1)) === 0 &&
    kdf.r === 8 && kdf.p === 1 && typeof kdf.salt === 'string' && Buffer.from(kdf.salt, 'base64').length === 16;
}

/** Encrypt plain snapshot bytes with the manifest bound in the header. */
export function encryptBackup(plain, manifest, password, { kdf = DEFAULT_KDF } = {}) {
  assertBackupPassword(password);
  const salt = randomBytes(16), iv = randomBytes(12), params = { name: 'scrypt', N: kdf.N, r: kdf.r, p: kdf.p };
  const { key, check } = derive(password, salt, params);
  const header = Buffer.from(JSON.stringify({ format: ENCRYPTED_BACKUP_FORMAT, kdf: { ...params, salt: salt.toString('base64') }, cipher: 'aes-256-gcm',
    iv: iv.toString('base64'), passwordCheck: check.toString('base64'), manifest }), 'utf8');
  const length = Buffer.alloc(4); length.writeUInt32BE(header.length);
  const cipher = createCipheriv('aes-256-gcm', key, iv, { authTagLength: TAG_BYTES }); cipher.setAAD(header);
  const body = Buffer.concat([cipher.update(plain), cipher.final()]);
  key.fill(0);
  return Buffer.concat([MAGIC, length, header, body, cipher.getAuthTag()]);
}

export function isEncryptedBackup(bytes) { return bytes.length >= MAGIC.length && bytes.subarray(0, MAGIC.length).equals(MAGIC); }

/** Parse and authenticate; returns {manifest, plain}. Errors: BACKUP_ENCRYPTED_INVALID, BACKUP_PASSWORD_INVALID, BACKUP_TAMPERED. */
export function decryptBackup(bytes, password) {
  if (!isEncryptedBackup(bytes) || bytes.length < MAGIC.length + 4 + TAG_BYTES) throw backupError('BACKUP_ENCRYPTED_INVALID', 'Dosya bir şifreli Zentra Finance yedeği değil.');
  const length = bytes.readUInt32BE(MAGIC.length), start = MAGIC.length + 4;
  if (length < 64 || length > 65536 || start + length + TAG_BYTES > bytes.length) throw backupError('BACKUP_ENCRYPTED_INVALID', 'Şifreli yedek başlığı bozuk.');
  const headerBytes = bytes.subarray(start, start + length);
  let header;
  try { header = JSON.parse(headerBytes.toString('utf8')); } catch { throw backupError('BACKUP_ENCRYPTED_INVALID', 'Şifreli yedek başlığı bozuk.'); }
  if (header?.format !== ENCRYPTED_BACKUP_FORMAT) throw backupError('BACKUP_ENCRYPTED_INVALID', 'Desteklenmeyen şifreli yedek biçimi: ' + String(header?.format).slice(0, 60));
  if (!validKdf(header.kdf) || header.cipher !== 'aes-256-gcm' || Buffer.from(String(header.iv), 'base64').length !== 12 || Buffer.from(String(header.passwordCheck), 'base64').length !== 32 || typeof header.manifest !== 'object' || !header.manifest)
    throw backupError('BACKUP_ENCRYPTED_INVALID', 'Şifreli yedek başlığı bozuk.');
  if (typeof password !== 'string' || !password.length) throw backupError('BACKUP_PASSWORD_REQUIRED', 'Bu yedek şifreli; geri yüklemek için parola gerekir.');
  const { key, check } = derive(password, Buffer.from(header.kdf.salt, 'base64'), header.kdf);
  if (!timingSafeEqual(check, Buffer.from(header.passwordCheck, 'base64'))) { key.fill(0); throw backupError('BACKUP_PASSWORD_INVALID', 'Yedek parolası yanlış. Dosya değiştirilmedi; doğru parolayla tekrar deneyin.', 401); }
  const decipher = createDecipheriv('aes-256-gcm', key, Buffer.from(header.iv, 'base64'), { authTagLength: TAG_BYTES });
  decipher.setAAD(headerBytes); decipher.setAuthTag(bytes.subarray(bytes.length - TAG_BYTES));
  try { const plain = Buffer.concat([decipher.update(bytes.subarray(start + length, bytes.length - TAG_BYTES)), decipher.final()]); return { manifest: header.manifest, plain }; }
  catch { throw backupError('BACKUP_TAMPERED', 'Şifreli yedek bozuk veya değiştirilmiş (kimlik doğrulama etiketi tutmuyor); geri yükleme yapılmadı.', 422); }
  finally { key.fill(0); }
}
