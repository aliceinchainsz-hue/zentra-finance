export const DOCUMENT_PDF_LIMIT=8*1024*1024;
const uuid=/^[0-9A-F]{8}-[0-9A-F]{4}-[0-9A-F]{4}-[0-9A-F]{4}-[0-9A-F]{12}$/;
const nonempty=v=>typeof v==='string'&&v.length>0;
export function documentEvidenceMatches(value,{companyId,documentId,input}={}) {
  if(!value||value.companyId!==companyId||value.documentId!==documentId||value.metadataScope!=='current-document-evidence'||!Array.isArray(value.pdfs)||value.invoiceUuid!==null&&!uuid.test(value.invoiceUuid))return false;
  if(!value.pdfs.every(p=>p&&nonempty(p.id)&&p.companyId===companyId&&p.documentId===documentId&&nonempty(p.fileName)&&p.fileName.length<=180&&!/[\\/\x00-\x1f\x7f]/.test(p.fileName)&&p.mimeType==='application/pdf'&&Number.isSafeInteger(p.bytes)&&p.bytes>0&&p.bytes<=DOCUMENT_PDF_LIMIT&&/^[a-f0-9]{64}$/.test(p.sha256)&&nonempty(p.createdBy)&&nonempty(p.createdAt)))return false;
  if(new Set(value.pdfs.map(p=>p.id)).size!==value.pdfs.length)return false;
  if(input){
    if(value.financialRecordsChanged!==false||value.documentId!==input.documentId)return false;
    if(input.invoiceUuid&&value.invoiceUuid!==input.invoiceUuid.trim().toUpperCase())return false;
    if(input.contentBase64!==undefined&&!value.pdfs.some(p=>p.id===value.addedFileId&&p.sha256===input.sha256&&p.fileName===input.fileName))return false;
    if(input.contentBase64===undefined&&value.addedFileId!==null)return false;
  }
  return true;
}
export async function documentEvidenceRequest({documentId,invoiceUuid,file}) {
  const body={documentId},value=String(invoiceUuid||'').trim().toUpperCase();
  if(value){if(!uuid.test(value))throw new Error('Fatura UUID biçimini kontrol edin.');body.invoiceUuid=value;}
  if(file&&(file.size||file.name)){
    if(file.size<=0||file.size>DOCUMENT_PDF_LIMIT||!file.name.toLowerCase().endsWith('.pdf')||/[\\/\x00-\x1f\x7f]/.test(file.name))throw new Error('PDF boş olmamalı, en çok 8 MiB olmalı ve yalnız dosya adı içermelidir.');
    const bytes=new Uint8Array(await file.arrayBuffer());
    if(bytes.length!==file.size)throw new Error('PDF okunamadı; dosyayı yeniden seçin.');
    const parts=[];for(let index=0;index<bytes.length;index+=32768)parts.push(String.fromCharCode(...bytes.subarray(index,index+32768)));
    const hash=new Uint8Array(await crypto.subtle.digest('SHA-256',bytes));
    body.fileName=file.name;body.contentBase64=btoa(parts.join(''));body.sha256=[...hash].map(v=>v.toString(16).padStart(2,'0')).join('');
  }
  if(!body.invoiceUuid&&body.contentBase64===undefined)throw new Error('Fatura UUID veya PDF seçin.');
  return body;
}
export function documentEvidenceBody(evidence,{companyId,documentId,esc,canEdit}) {
  const data=evidence||{invoiceUuid:null,pdfs:[]};
  const files=data.pdfs.map(p=>`<li><a href="/api/companies/${encodeURIComponent(companyId)}/document-files/${encodeURIComponent(p.id)}" download="${esc(p.fileName)}">${esc(p.fileName)}</a> · ${p.bytes} bayt<br><span class="mono">SHA-256: ${esc(p.sha256)}</span></li>`).join('');
  return `<section class="section-gap" data-testid="document-evidence"><h3>Belge kanıtı</h3><p>Fatura UUID: <span class="mono" data-testid="document-invoice-uuid">${esc(data.invoiceUuid||'Bağlanmadı')}</span></p><ul>${files||'<li>PDF eklenmedi.</li>'}</ul><p class="hint">Güncel UUID ve özgün PDF kanıtları yerel profil yedeğine dahildir. Tek dosya sınırına ek olarak profilin toplam doğrulama kapasitesi denetlenir; kapasite aşılırsa hiçbir kanıt eklenmez. Kanıt eklemek ödeme kaydı oluşturmaz. Dosyanın başlık ve özeti kontrol edilir; e-belge imzası veya vergisel doğruluk onayı verilmez.</p>${canEdit?`<form data-form="document-evidence" data-id="${esc(documentId)}" data-testid="document-evidence-form"><label>Fatura UUID (isteğe bağlı)<input name="invoiceUuid" value="${esc(data.invoiceUuid||'')}" maxlength="36"${data.invoiceUuid?' readonly':''}></label><label>PDF (en çok 8 MiB)<input name="pdf" type="file" accept="application/pdf,.pdf"></label><div class="form-error" role="alert"></div><button class="btn btn-primary" type="submit">Kanıtı kaydet</button></form>`:''}</section>`;
}
