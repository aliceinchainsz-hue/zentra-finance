const esc=value=>String(value ?? '').replace(/[&<>"']/g,char=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[char]));
const object=value=>value!==null && typeof value==='object' && !Array.isArray(value);
const text=value=>typeof value==='string' && value.isWellFormed() && value.trim().length>0 && !/[\u0000-\u001f\u007f]/u.test(value);
const humanValue=value=>typeof value==='string' && value.isWellFormed() && !/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/u.test(value);
const humanText=value=>humanValue(value) && value.trim().length>0;
const keys=(value,names)=>object(value) && Object.keys(value).length===names.length && names.every(name=>Object.hasOwn(value,name));
const amount=value=>typeof value==='string' && /^-?(?:0|[1-9]\d*)\.\d{2}$/.test(value) && value!=='-0.00';
const cents=value=>BigInt(value.replace('.',''));
const decimal=value=>{const negative=value<0n,absolute=negative?-value:value;return (negative?'-':'')+(absolute/100n)+'.'+String(absolute%100n).padStart(2,'0');};
const date=value=>typeof value==='string' && /^\d{4}-\d{2}-\d{2}$/.test(value) && value>='1900-01-01' && value<='9999-12-31'
  && Number.isFinite(Date.parse(value+'T00:00:00.000Z')) && new Date(value+'T00:00:00.000Z').toISOString().slice(0,10)===value;
const iso=value=>typeof value==='string' && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(value)
  && Number.isFinite(Date.parse(value)) && new Date(value).toISOString()===value;
const digest=value=>typeof value==='string' && /^[a-f0-9]{64}$/.test(value);
const counter=value=>typeof value==='string' && /^(?:0|[1-9]\d*)$/.test(value);
const nullableId=value=>value===null || text(value);
const kind=value=>['party','cash'].includes(value);
const ruleVersion='RECONCILIATION-LEDGER-PREFIX-v1';
const canonical=value=>Array.isArray(value)?'['+value.map(canonical).join(',')+']':object(value)?'{'+Object.keys(value).sort().map(key=>JSON.stringify(key)+':'+canonical(value[key])).join(',')+'}':JSON.stringify(value);
const equal=(left,right)=>canonical(left)===canonical(right);
async function sha(value){return [...new Uint8Array(await crypto.subtle.digest('SHA-256',new TextEncoder().encode(canonical(value))))].map(byte=>byte.toString(16).padStart(2,'0')).join('');}
export function normalizeDeclaredBalance(value){
  if(typeof value!=='string' || value.length>128 || !/^-?\d+(?:\.\d{1,2})?$/.test(value))return null;
  const negative=value.startsWith('-'),[integer,fraction='']=(negative?value.slice(1):value).split('.');
  const result=BigInt(integer)*100n+BigInt(fraction.padEnd(2,'0'));return decimal(negative?-result:result);
}
export const reconciliationPath=path=>/^\/api\/companies\/[^/]+\/(?:reconciliation-preview|reconciliations)(?:\/|\?|$)/.test(path)
  || /^\/api\/companies\/[^/]+\/periods\/[^/]+\/(?:readiness|review-close)(?:\?|$)/.test(path);
export const reconciliationErrorMessage=error=>({RECONCILIATION_STALE:'Defterin kaynakları bu görüntüden sonra değişti. Önizlemeyi yenileyin ve tutarları yeniden karşılaştırın.',RECONCILIATION_DIFFERENCE:'Defter ile beyan arasında fark var. Bu mutabakat onaylanamaz.',RECONCILIATION_VOID:'Bu mutabakat iptal edilmiş. Gerekirse yeni bir kayıt oluşturun.',RECONCILIATION_DEPENDENCY:'Bu hesap ve tarih için etkin bir mutabakat var. Önce mevcut kaydı gerekçesiyle iptal edin.',NO_CHANGE:'Mutabakat zaten bu durumda. Yeni bir işlem kaydedilmedi.',PERIOD_NOT_READY:'Dönemin gerekli kontrolleri tamamlanmadı. Eksik mutabakatları inceleyin.',PERIOD_REVIEW_STALE:'Dönem kaynakları son kontrolden sonra değişti. Kapanış hazırlığını yenileyin.',REVIEW_REQUIRED:'Dönemi kapatmadan önce hazırlık kontrollerini ve gerekçenizi tamamlayın.',PERIOD_CLOSED:'Seçilen dönem kapalı. Kapanışın dayandığı mutabakatlar değiştirilemez.'}[error?.code] || error?.message);
function invalid(key,detail){
  const error=new Error(key?'Sunucu yanıtı doğrulanamadı. İşlem gerçekleşmiş olabilir; aynı formu değiştirmeden tekrar gönderin veya kayıt listesini inceleyin.':'Sunucu yanıtı doğrulanamadı. Hesap karşılaştırması gösterilmedi; yeniden yükleyin.');
  error.code=key?'AMBIGUOUS_RESPONSE':'INVALID_RESPONSE';error.ambiguous=Boolean(key);error.detail=detail;return error;
}
const snapshotKeys=['companyId','kind','targetId','asOf','currency','ruleVersion','balance','rows'];
const rowKeys=['id','journalId','lineNo','date','accountCode','partyId','cashAccountId','debit','credit','balance','sourceType','sourceId','reversalOf','journalNumber','description','sourceAuditId'];
function snapshotValid(snapshot,companyId,{company=false}={}){
  if(!keys(snapshot,snapshotKeys) || snapshot.companyId!==companyId || !(company?snapshot.kind==='company' && snapshot.targetId===companyId:kind(snapshot.kind)) || !text(snapshot.targetId) || !date(snapshot.asOf)
    || snapshot.currency!=='TRY' || snapshot.ruleVersion!==ruleVersion || !amount(snapshot.balance) || !Array.isArray(snapshot.rows))return false;
  let balance=0n;const ids=new Set(),lines=new Set();
  for(const row of snapshot.rows){
    if(!keys(row,rowKeys) || !['id','journalId','accountCode','sourceType','sourceId'].every(name=>text(row[name])) || !humanText(row.journalNumber)
      || !Number.isSafeInteger(row.lineNo) || row.lineNo<1 || !date(row.date) || row.date>snapshot.asOf
      || !['partyId','cashAccountId','reversalOf'].every(name=>nullableId(row[name])) || !(row.sourceAuditId===null || counter(row.sourceAuditId))
      || !humanValue(row.description) || !['debit','credit','balance'].every(name=>amount(row[name]))
      || cents(row.debit)<0n || cents(row.credit)<0n || (cents(row.debit)>0n)===(cents(row.credit)>0n)
      || !company && row[snapshot.kind==='party'?'partyId':'cashAccountId']!==snapshot.targetId || ids.has(row.id) || lines.has(row.journalId+':'+row.lineNo))return false;
    ids.add(row.id);lines.add(row.journalId+':'+row.lineNo);balance+=cents(row.debit)-cents(row.credit);
    if(cents(row.balance)!==balance)return false;
  }
  return cents(snapshot.balance)===balance;
}
const baseKeys=['id','companyId','kind','targetId','asOf','currency','declaredBalance','ledgerBalance','difference','sourceDigest','reason','createdAt','createdBy','auditAnchorId','ruleVersion','status','confirmationEventId','voidEventId'];
const eventKeys=['id','companyId','reconciliationId','kind','reason','sourceDigest','auditAnchorId','createdAt','createdBy'];
function baseValid(record,companyId){
  return ['id','targetId','createdBy'].every(name=>text(record?.[name])) && humanText(record.reason) && record.companyId===companyId && kind(record.kind) && date(record.asOf)
    && record.currency==='TRY' && record.ruleVersion===ruleVersion && ['declaredBalance','ledgerBalance','difference'].every(name=>amount(record[name]))
    && cents(record.difference)===cents(record.ledgerBalance)-cents(record.declaredBalance) && digest(record.sourceDigest) && iso(record.createdAt) && counter(record.auditAnchorId)
    && ['created','confirmed','void'].includes(record.status) && ['confirmationEventId','voidEventId'].every(name=>nullableId(record[name]))
    && (record.status==='created'?record.confirmationEventId===null && record.voidEventId===null:record.status==='confirmed'?text(record.confirmationEventId) && record.voidEventId===null:text(record.voidEventId));
}
function freshnessValid(record){return keys(record.freshness,['currentDigest','isCurrent']) && digest(record.freshness.currentDigest) && typeof record.freshness.isCurrent==='boolean' && record.freshness.isCurrent===(record.freshness.currentDigest===record.sourceDigest);}
function eventValid(event,record){
  return keys(event,eventKeys) && ['id','createdBy'].every(name=>text(event[name])) && humanText(event.reason) && event.companyId===record.companyId && event.reconciliationId===record.id
    && ['confirm','void'].includes(event.kind) && event.sourceDigest===record.sourceDigest && counter(event.auditAnchorId) && BigInt(event.auditAnchorId)>BigInt(record.auditAnchorId)
    && iso(event.createdAt) && event.createdAt>=record.createdAt;
}
async function recordValid(record,companyId,{detail=false}={}){
  if(!keys(record,[...baseKeys,'freshness',...(detail?['sourceSnapshot','events']:[])]) || !baseValid(record,companyId) || !freshnessValid(record))return false;
  if(!detail)return true;
  const snapshot=record.sourceSnapshot;
  if(!snapshotValid(snapshot,companyId) || !['kind','targetId','asOf','currency','ruleVersion'].every(name=>record[name]===snapshot[name]) || record.ledgerBalance!==snapshot.balance
    || await sha(snapshot)!==record.sourceDigest || !Array.isArray(record.events) || record.events.length>2 || !record.events.every(event=>eventValid(event,record))
    || new Set(record.events.map(event=>event.id)).size!==record.events.length)return false;
  let previousAnchor=BigInt(record.auditAnchorId);
  for(const event of record.events){const anchor=BigInt(event.auditAnchorId);if(anchor<=previousAnchor)return false;previousAnchor=anchor;}
  const confirmation=record.events.filter(event=>event.kind==='confirm'),voids=record.events.filter(event=>event.kind==='void');
  if(confirmation.length>1 || voids.length>1 || record.confirmationEventId!==(confirmation[0]?.id || null) || record.voidEventId!==(voids[0]?.id || null))return false;
  if(confirmation.length && record.difference!=='0.00' || voids.length && record.events.at(-1).kind!=='void')return false;
  return record.status===(voids.length?'void':confirmation.length?'confirmed':'created');
}
const immutableRecord=(left,right)=>baseKeys.filter(name=>!['status','confirmationEventId','voidEventId'].includes(name)).every(name=>left[name]===right[name]) && equal(left.sourceSnapshot,right.sourceSnapshot);
export async function validateReconciliationOutcome(path,value,context={}){
  const {method='GET',body,key,expectedActor,expectedPreview,expectedReconciliation,expectedReadiness}=context;
  const url=new URL(path,'http://localhost'),match=url.pathname.match(/^\/api\/companies\/([^/]+)\/(reconciliation-preview|reconciliations|periods)(?:\/([^/]+))?(?:\/(confirm|void|readiness|review-close))?$/);
  let valid=false;
  if(match){
    const companyId=decodeURIComponent(match[1]),resource=match[2],id=match[3]?decodeURIComponent(match[3]):null,operation=match[4] || null;
    if(method==='POST' && (!expectedActor?.active || !['admin','accountant'].includes(expectedActor.role)))throw invalid(key,'Unexpected command authority');
    if(resource==='reconciliation-preview' && method==='GET' && id===null && operation===null){
      valid=keys(value,[...snapshotKeys,'sourceDigest','sourceSnapshot','targetName']) && humanText(value.targetName) && snapshotValid(value.sourceSnapshot,companyId)
        && snapshotKeys.every(name=>equal(value[name],value.sourceSnapshot[name])) && digest(value.sourceDigest) && await sha(value.sourceSnapshot)===value.sourceDigest
        && value.kind===url.searchParams.get('kind') && value.targetId===url.searchParams.get('targetId') && value.asOf===url.searchParams.get('asOf');
    }else if(resource==='reconciliations' && method==='GET' && operation===null){
      valid=id===null?Array.isArray(value) && new Set(value.map(record=>record.id)).size===value.length && (await Promise.all(value.map(record=>recordValid(record,companyId)))).every(Boolean)
        :await recordValid(value,companyId,{detail:true}) && value.id===id;
    }else if(resource==='reconciliations' && method==='POST' && id===null && operation===null){
      valid=await recordValid(value,companyId,{detail:true}) && value.status==='created' && value.events.length===0 && value.createdBy===expectedActor?.id
        && value.freshness.isCurrent && object(body) && value.kind===body.kind && value.targetId===body.targetId && value.asOf===body.asOf
        && value.declaredBalance===normalizeDeclaredBalance(body.declaredBalance) && humanText(body.reason) && value.reason===body.reason.trim() && value.sourceDigest===body.expectedSnapshot;
      if(valid && expectedPreview)valid=expectedPreview.sourceDigest===value.sourceDigest && equal(expectedPreview.sourceSnapshot,value.sourceSnapshot);
    }else if(resource==='reconciliations' && method==='POST' && id!==null && ['confirm','void'].includes(operation)){
      valid=keys(value,['companyId','action','event','reconciliation']) && value.companyId===companyId && value.action==='reconciliation.'+operation
        && object(body) && humanText(body.reason)
        && await recordValid(value.reconciliation,companyId,{detail:true}) && value.reconciliation.id===id && eventValid(value.event,value.reconciliation)
        && value.event.kind===operation && value.event.createdBy===expectedActor?.id && value.event.reason===body?.reason?.trim()
        && equal(value.event,value.reconciliation.events.find(event=>event.id===value.event.id)) && value.reconciliation.status===(operation==='confirm'?'confirmed':'void')
        && (operation!=='confirm' || value.reconciliation.sourceDigest===body?.expectedSnapshot && value.reconciliation.difference==='0.00' && value.reconciliation.freshness.isCurrent);
      if(valid && expectedReconciliation){
        const knownIndex=expectedReconciliation.events.findIndex(event=>event.id===value.event.id),knownPrefix=knownIndex<0?expectedReconciliation.events:expectedReconciliation.events.slice(0,knownIndex+1);
        valid=immutableRecord(expectedReconciliation,value.reconciliation) && knownPrefix.every((event,index)=>equal(event,value.reconciliation.events[index]));
      }
    }else if(resource==='periods' && id!==null && method==='GET' && operation==='readiness')valid=await readinessValid(value,companyId,id);
    else if(resource==='periods' && id!==null && method==='POST' && operation==='review-close')valid=await closeValid(value,companyId,id,{body,expectedActor,expectedReadiness});
  }
  if(!valid)throw invalid(key,'Unexpected reconciliation outcome');return value;
}
export async function parseReconciliationResponse(response,context){
  let value;try{value=JSON.parse(await response.text());}catch{if(response.ok)throw invalid(context.key,'Invalid JSON response');}
  if(!response.ok){const error=new Error(value?.message || value?.error?.message || 'Mutabakat işlemi tamamlanamadı.');error.status=response.status;error.code=value?.code || value?.error?.code || 'HTTP_ERROR';throw error;}
  if(!response.headers.get('content-type')?.toLowerCase().includes('application/json'))throw invalid(context.key,'Unexpected content type');
  return validateReconciliationOutcome(context.path,value,context);
}
const readinessKeys=['companyId','periodId','start','end','status','currency','ruleVersion','sourceDigest','sourceSnapshot','requirements','blockers','ready','integrityOk','trialBalanceDifference'];
const requirementKeys=['kind','targetId','asOf','ledgerBalance','sourceDigest','reconciliationId','status','declaredBalance','difference','reconciliationSourceDigest','confirmationEventId','isCurrent','sourceRowCount'];
async function readinessValid(value,companyId,periodId,{stable=false}={}){
  if(!keys(value,[...readinessKeys,...(stable?[]:['snapshotId','generatedAt','information'])]) || value.companyId!==companyId || value.periodId!==periodId
    || !date(value.start) || !date(value.end) || value.start>value.end || !['open','closed'].includes(value.status) || value.currency!=='TRY' || value.ruleVersion!==ruleVersion
    || !digest(value.sourceDigest) || !snapshotValid(value.sourceSnapshot,companyId,{company:true}) || value.sourceSnapshot.asOf!==value.end
    || await sha(value.sourceSnapshot)!==value.sourceDigest || !amount(value.trialBalanceDifference) || value.trialBalanceDifference!==value.sourceSnapshot.balance
    || typeof value.ready!=='boolean' || typeof value.integrityOk!=='boolean' || !Array.isArray(value.requirements) || !Array.isArray(value.blockers))return false;
  const targets=new Set();for(const row of value.sourceSnapshot.rows)for(const [kind,targetId] of [['party',row.partyId],['cash',row.cashAccountId]])if(targetId)targets.add(kind+':'+targetId);
  const seen=new Set(),blockers=[];
  for(const requirement of value.requirements){
    if(!keys(requirement,requirementKeys) || !kind(requirement.kind) || !text(requirement.targetId) || requirement.asOf!==value.end
      || !amount(requirement.ledgerBalance) || !digest(requirement.sourceDigest) || !['missing','created','confirmed','void'].includes(requirement.status)
      || !nullableId(requirement.reconciliationId) || !nullableId(requirement.confirmationEventId) || typeof requirement.isCurrent!=='boolean'
      || !Number.isSafeInteger(requirement.sourceRowCount) || requirement.sourceRowCount<1 || !targets.has(requirement.kind+':'+requirement.targetId) || seen.has(requirement.kind+':'+requirement.targetId))return false;
    seen.add(requirement.kind+':'+requirement.targetId);
    let balance=0n;
    const rows=value.sourceSnapshot.rows.filter(row=>row[requirement.kind==='party'?'partyId':'cashAccountId']===requirement.targetId).map(row=>{balance+=cents(row.debit)-cents(row.credit);return {...row,balance:decimal(balance)};});
    const snapshot={...value.sourceSnapshot,kind:requirement.kind,targetId:requirement.targetId,balance:decimal(balance),rows};
    if(rows.length!==requirement.sourceRowCount || snapshot.balance!==requirement.ledgerBalance || await sha(snapshot)!==requirement.sourceDigest)return false;
    const code=code=>blockers.push({code,kind:requirement.kind,targetId:requirement.targetId,reconciliationId:requirement.reconciliationId});
    if(requirement.status==='missing'){
      if(requirement.reconciliationId!==null || requirement.declaredBalance!==null || requirement.difference!==null || requirement.reconciliationSourceDigest!==null || requirement.confirmationEventId!==null || requirement.isCurrent)return false;
      code('MISSING_RECONCILIATION');
    }else{
      if(!text(requirement.reconciliationId) || !amount(requirement.declaredBalance) || !amount(requirement.difference) || !digest(requirement.reconciliationSourceDigest)
        || requirement.isCurrent!==(requirement.reconciliationSourceDigest===requirement.sourceDigest)
        || requirement.status==='confirmed' && (!text(requirement.confirmationEventId) || requirement.difference!=='0.00')
        || requirement.status==='created' && requirement.confirmationEventId!==null
        || requirement.isCurrent && cents(requirement.difference)!==cents(requirement.ledgerBalance)-cents(requirement.declaredBalance))return false;
      if(requirement.status==='void')code('RECONCILIATION_VOID');else if(requirement.status!=='confirmed')code('RECONCILIATION_UNCONFIRMED');
      if(requirement.difference!=='0.00')code('RECONCILIATION_DIFFERENCE');if(!requirement.isCurrent)code('RECONCILIATION_STALE');
    }
  }
  if(seen.size!==targets.size)return false;
  const companyBlock=code=>blockers.push({code,kind:null,targetId:null,reconciliationId:null});
  if(value.status==='closed')companyBlock('PERIOD_CLOSED');if(!value.integrityOk)companyBlock('INTEGRITY_FAILED');if(value.trialBalanceDifference!=='0.00')companyBlock('UNBALANCED_JOURNAL');
  if(!equal(blockers,value.blockers) || value.ready!==(blockers.length===0))return false;
  if(!stable){
    if(!digest(value.snapshotId) || !iso(value.generatedAt) || !keys(value.information,['openDocumentCount','openOrderCount'])
      || !['openDocumentCount','openOrderCount'].every(name=>Number.isSafeInteger(value.information[name]) && value.information[name]>=0))return false;
    const saved=Object.fromEntries(readinessKeys.map(name=>[name,value[name]]));if(await sha(saved)!==value.snapshotId)return false;
  }
  return true;
}
async function closeValid(value,companyId,periodId,{body,expectedActor,expectedReadiness}){
  if(!keys(value,['id','start','end','status','review']) || value.id!==periodId || value.status!=='closed' || !date(value.start) || !date(value.end) || value.start>value.end
    || !keys(value.review,['id','companyId','periodId','reason','readinessDigest','readinessSnapshot','auditAnchorId','createdAt','createdBy']) || !text(value.review.id)
    || value.review.companyId!==companyId || value.review.periodId!==periodId || !humanText(body?.reason) || !humanText(value.review.reason) || value.review.reason!==body.reason.trim()
    || !digest(value.review.readinessDigest) || value.review.readinessDigest!==body?.expectedSnapshot || !counter(value.review.auditAnchorId)
    || !iso(value.review.createdAt) || value.review.createdBy!==expectedActor?.id || expectedActor?.role!=='admin')return false;
  const snapshot=value.review.readinessSnapshot;
  if(!await readinessValid(snapshot,companyId,periodId,{stable:true}) || !snapshot.ready || snapshot.status!=='open' || value.start!==snapshot.start || value.end!==snapshot.end
    || await sha(snapshot)!==value.review.readinessDigest)return false;
  if(expectedReadiness){const expected=Object.fromEntries(readinessKeys.map(name=>[name,expectedReadiness[name]]));if(expectedReadiness.snapshotId!==value.review.readinessDigest || !equal(expected,snapshot))return false;}
  return true;
}
const statusLabel=status=>({created:'Açık',confirmed:'Onaylandı',void:'İptal'}[status] || status);
const statusBadge=record=>`<span class="status ${record.status==='confirmed'?'status-green':record.status==='void'?'status-gray':'status-amber'}">${esc(statusLabel(record.status))}</span>${record.freshness?.isCurrent===false?'<span class="status status-amber">Kaynak değişti</span>':''}`;
const targetName=(kind,id,data)=>(kind==='party'?data.parties:data['cash-accounts'])?.find(item=>item.id===id)?.name || id;
const sourceTable=(snapshot,h,id)=>h.table(['Tarih','Kaynak',{label:'Borç',num:true},{label:'Alacak',num:true},{label:'Bakiye',num:true},'Fiş'],snapshot.rows.map(row=>{
  const attrs=`data-id="${esc(row.sourceId)}" data-kind="${esc(row.sourceType)}" data-journal-id="${esc(row.journalId)}" data-as-of="${esc(snapshot.asOf)}"`;
  return `<tr><td>${h.date(row.date)}</td><td><button class="table-link" data-action="reconciliation-source" ${attrs} data-testid="reconciliation-source-${esc(row.id)}">${esc(row.description || row.sourceType)}</button><div class="cell-secondary">${esc(row.journalNumber)} · ${esc(row.accountCode)}</div></td><td class="num money">${h.money(row.debit)}</td><td class="num money">${h.money(row.credit)}</td><td class="num money">${h.money(row.balance)}</td><td><button class="table-link" data-action="reconciliation-journal" ${attrs} data-testid="reconciliation-journal-${esc(row.id)}">Yevmiye fişi ${h.icon('arrow')}</button></td></tr>`;
}),id,'Bu tarihe kadar hareket yok','Bu hesabın defter bakiyesi sıfırdır.');
export function renderReconciliationPage({data,reconciliation},h){
  const model=reconciliation,preview=model.preview,targets=model.kind==='party'?data.parties:data['cash-accounts'];
  const filter=`<form class="reconciliation-filter" data-form="reconciliation-filter" data-testid="reconciliation-filter"><div class="reconciliation-filter-fields">${h.select('Hesap türü','kind',[h.option('party','Cari hesap',model.kind),h.option('cash','Kasa / banka',model.kind)].join(''),{id:'reconciliation-kind',test:'reconciliation-kind'})}${h.select('Karşılaştırılacak hesap','targetId',targets.map(item=>h.option(item.id,(item.code?item.code+' · ':'')+item.name,model.targetId)).join(''),{id:'reconciliation-target',test:'reconciliation-target'})}${h.field('Mutabakat tarihi','asOf',model.asOf,{id:'reconciliation-as-of',type:'date',test:'reconciliation-as-of'})}<button type="submit" class="btn btn-primary" data-testid="reconciliation-preview-submit"${targets.length?'':' disabled'}>Defteri karşılaştır</button></div>${h.formError()}</form>`;
  const explanation='<div class="reconciliation-policy"><strong>Aynı tarih, aynı hesap, aynı işaret</strong><p>Defter ve sentetik karşı taraf beyanı borç − alacak yönünde karşılaştırılır. Negatif bakiye yazılabilir; müşteri, tedarikçi veya banka türüne göre işaret değiştirilmez. Bu kayıt banka ya da karşı taraf onayı oluşturmaz.</p></div>';
  let comparison=h.empty('Karşılaştırılacak hesap yok','Önce cari veya kasa / banka hesabı oluşturun.','people');
  if(preview){
    const summary=`<div class="reconciliation-summary" data-testid="reconciliation-preview"><div><span>Defter bakiyesi</span><strong data-testid="reconciliation-ledger-balance">${h.money(preview.balance)} TRY</strong></div><div><span>Mutabakat tarihi</span><strong>${h.date(preview.asOf)}</strong></div><div><span>Seçilen hesap</span><strong>${esc(preview.targetName)}</strong></div></div>`;
    const form=h.canReconcile(preview.asOf)?`<form class="wide-form" data-form="reconciliation-create" data-kind="${esc(preview.kind)}" data-target-id="${esc(preview.targetId)}" data-as-of="${esc(preview.asOf)}" data-snapshot="${esc(preview.sourceDigest)}" data-selection="${esc(model.selectionEpoch)}" data-testid="reconciliation-create-form"><div class="reconciliation-entry-fields">${h.field('Sentetik karşı taraf beyanı · TRY','declaredBalance','',{id:'reconciliation-declared',decimal:true,max:128,test:'reconciliation-declared',hint:'Örnek: 120.50, -120.50 veya 0. Nokta kullanın; en çok iki ondalık.'})}${h.field('Beyan ve kayıt gerekçesi','reason','',{id:'reconciliation-reason',max:200,test:'reconciliation-reason'})}</div><div class="reconciliation-difference" role="status"><span>Fark · defter − beyan</span><strong data-testid="reconciliation-difference">—</strong></div>${h.formError()}<button type="submit" class="btn btn-primary" data-testid="reconciliation-create-submit">Açık mutabakat kaydı oluştur</button><p class="hint">Bu kayıt mali fiş oluşturmaz. Onay için fark sıfır olmalı ve defterin kaynakları değişmemiş olmalıdır.</p></form>`:h.editable()?'<p class="target-unavailable" data-testid="reconciliation-period-closed">Mutabakat tarihi kapalı bir dönemde. Kapanışın dayandığı kayıtlar değiştirilemez; kaynakları inceleyebilirsiniz.</p>':'';
    comparison=h.card('Hesap karşılaştırması','Mutabakat tarihindeki kesinleşmiş kaynak hareketleri',summary+form+sourceTable(preview.sourceSnapshot,h,'reconciliation-preview-sources'));
  }
  const rows=model.records.map(record=>`<tr><td><button class="table-link" data-action="reconciliation-detail" data-id="${esc(record.id)}" data-testid="reconciliation-detail-${esc(record.id)}">${esc(targetName(record.kind,record.targetId,data))}</button><div class="cell-secondary">${record.kind==='party'?'Cari':'Kasa / banka'} · ${h.date(record.asOf)}</div></td><td class="num money">${h.money(record.ledgerBalance)}</td><td class="num money">${h.money(record.declaredBalance)}</td><td class="num money">${h.money(record.difference)}</td><td>${statusBadge(record)}</td><td>${esc(record.reason)}</td></tr>`);
  return `${h.heading('Mutabakat','Defter bakiyesi ile sentetik beyanı kaynağına kadar karşılaştırın.')}${h.scopeForm()}${h.readonly()}${explanation}${filter}${comparison}<div class="section-gap">${h.card('Mutabakat kayıtları','Güncel durum gösterilir; mutabakat tarihi mali kaynakların kesimidir.',h.table(['Hesap / tarih',{label:'Defter',num:true},{label:'Beyan',num:true},{label:'Fark',num:true},'Güncel durum','Gerekçe'],rows,'reconciliations-table','Henüz mutabakat yok','Seçili hesap için karşılaştırmayı inceleyip açık bir kayıt oluşturun.'))}</div><div class="section-gap">${h.foot()}</div>`;
}
export function reconciliationDetailBody(record,h){
  const events=record.events.map(event=>`<tr><td>${esc(event.kind==='confirm'?'Onay':'İptal')}</td><td>${esc(event.createdAt)}</td><td class="mono">${esc(event.createdBy)}</td><td>${esc(event.reason)}</td></tr>`);
  const canConfirm=h.canReconcile(record.asOf) && record.status==='created' && record.difference==='0.00' && record.freshness.isCurrent;
  const canVoid=h.canReconcile(record.asOf) && record.status!=='void';
  return `<div data-testid="reconciliation-detail" data-id="${esc(record.id)}"><div class="detail-grid">${h.detailItem('Kaynak kayıt',record.id)}${h.detailItem('Mutabakat tarihi',record.asOf)}${h.detailItem('Defter bakiyesi',record.ledgerBalance+' TRY')}${h.detailItem('Sentetik beyan',record.declaredBalance+' TRY')}${h.detailItem('Fark · defter − beyan',record.difference+' TRY')}${h.detailItem('Kayıt gerekçesi',record.reason)}${h.detailItem('Kayıt zamanı',record.createdAt)}${h.detailItem('Kaydı oluşturan',record.createdBy)}</div><div class="reconciliation-detail-status" data-testid="reconciliation-current-status">${statusBadge(record)}</div>${record.freshness.isCurrent?'':'<p class="target-unavailable" data-testid="reconciliation-stale">Defterin kaynakları değişti. Eski karşılaştırma korunur; güncel kaynaklara göre yeni kayıt gerekebilir.</p>'}<div class="detail-toolbar">${canConfirm?`<button class="btn btn-primary" data-action="reconciliation-confirm" data-id="${esc(record.id)}" data-testid="reconciliation-confirm">Sıfır farkı onayla</button>`:''}${canVoid?`<button class="btn btn-danger" data-action="reconciliation-void" data-id="${esc(record.id)}" data-testid="reconciliation-void">Gerekçeli iptal</button>`:''}</div><p class="hint">Güncel iş akışı durumu gösterilir. Aşağıdaki kaynaklar mutabakat yaratıldığındaki ${esc(record.asOf)} tarih kesimine aittir.</p>${sourceTable(record.sourceSnapshot,h,'reconciliation-sources')}<div class="section-gap">${h.table(['İşlem','Kayıt zamanı','İşlemi yapan','Gerekçe'],events,'reconciliation-events','Henüz onay veya iptal yok','Bu kayıt açık olarak oluşturuldu.')}</div></div>`;
}
export function reconciliationActionBody(record,kind,h){
  const allowed=h.canReconcile(record.asOf) && (kind==='void'?record.status!=='void':record.status==='created' && record.difference==='0.00' && record.freshness.isCurrent);
  return `<p class="${kind==='void'?'danger-note':'reconciliation-policy'}">${kind==='void'?'Bu mutabakat gerekçeli olarak iptal edilir. Önceki kayıt ve kaynakları korunur.':'Defter ve beyanın sıfır farkı onaylanır. Kaynaklar bu karşılaştırmadan sonra değişmişse işlem reddedilir.'}</p><form data-form="reconciliation-${esc(kind)}" data-id="${esc(record.id)}" data-snapshot="${esc(record.sourceDigest)}" data-testid="reconciliation-${esc(kind)}-form">${h.field('İşlem gerekçesi','reason','',{id:'reconciliation-action-reason',max:200,test:'reconciliation-action-reason'})}${h.formError()}<button type="submit" class="btn ${kind==='void'?'btn-danger':'btn-primary'} full-width" data-testid="reconciliation-${esc(kind)}-submit"${allowed?'':' disabled'}>${kind==='void'?'Mutabakatı iptal et':'Mutabakatı onayla'}</button></form>`;
}
const blockerLabel=code=>({MISSING_RECONCILIATION:'Mutabakat kaydı eksik',RECONCILIATION_UNCONFIRMED:'Mutabakat henüz onaylanmadı',RECONCILIATION_VOID:'Mutabakat iptal edilmiş',RECONCILIATION_DIFFERENCE:'Defter ile beyan arasında fark var',RECONCILIATION_STALE:'Mutabakatın kaynakları değişti',PERIOD_CLOSED:'Dönem zaten kapalı',INTEGRITY_FAILED:'Kayıt bütünlüğü doğrulanamadı',UNBALANCED_JOURNAL:'Defter borç ve alacağı dengeli değil'}[code] || code);
export function readinessBody(readiness,period,h){
  const requirements=readiness.requirements.map(requirement=>{
    const target=targetName(requirement.kind,requirement.targetId,h.data()),attrs=`data-kind="${esc(requirement.kind)}" data-target-id="${esc(requirement.targetId)}" data-as-of="${esc(readiness.end)}"`;
    return `<tr><td><button class="table-link" data-action="reconciliation-target" ${attrs} data-testid="readiness-target-${esc(requirement.kind)}-${esc(requirement.targetId)}">${esc(target)}</button><div class="cell-secondary">${requirement.kind==='party'?'Cari':'Kasa / banka'} · ${requirement.sourceRowCount} kaynak satırı</div></td><td class="num money">${h.money(requirement.ledgerBalance)}</td><td class="num money">${h.money(requirement.declaredBalance)}</td><td>${esc(requirement.status==='missing'?'Eksik':statusLabel(requirement.status))}${requirement.isCurrent?'':'<div class="cell-secondary">Güncel mutabakat gerekli</div>'}</td><td>${requirement.reconciliationId?`<button class="table-link" data-action="reconciliation-detail" data-id="${esc(requirement.reconciliationId)}" data-testid="readiness-reconciliation-${esc(requirement.reconciliationId)}">Kaydı incele</button>`:'—'}</td></tr>`;
  });
  const blockers=readiness.blockers.map(blocker=>`<li>${esc(blockerLabel(blocker.code))}${blocker.targetId?` · ${esc(targetName(blocker.kind,blocker.targetId,h.data()))}`:''}</li>`).join('');
  const writable=h.admin() && h.editable() && readiness.ready && readiness.status==='open';
  const form=h.admin()?`<form class="readiness-form" data-form="period-review-close" data-id="${esc(period.id)}" data-snapshot="${esc(readiness.snapshotId)}" data-testid="period-review-close-form">${h.field('Kapanış gerekçesi','reason','',{id:'period-close-reason',max:200,test:'period-close-reason'})}${h.formError()}<button type="submit" class="btn btn-danger full-width" data-testid="period-close-submit"${writable?'':' disabled'}>Gözden geçirilmiş dönem kapanışını kaydet</button><p class="hint">Kapalı döneme yeni mali kayıt veya ters kayıt girilemez. Bu kapanış görüntüsü ve gerekçesi korunur; dönem yeniden açılmaz.</p></form>`:'<p class="readonly-note">Dönem kapanışını yönetici kaydeder. Buradaki kaynakları ve eksik mutabakatları inceleyebilirsiniz.</p>';
  return `<div data-testid="period-readiness"><div class="readiness-summary" data-testid="readiness-status"><strong>${readiness.ready?'Kapanış kontrolleri tamamlandı':'Kapanış için inceleme gerekli'}</strong><p>${esc(readiness.end)} tarihine kadar hareketi olan her cari ve kasa hesabı için aynı tarihli, sıfır farkla onaylanmış güncel mutabakat gerekir. Sıfır net bakiyeli hesaplar da bu kontrole dahildir.</p></div>${blockers?`<ul class="readiness-blockers" data-testid="readiness-blockers">${blockers}</ul>`:'<p class="reconciliation-policy" data-testid="readiness-blockers">Kapanışı engelleyen kontrol bulunmuyor.</p>'}<div data-testid="readiness-requirements">${h.table(['Hesap',{label:'Defter',num:true},{label:'Beyan',num:true},'Mutabakat','Kaynak'],requirements,'readiness-requirements-table','Hareketi olan cari veya kasa boyutu yok','Defter dengesi ve kayıt bütünlüğü yine kontrol edilir.')}</div><div class="readiness-informational" data-testid="readiness-information">Bilgi: ${readiness.information.openDocumentCount} açık faturada bakiye, ${readiness.information.openOrderCount} açık sipariş bulunuyor. Bu sayılar tek başına kapanışı engellemez.</div>${form}</div>`;
}
