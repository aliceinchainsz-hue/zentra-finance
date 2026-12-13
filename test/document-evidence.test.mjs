import test from 'node:test';
import {EXPECTED_SCHEMA_VERSION} from './support/schema-version.mjs';
import assert from 'node:assert/strict';
import {createHash,randomUUID} from 'node:crypto';
import {readFileSync,rmSync,lstatSync,existsSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join,dirname,resolve} from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import {mkdtempSync} from './support/fixture-paths.mjs';
import {FinanceService} from './support/fixture-service.mjs';
import {schemaDefinition,assertSchema,migrate} from '../src/core/schema.mjs';
import {createBackupFromPath,restoreBackup} from '../scripts/storage.mjs';
import {normalizeDocumentEvidence,MAX_DOCUMENT_PDF_BYTES} from '../src/core/document-evidence.mjs';
const c='demo-company',date='2026-10-03';
const hash=b=>createHash('sha256').update(b).digest('hex');
const pdf=tag=>Buffer.from('%PDF-1.4\n% synthetic fixture '+tag+'\n1 0 obj\n<< /Type /Catalog >>\nendobj\n%%EOF\n');
function evidence(documentId,tag='one',extra={}){const bytes=pdf(tag);return {documentId,fileName:'synthetic-'+tag+'.pdf',contentBase64:bytes.toString('base64'),sha256:hash(bytes),...extra};}
function fixture(t,file=':memory:'){
 const s=new FinanceService(file);s.seedDemo();t.after(()=>s.close());return {s,u:s.getUser('admin-user')};
}
function document(s,u,{number=randomUUID(),partyId='demo-supplier',kind='purchase',invoiceUuid,...rest}={}){
 return s.command(u,c,'document.post',{number,kind,partyId,date,dueDate:date,lines:[{description:'Synthetic evidence test',quantity:'1',unitPrice:'10.00',taxRate:'20'}],...(invoiceUuid?{invoiceUuid}:{}),...rest},randomUUID());
}
function owned(t){const path=mkdtempSync(join(tmpdir(),'finance-evidence-test-')),identity=lstatSync(path,{bigint:true});t.after(()=>{const current=lstatSync(path,{bigint:true});assert.equal(dirname(resolve(path)),resolve(tmpdir()));assert.ok(current.isDirectory()&&!current.isSymbolicLink()&&current.ino===identity.ino&&current.dev===identity.dev);rmSync(path,{recursive:true});});return path;}
const counts=s=>['documents','journals','payments','document_invoice_refs','document_files'].map(table=>s._get('SELECT count(*) AS n FROM '+table).n);

test('purchase numbers use supplier identity; sale numbers remain company-wide',t=>{
 const {s,u}=fixture(t),other=s.command(u,c,'party.create',{code:'SECOND',name:'Second synthetic supplier',kind:'supplier'},'party-2');
 const first=document(s,u,{number:'SAME-NUMBER'}),second=document(s,u,{number:'SAME-NUMBER',partyId:other.id});
 assert.notEqual(first.id,second.id);assert.throws(()=>document(s,u,{number:'SAME-NUMBER'}),{code:'DUPLICATE'});
 document(s,u,{number:'SAME-NUMBER',kind:'sale',partyId:'demo-customer'});
 const customer=s.command(u,c,'party.create',{code:'CUSTOMER2',name:'Second synthetic customer',kind:'customer'},'customer-2');
 assert.throws(()=>document(s,u,{number:'SAME-NUMBER',kind:'sale',partyId:customer.id}),{code:'DUPLICATE'});
 assert.equal(s.verifyAll().ok,true);
});

test('UUID is canonical and duplicate posting rolls back every financial row',t=>{
 const {s,u}=fixture(t),uuid=randomUUID();const d=document(s,u,{invoiceUuid:uuid});
 assert.equal(d.invoiceUuid,uuid.toUpperCase());const before=counts(s);
 assert.throws(()=>document(s,u,{invoiceUuid:uuid.toUpperCase()}),{code:'DUPLICATE_INVOICE_UUID'});
 assert.deepEqual(counts(s),before);assert.equal(s.read(u,c,'document-evidence',{id:d.id}).invoiceUuid,uuid.toUpperCase());
 assert.equal(s.verifyAll().ok,true);
});

