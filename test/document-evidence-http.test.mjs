import test from 'node:test';import assert from 'node:assert/strict';
import {createHash,randomUUID} from 'node:crypto';import {rmSync,lstatSync} from 'node:fs';
import {join,resolve,dirname} from 'node:path';import {tmpdir} from 'node:os';
import {mkdtempSync} from './support/fixture-paths.mjs';
import {createApp} from './support/fixture-server.mjs';
import {SYNTHETIC_ADMIN_PASSWORD} from './support/synthetic-demo.mjs';
const prefix='/api/companies/demo-company';
test('local HTTP evidence upload/download preserves bytes, CSRF, roles and the ordinary body limit',async t=>{
 const root=mkdtempSync(join(tmpdir(),'finance-evidence-http-')),identity=lstatSync(root,{bigint:true});let app;
 t.after(async()=>{try{if(app)await app.close();}finally{const now=lstatSync(root,{bigint:true});assert.equal(dirname(resolve(root)),resolve(tmpdir()));assert.ok(now.isDirectory()&&!now.isSymbolicLink()&&now.ino===identity.ino&&now.dev===identity.dev);rmSync(root,{recursive:true});}});
 app=createApp({dbPath:join(root,'fixture.sqlite'),seed:true});await new Promise(done=>app.server.listen(0,'127.0.0.1',done));
 const origin='http://127.0.0.1:'+app.server.address().port;
 async function login(username){const r=await fetch(origin+'/api/login',{method:'POST',headers:{Origin:origin,'Content-Type':'application/json'},body:JSON.stringify({username,password:SYNTHETIC_ADMIN_PASSWORD})});assert.equal(r.status,200);const data=await r.json();return {cookie:r.headers.get('set-cookie').split(';')[0],csrf:data.csrfToken};}
 const admin=await login('admin@demo.local'),viewer=await login('viewer@demo.local'),outsider=await login('outsider@demo.local');
 async function post(path,body,{session=admin,csrf=true,key=randomUUID()}={}){return fetch(origin+path,{method:'POST',headers:{Origin:origin,'Content-Type':'application/json',Cookie:session.cookie,...(csrf?{'X-CSRF-Token':session.csrf}:{}),'Idempotency-Key':key},body:JSON.stringify(body)});}
 const docResponse=await post(prefix+'/documents',{kind:'purchase',number:'SYNTHETIC-HTTP-EVIDENCE',partyId:'demo-supplier',date:'2026-10-03',dueDate:'2026-10-03',invoiceUuid:randomUUID(),lines:[{description:'Synthetic HTTP evidence',quantity:'1',unitPrice:'10',taxRate:'20'}]});assert.equal(docResponse.status,201);const doc=await docResponse.json();
 const bytes=Buffer.from('%PDF-1.4\n%'+ 'x'.repeat(300000)+'\n%%EOF\n'),sha256=createHash('sha256').update(bytes).digest('hex');
 const body={documentId:doc.id,fileName:'sentetik kanıt.pdf',contentBase64:bytes.toString('base64'),sha256};
 assert.equal((await post(prefix+'/document-evidence',body,{csrf:false})).status,403);
 assert.equal((await post(prefix+'/document-evidence',body,{session:viewer})).status,403);
 assert.equal((await post(prefix+'/document-evidence',body,{session:outsider})).status,403);
 const key=randomUUID(),savedResponse=await post(prefix+'/document-evidence',body,{key});assert.equal(savedResponse.status,201,await savedResponse.clone().text());const saved=await savedResponse.json();
 assert.deepEqual(await (await post(prefix+'/document-evidence',body,{key})).json(),saved);
 const path=prefix+'/document-files/'+saved.addedFileId;
 assert.equal((await fetch(origin+path)).status,401);
 assert.equal((await fetch(origin+path,{headers:{Cookie:outsider.cookie}})).status,403);
 const downloaded=await fetch(origin+path,{headers:{Cookie:viewer.cookie}});assert.equal(downloaded.status,200);assert.equal(downloaded.headers.get('content-type'),'application/pdf');assert.match(downloaded.headers.get('content-disposition'),/^attachment;/);assert.equal(downloaded.headers.get('cache-control'),'no-store');assert.equal(downloaded.headers.get('x-content-sha256'),sha256);assert.deepEqual(Buffer.from(await downloaded.arrayBuffer()),bytes);
 const meta=await (await fetch(origin+prefix+'/document-evidence/'+doc.id,{headers:{Cookie:admin.cookie}})).json();assert.equal(meta.invoiceUuid,doc.invoiceUuid);assert.equal(meta.pdfs[0].sha256,sha256);
 const oversized=await post(prefix+'/parties',{code:'BIG',name:'x'.repeat(270000),kind:'supplier'});assert.equal(oversized.status,413);
 assert.equal(app.service.read(app.service.getUser('admin-user'),'demo-company','document',{id:doc.id}).outstanding,'12.00');assert.equal(app.service._get('SELECT count(*) AS n FROM payments').n,0n);assert.equal(app.service.verifyAll().ok,true);
});
