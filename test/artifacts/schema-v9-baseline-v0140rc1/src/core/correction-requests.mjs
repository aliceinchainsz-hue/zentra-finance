const ACTION='correction-request.create',TYPE='correction-request',EVENT='correction-request.created';
const hash=value=>typeof value==='string'&&/^[0-9a-f]{64}$/u.test(value);
export function correctionRequestMethods({id,text,fail,now,canonical,sha}) {
  return {
    _normalizeCorrectionRequest(input) {
      if(!input || typeof input!=='object' || Array.isArray(input) || Object.keys(input).sort().join(',')!=='expectedClosureHash,expectedSourceDigest,journalId,periodId,reason')fail('VALIDATION','İnceleme talebi yalnız özgün fiş, dönem, kaynak/kapanış özeti ve gerekçe kabul eder.');
      const result={journalId:text(input.journalId,'journalId',100),periodId:text(input.periodId,'periodId',100),reason:text(input.reason,'reason',500),expectedSourceDigest:input.expectedSourceDigest,expectedClosureHash:input.expectedClosureHash};
      if(result.reason.length<3 || !hash(result.expectedSourceDigest) || !hash(result.expectedClosureHash))fail('VALIDATION','Açıklayıcı gerekçe ve doğrulanmış kaynak/kapanış özeti gerekli.');
      return result;
    },
    _correctionPreview(c,journalId,asOf,{verify=true}={}) {
      if(verify && (!this._verifyCompany(c).ok || !this._verifyCorrectionNamespaces().ok))fail('INTEGRITY_FAILED','Kayıt bütünlüğü inceleme talebine izin vermiyor.',409);
      const j=this._get("SELECT * FROM journals WHERE company_id=? AND id=? AND status='posted'",c,journalId);
      if(!j)fail('NOT_FOUND','Özgün kesinleşmiş fiş bulunamadı.',404);this._financialScope(j,asOf);
      const period=this._get('SELECT * FROM periods WHERE company_id=? AND ? BETWEEN start_date AND end_date',c,j.date);
      if(period?.status!=='closed')fail('PERIOD_NOT_CLOSED','Bu talep yalnız kapalı dönemdeki kaynaklar için oluşturulur.',409);
      const review=this._get('SELECT * FROM period_close_reviews WHERE company_id=? AND period_id=?',c,period.id);
      if(!review)fail('CLOSURE_REVIEW_REQUIRED','Bu ilk talep akışı özgün incelemeli kapanış görüntüsü gerektirir. İthal eski kapanış için muhasebeci kaynak değerlendirmesi gerekli.',409);
      const closure=this._all("SELECT * FROM audit WHERE company_id=? AND action='period.review-close' AND entity_type='period-close-review' AND entity_id=?",c,review.id);
      if(closure.length!==1 || !this._reconciliationContext(c,review.audit_anchor_id).journalIds.has(j.id))fail('INTEGRITY_FAILED','Özgün fiş kapanışın kaynak kesiminde bulunmuyor.',409);
      const journal=this._journal(c,j.id),sourceDigest=sha(canonical({...this._mapJournal(j),lines:journal.lines}));
      return {companyId:c,scope:'operational-review',periodId:period.id,periodStart:period.start_date,periodEnd:period.end_date,closedAt:period.closed_at,
        closureReviewId:review.id,closureSnapshotDigest:review.readiness_digest,closureAuditId:closure[0].id.toString(),closureAuditHash:closure[0].hash,
        sourceJournalId:j.id,sourceNumber:j.number,sourceDate:j.date,sourceType:j.source_type,sourceId:j.source_id,sourceDigest,
        status:'accountant-review-required',financialEffect:'none',legalApplicability:'unassessed'};
    },
    _createCorrectionRequest(u,c,input) {
      const preview=this._correctionPreview(c,input.journalId);
      if(preview.periodId!==input.periodId || preview.sourceDigest!==input.expectedSourceDigest || preview.closureAuditHash!==input.expectedClosureHash)fail('CORRECTION_SOURCE_STALE','Talep kaynağı değişti. Özgün kaydı yeniden inceleyin.',409);
      const payload={...preview,id:id('correction-request'),reason:input.reason,createdBy:u.id,createdAt:now()};
      this._audit(u,c,ACTION,TYPE,payload.id,payload);
      const audit=this._get("SELECT id,hash FROM audit WHERE company_id=? AND action=? AND entity_id=?",c,ACTION,payload.id);
      const result={...payload,auditId:audit.id.toString(),auditHash:audit.hash};this._outbox(u,c,EVENT,payload.id,result);return result;
    },
    _correctionRequests(c,requestId,asOf) {
      if(!this._verifyCompany(c).ok || !this._verifyCorrectionNamespaces().ok)fail('INTEGRITY_FAILED','İnceleme talebi kaynakları doğrulanamadı.',409);
      const rows=this._sourceReadAuditRows().filter(a=>a.company_id===c&&a.action===ACTION&&(!requestId||a.entity_id===requestId)).reverse();
      const records=rows.map(a=>({...JSON.parse(a.payload),auditId:a.id.toString(),auditHash:a.hash}));
      if(!requestId)return records.filter(record=>!asOf||record.sourceDate<=asOf);
      if(records.length!==1)fail('NOT_FOUND','İnceleme talebi bulunamadı.',404);
      this._financialScope({date:records[0].sourceDate},asOf);return records[0];
    },
    _verifyCorrectionRequests(c) {
      const errors=[],seen=new Set(),company=this._get('SELECT tenant_id FROM companies WHERE id=?',c);
      for(const a of this._sourceReadAuditRows().filter(a=>a.company_id===c&&a.action===ACTION)) {
        try {
          const payload=JSON.parse(a.payload),preview=this._correctionPreview(c,payload.sourceJournalId,undefined,{verify:false});
          const expected={...preview,id:a.entity_id,reason:text(payload.reason,'reason',500),createdBy:a.actor_id,createdAt:payload.createdAt};
          const preceding=this._get('SELECT COALESCE(MAX(id),0) AS id FROM audit WHERE id<?',a.id).id,actor=this._reconciliationActorAt(c,a.actor_id,preceding);
          if(seen.has(a.entity_id) || !/^correction-request-[0-9a-f-]{36}$/u.test(a.entity_id) || a.entity_type!==TYPE || a.tenant_id!==company.tenant_id
            || canonical(payload)!==canonical(expected) || payload.reason.length<3 || new Date(payload.createdAt).toISOString()!==payload.createdAt || payload.createdAt>a.occurred_at
            || BigInt(payload.closureAuditId)>=a.id || !actor?.active || !['admin','accountant'].includes(actor.role) || actor.tenantId!==company.tenant_id || !actor.companyIds.includes(c))throw new Error();
          const result={...expected,auditId:a.id.toString(),auditHash:a.hash};
          const out=this._all('SELECT * FROM outbox WHERE entity_id=?',a.entity_id),cache=this._all('SELECT * FROM idempotency WHERE action=?',ACTION).filter(row=>{try{return JSON.parse(row.response)?.id===a.entity_id;}catch{return false;}});
          const input={journalId:payload.sourceJournalId,periodId:payload.periodId,reason:payload.reason,expectedSourceDigest:payload.sourceDigest,expectedClosureHash:payload.closureAuditHash};
          if(out.length!==1 || out[0].company_id!==c || out[0].tenant_id!==company.tenant_id || out[0].event_type!==EVENT || out[0].payload!==canonical(result)
            || cache.length!==1 || cache[0].company_id!==c || cache[0].tenant_id!==company.tenant_id || cache[0].user_id!==a.actor_id || cache[0].payload_hash!==sha(canonical(input)) || canonical(JSON.parse(cache[0].response))!==canonical(result))throw new Error();
        }catch{errors.push(`Correction request source mismatch ${a.entity_id}`);}
        seen.add(a.entity_id);
      }
      for(const out of this._all('SELECT entity_id FROM outbox WHERE company_id=? AND event_type=?',c,EVENT))if(!seen.has(out.entity_id))errors.push('Orphan correction request outbox');
      for(const cache of this._all('SELECT * FROM idempotency WHERE company_id=? AND action=?',c,ACTION)) {let requestId;try{requestId=JSON.parse(cache.response)?.id;}catch{}if(!seen.has(requestId))errors.push('Orphan correction request receipt');}
      return errors;
    },
    _verifyCorrectionNamespaces() {
      const companies=new Map(this._all('SELECT id,tenant_id FROM companies').map(c=>[c.id,c.tenant_id])),errors=[];
      const audit=this._sourceReadAuditRows().filter(a=>a.action===ACTION||a.entity_type===TYPE),claims=new Map();
      for(const a of audit) {if(a.action!==ACTION||a.entity_type!==TYPE||companies.get(a.company_id)!==a.tenant_id||claims.has(a.entity_id))errors.push('Unowned correction request audit namespace');claims.set(a.entity_id,a);}
      for(const out of this._all('SELECT * FROM outbox WHERE event_type=?',EVENT)) {const a=claims.get(out.entity_id);if(!a||a.company_id!==out.company_id||companies.get(out.company_id)!==out.tenant_id)errors.push('Unowned correction request outbox namespace');}
      for(const cache of this._all('SELECT * FROM idempotency WHERE action=?',ACTION)) {let requestId;try{requestId=JSON.parse(cache.response)?.id;}catch{}const a=claims.get(requestId);if(!a||a.company_id!==cache.company_id||companies.get(cache.company_id)!==cache.tenant_id)errors.push('Unowned correction request receipt namespace');}
      return {ok:errors.length===0,errors};
    },
  };
}
