import test from 'node:test';import assert from 'node:assert/strict';
import {createHash,randomUUID} from 'node:crypto';
import {lstatSync,rmSync} from 'node:fs';import {join,resolve,dirname} from 'node:path';import {tmpdir} from 'node:os';
import {mkdtempSync} from './support/fixture-paths.mjs';
import {FinanceService} from './support/fixture-service.mjs';
import {createApp} from './support/fixture-server.mjs';
import {SYNTHETIC_ADMIN_PASSWORD} from './support/synthetic-demo.mjs';
import {MAX_DOCUMENT_PDF_BYTES} from '../src/core/document-evidence.mjs';
import {createBackupFromPath,restoreBackup} from '../scripts/storage.mjs';
const c='demo-company',date='2026-10-03';
const capacityError={code:'DOCUMENT_EVIDENCE_CAPACITY_EXCEEDED',status:413};
function pdf(size,tag){const b=Buffer.alloc(size,32);b.write('%PDF-1.4\n% synthetic '+tag+'\n');b.write('\n%%EOF\n',b.length-7);return b;}
function input(documentId,bytes,invoiceUuid=randomUUID()){return {documentId,invoiceUuid,fileName:'synthetic-capacity.pdf',contentBase64:bytes.toString('base64'),sha256:createHash('sha256').update(bytes).digest('hex')};}
function document(s,u){return s.command(u,c,'document.post',{kind:'purchase',number:randomUUID(),partyId:'demo-supplier',date,dueDate:date,lines:[{description:'Synthetic capacity regression',quantity:'1',unitPrice:'10',taxRate:'20'}]},randomUUID());}
function state(s){const envelope=s._cashflowVerificationBudget().actualEnvelopeSHA256,sequence=s._all('SELECT name,seq FROM sqlite_sequence ORDER BY name');return createHash('sha256').update(JSON.stringify({envelope,sequence},(_key,value)=>typeof value==='bigint'?['integer',String(value)]:value)).digest('hex');}
function owned(){const root=mkdtempSync(join(tmpdir(),'finance-evidence-capacity-')),identity=lstatSync(root,{bigint:true});return {root,remove(){const current=lstatSync(root,{bigint:true});assert.equal(dirname(resolve(root)),resolve(tmpdir()));assert.ok(current.isDirectory()&&!current.isSymbolicLink()&&current.ino===identity.ino&&current.dev===identity.dev);rmSync(root,{recursive:true});}};}

test('a syntactically valid 8 MiB PDF cannot make a healthy profile unbackupable',t=>{
 const directory=owned(),file=join(directory.root,'source.sqlite');let s=new FinanceService(file);
 t.after(()=>{s.close();directory.remove();});s.seedDemo();const u=s.getUser('admin-user'),d=document(s,u),before=state(s),key=randomUUID();
 const large=input(d.id,pdf(MAX_DOCUMENT_PDF_BYTES,'single limit'));
 assert.throws(()=>s.command(u,c,'document.evidence.add',large,key),capacityError);
 assert.equal(state(s),before,'every original SQL field, audit, outbox, receipt and sequence must survive rejection');
 assert.deepEqual(s.read(u,c,'document-evidence',{id:d.id}).pdfs,[]);assert.equal(s.read(u,c,'document-evidence',{id:d.id}).invoiceUuid,null);
 assert.equal(s.read(u,c,'document',{id:d.id}).outstanding,'12.00');assert.equal(s.verifyAll().ok,true);
 const small=pdf(4096,'retry smaller'),saved=s.command(u,c,'document.evidence.add',input(d.id,small,large.invoiceUuid),key);
 assert.equal(saved.financialRecordsChanged,false);s.close();
 const backup=createBackupFromPath(file,{directory:join(directory.root,'backups')});assert.equal(backup.integrity.ok,true);
 const restored=restoreBackup({backupPath:backup.backupPath,manifestPath:backup.manifestPath,targetPath:join(directory.root,'restored.sqlite')});
 const reopened=new FinanceService(restored.targetPath);try{assert.deepEqual(reopened.read(reopened.getUser('admin-user'),c,'document-file',{id:saved.addedFileId}).content,small);assert.equal(reopened.verifyAll().ok,true);}finally{reopened.close();}
});

test('the cumulative profile budget rolls back a second PDF while preserving the first evidence and all financial rows',t=>{
 const s=new FinanceService(':memory:');t.after(()=>s.close());s.seedDemo();const u=s.getUser('admin-user'),a=document(s,u),b=document(s,u);
 const bytes=pdf(4*1024*1024,'first'),first=s.command(u,c,'document.evidence.add',input(a.id,bytes),randomUUID()),before=state(s);
 assert.equal(s.verifyAll().ok,true);
 assert.throws(()=>s.command(u,c,'document.evidence.add',input(b.id,pdf(4*1024*1024,'second')),randomUUID()),capacityError);
 assert.equal(state(s),before);assert.equal(s.verifyAll().ok,true);
 assert.deepEqual(s.read(u,c,'document-file',{id:first.addedFileId}).content,bytes);
 assert.equal(s.read(u,c,'document-evidence',{id:b.id}).invoiceUuid,null);assert.equal(s.read(u,c,'document-evidence',{id:b.id}).pdfs.length,0);
 assert.equal(s._get('SELECT count(*) AS n FROM payments').n,0n);
});

test('HTTP refuses over-capacity evidence atomically and the same rejected key can accept a smaller original PDF',async t=>{
 const directory=owned();let app;t.after(async()=>{try{if(app)await app.close();}finally{directory.remove();}});
 app=createApp({dbPath:join(directory.root,'http.sqlite'),seed:true});await new Promise(done=>app.server.listen(0,'127.0.0.1',done));
 const origin='http://127.0.0.1:'+app.server.address().port,prefix='/api/companies/'+c;
 const login=await fetch(origin+'/api/login',{method:'POST',headers:{Origin:origin,'Content-Type':'application/json'},body:JSON.stringify({username:'admin@demo.local',password:SYNTHETIC_ADMIN_PASSWORD})});assert.equal(login.status,200);
 const session=await login.json(),cookie=login.headers.get('set-cookie').split(';')[0],u=app.service.getUser('admin-user'),d=document(app.service,u),before=state(app.service),key=randomUUID();
 const post=body=>fetch(origin+prefix+'/document-evidence',{method:'POST',headers:{Origin:origin,'Content-Type':'application/json',Cookie:cookie,'X-CSRF-Token':session.csrfToken,'Idempotency-Key':key},body:JSON.stringify(body)});
 const large=input(d.id,pdf(MAX_DOCUMENT_PDF_BYTES,'HTTP limit')),rejected=await post(large);assert.equal(rejected.status,413);assert.equal((await rejected.json()).error.code,capacityError.code);
 assert.equal(state(app.service),before);assert.equal(app.service.verifyAll().ok,true);
 const bytes=pdf(4096,'HTTP retry'),response=await post(input(d.id,bytes,large.invoiceUuid));assert.equal(response.status,201,await response.clone().text());const saved=await response.json();
 const download=await fetch(origin+prefix+'/document-files/'+saved.addedFileId,{headers:{Cookie:cookie}});assert.equal(download.status,200);assert.deepEqual(Buffer.from(await download.arrayBuffer()),bytes);
 assert.equal(app.service.read(u,c,'document',{id:d.id}).outstanding,'12.00');assert.equal(app.service._get('SELECT count(*) AS n FROM payments').n,0n);
});