test('original PDF bytes and UUID survive retries without payments or journal changes',t=>{
 const {s,u}=fixture(t),d=document(s,u),before=counts(s).slice(0,3),body=evidence(d.id,'bytes',{invoiceUuid:randomUUID()}),key=randomUUID();
 const saved=s.command(u,c,'document.evidence.add',body,key);
 assert.deepEqual(s.command(u,c,'document.evidence.add',body,key),saved);
 assert.deepEqual(counts(s).slice(0,3),before);assert.equal(saved.financialRecordsChanged,false);
 const file=s.read(u,c,'document-file',{id:saved.addedFileId});assert.deepEqual(file.content,pdf('bytes'));assert.equal(file.sha256,body.sha256);
 assert.equal(s.read(u,c,'document',{id:d.id}).outstanding,'12.00');
 assert.equal(s.read(u,c,'document',{id:d.id}).evidence.pdfs.length,1);
 assert.equal(s.command(u,c,'document.evidence.add',body,randomUUID()).addedFileId,saved.addedFileId);
 assert.equal(s._get('SELECT count(*) AS n FROM document_files').n,1n);assert.equal(s.verifyAll().ok,true);
});

test('duplicate PDF on another document rolls back a proposed UUID link',t=>{
 const {s,u}=fixture(t),a=document(s,u),b=document(s,u);
 s.command(u,c,'document.evidence.add',evidence(a.id,'duplicate'),'attach-one');
 const before=counts(s);assert.throws(()=>s.command(u,c,'document.evidence.add',evidence(b.id,'duplicate',{invoiceUuid:randomUUID()}),'attach-two'),{code:'DUPLICATE_PDF'});
 assert.deepEqual(counts(s),before);assert.equal(s.read(u,c,'document-evidence',{id:b.id}).invoiceUuid,null);
 assert.equal(s.verifyAll().ok,true);
});

test('evidence follows company/role authorization and append-only storage',t=>{
 const {s,u}=fixture(t),d=document(s,u),saved=s.command(u,c,'document.evidence.add',evidence(d.id,'roles',{invoiceUuid:randomUUID()}),'roles');
 const viewer=s.getUser('viewer-user'),outsider=s.getUser('outsider-user');
 assert.equal(s.read(viewer,c,'document-file',{id:saved.addedFileId}).documentId,d.id);
 assert.throws(()=>s.command(viewer,c,'document.evidence.add',{documentId:d.id,invoiceUuid:randomUUID()},'denied'),{status:403});
 assert.throws(()=>s.read(outsider,c,'document-file',{id:saved.addedFileId}),{status:403});
 assert.throws(()=>s.db.prepare('UPDATE document_files SET file_name=? WHERE id=?').run('other.pdf',saved.addedFileId),/DOCUMENT_EVIDENCE_IMMUTABLE/);
 assert.throws(()=>s.db.prepare('DELETE FROM document_invoice_refs WHERE document_id=?').run(d.id),/DOCUMENT_EVIDENCE_IMMUTABLE/);
 assert.throws(()=>s.command(u,c,'document.evidence.add',{documentId:d.id,invoiceUuid:randomUUID()},'changed-uuid'),{code:'INVOICE_UUID_IMMUTABLE'});
 assert.equal(s.verifyAll().ok,true);
});

test('invalid PDF, digest, paths, UUID and over-limit input fail before recording',t=>{
 const {s,u}=fixture(t),d=document(s,u),before=counts(s),good=evidence(d.id);
 for(const bad of [{...good,fileName:'../invoice.pdf'},{...good,sha256:'0'.repeat(64)},{...good,contentBase64:Buffer.from('not pdf').toString('base64')},{documentId:d.id,invoiceUuid:'invalid'}])assert.throws(()=>s.command(u,c,'document.evidence.add',bad,randomUUID()));
 const value=Buffer.alloc(MAX_DOCUMENT_PDF_BYTES+1,32).toString('base64');
 assert.throws(()=>normalizeDocumentEvidence({...good,contentBase64:value},{text:x=>x,fail:(code,message)=>{throw Object.assign(new Error(message),{code});}}));
 assert.deepEqual(counts(s),before);
});

test('content tampering is refused by download, integrity and cached receipt checks',t=>{
 const {s,u}=fixture(t),d=document(s,u),body=evidence(d.id,'integrity'),saved=s.command(u,c,'document.evidence.add',body,'integrity');
 const trigger=s.db.prepare("SELECT sql FROM sqlite_schema WHERE name='document_file_no_update'").get().sql;
 s.db.exec('DROP TRIGGER document_file_no_update');const corrupt=pdf('integrity');corrupt[20]^=1;
 s.db.prepare('UPDATE document_files SET content=? WHERE id=?').run(corrupt,saved.addedFileId);s.db.exec(trigger);
 assert.throws(()=>s.read(u,c,'document-file',{id:saved.addedFileId}),{code:'INTEGRITY_FAILED'});
 assert.throws(()=>s.command(u,c,'document.evidence.add',body,'integrity'),{code:'INTEGRITY_FAILED'});
 assert.equal(s.verifyAll().ok,false);
 assert.equal(s.read(u,c,'integrity').ok,false);
});

