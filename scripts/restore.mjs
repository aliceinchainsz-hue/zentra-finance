import { restoreBackup } from './storage.mjs';
import { readBackupPassword } from './backup-password.mjs';
const argv=process.argv.slice(2), files=argv.filter(a=>!a.startsWith('--'));
const usage='Kullanım: npm run restore -- YEDEK.sqlite MANIFEST.json YENİ_İZOLE_HEDEF.sqlite\n          npm run restore -- YEDEK.sqlite.zfenc YENİ_İZOLE_HEDEF.sqlite [--password-stdin]';
try {
  if(files.length===3) console.log(JSON.stringify(restoreBackup({backupPath:files[0],manifestPath:files[1],targetPath:files[2]}),null,2));
  else if(files.length===2 && files[0].endsWith('.zfenc')) { const password=await readBackupPassword({argv,confirm:false}); console.log(JSON.stringify(restoreBackup({backupPath:files[0],targetPath:files[1],password}),null,2)); }
  else { console.error(usage); process.exitCode=1; }
} catch(error) { console.error(error.message); process.exitCode=1; }
