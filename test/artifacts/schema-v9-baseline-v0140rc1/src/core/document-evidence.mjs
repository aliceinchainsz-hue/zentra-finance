import {createHash} from 'node:crypto';

export const MAX_DOCUMENT_PDF_BYTES=8*1024*1024;
const uuidPattern=/^[0-9A-F]{8}-[0-9A-F]{4}-[0-9A-F]{4}-[0-9A-F]{4}-[0-9A-F]{12}$/;
const digest=bytes=>createHash('sha256').update(bytes).digest('hex');
export function normalizeInvoiceUuid(value,fail) {
  if(value===undefined||value===null||value==='')return null;
  if(typeof value==='string'&&!value.trim())return null;
  if(typeof value!=='string'||!uuidPattern.test(value.trim().toUpperCase()))fail('INVOICE_UUID_INVALID','Fatura UUID biçimi geçersiz.');
  return value.trim().toUpperCase();
}
function pdfName(value,fail) {
  if(typeof value!=='string'||!value.isWellFormed()||value!==value.trim()||value.length>180||!value.toLowerCase().endsWith('.pdf')||/[\\/\x00-\x1f\x7f]/u.test(value))fail('PDF_NAME_INVALID','PDF için yalnız dosya adı gereklidir.');
  return value;
}
export function validPdfBytes(bytes) {
  return bytes.length>14&&bytes.length<=MAX_DOCUMENT_PDF_BYTES&&/^%PDF-(?:1\.[0-7]|2\.0)[\r\n]/.test(bytes.subarray(0,12).toString('latin1'))
    &&/%%EOF[\x00\t\n\r ]*$/.test(bytes.subarray(-1024).toString('latin1'));
}
export function normalizeDocumentEvidence(input,{text,fail}) {
  if(!input||Object.getPrototypeOf(input)!==Object.prototype||Object.keys(input).some(k=>!['documentId','invoiceUuid','fileName','contentBase64','sha256'].includes(k)))fail('VALIDATION','Belge kanıtı alanları geçersiz.');
  const documentId=text(input.documentId,'documentId',100),invoiceUuid=normalizeInvoiceUuid(input.invoiceUuid,fail);
  const hasPdf=Object.hasOwn(input,'contentBase64');
  if(!hasPdf) {
    if(!invoiceUuid||Object.hasOwn(input,'fileName')||Object.hasOwn(input,'sha256'))fail('VALIDATION','Fatura UUID veya PDF gereklidir.');
    return {documentId,invoiceUuid};
  }
  const fileName=pdfName(input.fileName,fail),value=input.contentBase64;
  if(typeof value!=='string'||value.length>Math.ceil(MAX_DOCUMENT_PDF_BYTES/3)*4||!value.length||value.length%4!==0||/[^A-Za-z0-9+/=]/.test(value))fail('PDF_SIZE_OR_ENCODING','PDF en çok 8 MiB ve geçerli base64 olmalıdır.');
  const bytes=Buffer.from(value,'base64');
  if(bytes.toString('base64')!==value||!validPdfBytes(bytes))fail('PDF_INVALID','PDF başlık, sonlandırma veya boyut kontrolü geçmedi.');
  const sha256=digest(bytes);
  if(typeof input.sha256!=='string'||input.sha256!==sha256)fail('PDF_DIGEST_MISMATCH','PDF SHA-256 özeti eşleşmiyor.');
  return {documentId,invoiceUuid,fileName,contentBase64:value,sha256};
}

