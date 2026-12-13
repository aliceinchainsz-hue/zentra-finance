import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync,existsSync,rmSync,lstatSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join,resolve,dirname,basename } from 'node:path';
import { fileURLToPath } from 'node:url';
import { mkdtempSync as fixtureDirectory } from './support/fixture-paths.mjs';
import { FinanceService } from './support/fixture-service.mjs';
import { restoreBackup } from '../scripts/storage.mjs';

const c='demo-company';
const sale={kind:'sale',number:'AUDIT-CHECK',partyId:'demo-customer',date:'2026-10-03',dueDate:'2026-10-03',lines:[{description:'Synthetic service',quantity:'1',unitPrice:'10.00',taxRate:'20'}]};
const key='audit-sale-key';

test('a financial posting that exceeds the measured verification budget leaves no document, journal, audit or receipt',t=>{
 const s=new FinanceService(':memory:');t.after(()=>s.close());s.seedDemo();
 const u=s.getUser('admin-user'),measure=s._cashflowVerificationBudget.bind(s);
 const before=measure(),snapshot=()=>['documents','journals','journal_lines','audit','outbox','idempotency'].map(table=>s._get('SELECT count(*) AS n FROM '+table).n);
 const counts=snapshot();
 // Small test-only threshold against the real complete-envelope measurement. No production threshold is overridden.
 const startingBytes=before.normalizedBytes;assert.ok(Number.isFinite(startingBytes));
 s._cashflowVerificationBudget=()=>{const result=measure();if(result.normalizedBytes>startingBytes)throw Object.assign(new Error('synthetic size limit'),{code:'CASHFLOW_SOURCE_TOO_LARGE',status:413});return result;};
 assert.throws(()=>s.command(u,c,'document.post',sale,key),{code:'FINANCIAL_CAPACITY_EXCEEDED',status:413});
 assert.deepEqual(snapshot(),counts);assert.equal(measure().actualEnvelopeSHA256,before.actualEnvelopeSHA256);
 s._cashflowVerificationBudget=measure;
 const committed=s.command(u,c,'document.post',sale,key);assert.equal(committed.total,'12.00');
 assert.deepEqual(s.command(u,c,'document.post',sale,key),committed);assert.equal(s._get('SELECT count(*) AS n FROM documents').n,1n);assert.ok(s.verifyAll().ok);
});

test('backup CLI invoked from another directory stays beside the selected profile and restores one synthetic sale',t=>{
 const dir=fixtureDirectory(join(tmpdir(),'finance-release-check-')),owner=lstatSync(dir,{bigint:true});
 t.after(()=>{const now=lstatSync(dir,{bigint:true}); assert.equal(dirname(resolve(dir)),resolve(tmpdir()));assert.ok(basename(dir).startsWith('finance-release-check-')&&now.isDirectory()&&!now.isSymbolicLink()&&owner.dev===now.dev&&owner.ino===now.ino);rmSync(dir,{recursive:true});});
 const profile=join(dir,'private-profile'),cwd=join(dir,'unrelated-working-dir');mkdirSync(profile);mkdirSync(cwd);
 const dbPath=join(profile,'finance.sqlite');const s=new FinanceService(dbPath);try{s.seedDemo();s.command(s.getUser('admin-user'),c,'document.post',sale,key);}finally{s.close();}
 const cli=fileURLToPath(new URL('../scripts/backup.mjs',import.meta.url));
 const child=spawnSync(process.execPath,[cli],{cwd,encoding:'utf8',env:{...process.env,FINANCE_DB:dbPath},timeout:30000,windowsHide:true});
 assert.equal(child.status,0,child.stderr);const snap=JSON.parse(child.stdout);
 assert.equal(dirname(snap.backupPath),join(profile,'backups'));assert.equal(dirname(snap.manifestPath),join(profile,'backups'));
 assert.ok(snap.integrity.ok);assert.equal(existsSync(join(cwd,'data')),false);
 const dest=join(dir,'restored.sqlite');const restored=restoreBackup({backupPath:snap.backupPath,manifestPath:snap.manifestPath,targetPath:dest});
 assert.ok(restored.ok&&restored.integrity.ok&&restored.published);
 const copy=new FinanceService(dest);try{assert.equal(copy._get('SELECT count(*) AS n FROM documents').n,1n);assert.equal(copy.read(copy.getUser('admin-user'),c,'overview').receivables,'12.00');assert.ok(copy.verifyAll().ok);}finally{copy.close();}
});

