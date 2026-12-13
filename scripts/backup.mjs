import { dirname, join, resolve } from 'node:path';
import { existsSync, lstatSync, mkdirSync, realpathSync, statSync } from 'node:fs';
import { createBackupFromPath } from './storage.mjs';
import { readBackupPassword } from './backup-password.mjs';
// Optional: npm run backup -- --encrypt [--password-stdin]  (AES-256-GCM + scrypt, see docs/BACKUP_ENCRYPTION.md)
const argv=process.argv.slice(2), encrypt=argv.includes('--encrypt')||argv.includes('--password-stdin');
const input=resolve(process.env.FINANCE_DB || 'data/finance.sqlite');
if (!existsSync(input) || !statSync(input).isFile()) throw new Error('Yedeklenecek veri dosyası bulunamadı.');
const dbPath=realpathSync(input), directory=join(dirname(dbPath),'backups');
// Default to the physical profile, not the caller’s unrelated working directory.
try { mkdirSync(directory,{mode:0o700}); } catch(error) { if(error.code!=='EEXIST')throw error; }
const info=lstatSync(directory);
if (!info.isDirectory() || info.isSymbolicLink() || realpathSync(directory)!==directory) throw new Error('Profil yedek yolu normal bir yerel klasör olmalıdır.');
const password=encrypt?await readBackupPassword({argv,confirm:!argv.includes('--password-stdin')}):undefined;
console.log(JSON.stringify(createBackupFromPath(dbPath,{directory,...(encrypt?{password}:{})}),null,2));