export function documentEvidenceMethods({id,now,text,fail,canonical}) {
  const refDTO=row=>({documentId:row.document_id,companyId:row.company_id,invoiceUuid:row.invoice_uuid,createdAt:row.created_at,createdBy:row.created_by});
  const fileDTO=row=>({id:row.id,companyId:row.company_id,documentId:row.document_id,fileName:row.file_name,mimeType:row.mime_type,bytes:Number(row.byte_count),sha256:row.sha256,createdAt:row.created_at,createdBy:row.created_by});
  return {
    _evidenceEnabled(){return Number(this._get('PRAGMA user_version').user_version)>=9;},
    _linkInvoiceUuid(user,c,documentId,value) {
      const invoiceUuid=normalizeInvoiceUuid(value,fail);if(!invoiceUuid)return null;
      const previous=this._get('SELECT * FROM document_invoice_refs WHERE company_id=? AND document_id=?',c,documentId);
      if(previous){if(previous.invoice_uuid!==invoiceUuid)fail('INVOICE_UUID_IMMUTABLE','Belgenin UUID bağlantısı değiştirilemez.',409);return refDTO(previous);}
      if(this._get('SELECT document_id FROM document_invoice_refs WHERE company_id=? AND invoice_uuid=?',c,invoiceUuid))fail('DUPLICATE_INVOICE_UUID','Bu fatura UUID şirket içinde zaten kayıtlı.',409);
      const row={company_id:c,document_id:documentId,invoice_uuid:invoiceUuid,created_at:now(),created_by:user.id};
      this._run('INSERT INTO document_invoice_refs(company_id,document_id,invoice_uuid,created_at,created_by) VALUES(?,?,?,?,?)',c,documentId,invoiceUuid,row.created_at,user.id);
      const dto=refDTO(row);this._audit(user,c,'document.uuid.link','document',documentId,dto);this._outbox(user,c,'document.uuid-linked',documentId,dto);return dto;
    },
    _evidenceAuditMatches(c,action,entityType,entityId,dto,eventType) {
      if(!this._sourceCommandAudit(c,action,entityType,entityId,dto))return false;
      const events=this._all('SELECT payload FROM outbox WHERE company_id=? AND event_type=? AND entity_id=?',c,eventType,entityId);
      if(events.length!==1)return false;
      try{return canonical(JSON.parse(events[0].payload))===canonical(dto);}catch{return false;}
    },
    _checkedDocumentFile(c,fileId) {
      const row=this._get('SELECT * FROM document_files WHERE company_id=? AND id=?',c,text(fileId,'fileId',100));
      if(!row)fail('NOT_FOUND','PDF bulunamadı.',404);
      const content=Buffer.from(row.content),dto=fileDTO(row);
      let nameValid=false;try{nameValid=pdfName(dto.fileName,fail)===dto.fileName;}catch{}
      if(!validPdfBytes(content)||content.length!==dto.bytes||digest(content)!==dto.sha256||!nameValid||!this._evidenceAuditMatches(c,'document.evidence.add','document-file',row.id,dto,'document.evidence-added'))fail('INTEGRITY_FAILED','PDF kanıtı doğrulanamadı.',409);
      return {...dto,content};
    },
    _documentEvidence(c,documentId) {
      const result={companyId:c,documentId,invoiceUuid:null,pdfs:[],metadataScope:'current-document-evidence'};
      if(!this._evidenceEnabled())return result;
      const row=this._get('SELECT * FROM document_invoice_refs WHERE company_id=? AND document_id=?',c,documentId);
      if(row){const dto=refDTO(row);if(!uuidPattern.test(row.invoice_uuid)||!this._evidenceAuditMatches(c,'document.uuid.link','document',documentId,dto,'document.uuid-linked'))fail('INTEGRITY_FAILED','Fatura UUID kanıtı doğrulanamadı.',409);result.invoiceUuid=row.invoice_uuid;}
      for(const row of this._all('SELECT id FROM document_files WHERE company_id=? AND document_id=? ORDER BY created_at,id',c,documentId)) {
        const {content,...metadata}=this._checkedDocumentFile(c,row.id);result.pdfs.push(metadata);
      }
      return result;
    },
    _addDocumentEvidence(user,c,input) {
      const d=this._document(c,input.documentId);
      if(input.invoiceUuid)this._linkInvoiceUuid(user,c,d.id,input.invoiceUuid);
      let addedFileId=null;
      if(input.contentBase64!==undefined){
        const existing=this._get('SELECT * FROM document_files WHERE company_id=? AND sha256=?',c,input.sha256);
        if(existing){if(existing.document_id!==d.id||existing.file_name!==input.fileName)fail('DUPLICATE_PDF','Bu PDF şirket içinde zaten kayıtlı; yeni bir belgeye eklenmedi.',409);this._checkedDocumentFile(c,existing.id);addedFileId=existing.id;}
        else {
          const bytes=Buffer.from(input.contentBase64,'base64'),row={id:id('document-file'),company_id:c,document_id:d.id,file_name:input.fileName,mime_type:'application/pdf',byte_count:BigInt(bytes.length),sha256:input.sha256,created_at:now(),created_by:user.id};
          this._run('INSERT INTO document_files(id,company_id,document_id,file_name,mime_type,byte_count,sha256,content,created_at,created_by) VALUES(?,?,?,?,?,?,?,?,?,?)',row.id,c,d.id,row.file_name,row.mime_type,row.byte_count,row.sha256,bytes,row.created_at,user.id);
          const dto=fileDTO(row);this._audit(user,c,'document.evidence.add','document-file',row.id,dto);this._outbox(user,c,'document.evidence-added',row.id,dto);addedFileId=row.id;
        }
      }
      return {...this._documentEvidence(c,d.id),addedFileId,financialRecordsChanged:false};
    },
    _evidenceReceiptValid(c,saved,input) {
      try {
        if(!saved||saved.companyId!==c||typeof saved.documentId!=='string'||saved.financialRecordsChanged!==false||saved.metadataScope!=='current-document-evidence'||!Array.isArray(saved.pdfs))return false;
        if(saved.invoiceUuid!==null&&!uuidPattern.test(saved.invoiceUuid)||new Set(saved.pdfs.map(p=>p.id)).size!==saved.pdfs.length)return false;
        this._document(c,saved.documentId);
        if(input&&saved.documentId!==input.documentId)return false;
        const ref=this._get('SELECT invoice_uuid FROM document_invoice_refs WHERE company_id=? AND document_id=?',c,saved.documentId);
        if(saved.invoiceUuid!==null&&saved.invoiceUuid!==ref?.invoice_uuid)return false;
        if(input?.invoiceUuid&&saved.invoiceUuid!==input.invoiceUuid)return false;
        for(const file of saved.pdfs){const {content,...actual}=this._checkedDocumentFile(c,file.id);if(actual.documentId!==saved.documentId||canonical(actual)!==canonical(file))return false;}
        if(saved.addedFileId!==null){const actual=this._checkedDocumentFile(c,saved.addedFileId);if(actual.documentId!==saved.documentId||!saved.pdfs.some(p=>p.id===actual.id)||input?.sha256&&actual.sha256!==input.sha256)return false;}
        else if(input?.contentBase64!==undefined)return false;
        return true;
      }catch{return false;}
    },
    _verifyDocumentEvidence({schemaVersion,companyId}={}) {
      if((schemaVersion??Number(this._get('PRAGMA user_version').user_version))<9)return {ok:true,checked:false,errors:[]};
      const errors=[];let files=0,refs=0;
      const args=companyId?[companyId]:[],where=companyId?' WHERE company_id=?':'';
      try {
        for(const row of this._all('SELECT * FROM document_invoice_refs'+where+' ORDER BY company_id,document_id',...args)){this._document(row.company_id,row.document_id);if(!uuidPattern.test(row.invoice_uuid)||!this._evidenceAuditMatches(row.company_id,'document.uuid.link','document',row.document_id,refDTO(row),'document.uuid-linked'))errors.push('Invalid invoice UUID reference');refs++;}
        for(const row of this._all('SELECT company_id,id,document_id FROM document_files'+where+' ORDER BY company_id,id',...args)){this._document(row.company_id,row.document_id);this._checkedDocumentFile(row.company_id,row.id);files++;}
        for(const event of this._all("SELECT company_id,entity_type,entity_id,action,actor_id FROM audit WHERE action IN ('document.uuid.link','document.evidence.add')"+(companyId?' AND company_id=?':''),...args)){
          const row=event.action==='document.uuid.link'?this._get('SELECT created_by FROM document_invoice_refs WHERE company_id=? AND document_id=?',event.company_id,event.entity_id):this._get('SELECT created_by FROM document_files WHERE company_id=? AND id=?',event.company_id,event.entity_id);
          if(!row||row.created_by!==event.actor_id||event.entity_type!==(event.action==='document.uuid.link'?'document':'document-file'))errors.push('Orphan or mismatched document evidence audit');
        }
        for(const event of this._all("SELECT company_id,entity_id,event_type FROM outbox WHERE event_type IN ('document.uuid-linked','document.evidence-added')"+(companyId?' AND company_id=?':''),...args)){
          const row=event.event_type==='document.uuid-linked'?this._get('SELECT document_id FROM document_invoice_refs WHERE company_id=? AND document_id=?',event.company_id,event.entity_id):this._get('SELECT id FROM document_files WHERE company_id=? AND id=?',event.company_id,event.entity_id);
          if(!row)errors.push('Orphan document evidence outbox');
        }
        for(const row of this._all("SELECT company_id,response FROM idempotency WHERE action='document.evidence.add'"+(companyId?' AND company_id=?':''),...args)){let saved;try{saved=JSON.parse(row.response);}catch{}if(!this._evidenceReceiptValid(row.company_id,saved))errors.push('Invalid document evidence receipt');}
      }catch(error){errors.push(error.code??'DOCUMENT_EVIDENCE_INVALID');}
      return {ok:errors.length===0,checked:true,uuidReferences:refs,pdfFiles:files,errors};
    },
  };
}
