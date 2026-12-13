/** Reads a backup password without echo (TTY) or as one line from stdin (--password-stdin). Never from argv or env. */
import { readHiddenLine } from './first-admin.mjs';

async function stdinLine(input) {
  let text = '';
  for await (const chunk of input) { text += chunk; if (text.length > 4096) break; }
  return text.split(/\r?\n/u)[0];
}
export async function readBackupPassword({ argv, confirm, input = process.stdin, output = process.stdout }) {
  if (argv.includes('--password-stdin')) return stdinLine(input);
  const first = await readHiddenLine('Yedek parolası: ', { input, output, limit: 1024 }); output.write('\n');
  if (confirm) { const second = await readHiddenLine('Parolayı tekrar girin: ', { input, output, limit: 1024 }); output.write('\n'); if (first !== second) throw Object.assign(new Error('Parolalar eşleşmiyor; yedek alınmadı.'), { code: 'BACKUP_PASSWORD_MISMATCH' }); }
  return first;
}
