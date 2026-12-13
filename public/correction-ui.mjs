const object=v=>v!==null&&typeof v==='object'&&!Array.isArray(v);
const text=v=>typeof v==='string'&&v.trim().length>0;
const hash=v=>typeof v==='string'&&/^[0-9a-f]{64}$/.test(v);
const ordinal=v=>typeof v==='string'&&/^[1-9]\d*$/.test(v);
const iso=v=>{try{return new Date(v).toISOString()===v;}catch{return false;}};
const date=v=>{try{return typeof v==='string'&&/^\d{4}-\d{2}-\d{2}$/.test(v)&&v>='1900-01-01'&&new Date(v+'T00:00:00.000Z').toISOString().slice(0,10)===v;}catch{return false;}};
export const correctionPolicy=()=>'<p class="form-note" data-testid="correction-policy">Muhasebeci değerlendirmesi gerekli. Mükellefiyet ve yasal muhasebe çerçevesi değerlendirilmedi. Bu talep özgün kaydı veya kapanış görüntüsünü değiştirmez; cari döneme gelir/gider, fiş, beyan veya gerçek hesap işlemi oluşturmaz. Talep zamanı mali işlem tarihinden ayrıdır.</p>';
export function correctionPreviewMatches(v,{companyId,asOf}={}) {
  return object(v)&&v.companyId===companyId&&v.scope==='operational-review'&&v.status==='accountant-review-required'&&v.financialEffect==='none'&&v.legalApplicability==='unassessed'
    &&['periodId','closureReviewId','sourceJournalId','sourceNumber','sourceType','sourceId'].every(k=>text(v[k]))
    &&['periodStart','periodEnd','sourceDate'].every(k=>date(v[k]))&&v.periodStart<=v.sourceDate&&v.sourceDate<=v.periodEnd&&(!asOf||v.sourceDate<=asOf)&&iso(v.closedAt)
    &&['sourceDigest','closureSnapshotDigest','closureAuditHash'].every(k=>hash(v[k]))&&ordinal(v.closureAuditId);
}
export function correctionRequestMatches(v,{companyId,asOf,body,actor,id}={}) {
  return correctionPreviewMatches(v,{companyId,asOf})&&/^correction-request-[0-9a-f-]{36}$/.test(v.id)&&(!id||v.id===id)
    &&text(v.reason)&&v.reason===v.reason.trim()&&v.reason.length>=3&&v.reason.length<=500&&text(v.createdBy)&&iso(v.createdAt)
    &&ordinal(v.auditId)&&BigInt(v.auditId)>BigInt(v.closureAuditId)&&hash(v.auditHash)
    &&(!body||v.sourceJournalId===body.journalId&&v.periodId===body.periodId&&v.reason===String(body.reason).trim()&&v.sourceDigest===body.expectedSourceDigest&&v.closureAuditHash===body.expectedClosureHash)
    &&(!actor||v.createdBy===actor.id);
}
export function correctionRequestBody(v,{esc,date,journalLink}) {
  return correctionPolicy()+'<section data-testid="correction-detail"><dl><dt>Talep</dt><dd>'+esc(v.id)+'</dd><dt>Gerekçe</dt><dd data-testid="correction-detail-reason">'+esc(v.reason)+'</dd><dt>Oluşturan</dt><dd>'+esc(v.createdBy)+'</dd><dt>Talep zamanı</dt><dd>'+esc(v.createdAt)+'</dd><dt>Özgün kaynak tarihi</dt><dd>'+date(v.sourceDate)+'</dd><dt>Kapalı dönem</dt><dd>'+date(v.periodStart)+' — '+date(v.periodEnd)+'</dd><dt>Kapanış zamanı</dt><dd>'+esc(v.closedAt)+'</dd><dt>Özgün kapanış incelemesi</dt><dd>'+esc(v.closureReviewId)+'</dd><dt>Kapanış audit / özeti</dt><dd>'+esc(v.closureAuditId)+' · '+esc(v.closureAuditHash)+'</dd><dt>Talep audit / özeti</dt><dd>'+esc(v.auditId)+' · '+esc(v.auditHash)+'</dd></dl>'+journalLink(v.sourceJournalId)+'</section>';
}