test('PDF evidence persists through close, supported backup and isolated restore',t=>{
 const root=owned(t),file=join(root,'source.sqlite');let {s,u}=fixture(t,file);const d=document(s,u);
 const saved=s.command(u,c,'document.evidence.add',evidence(d.id,'backup',{invoiceUuid:randomUUID()}),'backup');s.close();
 const backup=createBackupFromPath(file,{directory:join(root,'backups')});assert.equal(backup.integrity.ok,true);
 const restored=restoreBackup({backupPath:backup.backupPath,manifestPath:backup.manifestPath,targetPath:join(root,'restored.sqlite')});
 const check=new FinanceService(restored.targetPath);
 try{assert.deepEqual(check.read(check.getUser('admin-user'),c,'document-file',{id:saved.addedFileId}).content,pdf('backup'));
 assert.equal(check.read(check.getUser('admin-user'),c,'document-evidence',{id:d.id}).invoiceUuid,saved.invoiceUuid);
 assert.equal(check.verifyAll().ok,true);}finally{check.close();}
});

function v8Copy(source,file){
 const target=new DatabaseSync(file),reference=new DatabaseSync(':memory:');
 try{reference.exec(schemaDefinition(8).ddl);
 const tables=reference.prepare("SELECT name FROM sqlite_schema WHERE type='table' ORDER BY name").all().map(r=>r.name);
 const triggers=reference.prepare("SELECT name,sql FROM sqlite_schema WHERE type='trigger'").all();
 target.exec(schemaDefinition(8).ddl);target.exec('BEGIN;PRAGMA defer_foreign_keys=ON;');for(const {name} of triggers)target.exec('DROP TRIGGER "'+name+'"');
 for(const table of tables){const columns=reference.prepare('PRAGMA table_info("'+table+'")').all().map(r=>r.name);const query=source.db.prepare('SELECT '+columns.map(x=>'"'+x+'"').join(',')+' FROM "'+table+'"'+(table==='schema_migrations'?' WHERE version<=8':'')+' ORDER BY '+(table==='sqlite_sequence'?'name':'rowid'));query.setReadBigInts(true);const insert=target.prepare('INSERT INTO "'+table+'"('+columns.map(x=>'"'+x+'"').join(',')+') VALUES('+columns.map(()=>'?').join(',')+')');if(table==='sqlite_sequence')target.exec('DELETE FROM sqlite_sequence');for(const row of query.all())insert.run(...columns.map(x=>row[x]));}
 for(const {sql} of triggers)target.exec(sql);target.exec('PRAGMA user_version=8;COMMIT;');assertSchema(target,{version:8});
 }finally{if(target.isTransaction)target.exec('ROLLBACK');reference.close();target.close();}
}
function projection(db){const result={};for(const row of db.prepare("SELECT name FROM sqlite_schema WHERE type='table' AND name NOT IN ('document_invoice_refs','document_files') ORDER BY name").all()){const q=db.prepare('SELECT * FROM "'+row.name+'"'+(row.name==='schema_migrations'?' WHERE version<=8':'')+' ORDER BY '+(row.name==='sqlite_sequence'?'name':'rowid'));q.setReadBigInts(true);result[row.name]=q.all();}return result;}

test('registered 8 to 9 migration preserves old financial/auth/audit rows and child references',t=>{
 const root=owned(t),{s,u}=fixture(t);const d=document(s,u,{kind:'sale',partyId:'demo-customer'});
 s.command(u,c,'payment.post',{documentId:d.id,cashAccountId:'demo-bank',date,amount:'2.00',number:'MIGRATION-PAY'},'migration-pay');
 const reversed=document(s,u);s.command(u,c,'document.reverse',{id:reversed.id,date,reason:'Synthetic legacy reversal'},'migration-reversal');
 const file=join(root,'v8.sqlite');v8Copy(s,file);let old=new DatabaseSync(file,{readOnly:true});const before=projection(old);old.close();
 const current=new FinanceService(file);try{assert.deepEqual(projection(current.db),before);
 assert.equal(current.db.prepare('PRAGMA user_version').get().user_version,EXPECTED_SCHEMA_VERSION);assert.equal(current.db.prepare('PRAGMA foreign_key_check').all().length,0);assert.equal(current.verifyAll().ok,true);}finally{current.close();}
});

test('failed migration rolls DDL and legacy rows back without disabling foreign keys',t=>{
 const root=owned(t),{s,u}=fixture(t);document(s,u);const file=join(root,'rollback.sqlite');v8Copy(s,file);
 const db=new DatabaseSync(file);try{const before=projection(db);
 assert.throws(()=>migrate(db,{validateLegacy:version=>{if(version===EXPECTED_SCHEMA_VERSION)throw new Error('synthetic final validation failure');}}),/synthetic final validation failure/);
 assertSchema(db,{version:8});assert.deepEqual(projection(db),before);assert.equal(db.prepare('PRAGMA foreign_keys').get().foreign_keys,1);}finally{db.close();}
});
