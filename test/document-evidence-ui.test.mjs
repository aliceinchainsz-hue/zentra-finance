import test from 'node:test';import assert from 'node:assert/strict';import {createHash,randomUUID} from 'node:crypto';
import {documentEvidenceRequest,documentEvidenceMatches,documentEvidenceBody} from '../public/document-evidence-ui.mjs';
import {validateOutcome} from '../public/api-client.mjs';
const uuid=randomUUID().toUpperCase(),bytes=Buffer.from('%PDF-1.4\n% synthetic client fixture\n%%EOF\n');
test('client reads exact selected bytes and computes request hash without persisting a form',async()=>{
 const body=await documentEvidenceRequest({documentId:'doc-1',invoiceUuid:uuid.toLowerCase(),file:new File([bytes],'synthetic.pdf',{type:'application/pdf'})});
 assert.equal(body.invoiceUuid,uuid);assert.deepEqual(Buffer.from(body.contentBase64,'base64'),bytes);assert.equal(body.sha256,createHash('sha256').update(bytes).digest('hex'));
});
test('invalid UUID stops before reading a selected file and empty inputs do not submit',async()=>{
 let read=false;await assert.rejects(()=>documentEvidenceRequest({documentId:'d',invoiceUuid:'bad',file:{size:20,name:'x.pdf',arrayBuffer:()=>{read=true;}}}));assert.equal(read,false);
 await assert.rejects(()=>documentEvidenceRequest({documentId:'d',invoiceUuid:'',file:null}));
 await assert.rejects(()=>documentEvidenceRequest({documentId:'d',invoiceUuid:uuid,file:new File([],'empty.pdf')}));
});
test('evidence receipt binds company, document, UUID and uploaded byte hash',()=>{
 const sha=createHash('sha256').update(bytes).digest('hex'),input={documentId:'doc-1',invoiceUuid:uuid,fileName:'synthetic.pdf',sha256:sha,contentBase64:bytes.toString('base64')};
 const value={companyId:'c',documentId:'doc-1',invoiceUuid:uuid,metadataScope:'current-document-evidence',financialRecordsChanged:false,addedFileId:'file-1',pdfs:[{id:'file-1',companyId:'c',documentId:'doc-1',fileName:'synthetic.pdf',mimeType:'application/pdf',bytes:bytes.length,sha256:sha,createdBy:'user-1',createdAt:'2026-10-19T00:00:00.000Z'}]};
 assert.equal(documentEvidenceMatches(value,{companyId:'c',documentId:'doc-1',input}),true);
 assert.equal(validateOutcome('/api/companies/c/document-evidence',value,{method:'POST',body:input,key:'one'}),value);
 for(const bad of [{...value,companyId:'else'},{...value,documentId:'else'},{...value,invoiceUuid:randomUUID().toUpperCase()},{...value,pdfs:[{...value.pdfs[0],sha256:'0'.repeat(64)}]}])assert.throws(()=>validateOutcome('/api/companies/c/document-evidence',bad,{method:'POST',body:input,key:'one'}),{code:'AMBIGUOUS_RESPONSE'});
});
test('evidence HTML escapes file names and uses local attachment downloads',()=>{
 const esc=x=>String(x).replaceAll('&','&amp;').replaceAll('<','&lt;').replaceAll('>','&gt;').replaceAll('"','&quot;');
 const html=documentEvidenceBody({invoiceUuid:uuid,pdfs:[{id:'f',fileName:'<unsafe>.pdf',bytes:10,sha256:'a'.repeat(64)}]},{companyId:'c',documentId:'d',esc,canEdit:true});
 assert.ok(html.includes('&lt;unsafe&gt;.pdf'));assert.ok(!html.includes('<unsafe>'));assert.ok(html.includes('/api/companies/c/document-files/f'));assert.ok(html.includes('data-form="document-evidence"'));
});
