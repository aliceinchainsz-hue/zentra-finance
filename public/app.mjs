import { mountFinanceVisual } from './hub-finance-visual.mjs';
import {documentEvidenceBody,documentEvidenceRequest} from './document-evidence-ui.mjs';
import { capacityIndicatorHtml, capacityIndicatorClass, applyCapacityBar } from './capacity-ui.mjs';
import { parseApiResponse, editableApiError } from './api-client.mjs';
import { suggestOperationalPeriod,operationalPeriodBody } from './period-ui.mjs';
import { correctionPolicy,correctionRequestBody } from './correction-ui.mjs';
import { localCalendarDate } from './local-calendar-date.mjs';
import { createPendingStorage } from './pending-storage.mjs';
import { createDocumentDraftGuard } from './document-draft-guard.mjs';
import { createFormLeaveGuard } from './form-leave-guard.mjs';
import { parseRefundResponse, refundPath, refundEligibleDocument, refundTargetAvailable, refundPolicy, renderRefundPanel, refundRows } from './refund-ui.mjs';
import { readCsvResponse } from './csv-download.mjs';
import { readStockCsvResponse } from './stock-csv-download.mjs';
import { parseStockResponse, stockPath, renderStockPage, stockQuantity, stockPolicy, stockMovementRows } from './stock-ui.mjs';
import { parseOrderResponse, orderPath, renderOrdersPage, orderLineRow, orderDetailBody, orderActionBody, orderEventBody, orderReverseBody, orderOpen, orderLink, orderEventLink, orderErrorMessage } from './order-ui.mjs';
import { accessPath, parseAccessResponse, accessErrorMessage, renderAccessPage, renderAccountPage, accessUserBody, accessEventBody, accessActionBody } from './access-ui.mjs';
import { reconciliationPath, parseReconciliationResponse, reconciliationErrorMessage, normalizeDeclaredBalance, renderReconciliationPage, reconciliationDetailBody, reconciliationActionBody, readinessBody } from './reconciliation-ui.mjs';
import { reportCsvPath, readReportCsv, reportCsvButton } from './report-csv-download.mjs';
import { cashflowPath, parseCashflowResponse, cashflowErrorMessage, cashflowDates, validateCashflowPair, renderCashflowPage, renderSettlementTracking, settlementDetailBody, settlementPaymentBody } from './cashflow-ui.mjs';
import { cashComparisonPath, parseCashComparisonResponse, readCashComparisonCandidate, validateCashComparisonOutcome, validateCashComparisonJournal, validateCashComparisonSource, cashComparisonErrorMessage, comparisonDates, comparisonDefaults, renderCashComparisonSection, renderCashComparisonResults } from './cash-comparison-ui.mjs';
import { normalizeCollectionPriorityFilters } from './collection-priority.mjs';
import { CASH_COMPARISON_TRANSPORT } from './cash-comparison-graph.mjs';
import { deriveCollectionPriorityView, collectionPriorityTokens, renderCollectionPrioritySection, renderCollectionPriorityResults, collectionPriorityDetailBody, collectionPriorityJournalRows, collectionPriorityJournalBody } from './collection-priority-ui.mjs';

const $ = (selector, root = document) => root.querySelector(selector);
const $$ = (selector, root = document) => [...root.querySelectorAll(selector)];
const esc = value => String(value ?? '').replace(/[&<>"']/g, char => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[char]));
const today = () => localCalendarDate(new Date());
const money = value => {
  if (value===undefined || value===null || value==='') return '—';
  const raw = String(value);
  if (!/^-?\d+(?:\.\d+)?$/.test(raw)) return '—';
  const [integer, fraction = ''] = raw.split('.');
  return esc(integer.replace(/\B(?=(\d{3})+(?!\d))/g, '.') + ',' + fraction.padEnd(2, '0'));
};
const date = value => /^\d{4}-\d{2}-\d{2}$/.test(String(value)) ? esc(value.slice(8,10) + '.' + value.slice(5,7) + '.' + value.slice(0,4)) : esc(value || '—');
const validFinancialDate = value => {
  if(value==='')return true;
  if(!/^\d{4}-\d{2}-\d{2}$/.test(value) || value<'1900-01-01' || value>'9999-12-31')return false;
  try {return new Date(value+'T00:00:00.000Z').toISOString().slice(0,10)===value;}catch {return false;}
};
const payableDocument = doc => Boolean(doc) && (doc.currentStatus || doc.status)==='posted'
  && typeof doc.outstanding==='string' && /^\d+(?:\.\d+)?$/.test(doc.outstanding) && !/^0+(?:\.0*)?$/.test(doc.outstanding);
const roleName = role => ({admin:'Yönetici',accountant:'Muhasebeci',viewer:'İzleyici'}[role] || role);
const paths = {
  dashboard:'<rect x="3" y="3" width="7" height="7" rx="1.5"/><rect x="14" y="3" width="7" height="7" rx="1.5"/><rect x="3" y="14" width="7" height="7" rx="1.5"/><rect x="14" y="14" width="7" height="7" rx="1.5"/>',
  people:'<path d="M16 21v-2a4 4 0 0 0-4-4H6a4 4 0 0 0-4 4v2M22 21v-2a4 4 0 0 0-3-3.87"/><circle cx="9" cy="7" r="4"/><path d="M16 3.13a4 4 0 0 1 0 7.75"/>',
  document:'<path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8Z"/><path d="M14 2v6h6M8 13h8M8 17h5"/>',
  wallet:'<path d="M20 8V5a2 2 0 0 0-2-2H5a3 3 0 0 0 0 6h14a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a3 3 0 0 1-3-3V6"/><path d="M21 12h-5v5h5"/><path d="M18 14.5h.01"/>',
  payment:'<path d="M3 8h17M16 4l4 4-4 4M21 16H4M8 12l-4 4 4 4"/>',
  chart:'<path d="M3 3v18h18M7 16v-5M12 16V7M17 16v-9"/>',
  shield:'<path d="m12 2 8 4v6c0 5-8 10-8 10S4 17 4 12V6Z"/><path d="m8 12 3 3 5-6"/>',
  plus:'<path d="M12 5v14M5 12h14"/>',
  arrow:'<path d="M5 12h14M13 6l6 6-6 6"/>',
  refresh:'<path d="M21 4v6h-6M3 20v-6h6"/><path d="M5.2 7a8 8 0 0 1 13.2-2L21 10M3 14l2.6 5A8 8 0 0 0 18.8 17"/>',
  close:'<path d="m6 6 12 12M6 18 18 6"/>',
  check:'<path d="m5 12 4 4L19 6"/>',
  info:'<circle cx="12" cy="12" r="9"/><path d="M12 11v6M12 7h.01"/>',
  bank:'<path d="m3 8 9-5 9 5H3ZM5 10v8M10 10v8M14 10v8M19 10v8M3 21h18M3 18h18"/>',
  logout:'<path d="M9 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h4M16 17l5-5-5-5M21 12H9"/>',
  box:'<path d="m3 7 9-5 9 5v10l-9 5-9-5V7ZM3 7l9 5 9-5M12 12v10M7.5 4.5l9 5"/>',
  calendar:'<rect x="3" y="5" width="18" height="16" rx="2"/><path d="M16 3v4M8 3v4M3 11h18"/>',
  receipt:'<path d="M4 3h16v18l-4-2-4 2-4-2-4 2V3ZM8 7h8M8 11h8M8 15h5"/>',
};
const icon = name => `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${paths[name] || paths.document}</svg>`;
const state = {session:null,sessionGeneration:0,authBusy:false,companies:[],companyId:null,asOf:null,page:'overview',tab:'entry',report:'trial',data:{},pending:new Map(),epoch:0,activeDocument:null};
state.documentDraft = createDocumentDraftGuard({
  confirmDiscard: () => confirm('Bu belge henüz kesinleştirilmedi. Girdiğiniz bilgileri silip devam etmek istiyor musunuz?'),
  onBusy: () => toast('Belge işleniyor. Yanıt gelene kadar bekleyin.',true),
});
state.formLeave = createFormLeaveGuard({
  confirmDiscard: () => confirm('Bu formdaki bilgiler henüz kaydedilmedi. Girdiğiniz bilgileri bırakıp devam etmek istiyor musunuz?'),
});
const stockState={tab:'products',kind:'receipt',documentId:null,deliveryId:null,receiptId:null,receipt:null,productId:null,document:null,delivery:null,report:null,selectionEpoch:0,loading:false,error:null};
const refundState={documentId:null,returnId:null};
const orderState={tab:'entry',order:null,event:null,dialogEpoch:0};
const accessState={roster:null,account:null,target:null,dialogEpoch:0,secretPending:new Map()};
const reconciliationState={kind:'party',targetId:null,asOf:today(),preview:null,records:[],record:null,dialogEpoch:0,selectionEpoch:0,readiness:null,period:null};
const cashflowState={referenceDate:null,horizonEnd:null,dates:null,kind:'all',partyId:'all',status:'all',list:null,flow:null,preview:null,previewSources:null,documentId:null,dialogEpoch:0,selectionEpoch:0,requests:new Set()};
const comparisonState={asOf:null,actualAsOf:null,horizonEnd:null,report:null,sources:null,loading:false,error:null,selectionEpoch:0,dialogEpoch:0,requests:new Set(),detailRequests:new Set()};
const priorityState={filters:normalizeCollectionPriorityFilters(),draft:null,list:null,flow:null,view:null,tokens:null,result:null,error:null,selectionEpoch:0,dialogEpoch:0,documentId:null};
const csvState={job:null,message:'',error:null};
const downloadUrls=new Map();
let focusInteractionEpoch=0;
for(const eventType of ['pointerdown','keydown','wheel','touchstart']) {
  document.addEventListener(eventType,()=>{++focusInteractionEpoch;},{capture:true,passive:true});
}
const pendingIdentity = (scope,hash) => scope.endsWith(':'+hash)?scope:scope+':'+hash;
const pendingStorage = createPendingStorage({pending:state.pending,identity:pendingIdentity,getStorage:()=>sessionStorage});
try {pendingStorage.load();}catch { /* A financial command retries a safe read and shows the storage block before any POST. */ }
const sessionContext = () => ({sessionGeneration:state.sessionGeneration,userId:state.session?.user?.id || null});
const sameBoundary = context => context.sessionGeneration===state.sessionGeneration && context.userId===(state.session?.user?.id || null);
const sameSession = context => Boolean(context.userId) && sameBoundary(context);
const cancelledSession = () => Object.assign(new Error('Oturum veya çalışma görünümü değişti.'),{code:'CANCELLED_SESSION'});
function sessionBoundary(session=null) {
  state.documentDraft?.reset();
  state.formLeave?.reset();
  cancelCsv({clear:true});releaseDownloadUrls();
  ++state.sessionGeneration;++state.epoch;
  Object.assign(state,{session,authBusy:false,companies:[],companyId:null,asOf:null,page:'overview',tab:'entry',report:'trial',reportId:null,paymentTab:'payments',data:{},activeDocument:null});
  Object.assign(stockState,{tab:'products',kind:'receipt',documentId:null,deliveryId:null,receiptId:null,receipt:null,productId:null,document:null,delivery:null,report:null,selectionEpoch:stockState.selectionEpoch+1,loading:false,error:null});
  Object.assign(refundState,{documentId:null,returnId:null});
  Object.assign(orderState,{tab:'entry',order:null,event:null,dialogEpoch:orderState.dialogEpoch+1});
  accessState.secretPending.clear();Object.assign(accessState,{roster:null,account:null,target:null,dialogEpoch:accessState.dialogEpoch+1});
  clearReconciliation();
  clearCashflow();
  clearComparison();
  const dialog=$('#detail-dialog');closeDetailDialog();dialog.innerHTML='';
  clearTimeout(toastTimer);const message=$('#toast');message.hidden=true;message.textContent='';
  return sessionContext();
}
const pages = {overview:['dashboard','Genel bakış','Finansal görünüm'],parties:['people','Cari hesaplar','Şirketinizin iş ortakları'],documents:['document','Satış ve alış','Belgeden deftere, tek akış'],orders:['calendar','Sipariş ve rezervasyon','Planlanan miktardan fiziksel harekete'],stock:['box','Ürün ve stok','Fiziksel hareket ve maliyet defteri'],payments:['payment','Tahsilat ve ödeme','Açık tutarları kapatın'],cash:['wallet','Kasa ve banka','Nakit hareketlerinin merkezi'],cashflow:['calendar','Vadeli nakit akışı','Vadelerden kaynaklara'],reports:['chart','Finans raporları','Her tutarın kaynağı burada'],reconciliations:['check','Mutabakat','Hesap bakiyelerini karşılaştırın'],audit:['shield','Kontrol merkezi','Kayıt güveni ve dönem yönetimi'],access:['people','Kullanıcı ve erişim','Yerel üyelik ve rol yönetimi'],account:['shield','Hesabım','Parola ve yerel oturumlar']};
const hasWriteRole = () => ['admin','accountant'].includes(state.session?.user?.role);
const editable = () => hasWriteRole() && !state.asOf;
const admin = () => state.session?.user?.role === 'admin';
const base = () => '/api/companies/' + encodeURIComponent(state.companyId);
const viewContext = () => ({...sessionContext(),companyId:state.companyId,asOf:state.asOf,epoch:state.epoch});
const sameView = context => sameSession(context) && context.companyId===state.companyId && context.asOf===state.asOf && context.epoch===state.epoch;
const invalidateDetailRead = () => state.detailReadEpoch=(state.detailReadEpoch ?? 0)+1;
const detailContext = () => ({...viewContext(),detailReadEpoch:invalidateDetailRead()});
const sameDetail = context => sameView(context) && context.detailReadEpoch===state.detailReadEpoch;
async function detailApi(resource,context,params={}) {
  try {return await api(financialUrl(resource,context,params));}
  catch(error) {if(sameDetail(context))throw error;}
}
let handledDetailCloses=0;
function completeDetailClose() {state.formLeave?.unbind($$('form',$('#detail-dialog')));++orderState.dialogEpoch;orderState.order=null;orderState.event=null;++accessState.dialogEpoch;accessState.target=null;++reconciliationState.dialogEpoch;reconciliationState.record=null;reconciliationState.readiness=null;reconciliationState.period=null;cancelCashflowReads();++cashflowState.dialogEpoch;cashflowState.preview=null;cashflowState.previewSources=null;cashflowState.documentId=null;invalidateComparisonDialog();invalidatePriorityDialog();}
function allowDetailLeave() {const dialog=$('#detail-dialog');return !dialog.open || !state.formLeave || state.formLeave.allowLeave($$('form',dialog));}
function closeDetailDialog() {if(!allowDetailLeave())return false;invalidateDetailRead();const dialog=$('#detail-dialog');if(dialog.open){completeDetailClose();++handledDetailCloses;dialog.close();}return true;}
function financialUrl(resource,context=viewContext(),params={}) {
  const url=new URL('/api/companies/'+encodeURIComponent(context.companyId)+'/'+resource,location.origin);
  Object.entries(params).forEach(([key,value])=>{if(value!==undefined && value!==null)url.searchParams.set(key,value);});
  if(context.asOf)url.searchParams.set('asOf',context.asOf);
  return url.pathname+url.search;
}
const scopeLabel = (asOf=state.asOf) => asOf?`${asOf} tarihine kadar (dahil)`:'Tüm kesinleşmiş tarihler';
const effectiveScope = report => `Seçili şirket · ${scopeLabel(report?.asOf===undefined?state.asOf:report.asOf)} · TRY`;
const status = value => `<span class="status ${['posted','open'].includes(value)?'status-green':value==='reversed'?'status-gray':value==='closed'?'status-amber':'status-green'}">${esc(({posted:'Kesinleşti',reversed:'Ters kayıt',open:'Açık',closed:'Kapalı'}[value] || value))}</span>`;
const empty = (title, copy, name='document') => `<div class="empty"><div class="empty-icon">${icon(name)}</div><h3>${esc(title)}</h3><p>${esc(copy)}</p></div>`;
const table = (headers, rows, id, emptyTitle='Henüz kayıt yok', emptyCopy='Yeni bir kayıt oluşturduğunuzda burada görünür.') => rows.length ? `<div class="table-wrap"><table data-testid="${esc(id)}"><thead><tr>${headers.map(h => `<th${h.num?' class="num"':''}>${esc(h.label || h)}</th>`).join('')}</tr></thead><tbody>${rows.join('')}</tbody></table></div>` : empty(emptyTitle,emptyCopy);
const card = (title, subtitle, body, actions='') => `<section class="card"><div class="card-heading"><div><h2>${esc(title)}</h2>${subtitle?`<p>${esc(subtitle)}</p>`:''}</div>${actions}</div>${body}</section>`;
const option = (value,label,selected) => `<option value="${esc(value)}"${value===selected?' selected':''}>${esc(label)}</option>`;
const field = (label,name,value='',opts={}) => `<div class="field"><label for="${esc(opts.id || name)}">${esc(label)}</label><input id="${esc(opts.id || name)}" name="${esc(name)}" value="${esc(value)}" type="${esc(opts.type || 'text')}" ${opts.required===false?'':'required'} ${opts.decimal?'inputmode="decimal" autocomplete="off"':''} ${opts.placeholder?`placeholder="${esc(opts.placeholder)}"`:''} ${opts.max?`maxlength="${esc(opts.max)}"`:''} ${opts.type==='date'?`min="${esc(opts.minDate || '1900-01-01')}" max="${esc(opts.maxDate || '9999-12-31')}"`:''} ${opts.readonly?'readonly':''} ${opts.test?`data-testid="${esc(opts.test)}"`:''}>${opts.hint?`<div class="hint">${esc(opts.hint)}</div>`:''}</div>`;
const select = (label,name,options,opts={}) => `<div class="field"><label for="${esc(opts.id || name)}">${esc(label)}</label><select id="${esc(opts.id || name)}" name="${esc(name)}" ${opts.required===false?'':'required'} ${opts.test?`data-testid="${esc(opts.test)}"`:''}>${options}</select></div>`;
const formError = () => '<div class="form-error" role="alert" aria-live="assertive" data-testid="form-error"></div>';
const foot = () => `<div class="data-note"><div class="note-copy">${icon('info')}<span>Sentetik demo verisi · TRY defteri · Yönetim amaçlı ticari kayıt. Resmi muhasebe veya e-belge hizmeti değildir.</span></div><span class="mono">${esc(state.data.overview?.ruleVersion || 'TRY-LINE-HALF-UP-v1')}</span></div>`;
const sourceLink = (id,label) => `<button class="table-link" data-action="source" data-id="${esc(id)}" data-testid="source-link-${esc(id)}">${esc(label || 'Kaynak kayıt')}</button>`;
const journalLink = id => id ? `<button class="table-link" data-action="journal" data-id="${esc(id)}" data-testid="journal-link-${esc(id)}">Yevmiye fişi ${icon('arrow')}</button>` : '<span class="muted">—</span>';

async function api(path,{method='GET',body,key,allowStale=false,signal,expectedUser,expectedReconciliation=reconciliationState.record,expectedPreview=reconciliationState.preview,expectedReadiness=reconciliationState.readiness,expectedSettlementPreview=cashflowState.preview,expectedCashflowSources=cashflowState.previewSources,comparisonCandidate=false,expectedComparisonSources}={}) {
  const context=sessionContext(),csrfToken=state.session?.csrfToken;
  const expectedActor=state.session?.user?structuredClone(state.session.user):null;
  const knownCompanies=accessState.roster?.companies;
  expectedUser ??= path.startsWith('/api/account')?accessState.account || expectedActor:accessState.roster?.users.find(user=>user.id===body?.id);
  const currentUser=path.startsWith('/api/account')?accessState.account || expectedActor:accessState.roster?.users.find(user=>body?.id?user.id===body.id:body?.username && user.username===body.username);
  const expectedOrder=orderState.order,expectedEvent=orderState.event;
  const refundDoc=refundPath(path)?state.data.documents?.find(doc=>doc.id===(body?.documentId || state.data.refunds?.find(item=>path.split('?')[0].split('/')[5]===item.id)?.documentId)):null;
  const expectedKind=refundDoc?(refundDoc.kind==='sale'?'customer-refund':'supplier-refund'):undefined;
  const controller = new AbortController();
  const abortRead=()=>controller.abort();if(signal?.aborted)controller.abort();else signal?.addEventListener('abort',abortRead,{once:true});
  const timer = setTimeout(() => controller.abort(), 20000);
  try {
    const response = await fetch(path,{method,credentials:'same-origin',signal:controller.signal,headers:{Accept:'application/json',...(body!==undefined?{'Content-Type':'application/json'}:{}),...(csrfToken?{'X-CSRF-Token':csrfToken}:{}),...(key?{'Idempotency-Key':key}:{})},...(body!==undefined?{body:JSON.stringify(body)}:{})});
    const result=await (cashComparisonPath(path)?comparisonCandidate?readCashComparisonCandidate:parseCashComparisonResponse:cashflowPath(path,{method,body})?parseCashflowResponse:reconciliationPath(path)?parseReconciliationResponse:accessPath(path)?parseAccessResponse:orderPath(path)?parseOrderResponse:refundPath(path)?parseRefundResponse:stockPath(path)?parseStockResponse:parseApiResponse)(response,{path,method,body,key,expectedKind,expectedOrder,expectedEvent,expectedActor,expectedUser,currentUser,knownCompanies,expectedReconciliation,expectedPreview,expectedReadiness,expectedSettlementPreview,expectedCashflowSources,expectedComparisonSources});
    if(!allowStale && !sameBoundary(context))throw cancelledSession();
    return result;
  } catch(cause) {
    const error=editableApiError(cause);
    error.message=cashComparisonPath(path)?cashComparisonErrorMessage(error):cashflowPath(path,{method,body})?cashflowErrorMessage(error):reconciliationPath(path)?reconciliationErrorMessage(error):accessPath(path)?accessErrorMessage(error):orderErrorMessage(error);
    if(!allowStale && !sameBoundary(context))throw cancelledSession();
    if(error.status===401 && path!=='/api/login' && sameSession(context)) {
      sessionBoundary();renderLogin('Oturum sona erdi. Lütfen yeniden giriş yapın.');
    }
    if (!error.status && !['AMBIGUOUS_RESPONSE','INVALID_RESPONSE','CANCELLED_SESSION'].includes(error.code)) {
      error.message=key?'Sunucudan kesin yanıt alınamadı. Aynı formu değiştirmeden tekrar gönderdiğinizde aynı işlem anahtarı kullanılır; önce kayıt listesini de kontrol edebilirsiniz.':'Veriler yüklenemedi. Sunucuya erişimi kontrol edip tekrar deneyin.';
      error.code=key?'AMBIGUOUS_RESPONSE':'NETWORK_ERROR';
    }
    throw error;
  } finally {clearTimeout(timer);signal?.removeEventListener('abort',abortRead);}
}
async function command(scope,path,body,context=viewContext(),responseContext={}) {
  const hash = [...new Uint8Array(await crypto.subtle.digest('SHA-256',new TextEncoder().encode(JSON.stringify(body))))].map(b=>b.toString(16).padStart(2,'0')).join('');
  if(!sameSession(context))throw cancelledSession();
  const identity=pendingIdentity(scope,hash);
  const key = pendingStorage.prepare(identity,hash,()=>crypto.randomUUID());
  const result = await api(path,{method:'POST',body,key,...responseContext});
  if(sameView(context) && state.pending.get(identity)?.key===key) {
    pendingStorage.complete(identity,key);
  }
  if(!sameSession(context))throw cancelledSession();
  return result;
}
async function secretCommand(scope,path,body,context,expectedUser){
  // Credentials are compared only in memory: no password-derived commitment or
  // complete credential command enters the persistent financial retry map.
  if(!sameSession(context))throw cancelledSession();
  const serialized=JSON.stringify(body),existing=accessState.secretPending.get(scope);
  const record=existing?.body===serialized?existing:{body:serialized,key:crypto.randomUUID(),expectedUser:expectedUser?structuredClone(expectedUser):null};
  accessState.secretPending.set(scope,record);
  const result=await api(path,{method:'POST',body,key:record.key,expectedUser:record.expectedUser});
  if(!sameSession(context))throw cancelledSession();
  if(accessState.secretPending.get(scope)===record)accessState.secretPending.delete(scope);
  return result;
}
let toastTimer;
function toast(message,error=false) {
  const node=$('#toast');node.textContent=message;node.classList.toggle('error',error);node.hidden=false;
  clearTimeout(toastTimer);toastTimer=setTimeout(()=>node.hidden=true,error?8500:4500);
}
function lockLoginControls() {
  const form=$('[data-form="login"]');if(!form)return;
  form.setAttribute('aria-busy',String(state.authBusy));
  for(const control of $$('input,button[type="submit"]',form))control.disabled=state.authBusy;
  const waiting=$('[data-testid="auth-waiting"]');if(waiting)waiting.hidden=!state.authBusy;
}
function renderLogin(error='') {
  $('#app').innerHTML=`<main class="login"><section class="login-story"><div class="brand-lockup" aria-label="Zentra Finance"><img src="/zentra-mark.svg" width="36" height="36" alt=""><span class="brand-name">Zentra Finance</span><span class="brand-tag">Finans çalışma alanı</span></div><h1>Finansınızın<br>her hareketi,<br>bir bütün içinde.</h1><p>Satıştan tahsilata, belgeden rapora. İşlemlerinizi kaynağıyla birlikte takip ettiğiniz sade bir çalışma alanı.</p><div class="login-proof"><span>${icon('check')} Kesin ondalık hesap</span><span>${icon('shield')} İzlenebilir kayıt</span></div></section><section class="login-panel"><div class="login-card"><span class="eyebrow">Yerel çalışma alanı</span><h2>Hesabınıza giriş yapın</h2><p class="subtext">Yetkinize ait şirketler ve finans kayıtları burada.</p><form data-form="login" data-testid="login-form">${field('Yerel kullanıcı adı','username','',{type:'text',test:'login-username',id:'login-username'})}${field('Parola','password','',{type:'password',test:'login-password',id:'login-password'})}<div class="form-error" role="alert">${esc(error)}</div><button type="submit" class="btn btn-primary full-width" data-testid="login-submit"${state.authBusy?' disabled aria-busy="true"':''}>${state.authBusy?'Oturum kapatılıyor…':'Giriş yap'} ${icon('arrow')}</button><p class="hint" role="status" data-testid="auth-waiting"${state.authBusy?'':' hidden'}>Oturum işlemi tamamlanana kadar giriş alanları ve hesap seçimi kullanılamaz.</p></form><p class="muted">Yetkili kullanıcı hesabınızla giriş yapın. Yeni veri profili için güvenli ilk yönetici kurulumu gerekir; otomatik örnek hesap oluşturulmaz.</p><p class="scope">Bu yerel paket; şirket, cari hesap, satış/alış, kasa/banka, ürün/stok ve kaynaklarına bağlı raporları içerir. Banka bağlantısı ve e-belge gönderimi kapsam dışındadır.</p></div></section></main>`;
  lockLoginControls();
}
function renderShell() {
  if(!state.session?.user)return;
  const user=state.session.user;
  const visiblePages=Object.entries(pages).filter(([key])=>key==='account' || key==='access'?key==='account' || admin():Boolean(state.companyId));
  const nav=visiblePages.map(([key,[ico,label]])=>`${key==='parties'?'<div class="nav-group">İşlemler</div>':key==='reports'?'<div class="nav-group">Analiz ve kontrol</div>':key==='access'||key==='account'&&!admin()?'<div class="nav-group">Yerel hesap</div>':''}<button class="nav-item${state.page===key?' active':''}" data-page="${key}" data-testid="nav-${key}"${state.page===key?' aria-current="page"':''}>${icon(ico)}<span>${esc(key==='access'&&state.session.userMode==='single-user'?'Şirket erişimim':label)}</span></button>`).join('');
  $('#app').innerHTML=`<a class="skip-link" href="#content" data-action="skip-content" data-testid="skip-link">İçeriğe geç</a><div class="shell"><aside class="sidebar"><div class="brand" aria-label="Zentra Finance"><img src="/zentra-mark.svg" width="36" height="36" alt=""><div class="brand-copy"><div class="brand-name">Zentra Finance</div><div class="brand-tag">Finans çalışma alanı</div></div></div><nav aria-label="Ana menü">${nav}${state.companyId?'<a class="nav-item" href="/interop.html" data-testid="nav-interop"><span>İçe/Dışa aktar</span></a>':''}</nav><div class="sidebar-bottom"><div class="capacity" id="capacity-indicator" data-testid="capacity-indicator" role="status" hidden></div><div class="local-badge">Yerel çalışma</div><div class="profile"><div class="avatar">${esc((user.name || user.username).slice(0,2).toLocaleUpperCase('tr-TR'))}</div><div><div class="profile-name">${esc(user.name || 'Demo kullanıcı')}</div><div class="profile-role">${esc(roleName(user.role))}</div></div><button class="logout" title="Çıkış yap" aria-label="Çıkış yap" data-action="logout">${icon('logout')}</button></div></div></aside><div class="main-shell"><header class="topbar"><div class="breadcrumb">Çalışma alanı <strong id="breadcrumb-title">${esc(state.page==='access'&&state.session.userMode==='single-user'?'Şirket erişimim':pages[state.page][1])}</strong></div><div class="topbar-right"><div class="company-control">${icon('bank')}<label class="caption" for="company-select">Şirket</label><select id="company-select" data-testid="company-select"${state.companyId?'':' disabled'}>${state.companies.length?state.companies.map(c=>option(c.id,c.name,state.companyId)).join(''):option('','Şirket üyeliği yok','')}</select></div><span class="date-pill">${date(today())} · TRY</span><button class="icon-button mobile-logout" data-action="logout" aria-label="Çıkış yap">${icon('logout')}</button></div></header><main id="content" class="content" tabindex="-1" data-testid="main-content" aria-labelledby="page-title"></main></div></div>`;
  mountFinanceVisual(document.querySelector(".shell"), state.page);
}
function heading(title,subtitle,actions='') {return `<div class="page-heading"><div><span class="eyebrow">${esc(['access','account'].includes(state.page)?'Yerel hesap yönetimi':state.companies.find(c=>c.id===state.companyId)?.name || 'Şirket')}</span><h1 id="page-title">${esc(title)}</h1><p class="subtext">${esc(subtitle)}</p></div><div class="heading-actions">${actions}<button class="btn btn-secondary" data-action="refresh">${icon('refresh')} Yenile</button></div></div>`;}
function readonly() {
  if(state.asOf)return `<div class="readonly-note"><span>Tarihsel rapor görünümü · ${esc(scopeLabel())}. Mali kayıt girişi ve ters kayıt için güncel görünüme geçin.</span>${!['overview','reports'].includes(state.page)?`<button class="btn btn-text btn-small" type="button" data-action="scope-reset">Tarihi sıfırla ${icon('arrow')}</button>`:''}</div>`;
  return !hasWriteRole()?'<div class="readonly-note">İzleyici yetkisiyle kayıtları ve raporları inceleyebilirsiniz. İşlem oluşturmak için muhasebeci veya yönetici hesabı kullanın.</div>':'';
}
function scopeForm({validated=true}={}) {
  const report=validated?(state.page==='reports'?state.data.report:state.data.overview):null;
  return `<form class="scope-filter" data-form="scope" data-testid="scope-form"><div class="scope-fields">${field('Finansal tarih kesimi','asOf',state.asOf || '',{id:'scope-as-of',type:'date',required:false,test:'scope-as-of'})}<button type="submit" class="btn btn-primary" data-testid="scope-apply">Tarihi uygula</button><button type="button" class="btn btn-secondary" data-action="scope-reset" data-testid="scope-reset">Tarihi sıfırla</button></div><div class="scope-effective" data-testid="effective-scope">${esc(effectiveScope(report))}${validated?'':' · Rapor yüklenemedi'}</div><div class="hint">Geçerli aralık: 1900-01-01 — 9999-12-31. Tarih seçilirse o gün dahil finansal hareketler gösterilir. Boş tarih, tüm kesinleşmiş tarihleri kapsar. Üretim zamanı tarih kesiminden ayrıdır.</div>${formError()}</form>`;
}
function focusContent(context=viewContext()) {
  if(!sameView(context))return;
  const interactionEpoch=focusInteractionEpoch;
  const main=$('#content');if(typeof main?.focus==='function')main.focus({preventScroll:true});
  if(sameView(context) && typeof globalThis.scrollTo==='function')globalThis.scrollTo(0,0);
  // A measured WebKit layout scroll can follow focus even with preventScroll.
  // Correct only this navigation while focus and the user's input stay unchanged.
  const restoreOrigin=()=>{
    if(!sameView(context) || !main?.isConnected || document.activeElement!==main || focusInteractionEpoch!==interactionEpoch)return false;
    if(typeof globalThis.scrollTo==='function')globalThis.scrollTo(0,0);
    return true;
  };
  if(typeof globalThis.requestAnimationFrame==='function') {
    globalThis.requestAnimationFrame(()=>{
      if(restoreOrigin())globalThis.requestAnimationFrame(restoreOrigin);
    });
  }
}
async function loadData(context) {
  const results=await Promise.all(['overview','parties','cash-accounts','documents','payments','transfers','products','stock-movements','refunds'].map(async resource=>[resource,await api(financialUrl(resource,context))]));
  return Object.fromEntries(results);
}
async function navigate(page=state.page,options={}) {
  if(!state.session?.user)return false;
  if(state.documentDraft && !state.documentDraft.allowLeave())return false;
  if(state.formLeave && !state.formLeave.allowLeave())return false;
  if(!Object.hasOwn(pages,page) || page==='access' && !admin())page='account';
  if(!state.companyId && !['access','account'].includes(page))page=admin()?'access':'account';
  cancelCsv({clear:true});
  cancelCashflowReads();
  invalidateComparison();
  clearPriority();
  state.page=page;
  if(options.tab)state.tab=options.tab;else if(options.resetTab)state.tab='entry';
  const epoch=++state.epoch;
  orderState.order=null;orderState.event=null;++orderState.dialogEpoch;
  accessState.target=null;++accessState.dialogEpoch;
  reconciliationState.record=null;reconciliationState.readiness=null;reconciliationState.period=null;++reconciliationState.dialogEpoch;
  cashflowState.preview=null;cashflowState.previewSources=null;cashflowState.documentId=null;++cashflowState.dialogEpoch;
  const context=viewContext();
  const reportType=state.report,reportId=state.reportId;
  renderShell();
  $('#content').innerHTML=`<div class="loading" aria-live="polite"><span class="spinner" aria-hidden="true"></span>${['access','account'].includes(page)?'Yerel hesap bilgileri':'Şirket kayıtları'} yükleniyor…</div>`;
  try {
    if(page==='access' || page==='account'){
      const result=await api(page==='access'?'/api/access':'/api/account');
      if(!sameView(context))return false;
      state.data={};if(page==='access')accessState.roster=result;else accessState.account=result.user;
      renderPage();focusContent(context);return true;
    }
    const data=await loadData(context);
    if(!sameView(context))return false;
    state.data=data;
    if(page==='reports') {
      const loaded=await loadReport(data,context,reportType,reportId);
      if(!sameView(context))return false;
      state.data.report=loaded.report;state.reportId=loaded.reportId;
    }
    if(page==='stock'){
      const [inventory,availability]=await Promise.all(['inventory-overview','order-availability'].map(resource=>api(financialUrl(resource,context))));
      if(!sameView(context))return false;Object.assign(state.data,{inventory,availability});
      await loadStockView(context);if(!sameView(context))return false;
    }
    if(page==='orders'){
      const [orders,availability]=await Promise.all(['orders','order-availability'].map(resource=>api(financialUrl(resource,context))));
      if(!sameView(context))return false;Object.assign(state.data,{orders,availability});
    }
    if(page==='cashflow' || page==='payments' && state.paymentTab==='tracking'){
      if(!await loadCashflowView(context,data))return false;
    }
    if(page==='reconciliations'){
      const [records,periods]=await Promise.all([api(base()+'/reconciliations'),api(base()+'/periods')]);
      if(!sameView(context))return false;reconciliationState.records=records;state.data.periods=periods;
      const targets=reconciliationState.kind==='party'?data.parties:data['cash-accounts'];
      if(!reconciliationState.targetId)reconciliationState.targetId=targets[0]?.id || null;
      reconciliationState.preview=null;
      if(targets.some(item=>item.id===reconciliationState.targetId)){
        const preview=await api(reconciliationPreviewUrl(context));
        if(!sameView(context))return false;reconciliationState.preview=preview;
      }
    }
    if(page==='audit'){
      const [audit,integrity,periods,correctionRequests]=await Promise.all(['audit','integrity','periods','correction-requests'].map(r=>api(r==='correction-requests'?financialUrl(r,context):base()+'/'+r)));
      if(!sameView(context))return false;Object.assign(state.data,{audit,integrity,periods,correctionRequests});
    }
    if(!sameView(context))return false;
    renderPage();
    focusContent(context);
    return true;
  } catch(error) {
    if(!sameView(context) || error.code==='CANCELLED_SESSION')return false;
    $('#content').innerHTML=`${heading(pages[state.page][1],'Yeniden deneyerek kayıtları yükleyin.')}${['access','account'].includes(page)?'':scopeForm({validated:false})}<div class="screen-error" role="alert"><h2>Kayıtlar yüklenemedi</h2><p>${esc(error.message)}</p><button class="btn btn-secondary" data-action="refresh" data-testid="retry-load">${icon('refresh')} Tekrar dene</button></div>`;
    focusContent(context);
    return false;
  }
}
function bindFinancialForms() {
  const types=['document-evidence','payment','cash-account','party','transfer','product','order','company','period-create','stock-fulfillment','stock-return','stock-supplier-return','refund','reconciliation-create','reverse','stock-reverse','refund-reverse','order-action','order-event-reverse','settlement-payment','reconciliation-confirm','reconciliation-void','period-review-close','correction-request'];
  state.formLeave?.bind($$('form[data-form]').filter(form=>types.includes(form.dataset.form) && (!form.closest('#detail-dialog') || form.closest('#detail-dialog').open)),{preserveExisting:true});
}
function renderPage() {
  if(!state.session?.user)return;
  const content=$('#content');if(!content)return;
  content.innerHTML=({overview:renderOverview,parties:renderParties,documents:renderDocuments,orders:renderOrders,payments:renderPayments,cash:renderCash,cashflow:renderCashflow,reports:renderReports,reconciliations:renderReconciliations,audit:renderAudit,stock:renderStock,access:renderAccess,account:renderAccount}[state.page] || renderOverview)();
  state.documentDraft?.bind($('[data-form="document"]',content),viewContext());
  bindFinancialForms();
}
function cancelCashflowReads(){for(const controller of cashflowState.requests)controller.abort();cashflowState.requests.clear();}
function clearCashflow(){
  clearPriority();
  cancelCashflowReads();Object.assign(cashflowState,{referenceDate:null,horizonEnd:null,dates:null,kind:'all',partyId:'all',status:'all',list:null,flow:null,preview:null,previewSources:null,documentId:null,dialogEpoch:cashflowState.dialogEpoch+1,selectionEpoch:cashflowState.selectionEpoch+1});
}
const cashflowHelpers=()=>({field,select,option,card,table,empty,formError,heading,scopeForm,readonly,foot,editable,money,date,status,icon,detailItem,data:()=>state.data,refundAvailable:id=>refundEligibleDocument(state.data.documents.find(doc=>doc.id===id)) && state.data['stock-movements'].some(source=>source.documentId===id && refundTargetAvailable(state.data.documents.find(doc=>doc.id===id),source))});
function renderCashflow(){
  if(comparisonState.asOf===null)Object.assign(comparisonState,comparisonDefaults(state.asOf || today()));
  return renderCashflowPage({cashflow:cashflowState},cashflowHelpers())+renderCollectionPrioritySection({priority:priorityState},cashflowHelpers())+renderCashComparisonSection({comparison:comparisonState,maxActual:state.asOf},cashflowHelpers());
}
function invalidatePriorityDialog(){++priorityState.dialogEpoch;priorityState.documentId=null;}
function clearPriority(){
  ++priorityState.selectionEpoch;invalidatePriorityDialog();
  Object.assign(priorityState,{filters:normalizeCollectionPriorityFilters(),draft:null,list:null,flow:null,view:null,tokens:null,result:null,error:null});
  const dialog=$('#detail-dialog');if(dialog?.open && $('[data-testid="priority-source-detail"],[data-testid="priority-journal-detail"]',dialog))closeDetailDialog();
}
function setPrioritySource(context,list,flow){
  clearPriority();
  if(!sameView(context))return;
  Object.assign(priorityState,{list,flow,view:{...context},tokens:collectionPriorityTokens(list,flow,priorityState.selectionEpoch)});
  try{priorityState.result=deriveCollectionPriorityView(list,flow,priorityState.filters);}
  catch(error){priorityState.result=null;priorityState.error={message:error.message,code:error.code || 'INVALID_RESPONSE'};}
}
const samePrioritySource=()=>state.page==='cashflow' && priorityState.view && sameView(priorityState.view) && priorityState.list===cashflowState.list && priorityState.flow===cashflowState.flow
  && priorityState.tokens?.companyId===state.companyId && priorityState.tokens.asOf===cashflowState.list?.asOf && priorityState.tokens.referenceDate===cashflowState.list?.referenceDate
  && priorityState.tokens.horizonEnd===cashflowState.flow?.horizonEnd && priorityState.tokens.snapshotId===cashflowState.list?.snapshotId && priorityState.tokens.flowSnapshotId===cashflowState.flow?.snapshotId;
function updatePriorityResults(){
  if(state.page!=='cashflow')return;
  const node=$('[data-testid="collection-priority-results"]');if(node)node.innerHTML=renderCollectionPriorityResults(priorityState,cashflowHelpers());
}
function prioritySelectionBoundary(){
  ++priorityState.selectionEpoch;invalidatePriorityDialog();
  if(priorityState.tokens)priorityState.tokens={...priorityState.tokens,selection:priorityState.selectionEpoch};
  const dialog=$('#detail-dialog');if(dialog.open && $('[data-testid="priority-source-detail"],[data-testid="priority-journal-detail"]',dialog))closeDetailDialog();
}
function applyPriorityFilters(form,{reset=false}={}){
  if(!samePrioritySource()){
    clearPriority();priorityState.error={code:'INVALID_RESPONSE',message:'Kaynak tarihleri veya görünüm değişti. Mevcut nakit akışı sayfasını yeniden yükleyin.'};updatePriorityResults();return;
  }
  const draft=reset?normalizeCollectionPriorityFilters():Object.fromEntries(new FormData(form));prioritySelectionBoundary();
  try{
    const result=deriveCollectionPriorityView(priorityState.list,priorityState.flow,draft);
    Object.assign(priorityState,{filters:result.filters,draft:reset?null:draft,result,error:null});
    if(reset){const host=$('[data-testid="collection-priority-host"]');if(host)host.outerHTML=renderCollectionPrioritySection({priority:priorityState},cashflowHelpers());}
    else{const node=$('.form-error',form);if(node)node.textContent='';updatePriorityResults();}
  }catch(error){
    priorityState.draft=draft;priorityState.error={message:error.message,code:error.code || 'INVALID_RESPONSE'};
    if(error.code!=='VALIDATION')priorityState.result=null;
    const node=form && $('.form-error',form);if(node)node.textContent=error.message+' ('+(error.code || 'INVALID_RESPONSE')+')';updatePriorityResults();
  }
}
function checkedPriorityTarget(element){
  const tokens=priorityState.tokens,data=element.dataset;
  if(!samePrioritySource() || !tokens || !['companyId','asOf','referenceDate','horizonEnd'].every(key=>data[key]===tokens[key]) || data.snapshot!==tokens.snapshotId || data.flowSnapshot!==tokens.flowSnapshotId || data.selection!==String(priorityState.selectionEpoch) || data.dialog!==undefined && data.dialog!==String(priorityState.dialogEpoch))throw Object.assign(new Error('Tahsilat kaynağının görünümü değişti. Kaynağı gösterimdeki listeden yeniden seçin.'),{code:'INVALID_RESPONSE'});
  return tokens;
}
function showPriorityDetail(element){
  const tokens=checkedPriorityTarget(element),id=element.dataset.id;
  if(!priorityState.result?.rows.some(row=>row.documentId===id))throw new Error('Bu kaynak geçerli tahsilat listesinde bulunamadı.');
  const row=priorityState.list.rows.find(item=>item.documentId===id);if(!row)throw new Error('Doğrulanmış satış kaynağı bulunamadı.');
  cancelCashflowReads();++cashflowState.dialogEpoch;cashflowState.preview=null;cashflowState.previewSources=null;++orderState.dialogEpoch;++accessState.dialogEpoch;++reconciliationState.dialogEpoch;invalidateComparisonDialog();
  invalidatePriorityDialog();const token=priorityState.dialogEpoch;
  const body=collectionPriorityDetailBody(row,priorityState.list,{...tokens,dialog:token},cashflowHelpers());
  if(!samePrioritySource() || token!==priorityState.dialogEpoch)return;
  priorityState.documentId=id;
  openDialog(row.number,'Tahsilat önceliği · Gösterimdeki doğrulanmış kaynak kesimi',body,{financial:false});
}
function showPriorityJournal(element){
  const tokens=checkedPriorityTarget(element),documentId=element.dataset.documentId,id=element.dataset.id;
  if(priorityState.documentId!==documentId || !priorityState.result?.rows.some(row=>row.documentId===documentId))throw new Error('Önce fişin ait olduğu satış kaynağını listeden seçin.');
  const row=priorityState.list.rows.find(item=>item.documentId===documentId),ref=row?.sourceRefs.find(item=>item.sourceId===element.dataset.sourceId && item.sourceType===element.dataset.kind);
  if(!ref || (element.dataset.inverse==='true'?ref.reversalJournalId:ref.journalId)!==id)throw new Error('Fiş seçilen satış belgesinin kaynaklarına ait değil.');
  const token=priorityState.dialogEpoch,rows=collectionPriorityJournalRows(row,priorityState.list,id),body=collectionPriorityJournalBody(rows,row,priorityState.list,{...tokens,dialog:token},cashflowHelpers());
  if(!samePrioritySource() || token!==priorityState.dialogEpoch)return;
  openDialog(rows[0].journalNumber,'Tahsilat önceliği · Önbellekteki doğrulanmış fiş',body,{financial:false});
}
function cancelComparisonReads({detailOnly=false}={}){
  for(const requests of detailOnly?[comparisonState.detailRequests]:[comparisonState.requests,comparisonState.detailRequests]){for(const controller of requests)controller.abort();requests.clear();}
}
function invalidateComparisonDialog(){cancelComparisonReads({detailOnly:true});++comparisonState.dialogEpoch;}
function invalidateComparison(){
  cancelComparisonReads();++comparisonState.selectionEpoch;++comparisonState.dialogEpoch;
  Object.assign(comparisonState,{report:null,sources:null,loading:false,error:null});
}
function clearComparison(){invalidateComparison();Object.assign(comparisonState,{asOf:null,actualAsOf:null,horizonEnd:null});}
const comparisonContext=()=>({...viewContext(),selection:comparisonState.selectionEpoch,dates:{asOf:comparisonState.asOf,actualAsOf:comparisonState.actualAsOf,horizonEnd:comparisonState.horizonEnd}});
const sameComparison=context=>sameView(context) && state.page==='cashflow' && context.selection===comparisonState.selectionEpoch && ['asOf','actualAsOf','horizonEnd'].every(key=>context.dates[key]===comparisonState[key]);
async function comparisonRead(path,context,{detail=false,...options}={}){
  const controller=new AbortController(),requests=detail?comparisonState.detailRequests:comparisonState.requests;requests.add(controller);
  try{const result=await api(path,{...options,signal:controller.signal});if(!sameComparison(context) || controller.signal.aborted)throw cancelledSession();return result;}
  catch(error){if(!sameComparison(context) || controller.signal.aborted)throw cancelledSession();throw error;}
  finally{requests.delete(controller);}
}
function updateComparisonResults(){
  if(state.page!=='cashflow')return;
  const result=$('[data-testid="cash-comparison-results"]');if(result)result.innerHTML=renderCashComparisonResults(comparisonState,cashflowHelpers());
}
async function loadComparison(form=$('[data-form="cash-comparison-filter"]')){
  if(state.page!=='cashflow' || !state.session?.user || !form?.isConnected)return;
  const draft=Object.fromEntries(new FormData(form)),dates=comparisonDates(draft,state.asOf),error=$('.form-error',form);
  if(!dates){if(error)error.textContent='Seçilen tarih aralığı geçerli değil. Gerçekleşen kesim plan kesiminden önce veya genel tarih kesiminden sonra olamaz; ufuk sonu gözlem başlangıcından en çok 366 gün sonra olmalıdır.';return;}
  invalidateComparison();Object.assign(comparisonState,{asOf:dates.asOf,actualAsOf:dates.actualAsOf,horizonEnd:dates.horizonEnd,loading:true});
  const context=comparisonContext(),expectedActor=structuredClone(state.session.user),prefix='/api/companies/'+encodeURIComponent(context.companyId)+'/',path=prefix+'cash-comparison?'+new URLSearchParams({asOf:dates.asOf,actualAsOf:dates.actualAsOf,horizonEnd:dates.horizonEnd,transport:CASH_COMPARISON_TRANSPORT});
  const submit=$('[type="submit"]',form);if(error)error.textContent='';if(submit)submit.disabled=true;form.setAttribute('aria-busy','true');updateComparisonResults();
  try{
    // The bounded candidate read comes first: budget failures do not fan out
    // into eighteen independently requested source witnesses.
    const report=await comparisonRead(path,context,{comparisonCandidate:true});
    const resources=['documents','payments','stock-movements','refunds','parties','cash-accounts','transfers','journals','trial-balance'];
    const cuts=[dates.asOf,dates.actualAsOf].map(asOf=>({companyId:context.companyId,asOf,cashAsOf:asOf}));
    const tasks=cuts.flatMap((cut,index)=>resources.map(resource=>({index,resource,path:prefix+resource+(resource==='parties'?'':'?asOf='+encodeURIComponent(cut.asOf))})));
    let next=0;
    const worker=async()=>{while(next<tasks.length){const task=tasks[next++];cuts[task.index][task.resource]=await comparisonRead(task.path,context);}};
    await Promise.all([worker(),worker()]);
    const [baseline,actual]=cuts;
    if(!sameComparison(context))return;
    const sources={baseline,actual};const validated=await validateCashComparisonOutcome(path,report,{method:'GET',expectedActor,expectedComparisonSources:sources});
    if(!sameComparison(context))return;
    Object.assign(comparisonState,{report:validated,sources,loading:false,error:null});updateComparisonResults();
  }catch(cause){
    if(!sameComparison(context) || cause.code==='CANCELLED_SESSION')return;
    cancelComparisonReads();Object.assign(comparisonState,{report:null,sources:null,loading:false,error:{message:cashComparisonErrorMessage(cause),code:cause.code || 'INVALID_RESPONSE'}});updateComparisonResults();
  }finally{
    if(form.isConnected && sameComparison(context)){form.setAttribute('aria-busy','false');if(submit)submit.disabled=false;}
  }
}
async function showComparisonSource(element,{journalOnly=false}={}){
  const report=comparisonState.report,sources=comparisonState.sources,{id,kind,journalId,asOf}=element.dataset;
  if(!report || !sources || report.companyId!==state.companyId || ![report.asOf,report.actualAsOf].includes(asOf) || !id || !kind || !journalId)throw new Error('Karşılaştırma kaynağı bu kesimde bulunamadı. Karşılaştırmayı yeniden yükleyin.');
  const cut=asOf===report.asOf?{report:report.plan,sources:sources.baseline}:{report:report.actual,sources:sources.actual},header=cut.sources.journals.find(item=>item.id===journalId),rows=cut.report.sourceSnapshot.ledger.rows.filter(row=>row.journalId===journalId);
  if(!header || header.sourceId!==id || header.sourceType!==kind || !rows.length)throw new Error('Kaynak veya fiş seçilen karşılaştırma kesimiyle uyuşmuyor.');
  const resource={document:'documents',payment:'payments',refund:'refunds',transfer:'transfers','stock-movement':'stock-movements'}[kind],nativeSource=resource?cut.sources[resource].find(item=>item.id===id):null;
  journalOnly ||= kind.endsWith('-reversal') || kind==='opening';
  if(!journalOnly && (!resource || !nativeSource || nativeSource.journalId!==journalId))throw new Error('Karşılaştırma işlem kaynağı doğrulanamadı.');
  invalidateComparisonDialog();const context=comparisonContext(),token=comparisonState.dialogEpoch,scoped={...context,asOf};
  let source=null;
  const journal=await comparisonRead(financialUrl('journals/'+encodeURIComponent(journalId),scoped),context,{detail:true});
  if(token!==comparisonState.dialogEpoch || !sameComparison(context))return;
  validateCashComparisonJournal(journal,{companyId:context.companyId,asOf,header,rows});
  if(!journalOnly){
    source=await comparisonRead(financialUrl(resource+'/'+encodeURIComponent(id),scoped),context,{detail:true});
    if(token!==comparisonState.dialogEpoch || !sameComparison(context))return;
    validateCashComparisonSource(source,{companyId:context.companyId,asOf,source:nativeSource});
  }
  if(token!==comparisonState.dialogEpoch || !sameComparison(context))return;
  const summary=source?`<div class="detail-grid">${detailItem('Kaynak kayıt',source.number || source.reference || source.id)}${detailItem('Kaynak tarihi',source.date)}${detailItem('Kesimdeki durum',source.status)}${detailItem(source.outstanding!==undefined?'Kesimde kalan (TRY)':'Kaynak tutarı (TRY)',source.outstanding ?? source.total ?? source.amount ?? source.creditTotal ?? '0.00')}</div>`:'';
  openDialog(source?.number || source?.reference || journal.number,'Karşılaştırma kaynağı · '+asOf+' tarihine kadar · TRY',`<div data-testid="cash-comparison-source-detail" data-as-of="${esc(asOf)}" data-source-id="${esc(id)}" data-journal-id="${esc(journalId)}"><div class="dialog-scope">${esc(asOf)} tarihine kadar (dahil) · Seçili şirket · TRY · Salt okunur</div>${summary}<div class="detail-grid">${detailItem('Fiş numarası',journal.number)}${detailItem('Fiş tarihi',journal.date)}${detailItem('Kaynak türü',journal.sourceType)}${detailItem('Kaynak kimliği',journal.sourceId)}</div>${journalTable(journal)}</div>`,{financial:false});
}
function showComparisonOpening(){
  const report=comparisonState.report,sources=comparisonState.sources;if(!report || !sources || report.companyId!==state.companyId)throw new Error('Önce karşılaştırmayı yükleyin.');
  invalidateComparisonDialog();const cashIds=new Set(report.plan.sourceSnapshot.ledger.rows.filter(row=>row.cashAccountId!==null).map(row=>row.journalId)),rows=sources.baseline.journals.filter(header=>cashIds.has(header.id)).map(header=>`<tr><td>${esc(header.number)}</td><td>${date(header.date)}</td><td>${esc(header.sourceType)}</td><td><button type="button" class="table-link" data-action="comparison-journal" data-id="${esc(header.sourceId)}" data-kind="${esc(header.sourceType)}" data-journal-id="${esc(header.id)}" data-as-of="${esc(report.asOf)}">Yevmiye fişi</button></td></tr>`);
  openDialog('Plan kesimindeki nakit açılışının kaynakları',report.asOf+' tarihine kadar · TRY',`<div class="dialog-scope">${esc(report.asOf)} tarihine kadar (dahil) · Salt okunur</div>${table(['Fiş','Tarih','Kaynak','Ayrıntı'],rows,'comparison-opening-journals','Bu kesimde nakit fişi yok','Nakit açılışı bu kesimde sıfırdır.')}`,{financial:false});
}
const sameCashflowSelection=(context,selection)=>sameView(context) && selection===cashflowState.selectionEpoch;
async function cashflowRead(path,context,selection,options={}){
  const controller=new AbortController();cashflowState.requests.add(controller);
  try{const result=await api(path,{...options,signal:controller.signal});if(!sameCashflowSelection(context,selection) || controller.signal.aborted)throw cancelledSession();return result;}
  catch(error){if(!sameCashflowSelection(context,selection) || controller.signal.aborted)throw cancelledSession();throw error;}
  finally{cashflowState.requests.delete(controller);}
}
async function loadCashflowView(context,data){
  const selection=cashflowState.selectionEpoch,dates=cashflowDates(context.asOf || today(),cashflowState.referenceDate,cashflowState.horizonEnd);
  if(!dates)throw new Error('Planlama başlangıcı kaynak tarihinden önce olamaz; planlama sonu başlangıçtan en çok 366 gün sonrasında olmalıdır.');
  const prefix='/api/companies/'+encodeURIComponent(context.companyId)+'/',params=new URLSearchParams({asOf:dates.asOf,referenceDate:dates.referenceDate});
  const cashAccounts=context.asOf===dates.asOf?data['cash-accounts']:await cashflowRead(financialUrl('cash-accounts',{...context,asOf:dates.asOf}),context,selection);
  if(!sameCashflowSelection(context,selection))return false;
  const sources={...data,companyId:context.companyId,asOf:context.asOf,'cash-accounts':cashAccounts,cashAsOf:dates.asOf};
  // The synchronous financial verifier serves these requests one at a time.
  // Start each request after its predecessor so its own deadline covers its work.
  const list=await cashflowRead(prefix+'settlement-list?'+params,context,selection,{expectedCashflowSources:sources});
  if(!sameCashflowSelection(context,selection))return false;
  const flow=await cashflowRead(prefix+'cash-flow?'+params+'&horizonEnd='+encodeURIComponent(dates.horizonEnd),context,selection,{expectedCashflowSources:sources});
  if(!sameCashflowSelection(context,selection))return false;validateCashflowPair(list,flow);
  // Keep null automatic choices fresh on reopen; only submitted planning dates are retained.
  Object.assign(cashflowState,{dates,list,flow});setPrioritySource(context,list,flow);return true;
}
function showSettlement(id){
  const list=cashflowState.list,row=list?.rows.find(item=>item.documentId===id);
  if(!row || list.companyId!==state.companyId)throw new Error('Takip kaynağı bu görünümde bulunamadı. Görünümü yenileyin.');
  cancelCashflowReads();++cashflowState.dialogEpoch;cashflowState.preview=null;cashflowState.previewSources=null;cashflowState.documentId=id;
  openDialog(row.number,'Kaynaklara bağlı kalan tutar',settlementDetailBody(row,list,cashflowHelpers()),{financial:false});
}
async function showSettlementPayment(id){
  if(!editable() || !['cashflow','payments'].includes(state.page))throw new Error('Tahsilat / ödeme için güncel görünüm ve yazma yetkisi gerekir.');
  if(!cashflowState.list?.rows.some(item=>item.documentId===id))throw new Error('Seçilen belge takip görünümünde bulunamadı. Görünümü yenileyin.');
  cancelCashflowReads();const context=viewContext(),selection=cashflowState.selectionEpoch,token=++cashflowState.dialogEpoch;
  cashflowState.preview=null;cashflowState.previewSources=null;cashflowState.documentId=id;
  const current={...context,asOf:null},results=await Promise.all(['documents','payments','stock-movements','refunds','parties','cash-accounts'].map(async resource=>[resource,await cashflowRead(financialUrl(resource,current),context,selection)]));
  if(!sameCashflowSelection(context,selection) || token!==cashflowState.dialogEpoch || !editable())return;
  const sources={...Object.fromEntries(results),companyId:context.companyId,asOf:null,cashAsOf:null},preview=await cashflowRead('/api/companies/'+encodeURIComponent(context.companyId)+'/settlement-preview?documentId='+encodeURIComponent(id),context,selection,{expectedCashflowSources:sources});
  if(!sameCashflowSelection(context,selection) || token!==cashflowState.dialogEpoch || !editable())return;
  cashflowState.preview=preview;cashflowState.previewSources=sources;
  openDialog(preview.document.number,'Güncel kaynak görüntüsüne bağlı yerel kayıt',settlementPaymentBody(preview,cashflowHelpers(),{today:today()}),{financial:false});
}
async function showCashflowSource(element,{journalOnly=false}={}){
  const context=viewContext(),selection=cashflowState.selectionEpoch,token=++cashflowState.dialogEpoch,{id,kind,journalId,asOf}=element.dataset;
  if(!id || !kind || !['document','document-reversal','payment','payment-reversal','stock-movement','refund','refund-reversal'].includes(kind) || !validFinancialDate(asOf || '') || !journalOnly && kind.endsWith('-reversal'))throw new Error('Takip kaynağı doğrulanamadı. Kaynağı yeniden açın.');
  cancelCashflowReads();cashflowState.preview=null;cashflowState.previewSources=null;cashflowState.documentId=null;const scoped={...context,asOf:asOf || null};
  let journal=null,source=null;
  if(journalId){journal=await cashflowRead(financialUrl('journals/'+encodeURIComponent(journalId),scoped),context,selection);if(journal.id!==journalId || journal.sourceId!==id || journal.sourceType!==kind || scoped.asOf && journal.date>scoped.asOf)throw new Error('Fiş seçilen takip kaynağına ait değil. Kaynağı yeniden açın.');}
  if(!journalOnly){
    const resource=kind==='document'?'documents':kind==='payment'?'payments':kind==='refund'?'refunds':'stock-movements';
    source=await cashflowRead(financialUrl(resource+'/'+encodeURIComponent(id),scoped),context,selection);
    if(source.id!==id || source.companyId!==context.companyId || source.asOf!==scoped.asOf || source.journalId!==(journalId || null))throw new Error('Kaynak ayrıntısı seçilen şirket, tarih veya fişle uyuşmuyor.');
  }
  if(!sameCashflowSelection(context,selection) || token!==cashflowState.dialogEpoch)return;
  cashflowState.preview=null;cashflowState.previewSources=null;cashflowState.documentId=null;
  const summary=source?`<div class="detail-grid">${detailItem('Kaynak kayıt',source.number || source.id)}${detailItem('Kaynak tarihi',source.date)}${detailItem('Kesimdeki durum',source.status)}${detailItem('Kaynak tutarı',source.total || source.amount || source.creditTotal || '0.00')}</div>`:'';
  openDialog(journalOnly?'Takip kaynağının yevmiye fişi':'Takip kaynağının işlemi',scoped.asOf?scoped.asOf+' tarihine kadar · TRY':'Güncel kaynak görünümü · TRY',`<div data-testid="cashflow-source-detail"><div class="dialog-scope">${esc(scoped.asOf?scoped.asOf+' tarihine kadar (dahil)':'Tüm kesinleşmiş finansal tarihler')} · Seçili şirket · TRY</div>${summary}${journal?`<div class="detail-grid">${detailItem('Fiş numarası',journal.number)}${detailItem('Kaynak kimliği',journal.sourceId)}${detailItem('Fiş tarihi',journal.date)}${detailItem('Kaynak türü',journal.sourceType)}</div>${journalTable(journal)}`:'<p class="form-note">Bu ticari iadenin mali etkisi sıfırdır; kaynak hareketi korunur, mali fiş oluşmaz.</p>'}</div>`,{financial:false});
}
function clearReconciliation(){
  Object.assign(reconciliationState,{targetId:null,asOf:today(),preview:null,records:[],record:null,readiness:null,period:null,selectionEpoch:reconciliationState.selectionEpoch+1,dialogEpoch:reconciliationState.dialogEpoch+1});
}
function reconciliationPreviewUrl(context=viewContext()){
  const params=new URLSearchParams({kind:reconciliationState.kind,targetId:reconciliationState.targetId,asOf:reconciliationState.asOf});
  return '/api/companies/'+encodeURIComponent(context.companyId)+'/reconciliation-preview?'+params;
}
const canReconcile=asOf=>editable() && !state.data.periods?.some(period=>period.status==='closed' && period.start<=asOf && asOf<=period.end);
const reconciliationHelpers=()=>({field,select,option,card,table,empty,formError,heading,scopeForm,readonly,foot,editable,canReconcile,admin,money,date,sourceLink,journalLink,icon,detailItem,data:()=>state.data});
function renderReconciliations(){return renderReconciliationPage({data:state.data,reconciliation:reconciliationState},reconciliationHelpers());}
async function showReconciliation(id,kind=null){
  const context=viewContext(),token=++reconciliationState.dialogEpoch;
  const record=await api(base()+'/reconciliations/'+encodeURIComponent(id));
  if(!sameView(context) || token!==reconciliationState.dialogEpoch)return;
  reconciliationState.record=record;reconciliationState.readiness=null;reconciliationState.period=null;
  if(kind && (!canReconcile(record.asOf) || (kind==='confirm'?record.status!=='created' || record.difference!=='0.00' || !record.freshness.isCurrent:record.status==='void')))throw new Error('Seçilen mutabakat bu işlem için kullanılamıyor. Kaydı ve dönem durumunu yenileyin.');
  openDialog(kind?(kind==='confirm'?'Mutabakatı onayla':'Mutabakatı iptal et'):'Mutabakat kaydı',record.asOf+' · TRY',
    kind?reconciliationActionBody(record,kind,reconciliationHelpers()):reconciliationDetailBody(record,reconciliationHelpers()),{financial:false});
}
async function showReconciliationSource(element,{journalOnly=false}={}){
  const context=viewContext(),token=++reconciliationState.dialogEpoch;
  const {id,kind,journalId,asOf}=element.dataset;
  if(!id || !journalId || !validFinancialDate(asOf) || !asOf)throw new Error('Mutabakat kaynağı doğrulanamadı. Kaydı yeniden açın.');
  const scoped={...context,asOf},journal=await api(financialUrl('journals/'+encodeURIComponent(journalId),scoped));
  if(!sameView(context) || token!==reconciliationState.dialogEpoch)return;
  if(journal.sourceId!==id || journal.sourceType!==kind || journal.date>asOf)throw new Error('Mutabakat fişi seçilen kaynağa ait değil. Kaydı yeniden açın.');
  let source=null;
  const resource=kind.startsWith('document')?'documents':kind.startsWith('payment')?'payments':kind==='transfer'?'transfers':kind.startsWith('refund')?'refunds':kind==='stock-movement'?'stock-movements':null;
  if(!journalOnly && resource){
    source=await api(financialUrl(resource+'/'+encodeURIComponent(id),scoped));
    if(!sameView(context) || token!==reconciliationState.dialogEpoch)return;
  }
  reconciliationState.record=null;reconciliationState.readiness=null;reconciliationState.period=null;
  const summary=source?`<div class="detail-grid">${detailItem('Kaynak kayıt',source.number || source.reference || source.id)}${detailItem('Kaynak tarihi',source.date)}${detailItem('Durum',source.status)}${detailItem('Tutar',source.total || source.amount || source.value || '—')}</div>`:'';
  openDialog(journalOnly?'Mutabakatın yevmiye fişi':'Mutabakatın kaynak işlemi',asOf+' tarihine kadar · TRY',`<div data-testid="reconciliation-source-detail"><div class="dialog-scope">${esc(asOf)} tarihine kadar (dahil) · Seçili şirket · TRY</div>${summary}<div class="detail-grid">${detailItem('Fiş numarası',journal.number)}${detailItem('Kaynak kimliği',journal.sourceId)}${detailItem('Fiş tarihi',journal.date)}${detailItem('Kaynak türü',journal.sourceType)}</div>${journalTable(journal)}</div>`,{financial:false});
}
const accessHelpers=()=>({field,select,option,card,table,empty,formError,heading,icon,detailItem});
function renderAccess(){return renderAccessPage({roster:accessState.roster,actor:state.session.user,singleUser:state.session.userMode==='single-user'},accessHelpers());}
function renderAccount(){return renderAccountPage({user:accessState.account},accessHelpers());}
async function showAccessUser(id,kind=null){
  if(!admin() || state.page!=='access')return;
  const context=viewContext(),token=++accessState.dialogEpoch;
  const roster=await api('/api/access');
  if(!sameView(context) || token!==accessState.dialogEpoch)return;
  accessState.roster=roster;const user=roster.users.find(user=>user.id===id);
  if(!user)throw new Error('Kullanıcı güncel listede bulunamadı. Listeyi yenileyin.');
  if(state.session.userMode==='single-user'&&(user.id!==state.session.user.id||kind&&kind!=='membership'))throw new Error('Tek kullanıcı çalışmasında yalnız kendi şirket üyeliğinizi düzenleyebilirsiniz.');
  if(kind==='password-reset' && user.id===state.session.user.id)throw new Error('Kendi parolanızı Hesabım ekranından değiştirin.');
  accessState.target=structuredClone(user);
  openDialog(kind?({update:'Kullanıcı bilgileri ve rol',membership:'Şirket üyeliği','password-reset':'Yerel parolayı sıfırla',sessions:'Oturumları kapat'}[kind]):user.name,user.username,
    kind?accessActionBody(kind,user,roster,accessHelpers()):accessUserBody(user,roster,state.session.user,accessHelpers(),{singleUser:state.session.userMode==='single-user'}),{financial:false});
}
function showAccessEvent(id){
  if(!admin() || state.page!=='access')return;
  const event=accessState.roster?.events.find(item=>item.id===id);if(!event)throw new Error('Erişim değişikliği bulunamadı. Listeyi yenileyin.');
  accessState.target=null;++accessState.dialogEpoch;
  openDialog('Erişim değişikliği',event.after.username,accessEventBody(event,accessState.roster,accessHelpers()),{financial:false});
}
const orderHelpers=()=>({field,select,option,card,table,empty,money,date,status,sourceLink,journalLink,formError,heading,scopeForm,readonly,foot,editable,stockQuantity,icon,detailItem});
function renderOrders(){return renderOrdersPage({data:state.data,order:orderState,today:today()},orderHelpers());}
function openOrderDialog(title,subtitle,body,context,token,{form=false}={}){
  if(!sameView(context) || token!==orderState.dialogEpoch)return;
  openDialog(title,subtitle,body);
  const dialog=$('#detail-dialog'),interaction=focusInteractionEpoch;
  requestAnimationFrame(()=>{
    if(!sameView(context) || token!==orderState.dialogEpoch || !dialog.open || interaction!==focusInteractionEpoch)return;
    $(form?'input,select,textarea,button[type="submit"]':'[data-testid="detail-close"]',dialog)?.focus({preventScroll:true});
  });
}
async function showOrder(id){
  const context=viewContext(),token=++orderState.dialogEpoch;
  const order=await api(financialUrl('orders/'+encodeURIComponent(id),context));
  if(!sameView(context) || token!==orderState.dialogEpoch)return;
  orderState.order=order;orderState.event=null;
  openOrderDialog(order.number,(order.kind==='sale'?'Satış':'Alış')+' siparişi · '+order.date+' · TRY',orderDetailBody(order,orderHelpers()),context,token);
}
async function showOrderEvent(id){
  const context=viewContext(),token=++orderState.dialogEpoch;
  const event=await api(financialUrl('order-events/'+encodeURIComponent(id),context));
  if(!sameView(context) || token!==orderState.dialogEpoch)return;
  orderState.order=event.order;orderState.event=event;
  const labels={reserve:'Stok rezervasyonu',release:'Rezervasyon serbest bırakma',fulfill:'Sipariş yerine getirme','fulfill-reversal':'Sipariş yerine getirme ters kaydı',cancel:'Kalan iş iptali'};
  openOrderDialog(labels[event.kind],event.orderNumber+' · '+event.date+' · TRY',orderEventBody(event,event.order,orderHelpers()),context,token);
}
async function showOrderAction(id,kind){
  if(!editable() || !['reserve','release','fulfill','cancel'].includes(kind))throw new Error('Sipariş işlemi için güncel görünüm ve yazma yetkisi gerekir.');
  const context=viewContext(),token=++orderState.dialogEpoch;
  const order=await api(financialUrl('orders/'+encodeURIComponent(id),context));
  if(!sameView(context) || token!==orderState.dialogEpoch)return;
  if(!orderOpen(order) || ['reserve','release'].includes(kind) && order.kind!=='sale')throw new Error('Seçilen sipariş bu işlem için kullanılamıyor. Kaynağı inceleyin.');
  orderState.order=order;orderState.event=null;
  const titles={reserve:'Satış siparişine stok ayırın',release:'Sipariş rezervasyonunu bırakın',fulfill:'Siparişi kısmi / tam yerine getirin',cancel:'Siparişin kalan işini iptal edin'};
  openOrderDialog(titles[kind],order.number,orderActionBody(order,kind,orderHelpers(),today()),context,token,{form:true});
}
async function showOrderReverse(id){
  if(!editable())throw new Error('Ters kayıt için güncel görünüm ve yazma yetkisi gerekir.');
  const context=viewContext(),token=++orderState.dialogEpoch;
  const event=await api(financialUrl('order-events/'+encodeURIComponent(id),context));
  if(!sameView(context) || token!==orderState.dialogEpoch)return;
  if(event.kind!=='fulfill' || (event.currentStatus || event.status)!=='posted')throw new Error('Seçilen yerine getirme ters kayıt için kullanılamıyor. Başka kaynak seçilmedi.');
  orderState.order=event.order;orderState.event=event;
  openOrderDialog('Birlikte yerine getirme ters kaydı',event.orderNumber,orderReverseBody(event,orderHelpers(),today()),context,token,{form:true});
}
function renderStock() {
  return renderStockPage({data:state.data,stock:stockState,today:today()},{field,select,option,card,table,empty,money,date,status,sourceLink,journalLink,formError,heading,scopeForm,readonly,foot,editable,csvControls});
}
async function loadStockView(context) {
  stockState.document=null;stockState.delivery=null;stockState.receipt=null;stockState.report=null;
  if(stockState.tab==='fulfillment' && stockState.documentId){
    try {
      const document=await api(financialUrl('documents/'+encodeURIComponent(stockState.documentId),context));
      if(sameView(context))stockState.document=document;
    }catch(error){if(![404].includes(error.status))throw error;}
  }
  if(stockState.tab==='returns' && stockState.deliveryId){
    try {
      const delivery=await api(financialUrl('stock-movements/'+encodeURIComponent(stockState.deliveryId),context));
      if(sameView(context))stockState.delivery=delivery;
    }catch(error){if(![404].includes(error.status))throw error;}
  }
  if(stockState.tab==='supplier-returns' && stockState.receiptId){
    try {
      const receipt=await api(financialUrl('stock-movements/'+encodeURIComponent(stockState.receiptId),context));
      if(sameView(context))stockState.receipt=receipt;
    }catch(error){if(error.status!==404)throw error;}
  }
  if(stockState.tab==='ledger' && stockState.productId){
    const report=await api(financialUrl('stock-ledger',context,{productId:stockState.productId}));
    if(sameView(context))stockState.report=report;
  }
}
function clearStockSelection() {
  Object.assign(refundState,{documentId:null,returnId:null});
  Object.assign(stockState,{documentId:null,deliveryId:null,receiptId:null,receipt:null,productId:null,document:null,delivery:null,report:null,selectionEpoch:stockState.selectionEpoch+1});
}
async function showStockSource(id) {
  const context=detailContext(),movement=await detailApi('stock-movements/'+encodeURIComponent(id),context);
  if(!sameDetail(context))return;
  const names={receipt:'Alış kabulü',delivery:'Satış teslimi','customer-return':'Satış iadesi','supplier-return':'Tedarikçiye iade',reversal:'Ters stok hareketi'};
  const supplier=movement.kind==='supplier-return';
  const orderSource=movement.orderSource;
  const rows=movement.lines.map(line=>'<tr><td>'+esc(line.productCode)+' · '+esc(line.productName)+'<div class="cell-secondary">'+esc(line.unit)+'</div></td><td class="num mono">'+stockQuantity(line.quantityDelta)+'</td><td class="num money">'+money(line.valueDelta)+'</td><td class="num mono">'+stockQuantity(line.quantityAfter)+'</td><td class="num money">'+money(line.valueAfter)+'</td><td class="num money">'+money(line.creditTotal)+'</td><td class="num money">'+money(line.originalReceiptCost)+'</td><td class="num money">'+money(line.valuationVariance)+'</td><td class="num money">'+money(line.allocationResidual)+'</td></tr>');
  const stockLink=(source,label)=>source?'<button class="table-link" data-action="stock-source" data-id="'+esc(source)+'">'+label+'</button>':'';
  const links='<div class="detail-toolbar">'+sourceLink(movement.documentId,'Kaynak fatura')+journalLink(movement.sourceJournalId)+journalLink(movement.journalId)+stockLink(movement.deliveryId,'Özgün teslimat')+stockLink(movement.receiptId,'Özgün alış kabulü')+stockLink(movement.reversalOf,'Özgün stok hareketi')+(orderSource?orderLink(orderSource.orderId,'Kaynak sipariş')+orderEventLink(orderSource.eventId,'Sipariş yerine getirme kaynağı'):'')+'</div>';
  const reversal=movement.reversalMovementId?'<div class="source-chain section-gap"><strong>Ters stok hareketi</strong><div>'+date(movement.reversalDate)+' · '+esc(movement.reversalReason)+'</div><div class="detail-toolbar">'+stockLink(movement.reversalMovementId,'Ters fiziksel kaynağı incele')+journalLink(movement.reversalJournalId)+'</div></div>':'';
  const document=state.data.documents.find(doc=>doc.id===movement.documentId);
  const refundAction=editable() && refundTargetAvailable(document,movement)?'<button class="btn btn-primary" data-action="refund-return" data-id="'+esc(id)+'" data-document-id="'+esc(movement.documentId)+'" data-testid="refund-return-target">Bu kaynağa yerel kasa iadesi</button>':'';
  const actions=editable() && (movement.currentStatus || movement.status)==='posted' && movement.kind!=='reversal'?'<div class="detail-toolbar">'+(movement.kind==='delivery'?'<button class="btn btn-secondary" data-action="stock-return-target" data-id="'+esc(id)+'">Bu teslimata satış iadesi</button>':'')+(movement.kind==='receipt'?'<button class="btn btn-secondary" data-action="stock-supplier-return-target" data-id="'+esc(id)+'" data-testid="supplier-return-target">Bu alış kabulüne tedarikçi iadesi</button>':'')+refundAction+(orderSource?'<button class="btn btn-danger" data-action="order-event-reverse" data-id="'+esc(orderSource.eventId)+'">Siparişten fatura ve stoğu birlikte ters kaydet</button>':'<button class="btn btn-danger" data-action="stock-reverse-confirm" data-id="'+esc(id)+'">Stok hareketine ters kayıt</button>')+'</div>':'';
  const linkedRefunds=state.data.refunds.filter(item=>item.returnId===id);
  const costBases=supplier || movement.receiptId?'<div class="supplier-cost-bases"><h3>Taslak üç tutar ve iki fark</h3><dl><div><dt>Mevcut stok çıkış maliyeti M</dt><dd>'+money(movement.cost)+' TRY</dd></div><div><dt>Özgün kabul maliyeti C</dt><dd data-testid="stock-original-receipt-cost">'+money(movement.originalReceiptCost)+' TRY</dd></div><div><dt>Fatura net düzeltmesi N</dt><dd>'+money(movement.netCredit)+' TRY</dd></div><div><dt>689 değerleme farkı M−C</dt><dd data-testid="stock-valuation-variance">'+money(movement.valuationVariance)+' TRY</dd></div><div><dt>159 dağıtım artığı C−N</dt><dd data-testid="stock-allocation-residual">'+money(movement.allocationResidual)+' TRY</dd></div></dl><p>159 bakiyesi kabul bekleyen değer ile iade dağıtım artığının toplamıdır. Ters hareket satırları özgün maliyet ve fark işaretlerini tersine taşır. Bu taslak resmi değerleme veya mevzuat uyumu beyanı değildir.</p></div>':'';
  openDialog(movement.number,names[movement.kind]+' · '+movement.date+' · TRY',stockPolicy()+'<div class="detail-grid">'+detailItem('Stok kaynak kimliği',movement.id)+detailItem('Kaynak fatura',movement.documentId)+'<div><div class="label">Durum</div>'+status(movement.status)+'</div><div><div class="label">'+(supplier?'Mevcut stok çıkış maliyeti M':'Özgün / taşınan maliyet')+' (TRY)</div><div class="value money" data-testid="stock-detail-cost">'+money(movement.cost)+'</div></div><div><div class="label">İade net / vergi (TRY)</div><div class="value money">'+money(movement.netCredit)+' / '+money(movement.taxCredit)+'</div></div><div><div class="label">Ticari iade düzeltmesi (TRY)</div><div class="value money" data-testid="stock-detail-credit">'+money(movement.creditTotal)+'</div></div></div>'+costBases+table(['Ürün',{label:'Miktar etkisi',num:true},{label:'Değer etkisi',num:true},{label:'Son stok miktarı',num:true},{label:'Son stok değeri',num:true},{label:'Ticari düzeltme',num:true},{label:'Özgün kabul C',num:true},{label:'Değerleme farkı',num:true},{label:'Dağıtım artığı',num:true}],rows,'stock-detail-lines')+links+(['customer-return','supplier-return'].includes(movement.kind)?'<div class="refund-budget"><div>Kaynağa bağlı kasa iadesi: '+money(movement.refundedAmount)+' TRY</div><div>Bu kaynak için kullanılabilir kasa iadesi: <strong data-testid="stock-source-refundable">'+money(movement.refundableAmount)+' TRY</strong></div><p>Fiziksel ve ticari düzeltme kaydedildi. Kasa hareketi ayrı yerel sentetik kayıttır; kaynak fatura bakiyesi ayrıca sınırlıdır.</p></div>':'')+(linkedRefunds.length?'<div class="section-gap"><h3>Kaynağa bağlı yerel kasa iadeleri</h3>'+table(['İade','Kaynak / hesap',{label:'Tutar',num:true},'Durum','Fiş'],refundRows(linkedRefunds,state.data,{sourceLink,date,money,status,journalLink}),'stock-source-refunds')+'</div>':'')+(movement.journal?'<div class="section-gap"><h3>Maliyet / iade yevmiyesi</h3>'+journalTable(movement.journal)+'</div>':'<div class="readonly-note">Bu fiziksel hareketin kesin mali etkisi 0,00 TRY. Ayrı maliyet fişi oluşturulmadı; kaynak fatura fişi bağlantısı korunur.</div>')+reversal+actions);
}
function stockReverseDialog(id) {
  const movement=state.data['stock-movements'].find(item=>item.id===id);
  openDialog('Gerekçeli stok ters kaydı',movement?.number || id,'<div class="danger-note">Özgün miktar ve değer korunur; karşı hareket oluşturulur. Ürünün sonraki aktif hareketleri ve bağlı iadeler önce ters kaydedilmelidir. Kapalı döneme ve özgün işlemden önceki tarihe kayıt girilemez.</div><form data-form="stock-reverse" data-testid="stock-reverse-form" data-id="'+esc(id)+'">'+field('Ters kayıt tarihi','date',today(),{type:'date',id:'stock-reverse-date',test:'stock-reverse-date',minDate:movement?.date})+field('Ters kayıt gerekçesi','reason','',{id:'stock-reverse-reason',test:'stock-reverse-reason',max:240})+formError()+'<button class="btn btn-danger full-width" type="submit" data-testid="stock-reverse-submit">Stok ters kaydını kesinleştir</button></form>');
}

function documentRows(documents,compact=false) {
  return documents.map(d=>`<tr><td>${sourceLink(d.id,d.number)}<div class="cell-secondary">${d.kind==='sale'?'Satış':'Alış'} · ${date(d.date)}</div></td><td><div class="cell-primary">${esc(d.partyName || state.data.parties.find(p=>p.id===d.partyId)?.name || '—')}</div>${!compact?`<div class="cell-secondary">Vade ${date(d.dueDate)}</div>`:''}</td><td class="num"><span class="money">${money(d.total)}</span>${!compact?`<div class="cell-secondary">TRY</div>`:''}</td>${!compact?`<td class="num money">${money(d.outstanding)}${/^-[1-9]|^-0\.[0-9]*[1-9]/.test(d.outstanding || '')?'<div class="cell-secondary">'+(d.kind==='sale'?'Müşteriye borç':'Tedarikçiden alacak')+'</div>':''}</td>`:''}<td>${status(d.status)}</td>${!compact?`<td class="right">${journalLink(d.journalId)}</td>`:''}</tr>`);
}
function renderOverview() {
  const o=state.data.overview || {};
  const metrics=[['Kasa ve banka',o.cashBalance,'wallet','Hesap bakiyelerinin toplamı','cashBalance'],['Net alacak',o.receivables,'payment','Açık satış alacağı eksi müşteriye borç','receivables'],['Net borç',o.payables,'receipt','Açık alış borcu eksi tedarikçiden alacak','payables'],['Net satış',o.netSales,'chart','Ters kayıtlar sonrası, vergi hariç','netSales']];
  return `<div data-testid="overview">${heading('Finansal görünüm','İşletmenizin güncel resmi. Her tutar, kesinleşmiş kayıtlardan gelir.',editable()?'<button class="btn btn-primary" data-page="documents" data-tab="entry">'+icon('plus')+' Yeni satış</button>':'')}${scopeForm()}${readonly()}<div class="metrics">${metrics.map(([label,value,ico,caption,kind])=>`<button type="button" class="metric metric-button${kind==='cashBalance'?' featured':''}" data-action="metric" data-kind="${kind}" data-testid="metric-${kind}" aria-label="${label}, kaynak hareketleri görüntüle"><div class="metric-top"><span>${label}</span>${icon(ico)}</div><div class="metric-value"><span class="currency">₺</span>${money(value)}</div><div class="metric-caption">${caption} ${icon('arrow')}</div></button>`).join('')}</div><div class="credit-summary" data-testid="customer-credit-summary"><button data-action="metric" data-kind="grossReceivables"><span>Brüt açık satış alacağı</span><strong>${money(o.grossReceivables)} TRY</strong></button><button data-action="metric" data-kind="customerCredits"><span>Müşteriye borç / iade alacağı</span><strong data-testid="overview-customer-credit">${money(o.customerCredits)} TRY</strong></button><button data-action="metric" data-kind="grossPayables"><span>Brüt açık alış borcu</span><strong>${money(o.grossPayables)} TRY</strong></button><button data-action="metric" data-kind="supplierCredits"><span>Tedarikçiden alacak</span><strong data-testid="overview-supplier-credit">${money(o.supplierCredits)} TRY</strong></button><p>İade düzeltmesi ödenen tutarı aşarsa satışta müşteriye borç, alışta tedarikçiden alacak oluşur. Kasa iadesi ayrı yerel sentetik kayıttır.</p></div><div class="dashboard-grid">${card('Son belgeler','Kaynağa ve yevmiye fişine ulaşın',table([{label:'Belge'},{label:'Cari hesap'},{label:'Toplam',num:true},{label:'Durum'}],documentRows(state.data.documents.slice(0,6),true),'overview-documents','İlk belgenizle başlayın','Çok satırlı satış veya alış kaydı oluşturun. Kesinleşen tutarlar ve cari bakiye bu görünümde yer alır.'),'<button class="btn btn-text btn-small" data-page="documents" data-tab="list">Tüm belgeler '+icon('arrow')+'</button>')}${card('Defter özeti','Aynı kayıt görünümünden üretilir',`<div class="card-body"><div class="insight"><div class="insight-icon">${icon('shield')}</div><div><h3>Mizan farkı</h3><button class="insight-amount metric-text" data-action="trial-report" aria-label="Mizan farkı raporu">₺ ${money(o.trialBalanceDifference)} ${icon('arrow')}</button><p>Borç ve alacak toplamlarının farkı.</p></div></div><div class="insight"><div class="insight-icon">${icon('receipt')}</div><div><h3>Gider toplamı</h3><button class="insight-amount metric-text" data-action="metric" data-kind="expenses" aria-label="Gider toplamı kaynak belgeleri">₺ ${money(o.expenses)} ${icon('arrow')}</button><p>Stok izlenmeyen gider kayıtları, vergi hariç. Ürün alışları stok kabulüne kadar ayrı hesapta izlenir.</p></div></div><div class="insight"><div class="insight-icon">${icon('calendar')}</div><div><h3>Rapor kapsamı</h3><p data-testid="overview-production">${esc(effectiveScope(o))}<br>Üretim: ${esc(o.generatedAt || '—')}</p></div></div></div>`)} </div>${editable()?`${card('Bir sonraki işlem','Kaydı oluşturun, etkisini aynı anda izleyin',`<div class="card-body"><div class="quick-actions"><button class="quick-action" data-page="documents" data-tab="entry">${icon('document')}<strong>Satış / alış kaydı</strong><span>Belge ve yevmiye birlikte</span></button><button class="quick-action" data-page="payments">${icon('payment')}<strong>Tahsilat / ödeme</strong><span>Açık belgeye bağlı kapama</span></button><button class="quick-action" data-page="reports">${icon('chart')}<strong>Hareketleri incele</strong><span>Kaynağa izlenebilir rapor</span></button></div></div>`)}<div class="section-gap"></div>`:''}${foot()}</div>`;
}
function renderParties() {
  const p=state.data.parties;
  const form=editable()?card('Yeni cari hesap','Müşteri, tedarikçi veya her ikisi',`<div class="card-body"><form data-form="party" data-testid="party-form">${field('Cari kodu','code','',{max:40,placeholder:'Örn. C-001'})}${field('Cari adı','name','',{max:180,placeholder:'Şirket veya kişi adı'})}${select('Cari türü','kind',option('customer','Müşteri')+option('supplier','Tedarikçi')+option('both','Müşteri ve tedarikçi'))}${formError()}<button class="btn btn-primary full-width" type="submit" data-testid="party-submit">${icon('plus')} Cari hesap oluştur</button><p class="form-note">Cari kart seçili şirkete aittir. Finans hareketleri kaynak işlemlerle ilişkilendirilir.</p></form></div>`):'';
  const list=card('Cari hesaplar',`${p.length} kayıt · Seçili şirket`,table(['Kod','Cari adı','Tür','Hareketler'],p.map(x=>`<tr><td class="mono">${esc(x.code)}</td><td class="cell-primary">${esc(x.name)}</td><td><span class="status status-gray">${esc({customer:'Müşteri',supplier:'Tedarikçi',both:'Her ikisi'}[x.kind] || x.kind)}</span></td><td><button class="table-link" data-action="party-report" data-id="${esc(x.id)}">Cari ekstresi ${icon('arrow')}</button></td></tr>`),'parties-table','Cari hesabınız yok','İlk müşteri veya tedarikçi kartınızı oluşturun.'));
  return `${heading('Cari hesaplar','İş ortaklarınızı ve onlara bağlı hareketleri yönetin.')}${readonly()}<div class="${editable()?'form-layout':'stack'}">${form}${list}</div><div class="section-gap">${foot()}</div>`;
}
let lineCounter=0;
function lineRow(values={}) {
  const id=++lineCounter;
  return '<div class="line-row" data-line data-testid="document-line"><div class="line-product">'+select('Ürün kartı (isteğe bağlı)','productId',option('','Stok izlenmeyen hizmet / gider',values.productId || '')+state.data.products.map(p=>option(p.id,p.code+' · '+p.name+' ('+p.unit+')',values.productId)).join(''),{id:'line-product-'+id,required:false,test:'line-product-'+id})+'</div>'+field('Satır açıklaması','description',values.description || '',{id:'description-'+id,max:180,placeholder:'Ürün veya hizmet'})+field('Miktar','quantity',values.quantity || '1.000',{id:'quantity-'+id,decimal:true,hint:'En çok 3 ondalık'})+field('Birim fiyat (TRY)','unitPrice',values.unitPrice || '',{id:'unitPrice-'+id,decimal:true,placeholder:'0.0000',hint:'En çok 4 ondalık'})+field('Vergi oranı (%)','taxRate',values.taxRate || '20.00',{id:'taxRate-'+id,decimal:true,hint:'Örnek oran'})+'<button class="icon-button" type="button" data-action="remove-line" aria-label="Satırı kaldır">'+icon('close')+'</button></div>';
}
function documentForm() {
  return `<form data-form="document" data-testid="document-form" class="wide-form"><div class="document-heading">${select('Belge türü','kind',option('sale','Satış')+option('purchase','Alış'),{id:'document-kind'})}${field('Belge numarası','number','',{id:'document-number',max:60,placeholder:'Örn. SAT-2026-001'})}${field('Fatura UUID (isteğe bağlı)','invoiceUuid','',{id:'document-invoiceUuid',max:36,required:false})}${select('Cari hesap','partyId',option('','Cari hesap seçin')+state.data.parties.map(p=>option(p.id,p.code+' · '+p.name)).join(''),{id:'document-partyId'})}${field('Belge tarihi','date',today(),{type:'date',id:'document-date'})}${field('Vade tarihi','dueDate',today(),{type:'date',id:'document-dueDate'})}</div><div class="lines-label"><h3>Belge satırları</h3><button type="button" class="btn btn-secondary btn-small" data-action="add-line" data-testid="add-document-line">${icon('plus')} Satır ekle</button></div><div id="document-lines" data-testid="document-lines">${lineRow()}</div>${formError()}<div class="form-bottom"><div class="hint">Ondalık ayıracı nokta kullanın. Satır neti ve vergisi sunucuda kuruşa yuvarlanır; kesin toplamlar kayıttan sonra gösterilir. Örnek vergi oranları mevzuat beyanı değildir.</div><button type="submit" class="btn btn-primary" data-testid="document-submit">${icon('check')} Belgeyi kesinleştir</button></div></form>`;
}
function renderDocuments() {
  if(!editable())state.tab='list';
  return `${heading('Satış ve alış','Çok satırlı belge, cari hareketi ve dengeli yevmiye tek işlemde.')}${readonly()}<div class="tabs" role="tablist" aria-label="Belge görünümü">${editable()?`<button class="tab${state.tab==='entry'?' active':''}" data-action="document-tab" data-tab="entry" role="tab" aria-selected="${state.tab==='entry'}">Yeni belge</button>`:''}<button class="tab${state.tab==='list'?' active':''}" data-action="document-tab" data-tab="list" data-testid="documents-list-tab" role="tab" aria-selected="${state.tab==='list'}">Belge listesi (${state.data.documents.length})</button></div>${state.tab==='entry'&&editable()?card('Yeni satış / alış kaydı','Kesinleşen belge doğrudan değiştirilemez; düzeltme ters kayıtla yapılır.',documentForm()):card('Kesinleşmiş belgeler','Belge numarasından kaynağa; fiş bağlantısından deftere',table(['Belge','Cari hesap',{label:'Toplam',num:true},{label:'Açık tutar',num:true},'Durum','Yevmiye'],documentRows(state.data.documents),'documents-table','Henüz belge yok','Yeni belge sekmesinden ilk satış veya alış kaydınızı oluşturun.'))}<div class="section-gap">${foot()}</div>`;
}
function paymentForm(selected=state.activeDocument) {
  const docs=state.data.documents.filter(payableDocument);
  const explicit=selected!==undefined && selected!==null && selected!=='';
  const current=explicit?docs.find(d=>d.id===selected):docs[0];
  const unavailable=explicit && !current;
  const requested=state.data.documents.find(d=>d.id===selected);
  const targetWarning=unavailable?`<div class="target-unavailable" role="status" data-testid="payment-target-unavailable"><strong>${esc(requested?.number || 'Seçilen kaynak belge')} için işlem oluşturulamıyor.</strong><p>Belge bulunamadı, ters kaydedildi, açık tutarı kalmadı veya iade sonrası satışta müşteriye borç veya alışta tedarikçiden alacak oluştu. Negatif açık tutar pozitif tahsilat/ödeme olarak kapatılmaz. Başka bir belge seçilmedi. Devam etmek için aşağıdan açık bir belgeyi kendiniz seçin.</p>${requested?sourceLink(requested.id,'Kaynak belgeyi incele'):'<button type="button" class="btn btn-text btn-small" data-page="documents" data-tab="list">Belge listesine dön</button>'}</div>`:'';
  return `<form data-form="payment" data-testid="payment-form">${targetWarning}${select('Kaynak belge','documentId',option('','Belge seçin',current?null:'')+docs.map(d=>option(d.id,`${d.kind==='sale'?'Satış':'Alış'} · ${d.number} · ${d.partyName || ''} · Açık ${String(d.outstanding)} TRY`,current?.id)).join(''),{id:'payment-documentId',test:'payment-document'})}<div id="payment-direction" class="form-note">${current?`${current.kind==='sale'?'Tahsilat':'Ödeme'} · Açık tutar: ${money(current.outstanding)} TRY`:docs.length?'İşlem için açık bir kaynak belge seçin.':'Açık satış veya alış belgesi bulunmuyor. Yeni bir belge oluşturabilir veya mevcut kaynakları inceleyebilirsiniz.'}</div><div class="section-gap"></div>${select('Kasa / banka hesabı','cashAccountId',option('','Hesap seçin')+state.data['cash-accounts'].map(a=>option(a.id,a.name)).join(''),{id:'payment-cashAccountId'})}${field('İşlem tarihi','date',today(),{type:'date',id:'payment-date'})}${field('Tutar (TRY)','amount',current?.outstanding || '',{decimal:true,id:'payment-amount',hint:'Ondalık ayıracı nokta. Açık tutardan fazla ödeme reddedilir.'})}${field('Referans numarası','number','',{max:60,id:'payment-number',placeholder:'Örn. THS-2026-001'})}${formError()}<button class="btn btn-primary full-width" type="submit" data-testid="payment-submit"${current?'':' disabled'}>${icon('check')} Tahsilat / ödeme kaydet</button><p class="form-note">Yön, kaynak belgeye göre belirlenir. Kısmi ödeme yapabilirsiniz. Mükerrer gönderim aynı işlem anahtarıyla güvenli tekrarlanır.</p></form>`;
}
function paymentRows() {return state.data.payments.map(p=>{const d=state.data.documents.find(d=>d.id===p.documentId);const a=state.data['cash-accounts'].find(a=>a.id===p.cashAccountId);return `<tr><td>${sourceLink(p.id,p.number)}<div class="cell-secondary">${date(p.date)} · ${p.kind==='receipt'||p.kind==='collection'||d?.kind==='sale'?'Tahsilat':'Ödeme'}</div></td><td>${sourceLink(p.documentId,d?.number || p.documentId)}<div class="cell-secondary">${esc(a?.name || '—')}</div></td><td class="num money">${money(p.amount)}</td><td>${status(p.status)}</td><td class="right">${journalLink(p.journalId)}</td></tr>`;});}
function renderPayments() {
  const tab=state.paymentTab || 'payments';
  const tabs='<div class="tabs" role="tablist" aria-label="Ödeme kayıt türü">'+[['payments','Tahsilat / ödeme'],['tracking','Vadeli işlem takibi'],['refunds','Kaynak bağlı kasa iadeleri']].map(([key,label])=>'<button class="tab'+(tab===key?' active':'')+'" role="tab" aria-selected="'+(tab===key)+'" data-action="payment-tab" data-tab="'+key+'" data-testid="payment-tab-'+key+'">'+label+'</button>').join('')+'</div>';
  const payments='<div class="'+(editable()?'form-layout':'stack')+'">'+(editable()?card('Belgeye bağlı işlem','Satışa tahsilat; alışa ödeme','<div class="card-body">'+paymentForm()+'</div>'):'')+card('Tahsilat ve ödemeler',state.data.payments.length+' kayıt · TRY',table(['İşlem','Kaynak / hesap',{label:'Tutar',num:true},'Durum','Yevmiye'],paymentRows(),'payments-table','Henüz tahsilat veya ödeme yok','Açık bir belge seçip kısmi veya tam tutarla işlem oluşturun.'))+'</div>';
  return heading('Tahsilat, ödeme ve kasa iadeleri','Her yerel kayıt kaynağına bağlıdır; gerçek ödeme talimatı gönderilmez.')+(tab==='tracking'?scopeForm():'')+readonly()+tabs+(tab==='tracking'?renderSettlementTracking({cashflow:cashflowState},cashflowHelpers()):tab==='refunds'?renderRefundPanel({data:state.data,refund:refundState,today:today()},{field,select,option,card,table,empty,money,date,status,sourceLink,journalLink,formError,editable}):payments)+'<div class="section-gap">'+foot()+'</div>';
}
function renderCash() {
  const accounts=state.data['cash-accounts'];
  return `${heading('Kasa ve banka','Bakiyeler hareketlerden oluşur. Hesaplar arası transfer izlenebilir.')}${readonly()}<div class="${editable()?'form-layout':'stack'}">${editable()?`<div class="stack">${card('Yeni hesap','Kasa veya banka alt hesabı',`<div class="card-body"><form data-form="cash-account" data-testid="cash-account-form">${field('Hesap adı','name','',{id:'account-name',max:180,placeholder:'Örn. Operasyon banka hesabı'})}${select('Hesap türü','kind',option('cash','Kasa')+option('bank','Banka'),{id:'account-kind'})}${formError()}<button class="btn btn-primary full-width" type="submit" data-testid="cash-account-submit">${icon('plus')} Hesap oluştur</button></form></div>`)}${card('Hesaplar arası transfer','Tutar bir hesaptan çıkar, diğerine girer',`<div class="card-body"><form data-form="transfer" data-testid="transfer-form">${select('Çıkış hesabı','fromCashAccountId',option('','Hesap seçin')+accounts.map(a=>option(a.id,a.name)).join(''),{id:'transfer-from'})}${select('Giriş hesabı','toCashAccountId',option('','Hesap seçin')+accounts.map(a=>option(a.id,a.name)).join(''),{id:'transfer-to'})}${field('Transfer tarihi','date',today(),{type:'date',id:'transfer-date'})}${field('Transfer tutarı (TRY)','amount','',{decimal:true,id:'transfer-amount',placeholder:'0.00'})}${field('Transfer referansı','reference','',{id:'transfer-reference',max:120,placeholder:'Örn. TRF-2026-001'})}${formError()}<button class="btn btn-primary full-width" type="submit" data-testid="transfer-submit">${icon('payment')} Transfer kaydet</button></form></div>`)}</div>`:''}${card('Hesap bakiyeleri',`${accounts.length} hesap · TRY`,table(['Hesap adı','Tür',{label:'Bakiye',num:true},'Hareketler'],accounts.map(a=>`<tr><td class="cell-primary">${esc(a.name)}</td><td><span class="status status-gray">${a.kind==='bank'?'Banka':'Kasa'}</span></td><td class="num money">${money(a.balance)}</td><td><button class="table-link" data-action="cash-report" data-id="${esc(a.id)}">Hesap ekstresi ${icon('arrow')}</button></td></tr>`),'cash-accounts-table','Henüz kasa / banka hesabı yok','İlk hesabınızı oluşturun. Bakiye, kesinleşen tahsilat ve ödeme hareketlerinden oluşur.'))}</div><div class="section-gap">${transferList()}</div><div class="section-gap">${foot()}</div>`;
}
async function loadReport(data,context,reportType,selectedId) {
  if(reportType==='trial')return {report:await api(financialUrl('trial-balance',context)),reportId:null};
  if(reportType==='vat')return {report:await api(financialUrl('vat-summary',context)),reportId:null};
  const entries=reportType==='party'?data.parties:data['cash-accounts'];
  const reportId=entries.some(entry=>entry.id===selectedId)?selectedId:entries[0]?.id;
  const params=reportType==='party'?{partyId:reportId}:{cashAccountId:reportId};
  const report=reportId?await api(financialUrl(reportType==='party'?'party-ledger':'cash-ledger',context,params)):null;
  return {report,reportId};
}
function transferList() {
  const transfers=state.data.transfers || [];
  return card('Transfer kayıtları',`${transfers.length} kayıt · TRY`,table(['Referans','Hesaplar','Tarih',{label:'Tutar',num:true},'Yevmiye'],transfers.map(t=>`<tr><td>${sourceLink(t.id,t.reference || t.id)}</td><td><div class="cell-primary">${esc(state.data['cash-accounts'].find(a=>a.id===t.fromCashAccountId)?.name || '—')} → ${esc(state.data['cash-accounts'].find(a=>a.id===t.toCashAccountId)?.name || '—')}</div></td><td>${date(t.date)}</td><td class="num money">${money(t.amount)}</td><td>${journalLink(t.journalId)}</td></tr>`),'transfers-table','Henüz transfer yok','İki kasa / banka hesabı arasında yaptığınız transfer burada görünür.'));
}
const csvResources={trial:'trial-balance',party:'party-ledger',cash:'cash-ledger'};
function activeCsvReport() {
  if(state.page==='stock' && stockState.tab==='ledger')return stockState.report;
  return state.page==='reports'?state.data.report:null;
}
const csvAvailable=report=>Boolean(report) && /^[a-f0-9]{64}$/.test(report.snapshotId || '')
  && typeof report.companyName==='string' && report.companyName.length>0
  && (state.page==='stock'?stockState.tab==='ledger' && Boolean(stockState.productId) && report.productId===stockState.productId:state.page==='reports' && (state.report==='trial' || Boolean(state.reportId)));
function csvContext() {
  const report=activeCsvReport(),stock=state.page==='stock';
  return {...viewContext(),page:state.page,stockTab:stock?stockState.tab:null,selectionEpoch:stock?stockState.selectionEpoch:null,
    reportType:stock?'stock':state.report,reportId:stock?stockState.productId:state.reportId || null,
    report:stock?'stock-ledger':csvResources[state.report],dimensionId:stock?stockState.productId:state.report==='trial'?'':state.reportId || '',
    snapshotId:report?.snapshotId,companyName:report?.companyName,scope:report?.scope,ruleVersion:report?.ruleVersion,
    ...(stock?{costRuleVersion:report?.costRuleVersion,productCode:report?.productCode,productName:report?.name,unit:report?.unit}:{})};
}
const sameCsvContext=context=>sameView(context) && context.page===state.page && context.snapshotId===activeCsvReport()?.snapshotId
  && (context.reportType==='stock'?state.page==='stock' && context.stockTab===stockState.tab && stockState.tab==='ledger'
    && context.selectionEpoch===stockState.selectionEpoch && context.reportId===stockState.productId
    :state.page==='reports' && context.reportType===state.report && context.reportId===(state.reportId || null));
function releaseDownloadUrls() {
  for(const [url,timer] of downloadUrls){clearTimeout(timer);URL.revokeObjectURL(url);}downloadUrls.clear();
}
function csvControls(report) {
  const running=Boolean(csvState.job),available=csvAvailable(report);
  return `<section class="csv-export" data-testid="csv-controls" aria-label="CSV dosyası" aria-busy="${running}"><div class="csv-copy"><strong>Gösterilen raporu CSV indir</strong><p>Seçili şirket, tarih ve hesap kapsamı dosyada korunur.${available?'':' CSV indirmek için geçerli bir rapor açın veya Yenile düğmesini kullanın.'}</p></div><div class="csv-actions"><button type="button" class="btn btn-secondary" data-action="csv-download" data-testid="csv-download"${running || !available?' disabled':''}>${icon('document')} CSV indir</button><button type="button" class="btn btn-secondary" data-action="csv-cancel" data-testid="csv-cancel"${running?'':' hidden'}>İptal et</button></div><div class="csv-notices"><div class="csv-status" role="status" aria-live="polite" data-testid="csv-status">${esc(csvState.message)}</div><div class="csv-error" role="alert" data-testid="csv-error"${csvState.error?'':' hidden'}>${esc(csvState.error?.message || '')}${csvState.error?.code?` (${esc(csvState.error.code)})`:''}</div><div class="csv-recovery"${csvState.error?'':' hidden'}><button type="button" class="btn btn-text btn-small" data-action="csv-download" data-testid="csv-retry"${running || !available?' disabled':''}>CSV indirmeyi yeniden dene</button><button type="button" class="btn btn-text btn-small" data-action="refresh" data-testid="csv-refresh">Raporu yenile</button></div></div></section>`;
}
function updateCsvControls() {
  const controls=$('[data-testid="csv-controls"]');if(!controls)return;
  const running=Boolean(csvState.job),available=csvAvailable(activeCsvReport());
  controls.setAttribute('aria-busy',String(running));
  for(const button of $$('[data-action="csv-download"]',controls))button.disabled=running || !available;
  $('[data-testid="csv-cancel"]',controls).hidden=!running;
  $('[data-testid="csv-status"]',controls).textContent=csvState.message;
  const error=$('[data-testid="csv-error"]',controls);error.hidden=!csvState.error;error.textContent=csvState.error?csvState.error.message+(csvState.error.code?' ('+csvState.error.code+')':''):'';
  $('.csv-recovery',controls).hidden=!csvState.error;
}
function cancelCsv({clear=false,user=false}={}) {
  const job=csvState.job;
  if(job){job.reason=user?'user':'view';job.controller.abort();csvState.job=null;}
  if(clear){csvState.message='';csvState.error=null;}
  else if(user){csvState.message='CSV indirme iptal edildi. Dosya oluşturulmadı.';csvState.error=null;updateCsvControls();}
}
async function downloadCsv() {
  if(csvState.job || !csvAvailable(activeCsvReport()))return;
  const context=csvContext();if(!sameCsvContext(context))return;
  const controller=new AbortController();const job={context,controller,reason:null};csvState.job=job;
  csvState.error=null;csvState.message='CSV dosyası hazırlanıyor…';updateCsvControls();
  const timer=setTimeout(()=>{job.reason='timeout';controller.abort();},30000);
  try {
    const params={snapshot:context.snapshotId,...(context.reportType==='party'?{partyId:context.dimensionId}:context.reportType==='cash'?{cashAccountId:context.dimensionId}:context.reportType==='stock'?{productId:context.dimensionId}:{})};
    const response=await fetch(financialUrl(context.report+'/export.csv',context,params),{method:'GET',credentials:'same-origin',cache:'no-store',signal:controller.signal,headers:{Accept:'text/csv'}});
    const file=await (context.reportType==='stock'?readStockCsvResponse:readCsvResponse)(response,{...context,signal:controller.signal});
    if(csvState.job!==job || controller.signal.aborted || !sameCsvContext(context))return;
    const url=URL.createObjectURL(new Blob([file.bytes],{type:'text/csv;charset=utf-8'}));
    const anchor=document.createElement('a');anchor.href=url;anchor.download=file.filename;anchor.hidden=true;
    try {
      if(csvState.job!==job || controller.signal.aborted || !sameCsvContext(context)){URL.revokeObjectURL(url);return;}
      document.body.appendChild(anchor);anchor.click();
      downloadUrls.set(url,setTimeout(()=>{URL.revokeObjectURL(url);downloadUrls.delete(url);},60000));
    } catch(error){URL.revokeObjectURL(url);throw error;} finally {anchor.remove();}
    csvState.message='CSV dosyası indirildi: '+file.filename;
  } catch(error) {
    if(csvState.job!==job || !sameCsvContext(context))return;
    if(error.status===401){sessionBoundary();renderLogin('Oturum sona erdi. Lütfen yeniden giriş yapın.');return;}
    if(error.name==='AbortError') {
      if(job.reason==='timeout')csvState.error={code:'CSV_TIMEOUT',message:'CSV yanıtı zamanında tamamlanmadı. Dosya indirilmedi; yeniden deneyin.'};
      else csvState.message='CSV indirme iptal edildi. Dosya oluşturulmadı.';
    } else csvState.error={code:error.code || 'CSV_NETWORK_ERROR',message:error.code==='REPORT_CHANGED'
      ?'Rapor, görüntülendikten sonra değişti. Önce Raporu yenile ile güncel raporu açın; ardından indirmeyi yeniden başlatın. Dosya indirilmedi.'
      :error.code?error.message:'CSV dosyası alınamadı. Dosya indirilmedi; bağlantıyı kontrol edip yeniden deneyin.'};
    if(csvState.error)csvState.message='';
  } finally {
    clearTimeout(timer);
    if(csvState.job===job){csvState.job=null;if(sameCsvContext(context))updateCsvControls();}
  }
}
const vatPosition={payable:'Ödenecek KDV','carry-forward':'Devreden KDV',zero:'KDV farkı yok'};
function renderVatSummary(report,meta) {
  const totals=report.totals;
  const summary=`<div class="report-summary"><div><div class="caption">${esc(vatPosition[report.position] || 'KDV farkı')}</div><div class="report-amount" data-testid="vat-net">₺ ${money(totals.netVat)}</div></div><div class="report-meta">Hesaplanan KDV (391) ₺ ${money(totals.outputVat)} · İndirilecek KDV (191) ₺ ${money(totals.inputVat)}<br>${meta}</div></div>`;
  return summary+reportCsvButton('vat-summary','KDV özetini CSV indir')+table(['Oran',{label:'Hesaplanan KDV',num:true},{label:'İndirilecek KDV',num:true},{label:'Fark',num:true},{label:'Fiş',num:true}],(report.rates||[]).map(r=>`<tr data-testid="vat-rate-${esc(r.taxRate===null?'unattributed':r.taxRate)}"><td>${r.taxRate===null?'Eşleşmeyen':'%'+esc(r.taxRate)}</td><td class="num money">${money(r.outputVat)}</td><td class="num money">${money(r.inputVat)}</td><td class="num money">${money(r.netVat)}</td><td class="num">${esc(r.journalCount)}</td></tr>`),'vat-rate-table','Bu kapsamda KDV hareketi yok','KDV oranları kaynak belge satırlarından okunur.')+table(['Ay',{label:'Hesaplanan KDV',num:true},{label:'İndirilecek KDV',num:true},{label:'Fark',num:true},{label:'Fiş',num:true}],report.months.map(m=>`<tr data-testid="vat-month-${esc(m.month)}"><td class="mono">${esc(m.month)}</td><td class="num money">${money(m.outputVat)}</td><td class="num money">${money(m.inputVat)}</td><td class="num money">${money(m.netVat)}</td><td class="num">${esc(m.journalCount)}</td></tr>`),'vat-month-table','Bu kapsamda KDV hareketi yok','KDV içeren satış ve alış belgeleri, iadeler ve ters kayıtlar kendi tarihlerinde bu özete yansır.')
    +table(['Tarih','Kaynak',{label:'Hesaplanan',num:true},{label:'İndirilecek',num:true},'Fiş'],report.sources.map(r=>`<tr><td class="nowrap">${date(r.date)}</td><td>${sourceLink(r.sourceId,r.description || r.sourceType)}<div class="cell-secondary">${esc(r.sourceType)}</div></td><td class="num money">${money(r.outputVat)}</td><td class="num money">${money(r.inputVat)}</td><td>${journalLink(r.journalId)}</td></tr>`),'vat-source-table','Kaynak fiş yok','KDV satırı içeren kesinleşmiş fişler burada listelenir.');
}
async function downloadReportCsv(resource) {
  const status=$('[data-testid="report-csv-status-'+resource+'"]');const say=text=>{if(status)status.textContent=text;};
  const view=resource==='aging'?cashflowState.list:state.data.report;
  try {
    const path=reportCsvPath(state.companyId,resource,view);say('CSV dosyası hazırlanıyor…');
    const response=await fetch(path,{method:'GET',credentials:'same-origin',cache:'no-store',headers:{Accept:'text/csv'}});
    const file=await readReportCsv(response,{resource,snapshotId:view.snapshotId});
    const url=URL.createObjectURL(new Blob([file.bytes],{type:'text/csv;charset=utf-8'}));
    const anchor=document.createElement('a');anchor.href=url;anchor.download=file.filename;anchor.hidden=true;
    try{document.body.appendChild(anchor);anchor.click();downloadUrls.set(url,setTimeout(()=>{URL.revokeObjectURL(url);downloadUrls.delete(url);},60000));}
    catch(error){URL.revokeObjectURL(url);throw error;} finally{anchor.remove();}
    say('CSV dosyası indirildi: '+file.filename);
  } catch(error){say(error.message || 'CSV indirilemedi.');}
}
function renderReports() {
  const report=state.data.report;
  const meta=report?`${esc(effectiveScope(report))}<br>${esc(report.ruleVersion || 'TRY-LINE-HALF-UP-v1')} · Üretim: ${esc(report.generatedAt || '—')}`:'';
  const toolbar=!['trial','vat'].includes(state.report)?`<form data-form="report-filter" class="toolbar">${select(state.report==='party'?'Cari hesap':'Kasa / banka hesabı','reportId',(state.report==='party'?state.data.parties:state.data['cash-accounts']).map(x=>option(x.id,state.report==='party'?x.code+' · '+x.name:x.name,state.reportId)).join(''),{id:'reportId'})}<button class="btn btn-primary" type="submit">Ekstreyi getir ${icon('arrow')}</button></form>`:'';
  let body;
  if(!report)body=empty('Ekstre için hesap bulunamadı','Önce cari hesabı veya kasa / banka hesabını oluşturun.','chart');
  else if(state.report==='vat')body=renderVatSummary(report,meta);
  else if(state.report==='trial')body=`<div class="report-summary"><div><div class="caption">Borç / alacak farkı</div><div class="report-amount" data-testid="report-difference">₺ ${money(report.difference)}</div></div><div class="report-meta">${meta}</div><span class="status ${/^0(?:\.0+)?$/.test(report.difference || '')?'status-green':'status-red'}">${/^0(?:\.0+)?$/.test(report.difference || '')?'Dengeli':'Fark var'}</span></div>${table(['Hesap kodu','Hesap adı',{label:'Borç',num:true},{label:'Alacak',num:true},{label:'Bakiye',num:true},'Kaynaklar'],report.rows.map(r=>`<tr><td class="mono">${esc(r.accountCode)}</td><td class="cell-primary">${esc(r.accountName)}</td><td class="num money">${money(r.debit)}</td><td class="num money">${money(r.credit)}</td><td class="num money">${money(r.balance)}</td><td><button class="table-link" data-action="account-sources" data-code="${esc(r.accountCode)}">Kaynak fişler ${icon('arrow')}</button></td></tr>`),'trial-balance-table','Mizanda henüz hareket yok','İlk satış, alış, tahsilat veya ödeme kaydınız bu rapora yansır.')}<div class="table-footer"><span>Genel toplam · TRY</span><span class="money">Borç ${money(report.totalDebit)} · Alacak ${money(report.totalCredit)}</span></div>`;
  else body=`<div class="report-summary"><div><div class="caption">Net bakiye</div><div class="report-amount" data-testid="report-balance">₺ ${money(report.balance)}</div></div><div class="report-meta">${meta}</div></div>${table(['Tarih','Kaynak / açıklama',{label:'Borç',num:true},{label:'Alacak',num:true},{label:'Bakiye',num:true},'Fiş'],report.rows.map(r=>`<tr><td class="nowrap">${date(r.date)}</td><td>${sourceLink(r.sourceId,r.description || r.sourceType || 'Kaynak')}<div class="cell-secondary">${esc(r.sourceType)}</div></td><td class="num money">${money(r.debit)}</td><td class="num money">${money(r.credit)}</td><td class="num money">${money(r.balance)}</td><td>${journalLink(r.journalId)}</td></tr>`),'ledger-table','Bu hesapta henüz hareket yok','Hesaba bağlı kesinleşmiş kayıtlar tarih sırasıyla burada yer alır.')}`;
  return `${heading('Finans raporları','Mizan ve hesap hareketleri; aynı defterden, kaynağa kadar izlenebilir.')}${scopeForm()}<div class="tabs" role="tablist" aria-label="Rapor türü">${[['trial','Mizan'],['party','Cari ekstresi'],['cash','Kasa / banka ekstresi'],['vat','KDV özeti']].map(([key,label])=>`<button class="tab${state.report===key?' active':''}" data-action="report-tab" data-tab="${key}" data-testid="report-${key}" role="tab" aria-selected="${state.report===key}">${label}</button>`).join('')}</div>${toolbar}${state.report==='vat'?'':csvControls(report)}${card(state.report==='vat'?'KDV özeti':state.report==='trial'?'Mizan':state.report==='party'?'Cari hesap hareketleri':'Kasa / banka hareketleri','Kesinleşmiş kayıtlar ve ters kayıtlar birlikte',body)}<div class="section-gap">${foot()}</div>`;
}
function renderAudit() {
  const i=state.data.integrity || {};const audit=state.data.audit || [];
  const checks=Object.entries(i).filter(([key])=>key!=='ok');
  const integrity=`<div class="card-body"><div class="integrity-result${i.ok?'':' fail'}"><strong>${icon(i.ok?'shield':'info')}${i.ok?'Kayıt bütünlüğü doğrulandı':'Bütünlük kontrolünde sorun var'}</strong>Veritabanı, yevmiye dengesi ve günlük zinciri sunucu tarafından denetlenir.</div><div class="kv-list">${checks.map(([key,value])=>`<div class="kv-row"><span>${esc(key)}</span><span class="break mono">${esc(typeof value==='object'?JSON.stringify(value):value)}</span></div>`).join('')}</div><div class="section-gap"><h3>Yerel yedek ve geri yükleme</h3><p class="hint">Yedek bu yerel kurulumun tüm tenantlarını kapsar. Tam kurulum yedeği ve izole geri yükleme, yetkili yerel operatörün CLI komutlarıyla yapılır. İsteğe bağlı parola koruması: <code>npm run backup -- --encrypt</code> (AES-256-GCM, parola saklanmaz). Şirket yöneticisi yetkisi tüm kurulum verilerine erişim sağlamaz.</p></div></div>`;
  const next=suggestOperationalPeriod(state.data.periods);
  const newPeriod=admin() && next?'<details class="section-gap" data-testid="period-create-panel"><summary>Yeni operasyonel dönem tanımla</summary><p class="form-note">Varsayılan takvim yılıdır; başlangıç ve bitişi işletmenizin operasyonel kapsamına göre düzenleyebilirsiniz. Önceki dönem kapanmaz, eski kayıtlar taşınmaz veya çoğaltılmaz. Bu tanım yasal hesap dönemi onayı değildir.</p><form data-form="period-create" data-testid="period-create-form">'+field('Başlangıç','start',next.start,{type:'date',id:'period-create-start',test:'period-create-start'})+field('Bitiş','end',next.end,{type:'date',id:'period-create-end',test:'period-create-end'})+field('Tanım gerekçesi','reason','',{max:240,id:'period-create-reason',test:'period-create-reason'})+formError()+'<button class="btn btn-secondary" type="submit" data-testid="period-create-submit">Operasyonel dönemi tanımla</button></form></details>':'';
  const periods=`<div class="card-body">${state.data.periods.length?state.data.periods.map(p=>`<div class="period-row"><div><strong>${date(p.start)} — ${date(p.end)}</strong><div class="caption">${status(p.status)}</div></div><div class="detail-toolbar"><button class="btn btn-secondary btn-small" data-action="period-activity" data-id="${esc(p.id)}" data-testid="period-activity-${esc(p.id)}">Dönem hareketleri</button><button class="btn btn-secondary btn-small" data-action="period-confirm" data-id="${esc(p.id)}" data-testid="period-readiness-${esc(p.id)}">Kontrolleri incele</button></div></div>`).join(''):empty('Tanımlı dönem yok','Kayıt takvimi dönem oluşturulduğunda görünür.','calendar')}<p class="form-note">Kapalı döneme yeni işlem ve ters kayıt girilemez. Operasyonel kapanış yönetici tarafından gerekçesi ve tamamlanmış kontrolleriyle kaydedilir. Yasal defter kapanışı ve vergi uygulaması ayrı süreçtir.</p>${newPeriod}</div>`;
  const events=table(['Zaman','İşlem','Kullanıcı / kapsam','Kayıt'],audit.slice(0,100).map(e=>`<tr><td class="small nowrap">${esc(e.occurredAt || e.createdAt || e.timestamp || e.at || '—')}</td><td class="cell-primary">${esc(e.action || e.eventType || e.type || '—')}</td><td><span class="mono small">${esc(e.userId || e.actorId || '—')}</span><div class="cell-secondary">${esc(e.companyId || state.companyId)}</div></td><td><div class="audit-json">${esc(typeof (e.payload || e.details)==='object'?JSON.stringify(e.payload || e.details):e.payload || e.details || e.entityId || e.sourceId || e.hash || '—')}</div></td></tr>`),'audit-table','Henüz günlük kaydı yok','İşlem oluşturulduğunda günlük olayı bu tabloda görünür.');
  const company=admin()?card('Yeni şirket','Aynı tenant içinde yeni çalışma kapsamı',`<div class="card-body"><form data-form="company" data-testid="company-form">${field('Şirket adı','name','',{id:'company-name',max:180,placeholder:'Sentetik şirket adı'})}${formError()}<button class="btn btn-secondary" type="submit" data-testid="company-submit">${icon('plus')} Şirket oluştur</button></form></div>`):'';
  const requests=card('Kapalı dönem inceleme talepleri','Muhasebeci değerlendirmesi beklenir · Mali kayıt oluşturmaz · '+(state.asOf?state.asOf+' tarihine kadar özgün fişler (dahil)':'Tüm özgün fiş tarihleri'),correctionPolicy()+table(['Talep zamanı','Özgün fiş','Gerekçe','Ayrıntı'],(state.data.correctionRequests || []).map(r=>'<tr><td>'+esc(r.createdAt)+'</td><td>'+journalLink(r.sourceJournalId)+'</td><td>'+esc(r.reason)+'</td><td><button class="table-link" data-action="correction-source" data-id="'+esc(r.id)+'" data-testid="correction-open-'+esc(r.id)+'">Talebi incele</button></td></tr>'),'correction-requests-table','Henüz inceleme talebi yok','Kapalı dönemin özgün fiş ayrıntısından gerekçeli inceleme talebi oluşturabilirsiniz.'));
  return `${heading('Kontrol merkezi','Bütünlüğü inceleyin, dönemleri ve yerel yedekleri yönetin.')}<div class="audit-layout"><div class="stack">${card('Kayıt bütünlüğü','Sunucudan canlı kontrol',integrity)}${card('Dönem yönetimi','Tarih bazlı kayıt sınırları',periods)}${company}</div>${card('İşlem günlüğü',`Son ${Math.min(audit.length,100)} olay · Seçili şirket`,events)}</div><div class="section-gap">${requests}</div><div class="section-gap">${foot()}</div>`;
}

function openDialog(title,subtitle,body,{financial=true}={}) {
  if(!state.session?.user)return;
  const dialog=$('#detail-dialog');
  if(!allowDetailLeave())return;
  invalidateDetailRead();
  dialog.innerHTML=`<header class="dialog-header"><div><h2>${esc(title)}</h2>${subtitle?`<p>${esc(subtitle)}</p>`:''}</div><button class="icon-button" type="button" data-action="close-dialog" aria-label="Ayrıntıyı kapat" data-testid="detail-close">${icon('close')}</button></header><div class="dialog-body">${financial?`<div class="dialog-scope" data-testid="detail-scope">${esc(effectiveScope())}</div>`:''}${body}</div>`;
  if(!dialog.open)dialog.showModal();
  bindFinancialForms();
}
const detailItem = (label,value) => `<div><div class="label">${esc(label)}</div><div class="value">${esc(value ?? '—')}</div></div>`;
function reversalInfo(resource) {
  if(!resource.reversalJournalId)return '';
  return `<div class="section-gap source-chain"><strong>Ters kayıt bağlantısı</strong><div>Tarih: ${date(resource.reversalDate)} · Gerekçe: ${esc(resource.reversalReason || '—')}</div><div class="detail-toolbar">${journalLink(resource.reversalJournalId)}</div></div>`;
}
function journalTable(journal) {
  const lines=journal?.lines || [];
  return table(['Hesap','Cari / kasa',{label:'Borç',num:true},{label:'Alacak',num:true}],lines.map(l=>`<tr><td><span class="mono">${esc(l.accountCode)}</span><div class="cell-secondary">${esc(l.accountName)}</div></td><td class="small">${esc(state.data.parties.find(p=>p.id===l.partyId)?.name || state.data['cash-accounts'].find(a=>a.id===l.cashAccountId)?.name || '—')}</td><td class="num money">${money(l.debit)}</td><td class="num money">${money(l.credit)}</td></tr>`),'journal-lines','Fiş satırı bulunamadı','Yevmiye fişi ayrıntısını açarak kaydı inceleyin.');
}
async function showDocument(id) {
  const context=detailContext();
  const d=await detailApi('documents/'+encodeURIComponent(id),context);
  if(!sameDetail(context))return;
  const orderSource=d.orderSource;
  const party=state.data.parties.find(p=>p.id===d.partyId);
  const payments=d.payments || state.data.payments.filter(p=>p.documentId===id);
  const refunds=d.refunds || state.data.refunds.filter(item=>item.documentId===id);
  const refundHistory=refunds.length?'<div class="section-gap"><h3>Kaynak bağlı yerel kasa iadeleri</h3>'+table(['İade','Kaynak / hesap',{label:'Tutar',num:true},'Durum','Fiş'],refundRows(refunds,state.data,{sourceLink,date,money,status,journalLink}),'document-linked-refunds')+'</div>':'';
  const paymentAction=editable() && payableDocument(d)?`<button class="btn btn-primary" data-action="pay-document" data-testid="pay-document" data-id="${esc(id)}">${icon('payment')} ${d.kind==='sale'?'Tahsilat kaydet':'Ödeme kaydet'}</button>`:'';
  const productLines=(d.lines || []).filter(line=>line.productId);
  const fulfillmentAction=editable() && (d.currentStatus || d.status)==='posted' && productLines.some(line=>typeof line.remainingQuantity==='string' && !/^0\.0+$/.test(line.remainingQuantity))?'<button class="btn btn-secondary" data-action="stock-fulfillment-target" data-kind="'+(d.kind==='purchase'?'receipt':'delivery')+'" data-id="'+esc(d.id)+'">'+(d.kind==='purchase'?'Bu faturaya alış kabulü':'Bu faturaya satış teslimi')+'</button>':'';
  const linkedStock=state.data['stock-movements'].filter(item=>item.documentId===d.id);
  const stockBody=productLines.length?'<div class="section-gap"><h3>Ürün satırı ve fiziksel hareket kapsamı</h3>'+table(['Ürün',{label:'Fatura miktarı',num:true},{label:'İşlenen miktar',num:true},{label:'Kalan miktar',num:true},{label:'İade miktarı',num:true}],productLines.map(line=>'<tr><td>'+esc(line.productCode)+' · '+esc(line.productName)+'<div class="cell-secondary">'+esc(line.unit)+'</div></td><td class="num mono">'+stockQuantity(line.quantity)+'</td><td class="num mono">'+stockQuantity(line.fulfilledQuantity)+'</td><td class="num mono">'+stockQuantity(line.remainingQuantity)+'</td><td class="num mono">'+stockQuantity(line.returnedQuantity)+'</td></tr>'),'document-product-lines')+(linkedStock.length?'<div class="section-gap">'+table(['Stok hareketi','Kaynak fatura',{label:'Maliyet',num:true},{label:'Ticari düzeltme',num:true},'Durum','Fiş'],stockMovementRows(linkedStock,{date,sourceLink,journalLink,money,status}),'document-stock-movements')+'</div>':'')+'<div class="detail-toolbar">'+fulfillmentAction+'</div></div>':'';
  const creditBody='<div class="customer-credit-note" data-testid="document-credit-summary"><div>İade ticari düzeltmesi: <strong>'+money(d.commercialReturnCredit)+' TRY</strong></div><div>'+(d.kind==='sale'?'Müşteriye borç / iade alacağı':'Tedarikçiden alacak')+': <strong data-testid="'+(d.kind==='sale'?'document-customer-credit':'document-supplier-credit')+'">'+money(d.kind==='sale'?d.customerCredit:d.supplierCredit)+' TRY</strong></div><div>Yerel kasa iadesi kaydedilen: <strong>'+money(d.refundedAmount)+' TRY</strong></div><div>Kasa iadesi için negatif fatura sınırı: <strong data-testid="document-refundable">'+money(d.refundableAmount)+' TRY</strong></div><p>Negatif açık tutar satışta müşteriye borç, alışta tedarikçiden alacaktır. Pozitif tahsilat/ödeme olarak kapatılmaz; kaynak bağlı yerel kasa iadesi ayrı kaydedilir.</p>'+(editable() && refundEligibleDocument(d)?'<button class="btn btn-secondary" data-action="refund-document" data-id="'+esc(d.id)+'" data-testid="refund-document-target">Bu faturaya yerel kasa iadesi</button>':'')+'</div>';
  const lines=table(['Açıklama',{label:'Miktar',num:true},{label:'Birim fiyat',num:true},{label:'Vergi %',num:true},{label:'Net',num:true},{label:'Vergi',num:true},{label:'Toplam',num:true}],(d.lines || []).map(l=>`<tr><td class="cell-primary">${esc(l.description)}</td><td class="num mono">${esc(l.quantity)}</td><td class="num mono">${esc(l.unitPrice)}</td><td class="num mono">${esc(l.taxRate)}</td><td class="num money">${money(l.net)}</td><td class="num money">${money(l.tax)}</td><td class="num money">${money(l.total)}</td></tr>`),'document-detail-lines');
  openDialog(d.number || 'Belge ayrıntısı',`${d.kind==='sale'?'Satış':'Alış'} kaydı · TRY · ${d.ruleVersion || 'TRY-LINE-HALF-UP-v1'}`,`<div class="detail-grid">${detailItem('Cari hesap',d.partyName || party?.name)}${detailItem('Belge tarihi',String(d.date || ''))}${detailItem('Vade tarihi',String(d.dueDate || ''))}${detailItem('Belge kimliği',d.id)}<div><div class="label">Durum</div>${status(d.status)}</div><div><div class="label">Açık tutar (TRY)</div><div class="value money">${money(d.outstanding)}</div></div></div>${documentEvidenceBody(d.evidence,{companyId:state.companyId,documentId:d.id,esc,canEdit:editable()&&!state.asOf})}${lines}${creditBody}${stockBody}${refundHistory}<div class="detail-total"><span>Net<strong>${money(d.net)} TRY</strong></span><span>Vergi<strong>${money(d.tax)} TRY</strong></span><span>Toplam<strong data-testid="document-detail-total">${money(d.total)} TRY</strong></span></div><div class="source-chain">${orderSource?'<div class="detail-toolbar">'+orderLink(orderSource.orderId,'Kaynak sipariş')+orderEventLink(orderSource.eventId,'Sipariş yerine getirme kaynağı')+'</div>':''}<strong>Kaynak → Yevmiye → Rapor</strong>Bu belge, cari alt defteri ve yevmiye fişi aynı işlemde kesinleşir. İlişkili ödemeler kaynak belgeyi koruyarak açık tutarı kapatır.<div class="detail-toolbar">${journalLink(d.journalId)}<button class="btn btn-text btn-small" data-action="party-report" data-id="${esc(d.partyId)}">Cari ekstresi ${icon('arrow')}</button></div></div>${payments.length?`<div class="section-gap"><h3>İlişkili tahsilat ve ödemeler</h3>${table(['Referans','Tarih',{label:'Tutar',num:true},'Durum'],payments.map(p=>`<tr><td>${sourceLink(p.id,p.number)}</td><td>${date(p.date)}</td><td class="num money">${money(p.amount)}</td><td>${status(p.status)}</td></tr>`),'document-linked-payments')}</div>`:''}<div class="detail-toolbar">${editable()&&(d.currentStatus || d.status)==='posted'?`${paymentAction}${orderSource?'<button class="btn btn-danger" data-action="order-event-reverse" data-id="'+esc(orderSource.eventId)+'">Siparişten fatura ve stoğu birlikte ters kaydet</button>':'<button class="btn btn-danger" data-action="reverse-confirm" data-kind="document" data-id="'+esc(id)+'">'+icon('refresh')+' Belgeye ters kayıt</button>'}`:''}</div>${reversalInfo(d)}${d.journal?`<div class="section-gap"><h3>Kaynak yevmiye fişi</h3>${journalTable(d.journal)}</div>`:''}`);
}
async function showRefund(id) {
  const context=detailContext(),r=await detailApi('refunds/'+encodeURIComponent(id),context);
  if(!sameDetail(context))return;
  const cash=state.data['cash-accounts'].find(account=>account.id===r.cashAccountId);
  openDialog(r.number,(r.kind==='customer-refund'?'Müşteriye kasa çıkışı':'Tedarikçiden kasa girişi')+' · '+r.date+' · TRY',refundPolicy()+'<div class="detail-grid">'+detailItem('Kasa iadesi kimliği',r.id)+detailItem('Kaynak fatura',r.sourceDocument.number)+detailItem('Ticari iade kaynağı',r.sourceReturn.number)+detailItem('Yerel hesap',cash?.name || r.cashAccountId)+'<div><div class="label">Tutar (TRY)</div><div class="value money" data-testid="refund-detail-amount">'+money(r.amount)+'</div></div><div><div class="label">Durum</div>'+status(r.status)+'</div>'+detailItem('Gerekçe',r.reason)+'</div><div class="source-chain"><strong>Kasa iadesi → Ticari iade → Fatura → Fişler</strong><div class="detail-toolbar">'+sourceLink(r.documentId,'Kaynak fatura')+'<button class="table-link" data-action="stock-source" data-id="'+esc(r.returnId)+'">Ticari iade kaynağı</button>'+journalLink(r.journalId)+journalLink(r.sourceReturnJournalId)+journalLink(r.sourceJournalId)+'<button class="table-link" data-action="cash-report" data-id="'+esc(r.cashAccountId)+'">Hesap ekstresi</button></div></div><div class="section-gap"><h3>Kasa iadesi yevmiyesi</h3>'+journalTable(r.journal)+'</div>'+reversalInfo(r)+(editable() && (r.currentStatus || r.status)==='posted'?'<div class="detail-toolbar"><button class="btn btn-danger" data-action="refund-reverse-confirm" data-id="'+esc(id)+'" data-testid="refund-reverse-confirm">Kasa iadesine ters kayıt</button></div>':''));
}
function refundReverseDialog(id) {
  const refund=state.data.refunds.find(item=>item.id===id);
  openDialog('Gerekçeli yerel kasa iadesi ters kaydı',refund?.number || id,'<div class="danger-note">Özgün kayıt korunur; karşı fiş oluşturulur. Bu iade hem fatura hem yerel hesap üzerindeki son aktif kasa iadesi olmalıdır. Tarih, hesap hareketleri ve açık dönem kuralları denetlenir. Tedarikçiden giriş ters kaydı için hesapta yeterli bakiye gerekir.</div><form data-form="refund-reverse" data-testid="refund-reverse-form" data-id="'+esc(id)+'">'+field('Kasa iadesi ters kayıt tarihi','date',today(),{type:'date',minDate:refund?.date,id:'refund-reverse-date',test:'refund-reverse-date'})+field('Kasa iadesi ters kayıt gerekçesi','reason','',{max:240,id:'refund-reverse-reason',test:'refund-reverse-reason'})+formError()+'<button class="btn btn-danger full-width" type="submit" data-testid="refund-reverse-submit">Yerel kasa iadesi ters kaydını kesinleştir</button></form>');
}

async function showPayment(id) {
  const context=detailContext();
  const p=await detailApi('payments/'+encodeURIComponent(id),context);
  if(!sameDetail(context))return;
  const d=state.data.documents.find(x=>x.id===p.documentId);const a=state.data['cash-accounts'].find(x=>x.id===p.cashAccountId);
  const j=p.journal || (p.journalId?await detailApi('journals/'+encodeURIComponent(p.journalId),context):null);
  if(!sameDetail(context))return;
  openDialog(p.number || 'Tahsilat / ödeme',`${d?.kind==='sale'?'Tahsilat':'Ödeme'} · ${p.date} · TRY`,`<div class="detail-grid">${detailItem('Kaynak belge',d?.number || p.documentId)}${detailItem('Kasa / banka',a?.name)}<div><div class="label">Tutar (TRY)</div><div class="value money">${money(p.amount)}</div></div>${detailItem('İşlem tarihi',p.date)}<div><div class="label">Durum</div>${status(p.status)}</div>${detailItem('İşlem kimliği',p.id)}</div><div class="source-chain"><strong>Ödeme → Kaynak belge → Yevmiye</strong><div class="detail-toolbar">${sourceLink(p.documentId,'Kaynak belge: '+(d?.number || p.documentId))}${journalLink(p.journalId)}</div></div>${j?`<div class="section-gap"><h3>İşlem yevmiyesi</h3>${journalTable(j)}</div>`:''}${reversalInfo(p)}${editable()&&(p.currentStatus || p.status)==='posted'?`<div class="detail-toolbar"><button class="btn btn-danger" data-action="reverse-confirm" data-kind="payment" data-id="${esc(id)}">${icon('refresh')} Ödemeye ters kayıt</button></div>`:''}`);
}
async function showJournal(id) {
  const context=detailContext();
  const j=await detailApi('journals/'+encodeURIComponent(id),context);
  if(!sameDetail(context))return;
  const reversal=j.reversalOf || j.reversalOfId;
  openDialog(j.number || 'Yevmiye fişi',`Dengeli defter kaydı · TRY · ${j.date || ''}`,`<div class="detail-grid">${detailItem('Fiş kimliği',j.id)}${detailItem('Kaynak türü',j.sourceType)}${detailItem('Tarih',j.date)}${detailItem('Durum',j.status || 'posted')}${reversal?detailItem('Ters kayıt bağlantısı',reversal):''}</div>${journalTable(j)}<div class="detail-toolbar">${j.sourceId?sourceLink(j.sourceId,'Kaynak işleme git'):''}${reversal?journalLink(reversal):''}</div>${['admin','accountant'].includes(state.session.user.role)?'<button class="btn btn-secondary" data-action="correction-check" data-id="'+esc(j.id)+'" data-testid="correction-check">Kapalı dönem için inceleme talebi</button>':''}<p class="form-note">Kesinleşmiş fişin satırları değiştirilemez. Borç ve alacak dengesi kayıt sırasında denetlenir. Raporlar aynı defter hareketlerini kullanır.</p>`);
}
async function showTransfer(id) {
  const context=detailContext();
  const t=await detailApi('transfers/'+encodeURIComponent(id),context);
  if(!sameDetail(context))return;
  const from=state.data['cash-accounts'].find(a=>a.id===t.fromCashAccountId);
  const to=state.data['cash-accounts'].find(a=>a.id===t.toCashAccountId);
  openDialog(t.reference || 'Hesaplar arası transfer',`${t.date} · TRY · Kesinleşmiş transfer`,`<div class="detail-grid">${detailItem('Çıkış hesabı',from?.name)}${detailItem('Giriş hesabı',to?.name)}<div><div class="label">Tutar (TRY)</div><div class="value money">${money(t.amount)}</div></div>${detailItem('Tarih',t.date)}${detailItem('Transfer kimliği',t.id)}</div><div class="source-chain"><strong>Transfer → Yevmiye → Hesap ekstreleri</strong><div class="detail-toolbar">${journalLink(t.journalId)}<button class="btn btn-text btn-small" data-action="cash-report" data-id="${esc(t.fromCashAccountId)}">Çıkış hesabı ekstresi</button><button class="btn btn-text btn-small" data-action="cash-report" data-id="${esc(t.toCashAccountId)}">Giriş hesabı ekstresi</button></div></div>${t.journal?`<div class="section-gap"><h3>Transfer yevmiyesi</h3>${journalTable(t.journal)}</div>`:''}`);
}
async function showSource(id) {
  if(state.data.orders?.some(item=>item.id===id))return showOrder(id);
  if(orderState.order?.events?.some(item=>item.id===id))return showOrderEvent(id);
  if(state.data.refunds?.some(item=>item.id===id))return showRefund(id);
  if(state.data['stock-movements']?.some(item=>item.id===id))return showStockSource(id);
  if(state.data.documents.some(d=>d.id===id))return showDocument(id);
  if(state.data.payments.some(p=>p.id===id))return showPayment(id);
  if(state.data.transfers?.some(t=>t.id===id))return showTransfer(id);
  const context=detailContext();
  const journals=await detailApi('journals',context);
  if(!sameDetail(context))return;
  const related=journals.filter(j=>j.sourceId===id);
  if(related.length===1)return showJournal(related[0].id);
  if(related.length)return openDialog('Kaynak işlem fişleri','Aynı kaynak işlemine bağlı defter kayıtları',table(['Fiş','Tarih','Kaynak','Ayrıntı'],related.map(j=>`<tr><td class="mono">${esc(j.number)}</td><td>${date(j.date)}</td><td>${esc(j.sourceType)}</td><td>${journalLink(j.id)}</td></tr>`),'source-journals'));
  throw new Error('Kaynak bu şirketin belge veya ödeme listesinde bulunamadı. Raporu yenileyin.');
}
async function showAccountSources(code) {
  const reported=state.data.report?.rows?.find(row=>row.accountCode===code)?.sources;
  if(reported){
    const rows=reported.map(s=>`<tr><td class="nowrap">${date(s.date)}</td><td>${sourceLink(s.sourceId,s.description || s.sourceType || 'Kaynak')}<div class="cell-secondary">${esc(s.journalNumber)}${s.reversalOf?' · Ters kayıt':''}</div></td><td class="num money">${money(s.debit)}</td><td class="num money">${money(s.credit)}</td><td>${journalLink(s.journalId)}</td></tr>`);
    openDialog('Hesap '+code+' · Kaynak hareketleri',effectiveScope(state.data.report || state.data.overview),table(['Tarih','Kaynak',{label:'Borç',num:true},{label:'Alacak',num:true},'Fiş'],rows,'account-source-table','Bu hesapta hareket yok','Mizan hesabının fiş satırları burada görünür.'));return;
  }
  const context=detailContext();
  const journals=await detailApi('journals',context);
  if(!sameDetail(context))return;
  const details=await Promise.all(journals.map(j=>detailApi('journals/'+encodeURIComponent(j.id),context)));
  if(!sameDetail(context))return;
  const rows=details.flatMap(j=>(j.lines || []).filter(l=>l.accountCode===code).map(l=>`<tr><td class="nowrap">${date(j.date)}</td><td>${sourceLink(j.sourceId,j.sourceType || 'Kaynak')}<div class="cell-secondary">${esc(j.number)}</div></td><td class="num money">${money(l.debit)}</td><td class="num money">${money(l.credit)}</td><td>${journalLink(j.id)}</td></tr>`));
  openDialog('Hesap '+code+' · Kaynak hareketleri',effectiveScope(state.data.report || state.data.overview),table(['Tarih','Kaynak',{label:'Borç',num:true},{label:'Alacak',num:true},'Fiş'],rows,'account-source-table','Bu hesapta hareket yok','Mizan hesabının fiş satırları burada görünür.'));
}
function showMetric(kind) {
  if(['grossReceivables','customerCredits','grossPayables','supplierCredits'].includes(kind)){
    const supplier=['grossPayables','supplierCredits'].includes(kind),credits=['customerCredits','supplierCredits'].includes(kind),creditKey=supplier?'supplierCredit':'customerCredit';
    const label=credits?(supplier?'Tedarikçiden alacak':'Müşteriye borç'):(supplier?'Brüt açık alış borcu':'Brüt açık satış alacağı');
    const docs=state.data.documents.filter(d=>d.kind===(supplier?'purchase':'sale') && d.status==='posted' && (credits?typeof d[creditKey]==='string' && !/^0\.0+$/.test(d[creditKey]):payableDocument(d)));
    openDialog(label+' · Kaynak belgeler',effectiveScope(state.data.overview),table(['Belge','Cari hesap',{label:label,num:true},'Kaynak fiş'],docs.map(d=>'<tr><td>'+sourceLink(d.id,d.number)+'</td><td>'+esc(d.partyName)+'</td><td class="num money">'+money(credits?d[creditKey]:d.outstanding)+'</td><td>'+journalLink(d.journalId)+'</td></tr>'),'customer-credit-sources','Bu kapsamda kaynak yok','Seçili tarih kapsamında ilgili bakiye bulunmuyor.')+'<p class="form-note">Net bakiye, brüt açık tutardan iade nedeniyle karşı taraftan alacak/borç düşüldükten sonraki tutardır. Kasa iadesi ayrı kaynak bağlı yerel sentetik kayıttır.</p>');return;
  }
  const sources=state.data.overview?.metricSources?.[kind];
  if(sources){
    const title={cashBalance:'Kasa ve banka',receivables:'Net alacak',payables:'Net borç',netSales:'Net satış',expenses:'Gider'}[kind];
    const openOnly=['receivables','payables'].includes(kind);
    const sourceTable=table(openOnly?['Tarih','Kaynak',{label:'Açık tutar',num:true},'Fiş']:['Tarih','Kaynak',{label:'Borç',num:true},{label:'Alacak',num:true},'Fiş'],sources.map(s=>`<tr><td class="nowrap">${date(s.date)}</td><td>${sourceLink(s.sourceId,s.number || s.description || s.sourceType || 'Kaynak')}<div class="cell-secondary">${esc(s.sourceType)}${s.reversalOf?' · Ters kayıt':''}</div></td>${openOnly?`<td class="num money">${money(s.outstanding)}</td>`:`<td class="num money">${money(s.debit)}</td><td class="num money">${money(s.credit)}</td>`}<td>${journalLink(s.journalId)}</td></tr>`),'metric-sources-table','Bu kapsamda hareket yok','Özet tutarı oluşturan defter veya açık belge hareketleri burada görünür.');
    const accounts=kind==='cashBalance'?`<div class="detail-toolbar">${state.data['cash-accounts'].map(a=>`<button class="btn btn-secondary btn-small" data-action="cash-report" data-id="${esc(a.id)}">${esc(a.name)} ekstresi</button>`).join('')}</div>`:'';
    openDialog(title+' · Kaynak hareketleri',effectiveScope(state.data.report || state.data.overview),accounts+sourceTable+'<p class="form-note">'+(kind==='netSales'?'Net satış, ilgili gelir hesabında alacak eksi borçtur; vergi hariçtir.':kind==='expenses'?'Gider, ilgili gider hesabında borç eksi alacaktır; vergi hariçtir.':kind==='cashBalance'?'Kasa / banka toplamı, ilgili varlık hesaplarında borç eksi alacaktır.':'İşaretli açık tutarlar; kaynak belge, aktif ödemeler, ticari iadeler ve yerel kasa iadeleri sonrasında kalan bakiyelerdir.')+'</p>');return;
  }
  if(kind==='cashBalance'){
    openDialog('Kasa ve banka · Bakiye kaynakları',effectiveScope(state.data.report || state.data.overview),table(['Hesap','Tür',{label:'Bakiye',num:true},'Ekstre'],state.data['cash-accounts'].map(a=>`<tr><td class="cell-primary">${esc(a.name)}</td><td>${a.kind==='bank'?'Banka':'Kasa'}</td><td class="num money">${money(a.balance)}</td><td><button class="table-link" data-action="cash-report" data-id="${esc(a.id)}">Hareketler ${icon('arrow')}</button></td></tr>`),'metric-cash-sources'));return;
  }
  const kindMap={receivables:['Açık alacak','sale',true],payables:['Açık borç','purchase',true],netSales:['Net satış','sale',false],expenses:['Gider','purchase',false]};
  const [title,documentKind,openOnly]=kindMap[kind];
  const docs=state.data.documents.filter(d=>d.kind===documentKind&&d.status==='posted'&&(!openOnly||!/^0(?:\.0+)?$/.test(d.outstanding || '0')));
  openDialog(title+' · Kaynak belgeler',effectiveScope(state.data.overview)+' · '+(openOnly?'Açık tutar':'Vergi hariç net tutar'),table(['Belge','Cari hesap',{label:openOnly?'Açık tutar':'Net tutar',num:true},'Fiş'],docs.map(d=>`<tr><td>${sourceLink(d.id,d.number)}<div class="cell-secondary">${date(d.date)}</div></td><td>${esc(d.partyName || '—')}</td><td class="num money">${money(openOnly?d.outstanding:d.net)}</td><td>${journalLink(d.journalId)}</td></tr>`),'metric-document-sources','Bu kapsamda belge yok','İlgili kesinleşmiş belgeler burada görünür.'));
}
function reverseDialog(kind,id) {
  const resource=(kind==='document'?state.data.documents:state.data.payments).find(x=>x.id===id);
  openDialog('Gerekçeli ters kayıt',resource?.number || id,`<div class="danger-note">Orijinal kayıt korunur ve bağlı ters yevmiye oluşturulur. ${kind==='document'?'Aktif ödeme varsa önce o ödemeyi ters kaydedin.':'Bu işlem belgeye kapatılan tutarı yeniden açar.'} Kapalı döneme işlem girilemez.</div><form data-form="reverse" data-testid="reverse-form" data-kind="${esc(kind)}" data-id="${esc(id)}">${field('Ters kayıt tarihi','date',today(),{type:'date',id:'reverse-date'})}<div class="field"><label for="reverse-reason">Ters kayıt gerekçesi</label><textarea id="reverse-reason" name="reason" required minlength="3" maxlength="500" placeholder="Düzeltmenin nedenini açıklayın"></textarea></div>${formError()}<button class="btn btn-danger full-width" type="submit" data-testid="reverse-submit">Gerekçesiyle ters kaydet</button></form>`);
}
async function showCorrectionForm(id) {
  if(!['admin','accountant'].includes(state.session.user.role))throw new Error('Talep oluşturma yetkisi gerekli.');
  const context=detailContext(),preview=await detailApi('correction-preview',context,{journalId:id});
  if(!sameDetail(context))return;
  openDialog('Kapalı dönem inceleme talebi',preview.sourceNumber+' · '+preview.sourceDate,correctionPolicy()+'<p>Özgün kapanış: '+esc(preview.closureReviewId)+' · '+esc(preview.closedAt)+'</p><form data-form="correction-request" data-testid="correction-form"><div class="field"><label for="correction-reason">İnceleme gerekçesi</label><textarea id="correction-reason" name="reason" required minlength="3" maxlength="500" data-testid="correction-reason"></textarea></div>'+formError()+'<p class="form-note">Gönderimden sonra pencereyi kapatmak kaydedilmiş talebi geri almaz; talep listesini kontrol edin.</p><button class="btn btn-primary" type="submit" data-testid="correction-submit">Muhasebeci incelemesi için talep oluştur</button><button class="btn btn-secondary" type="button" data-action="close-dialog" data-testid="correction-cancel">Vazgeç</button></form>',{financial:false});
  $('[data-testid="correction-form"]').correctionPreview=structuredClone(preview);
}
async function showCorrectionRequest(id) {
  const context=detailContext(),record=await detailApi('correction-requests/'+encodeURIComponent(id),context);
  if(!sameDetail(context))return;
  openDialog('Muhasebeci incelemesi gerekli',record.sourceNumber,correctionRequestBody(record,{esc,date,journalLink}),{financial:false});
}
async function showPeriodActivity(id) {
  const period=state.data.periods.find(item=>item.id===id);if(!period)throw new Error('Seçili operasyonel dönem bulunamadı. Listeyi yenileyin.');
  const context=detailContext(),report=await detailApi('period-activity',context,{periodId:id});
  if(!sameDetail(context))return;
  if(report.periodStart!==period.start || report.periodEnd!==period.end)throw new Error('Operasyonel dönem tarihleri doğrulanamadı. Listeyi yenileyin.');
  openDialog('Operasyonel dönem hareketleri',period.start+' — '+report.effectiveEnd+' · TRY',operationalPeriodBody(report,{esc,money,date,table,sourceLink,journalLink}),{financial:false});
}
async function periodDialog(id) {
  const p=state.data.periods.find(p=>p.id===id);
  if(!p)throw new Error('Seçilen dönem bulunamadı. Dönem listesini yenileyin.');
  const context=detailContext(),token=++reconciliationState.dialogEpoch;
  let readiness;
  try {readiness=await api(base()+'/periods/'+encodeURIComponent(id)+'/readiness');}
  catch(error) {if(sameDetail(context) && token===reconciliationState.dialogEpoch)throw error;return;}
  if(!sameDetail(context) || token!==reconciliationState.dialogEpoch)return;
  reconciliationState.record=null;reconciliationState.readiness=readiness;reconciliationState.period=structuredClone(p);
  openDialog('Dönem kapanışını inceleyin',`${p.start} — ${p.end}`,readinessBody(readiness,p,reconciliationHelpers()),{financial:false});
}

async function submitForm(form) {
  const type=form.dataset.form;const submittedData=new FormData(form);const body=Object.fromEntries(submittedData);
  if((type==='login' && state.authBusy) || (type!=='login' && !state.session?.user) || !form.isConnected)return;
  if(form.getAttribute?.('aria-busy')==='true')return;
  if(type==='cash-comparison-filter'){await loadComparison(form);return;}
  if(type==='collection-priority-filter'){applyPriorityFilters(form);return;}
  let context=viewContext();
  const submit=$('[type="submit"]',form);const original=submit?.innerHTML;const wasDisabled=Boolean(submit?.disabled);
  // Capture all submitted values before disabling fields, including repeated
  // membership checkboxes. Document and login attempts own separate locks.
  const writeControls=['document-evidence','payment','company','party','cash-account','product','transfer','refund','reverse',
    'stock-fulfillment','stock-return','stock-supplier-return','stock-reverse','refund-reverse',
    'order','order-action','order-event-reverse','settlement-payment','reconciliation-create',
    'reconciliation-confirm','reconciliation-void','period-review-close','correction-request','period-create',
    'access-create','access-update','access-membership','access-password-reset','access-sessions','account-password']
    .includes(type)?$$('input,select,textarea,button',form).filter(control=>control!==submit).map(control=>({control,disabled:control.disabled})):[];
  const documentAttempt=type==='document'?state.documentDraft?.begin(form,context):null;
  if(type==='document' && state.documentDraft && !documentAttempt)return;
  let orderDialogToken=['order-action','order-event-reverse'].includes(type)?orderState.dialogEpoch:null;
  const accessDialogToken=type.startsWith('access-') && type!=='access-create'?accessState.dialogEpoch:null;
  const reconciliationDialogToken=['reconciliation-confirm','reconciliation-void','period-review-close'].includes(type)?reconciliationState.dialogEpoch:null;
  const reconciliationSelectionToken=type==='reconciliation-create'?reconciliationState.selectionEpoch:null;
  const cashflowDialogToken=type==='settlement-payment'?cashflowState.dialogEpoch:null,cashflowSelectionToken=type==='settlement-payment' || type==='cashflow-filter'?cashflowState.selectionEpoch:null;
  let reversalDialog=['document-evidence','reverse','correction-request','stock-reverse','refund-reverse'].includes(type)?form.closest('#detail-dialog'):null;
  const leftSubmittingView=()=>!sameView(context) || ['document-evidence','payment','cash-account','party','transfer','product','order','company','period-create','stock-fulfillment','stock-return','stock-supplier-return','refund','reconciliation-create','reverse','stock-reverse','refund-reverse','order-action','order-event-reverse','settlement-payment','reconciliation-confirm','reconciliation-void','period-review-close','correction-request'].includes(type) && state.formLeave && !state.formLeave.owns(form) || reversalDialog && (!reversalDialog.open || !form.isConnected || !reversalDialog.contains(form)) || documentAttempt && !state.documentDraft?.owns(documentAttempt,form,viewContext()) || orderDialogToken!==null && orderDialogToken!==orderState.dialogEpoch || accessDialogToken!==null && accessDialogToken!==accessState.dialogEpoch || reconciliationDialogToken!==null && reconciliationDialogToken!==reconciliationState.dialogEpoch || reconciliationSelectionToken!==null && reconciliationSelectionToken!==reconciliationState.selectionEpoch || cashflowDialogToken!==null && cashflowDialogToken!==cashflowState.dialogEpoch || cashflowSelectionToken!==null && cashflowSelectionToken!==cashflowState.selectionEpoch;
  const errorNode=$('.form-error',form);if(errorNode)errorNode.textContent='';
  if(submit){submit.disabled=true;submit.textContent='İşleniyor…';}
  for(const {control} of writeControls)control.disabled=true;
  form.setAttribute('aria-busy','true');
  try {
    if(type==='login'){
      sessionBoundary();state.authBusy=true;lockLoginControls();context=sessionContext();
      const session=await api('/api/login',{method:'POST',body});
      if(!sameBoundary(context))return;
      sessionBoundary(session);context=sessionContext();
      const companies=await api('/api/companies');
      if(!sameSession(context))return;
      state.companies=companies;state.companyId=companies[0]?.id;
      state.page=state.companyId?'overview':admin()?'access':'account';await navigate(state.page);return;
    }
    if(type.startsWith('access-') || type.startsWith('account-')){
      const own=type.startsWith('account-');
      if(!own && (!admin() || state.page!=='access') || own && state.page!=='account')throw cancelledSession();
      const target=type==='access-create'?null:own?accessState.account:accessState.target;
      for(const name of ['username','name','reason'])if(typeof body[name]==='string')body[name]=body[name].trim();
      if(type!=='access-create' && (!target || target.id!==form.dataset.id || target.revision!==form.dataset.revision || target.tenantId!==state.session.user.tenantId))throw new Error('Seçilen kullanıcı bilgileri değişti. Listeyi yenileyin ve kaydı yeniden seçin.');
      let path;
      if(type==='access-create'){
        body.companyIds=submittedData.getAll('companyIds');
        path='/api/access/users';
      }else{
        body.expectedRevision=form.dataset.revision;
        if(!own)body.id=target.id;
        if(type==='access-update')body.active=body.active==='true';
        if(type==='access-membership')body.granted=body.granted==='true';
        path=own?'/api/account/'+(type==='account-password'?'password':'sessions'):'/api/access/users/'+encodeURIComponent(target.id)
          +(type==='access-update'?'':type==='access-membership'?'/membership':type==='access-password-reset'?'/password':'/sessions');
      }
      const scope=state.session.user.tenantId+':'+state.session.user.id+':tenant:'+type+(target?':'+target.id:'');
      const secret=['access-create','access-password-reset','account-password'].includes(type);
      const result=secret?await secretCommand(scope,path,body,context,target):await command(scope,path,body,context,{expectedUser:target});
      if(!sameSession(context))return;
      if(result.event.targetUserId===state.session.user.id && BigInt(result.event.nextRevision)>BigInt(state.session.user.revision)){
        sessionBoundary();renderLogin('Hesap erişiminiz değişti. Bütün eski oturumlar kapatıldı; geçerli yerel parolanızla yeniden giriş yapın.');return;
      }
      if(leftSubmittingView())return;
      closeDetailDialog();
      if(!await navigate(own?'account':'access'))return;
      context=viewContext();
      toast(type==='access-create'?'Yerel kullanıcı oluşturuldu. Güncel erişim listesi yenilendi.':'Erişim değişikliği kaydedildi. Güncel hesap bilgileri yenilendi.');
      if(!own)showAccessEvent(result.event.id);
      return;
    }
    if(type==='scope') {
      const selected=String(body.asOf || '').trim();
      if(!validFinancialDate(selected) || (typeof form.checkValidity==='function' && !form.checkValidity())) {
        if(errorNode)errorNode.textContent='Geçerli bir tarih seçin: 1900-01-01 — 9999-12-31. Rapor kapsamı değiştirilmedi.';
        const input=$('[name="asOf"]',form);input?.reportValidity?.();input?.focus?.();return;
      }
      if(state.formLeave && !state.formLeave.allowLeave())return;
      state.asOf=selected || null;state.activeDocument=null;clearCashflow();clearComparison();closeDetailDialog();await navigate();return;
    }
    if(type==='reconciliation-filter'){
      if(state.formLeave && !state.formLeave.allowLeave())return;
      if(!['party','cash'].includes(body.kind) || !validFinancialDate(body.asOf) || !body.asOf)throw new Error('Geçerli hesap türü ve mutabakat tarihi seçin.');
      const targets=body.kind==='party'?state.data.parties:state.data['cash-accounts'];
      if(!targets.some(item=>item.id===body.targetId))throw new Error('Seçilen hesap bu şirketin güncel listesinde bulunmuyor. Başka hesap seçilmedi; listeyi yenileyin.');
      Object.assign(reconciliationState,{kind:body.kind,targetId:body.targetId,asOf:body.asOf,preview:null,selectionEpoch:reconciliationState.selectionEpoch+1});
      await navigate('reconciliations');return;
    }
    if(type==='report-filter'){state.reportId=body.reportId;await navigate('reports');return;}
    if(type==='cashflow-filter'){
      const dates=cashflowDates(state.asOf || today(),body.referenceDate,body.horizonEnd);
      if(!dates || body.asOf!==(state.asOf || today()))throw new Error('Planlama başlangıcı kaynak tarihinden önce olamaz. Planlama sonunu başlangıç ile sonraki 366 gün arasında seçin.');
      cancelCashflowReads();++cashflowState.selectionEpoch;++cashflowState.dialogEpoch;cashflowState.preview=null;cashflowState.previewSources=null;
      cashflowState.referenceDate=dates.referenceDate;cashflowState.horizonEnd=dates.horizonEnd;
      closeDetailDialog();await navigate(state.page);return;
    }
    if(type==='settlement-filter')return;
    if(type==='stock-filter'){stockState.productId=body.productId;stockState.tab='ledger';await navigate('stock');return;}
    let result;
    const scope=state.session.user.id+':'+state.companyId+':'+type+(form.dataset.id?':'+form.dataset.id:'');
    if(type==='settlement-payment'){
      const preview=cashflowState.preview,sources=cashflowState.previewSources;
      if(!editable() || !preview?.canPostPayment || !sources || preview.companyId!==state.companyId || sources.companyId!==state.companyId || preview.document.documentId!==form.dataset.documentId || cashflowState.documentId!==form.dataset.documentId || preview.snapshotId!==form.dataset.snapshot)throw new Error('Kaynak önizlemesi değişti veya güncel işlem yetkisi yok. Önizlemeyi yenileyin ve formu yeniden doldurun.');
      if(!state.data['cash-accounts'].some(account=>account.id===body.cashAccountId))throw new Error('Seçilen kasa / banka hesabı bu şirkette bulunamadı. Başka hesap seçilmedi.');
      const input={documentId:preview.document.documentId,cashAccountId:body.cashAccountId,date:body.date,amount:body.amount.trim(),number:body.number.trim(),expectedSnapshot:preview.snapshotId};
      result=await command(scope+':'+preview.document.documentId,base()+'/payments',input,context,{expectedSettlementPreview:structuredClone(preview),expectedCashflowSources:structuredClone(sources)});
      if(leftSubmittingView())return;
      closeDetailDialog();if(!await navigate(state.page)){toast('İşlem kaydedildi. Diğer formdaki bilgileri koruduğunuz için görünüm yenilenmedi.');return;}context=viewContext();toast('Kaynak görüntüsüne bağlı tahsilat / ödeme kesinleşti.');await showPayment(result.id);return;
    }
    if(type==='reconciliation-create'){
      const preview=reconciliationState.preview;
      if(!preview || !canReconcile(preview.asOf) || form.dataset.kind!==preview.kind || form.dataset.targetId!==preview.targetId || form.dataset.asOf!==preview.asOf
        || form.dataset.snapshot!==preview.sourceDigest || form.dataset.selection!==String(reconciliationState.selectionEpoch))throw new Error('Hesap karşılaştırması değişti. Önizlemeyi yenileyin ve kaydı yeniden hazırlayın.');
      const declaredBalance=normalizeDeclaredBalance(body.declaredBalance);
      if(declaredBalance===null)throw new Error('Beyanı noktayla ve en çok iki ondalıkla girin. Negatif değer ve sıfır kullanılabilir.');
      const input={kind:preview.kind,targetId:preview.targetId,asOf:preview.asOf,declaredBalance,expectedSnapshot:preview.sourceDigest,reason:body.reason.trim()};
      result=await command(scope+':'+preview.kind+':'+preview.targetId+':'+preview.asOf,base()+'/reconciliations',input,context,{expectedPreview:structuredClone(preview),expectedReconciliation:null});
      if(leftSubmittingView())return;
      state.formLeave?.saved(form);
      if(!await navigate('reconciliations')){toast('İşlem kaydedildi. Diğer formdaki bilgileri koruduğunuz için görünüm yenilenmedi.');return;}context=viewContext();toast('Açık mutabakat kaydı oluşturuldu. Mali fiş oluşturulmadı.');await showReconciliation(result.id);return;
    }
    if(type==='reconciliation-confirm' || type==='reconciliation-void'){
      const record=reconciliationState.record,kind=type==='reconciliation-confirm'?'confirm':'void';
      if(!record || !canReconcile(record.asOf) || record.id!==form.dataset.id || record.companyId!==state.companyId || record.sourceDigest!==form.dataset.snapshot
        || (kind==='confirm'?record.status!=='created' || record.difference!=='0.00' || !record.freshness.isCurrent:record.status==='void'))throw new Error('Seçilen mutabakat bu işlem için kullanılamıyor. Kaydı yenileyin.');
      const input={reason:body.reason.trim(),...(kind==='confirm'?{expectedSnapshot:record.sourceDigest}:{})};
      result=await command(scope,base()+'/reconciliations/'+encodeURIComponent(record.id)+'/'+kind,input,context,{expectedReconciliation:structuredClone(record)});
      if(leftSubmittingView())return;
      closeDetailDialog();if(!await navigate('reconciliations')){toast('İşlem kaydedildi. Diğer formdaki bilgileri koruduğunuz için görünüm yenilenmedi.');return;}context=viewContext();toast(kind==='confirm'?'Sıfır farkı ve aynı kaynaklarıyla mutabakat onaylandı.':'Mutabakat gerekçesiyle iptal edildi; kaynak kaydı korundu.');await showReconciliation(result.reconciliation.id);return;
    }
    if(type==='order'){
      if(!editable())throw new Error('Sipariş oluşturmak için güncel görünüm ve yazma yetkisi gerekir.');
      body.lines=$$('[data-order-line]',form).map(row=>Object.fromEntries($$('input,select',row).map(input=>[input.name,input.value.trim()])));
      for(const name of ['productId','description','quantity','unitPrice','taxRate'])delete body[name];
      if(!body.lines.length)throw new Error('Siparişe en az bir ürün satırı ekleyin.');
      if(new Set(body.lines.map(line=>line.productId)).size!==body.lines.length)throw new Error('Aynı ürün siparişte yalnız bir kaynak satırında bulunabilir.');
      result=await command(scope,base()+'/orders',body,context);
      if(leftSubmittingView())return;
      state.formLeave?.saved(form);
      orderState.tab='list';closeDetailDialog();if(!await navigate('orders'))return;context=viewContext();
      toast('Sipariş kaydedildi. Fatura veya stok hareketi henüz oluşturulmadı.');await showOrder(result.id);return;
    }
    if(type==='order-action'){
      const kind=form.dataset.kind,order=orderState.order;
      if(!editable() || !order || order.id!==form.dataset.id || order.companyId!==state.companyId || !orderOpen(order))throw new Error('Seçilen sipariş artık bu işlem için kullanılamıyor. Başka kaynak seçilmedi; kaydı yenileyin.');
      body.id=form.dataset.id;
      if(kind!=='cancel')body.lines=$$('[data-order-action-line]',form).flatMap(row=>{
        const quantity=$('[name="quantity"]',row).value.trim();return quantity?[{orderLineId:row.dataset.id,quantity}]:[];
      });
      delete body.quantity;
      if(kind!=='cancel' && !body.lines.length)throw new Error('İşlenecek en az bir kaynak miktarı girin. Boş satırlar işlenmez.');
      result=await command(scope+':'+kind,base()+'/orders/'+encodeURIComponent(body.id)+'/'+kind,body,context);
      if(leftSubmittingView())return;
      orderDialogToken=null;
      closeDetailDialog();orderState.tab='list';if(!await navigate('orders')){toast('İşlem kaydedildi. Diğer formdaki bilgileri koruduğunuz için görünüm yenilenmedi.');return;}context=viewContext();
      toast(({reserve:'Sipariş rezervasyonu kaydedildi.',release:'Sipariş rezervasyonu serbest bırakıldı.',fulfill:'Kaynak fatura ve fiziksel stok hareketi birlikte kesinleşti.',cancel:'Siparişin kalan işi iptal edildi; kalan rezervasyon bırakıldı.'}[kind]));
      if(kind==='fulfill')await showOrderEvent(result.id);else await showOrder(result.orderId);return;
    }
    if(type==='order-event-reverse'){
      const event=orderState.event;
      if(!editable() || !event || event.id!==form.dataset.id || event.orderId!==form.dataset.orderId || event.companyId!==state.companyId || event.kind!=='fulfill' || event.currentStatus!=='posted')throw new Error('Seçilen yerine getirme artık ters kayıt için kullanılamıyor. Başka kaynak seçilmedi; kaydı yenileyin.');
      body.id=form.dataset.id;
      result=await command(scope,base()+'/order-events/'+encodeURIComponent(body.id)+'/reverse',body,context);
      if(leftSubmittingView())return;
      orderDialogToken=null;
      closeDetailDialog();orderState.tab='list';if(!await navigate('orders')){toast('İşlem kaydedildi. Diğer formdaki bilgileri koruduğunuz için görünüm yenilenmedi.');return;}context=viewContext();
      toast('Bağlı stok hareketi ve fatura gerekçeli ters kayıtla birlikte düzeltildi.');await showOrderEvent(result.id);return;
    }
    if(type==='document'){
      body.lines=$$('[data-line]',form).map(row=>Object.fromEntries($$('input,select',row).filter(input=>input.name!=='productId' || input.value).map(input=>[input.name,input.value.trim()])));
      if(!body.lines.length)throw new Error('Belgeye en az bir satır ekleyin.');
      result=await command(scope,base()+'/documents',body,context);
      if(leftSubmittingView())return;
      state.documentDraft?.finish(documentAttempt,{saved:true});
      state.tab='list';if(!await navigate('documents')){toast('İşlem kaydedildi. Diğer formdaki bilgileri koruduğunuz için görünüm yenilenmedi.');return;}context=viewContext();toast('Belge ve yevmiye kesinleşti.');if(result.id)await showDocument(result.id);return;
    }
    if(type==='document-evidence'){
      const payload=await documentEvidenceRequest({documentId:form.dataset.id,invoiceUuid:body.invoiceUuid,file:submittedData.get('pdf')});
      if(leftSubmittingView())return;
      result=await command(scope,base()+'/document-evidence',payload,context);
      if(leftSubmittingView())return;
      state.formLeave?.saved(form);
      toast('Belge kanıtı kaydedildi. Ödeme ve mali tutarlar aynı kaldı.');
      await showDocument(form.dataset.id);return;
    }
    if(type==='refund'){
      if(!editable() || !refundTargetAvailable(state.data.documents.find(doc=>doc.id===body.documentId),state.data['stock-movements'].find(item=>item.id===body.returnId)))throw new Error('Seçilen fatura ve iade kaynağı için açık kasa iadesi bulunmuyor. Başka kaynağa geçilmedi; kaydı inceleyin.');
      result=await command(scope,base()+'/refunds',body,context);
      if(leftSubmittingView())return;
      state.formLeave?.saved(form);
      if(!await navigate('payments')){toast('Kasa iadesi kaydedildi. Diğer formdaki bilgileri koruduğunuz için görünüm yenilenmedi.');return;}context=viewContext();toast('Kaynak bağlı yerel kasa iadesi kesinleşti.');await showRefund(result.id);return;
    }
    else if(type==='refund-reverse'){
      body.id=form.dataset.id;result=await command(scope,base()+'/refunds/'+encodeURIComponent(body.id)+'/reverse',body,context);
      if(leftSubmittingView())return;
      reversalDialog=null;
      closeDetailDialog();if(!await navigate('payments')){toast('İşlem kaydedildi. Diğer formdaki bilgileri koruduğunuz için görünüm yenilenmedi.');return;}context=viewContext();toast('Yerel kasa iadesine gerekçeli ters kayıt kesinleşti.');await showRefund(result.id);return;
    }
    else if(type==='product')result=await command(scope,base()+'/products',body,context);
    else if(type==='stock-fulfillment' || type==='stock-return' || type==='stock-supplier-return'){
      if(!editable())throw new Error('Stok işlemi için güncel görünüm ve yazma yetkisi gerekir.');
      const supplier=type==='stock-supplier-return',returned=type==='stock-return',lineKey=supplier?'receiptLineId':returned?'deliveryLineId':'documentLineId';
      body.lines=$$('[data-stock-line]',form).flatMap(row=>{
        const value=$('[name="quantity"]',row).value.trim();return value?[{[lineKey]:row.dataset.id,quantity:value}]:[];
      });
      if(!body.lines.length)throw new Error('İşlenecek en az bir satır miktarı girin. Miktarlar en çok üç ondalık içerir.');
      const kind=form.dataset.kind || 'return';delete body.kind;delete body.quantity;
      result=await command(scope,base()+'/'+(supplier?'supplier-returns':returned?'stock-returns':kind==='receipt'?'stock-receipts':'stock-deliveries'),body,context);
      if(leftSubmittingView())return;
      state.formLeave?.saved(form);
      if(!await navigate('stock')){toast('Stok işlemi kaydedildi. Diğer formdaki bilgileri koruduğunuz için görünüm yenilenmedi.');return;}context=viewContext();
      toast(supplier?'Tedarikçi iadesi, ticari düzeltme ve maliyet farkları kesinleşti.':returned?'Fiziksel iade ve ticari müşteri düzeltmesi kesinleşti.':'Stok miktarı ve maliyet hareketi kesinleşti.');
      await showStockSource(result.id);return;
    }
    else if(type==='stock-reverse'){
      body.id=form.dataset.id;
      result=await command(scope,base()+'/stock-movements/'+encodeURIComponent(body.id)+'/reverse',body,context);
      if(leftSubmittingView())return;
      reversalDialog=null;
      closeDetailDialog();if(!await navigate('stock')){toast('İşlem kaydedildi. Diğer formdaki bilgileri koruduğunuz için görünüm yenilenmedi.');return;}context=viewContext();
      toast('Gerekçeli stok ters kaydı kesinleşti.');await showStockSource(result.reversalMovementId);return;
    }
    else if(type==='party')result=await command(scope,base()+'/parties',body,context);
    else if(type==='cash-account')result=await command(scope,base()+'/cash-accounts',body,context);
    else if(type==='payment') {
      if(!payableDocument(state.data.documents.find(doc=>doc.id===body.documentId)))throw new Error('Seçilen kaynak belge için açık tutar bulunmuyor. Kaynağı inceleyin veya açık bir belgeyi kendiniz seçin.');
      result=await command(scope,base()+'/payments',body,context);
    }
    else if(type==='transfer')result=await command(scope,base()+'/transfers',body,context);
    else if(type==='reverse'){
      body.id=form.dataset.id;
      result=await command(scope,base()+'/'+(form.dataset.kind==='document'?'documents':'payments')+'/'+encodeURIComponent(body.id)+'/reverse',body,context);
      if(leftSubmittingView())return;
      reversalDialog=null;
      closeDetailDialog();if(!await navigate(state.page)){toast('İşlem kaydedildi. Diğer formdaki bilgileri koruduğunuz için görünüm yenilenmedi.');return;}context=viewContext();toast('Gerekçeli ters kayıt kesinleşti.');if(result.reversalJournalId || result.journalId)await showJournal(result.reversalJournalId || result.journalId);return;
    } else if(type==='period-review-close'){
      const readiness=reconciliationState.readiness,period=reconciliationState.period;
      if(!admin() || state.asOf || !readiness?.ready || !period || period.id!==form.dataset.id || readiness.snapshotId!==form.dataset.snapshot)throw new Error('Kapanış için güncel ve tamamlanmış dönem kontrolü gerekir. Hazırlığı yeniden inceleyin.');
      result=await command(scope,base()+'/periods/'+encodeURIComponent(period.id)+'/review-close',{reason:body.reason.trim(),expectedSnapshot:readiness.snapshotId},context,{expectedReadiness:structuredClone(readiness)});
      if(leftSubmittingView())return;
      closeDetailDialog();if(!await navigate('audit')){toast('İşlem kaydedildi. Diğer formdaki bilgileri koruduğunuz için görünüm yenilenmedi.');return;}context=viewContext();toast('Dönem kapatıldı.');return;
    } else if(type==='correction-request'){
      const preview=form.correctionPreview;
      if(!['admin','accountant'].includes(state.session.user.role) || !preview || preview.companyId!==context.companyId)throw new Error('Talep için güncel şirket ve yönetici/muhasebeci yetkisi gerekli.');
      const input={journalId:preview.sourceJournalId,periodId:preview.periodId,reason:String(body.reason || '').trim(),expectedSourceDigest:preview.sourceDigest,expectedClosureHash:preview.closureAuditHash};
      result=await command(scope+':'+preview.sourceJournalId,base()+'/correction-requests',input,context);
      if(leftSubmittingView())return;
      closeDetailDialog();if(!await navigate('audit')){toast('İşlem kaydedildi. Diğer formdaki bilgileri koruduğunuz için görünüm yenilenmedi.');return;}context=viewContext();toast('İnceleme talebi kaydedildi. Muhasebeci değerlendirmesi gerekli.');await showCorrectionRequest(result.id);return;
    } else if(type==='period-create'){
      if(!admin())throw new Error('Operasyonel dönem tanımı yönetici yetkisi gerektirir.');
      result=await command(scope,base()+'/periods',{start:body.start,end:body.end,reason:String(body.reason || '').trim()},context);
      if(leftSubmittingView())return;
      state.formLeave?.saved(form);
      if(!await navigate('audit')){toast('Operasyonel dönem tanımlandı. Diğer formdaki bilgileri koruduğunuz için görünüm yenilenmedi.');return;}context=viewContext();toast('Operasyonel dönem tanımlandı. Özgün kayıtlar aynı şirket kapsamında korundu.');if(!state.asOf || state.asOf>=result.start)await showPeriodActivity(result.id);return;
    } else if(type==='company'){
      result=await command(state.session.user.id+':company', '/api/companies',body,context);
      if(leftSubmittingView())return;
      state.formLeave?.saved(form);
      let companies;
      try {companies=await api('/api/companies');}
      catch(error){if(!leftSubmittingView())toast('Yeni şirket oluşturuldu. Şirket listesi yenilenemedi; çalışma kapsamı değiştirilmedi.');throw error;}
      if(leftSubmittingView())return;
      if(state.formLeave && !state.formLeave.allowLeave()){toast('Yeni şirket oluşturuldu. Diğer formdaki bilgileri koruduğunuz için çalışma kapsamı değiştirilmedi.');return;}
      state.companies=companies;state.companyId=result.id;state.activeDocument=null;clearStockSelection();clearReconciliation();clearCashflow();clearComparison();
      if(!await navigate('overview'))return;context=viewContext();toast('Yeni şirket çalışma alanı oluşturuldu.');return;
    } else throw new Error('Bu işlem tanınmadı.');
    if(leftSubmittingView())return;
    state.formLeave?.saved(form);
    if(!await navigate(state.page)){toast('İşlem kaydedildi. Diğer formdaki bilgileri koruduğunuz için görünüm yenilenmedi.');return;}
    context=viewContext();
    toast(({product:'Ürün kartı oluşturuldu.',party:'Cari hesap oluşturuldu.','cash-account':'Kasa / banka hesabı oluşturuldu.',payment:'Kaynak belgeye bağlı ödeme kesinleşti.',transfer:'Transfer ve yevmiye kesinleşti.'}[type] || 'İşlem tamamlandı.'));
    if(type==='payment'&&result.id){state.activeDocument=null;await showPayment(result.id);}
    if(type==='transfer'&&result.journalId)await showJournal(result.journalId);
  } catch(error) {
    if(error.code==='CANCELLED_SESSION' || !sameBoundary(context))return;
    if(type==='login') {sessionBoundary();renderLogin(error.message+(error.code?' ('+error.code+')':''));return;}
    if(leftSubmittingView())return;
    if(errorNode?.isConnected){errorNode.textContent=error.message+(error.code?' ('+error.code+')':'');errorNode.scrollIntoView({block:'nearest'});}
    else toast(error.message,true);
  } finally {
    state.documentDraft?.finish(documentAttempt);
    if(sameBoundary(context)) {
      if(type==='login')state.authBusy=false;
      for(const {control,disabled} of writeControls)if(control.isConnected)control.disabled=disabled;
      if(submit?.isConnected){submit.disabled=wasDisabled || reconciliationSelectionToken!==null && reconciliationSelectionToken!==reconciliationState.selectionEpoch;submit.innerHTML=original;}
      if(form.isConnected)form.removeAttribute('aria-busy');
    }
  }
}
async function logout() {
  if(!state.session?.user || state.authBusy)return;
  if(state.formLeave && !state.formLeave.allowLeave())return;
  const request=api('/api/logout',{method:'POST',body:{},allowStale:true});
  sessionBoundary();state.authBusy=true;
  const context=sessionContext();renderLogin();
  try {
    await request;
    if(!sameBoundary(context))return;
    state.authBusy=false;renderLogin();
  } catch(error) {
    if(!sameBoundary(context))return;
    state.authBusy=false;renderLogin('Bu ekrandaki oturum kapatıldı; sunucu çıkışı doğrulanamadı. Yeniden girişten önce bağlantıyı kontrol edin.');
  }
}
document.addEventListener('submit',event=>{
  const form=event.target.closest('form[data-form]');if(!form)return;event.preventDefault();
  if(form.getAttribute('aria-busy')==='true')return;
  submitForm(form);
});
document.addEventListener('click',async event=>{
  const element=event.target.closest('[data-action],[data-page]');if(!element)return;
  const context=sessionContext();
  if(element.dataset.action==='demo-login' && state.authBusy)return;
  if(element.dataset.action!=='demo-login' && !state.session?.user)return;
  try {
    if((element.dataset.page || element.dataset.action) && !allowDetailLeave())return;
    if((element.dataset.page || ['refresh','document-tab','scope-reset'].includes(element.dataset.action)) && state.documentDraft && !state.documentDraft.allowLeave())return;
    if((element.dataset.page || ['refresh','scope-reset','payment-tab','pay-document','refund-document','refund-return','order-tab','stock-tab','stock-ledger','stock-fulfillment-target','stock-return-target','stock-supplier-return-target','stock-account','party-report','cash-report','trial-report','report-tab'].includes(element.dataset.action)) && state.formLeave && !state.formLeave.allowLeave())return;
    if(element.dataset.page){
      invalidateDetailRead();
      closeDetailDialog();state.activeDocument=null;
      if(element.dataset.page==='documents')state.tab=element.dataset.tab || 'entry';
      if(element.dataset.page==='payments')state.paymentTab=element.dataset.tab || 'payments';
      await navigate(element.dataset.page);return;
    }
    const action=element.dataset.action;const id=element.dataset.id;
    if(action)invalidateDetailRead();
    if(action && !action.startsWith('priority-'))invalidatePriorityDialog();
    if(action && !action.startsWith('comparison-'))invalidateComparisonDialog();
    if(action?.startsWith('comparison-')){cancelCashflowReads();++cashflowState.dialogEpoch;cashflowState.preview=null;cashflowState.previewSources=null;++orderState.dialogEpoch;++reconciliationState.dialogEpoch;}
    if(action && !action.startsWith('order-') && ['source','journal','stock-source','close-dialog','scope-reset'].includes(action))++orderState.dialogEpoch;
    if(action && !action.startsWith('reconciliation-') && ['source','journal','stock-source','close-dialog','scope-reset','access-user','access-event'].includes(action))++reconciliationState.dialogEpoch;
    if(action && !action.startsWith('settlement-') && ['source','journal','stock-source','close-dialog','scope-reset','access-user','access-event'].includes(action)){cancelCashflowReads();++cashflowState.dialogEpoch;cashflowState.preview=null;cashflowState.previewSources=null;}
    if(action==='logout')await logout();
    else if(action==='refresh')await navigate();
    else if(action==='priority-reset')applyPriorityFilters($('[data-form="collection-priority-filter"]'),{reset:true});
    else if(action==='priority-detail')showPriorityDetail(element);
    else if(action==='priority-journal')showPriorityJournal(element);
    else if(action==='comparison-retry')await loadComparison();
    else if(action==='comparison-source' || action==='comparison-journal')await showComparisonSource(element,{journalOnly:action==='comparison-journal'});
    else if(action==='comparison-opening')showComparisonOpening();
    else if(action==='settlement-detail')showSettlement(id);
    else if(action==='settlement-pay')await showSettlementPayment(id);
    else if(action==='settlement-source' || action==='settlement-journal')await showCashflowSource(element,{journalOnly:action==='settlement-journal'});
    else if(action==='settlement-refund'){
      if(!editable() || !cashflowHelpers().refundAvailable(id))throw new Error('Güncel kaynak için uygun iade bakiyesi bulunmadı. Başka fatura seçilmedi; kaynakları yenileyin.');
      refundState.documentId=id;refundState.returnId=null;state.paymentTab='refunds';closeDetailDialog();await navigate('payments');
    }
    else if(action==='reconciliation-detail')await showReconciliation(id);
    else if(action==='reconciliation-source' || action==='reconciliation-journal')await showReconciliationSource(element,{journalOnly:action==='reconciliation-journal'});
    else if(action==='reconciliation-confirm' || action==='reconciliation-void')await showReconciliation(id,action==='reconciliation-confirm'?'confirm':'void');
    else if(action==='reconciliation-target'){
      if(!['party','cash'].includes(element.dataset.kind) || !validFinancialDate(element.dataset.asOf))throw new Error('Mutabakat hedefi doğrulanamadı. Dönem kontrolünü yenileyin.');
      Object.assign(reconciliationState,{kind:element.dataset.kind,targetId:element.dataset.targetId,asOf:element.dataset.asOf,preview:null,selectionEpoch:reconciliationState.selectionEpoch+1});
      closeDetailDialog();await navigate('reconciliations');
    }
    else if(action==='access-user')await showAccessUser(id);
    else if(action==='access-event')showAccessEvent(id);
    else if(['access-edit','access-membership','access-password-reset','access-sessions'].includes(action))await showAccessUser(id,action==='access-edit'?'update':action.slice(7));
    else if(action==='report-csv')await downloadReportCsv(element.dataset.report);
    else if(action==='csv-download')await downloadCsv();
    else if(action==='csv-cancel')cancelCsv({user:true});
    else if(action==='scope-reset'){state.asOf=null;state.activeDocument=null;clearCashflow();clearComparison();closeDetailDialog();await navigate();}
    else if(action==='document-tab'){state.tab=element.dataset.tab;renderPage();focusContent();}
    else if(action==='order-tab'){orderState.tab=element.dataset.tab;orderState.order=null;orderState.event=null;++orderState.dialogEpoch;renderPage();focusContent();}
    else if(action==='add-order-line')$('#order-lines').insertAdjacentHTML('beforeend',orderLineRow(state.data.products,orderHelpers()));
    else if(action==='remove-order-line'){
      if($$('[data-order-line]').length===1){toast('Siparişte en az bir ürün satırı bulunmalıdır.',true);return;}
      element.closest('[data-order-line]').remove();
    }
    else if(action==='order-detail')await showOrder(id);
    else if(action==='order-event-detail')await showOrderEvent(id);
    else if(action==='order-action')await showOrderAction(id,element.dataset.kind);
    else if(action==='order-event-reverse')await showOrderReverse(id);
    else if(action==='skip-content'){event.preventDefault();focusContent();}
    else if(action==='add-line')$('#document-lines').insertAdjacentHTML('beforeend',lineRow());
    else if(action==='remove-line'){
      if($$('[data-line]').length===1){toast('Belgede en az bir satır bulunmalıdır.',true);return;}
      element.closest('[data-line]').remove();
    } else if(action==='source')await showSource(id);
    else if(action==='journal')await showJournal(id);
    else if(action==='stock-source')await showStockSource(id);
    else if(action==='payment-tab'){state.paymentTab=element.dataset.tab;await navigate('payments');}
    else if(action==='refund-document'){refundState.documentId=id;refundState.returnId=null;state.paymentTab='refunds';closeDetailDialog();await navigate('payments');}
    else if(action==='refund-return'){refundState.documentId=element.dataset.documentId;refundState.returnId=id;state.paymentTab='refunds';closeDetailDialog();await navigate('payments');}
    else if(action==='refund-reverse-confirm')refundReverseDialog(id);
    else if(action==='stock-supplier-return-target'){stockState.receiptId=id;stockState.tab='supplier-returns';closeDetailDialog();await navigate('stock');}
    else if(action==='stock-reverse-confirm')stockReverseDialog(id);
    else if(action==='stock-tab'){stockState.tab=element.dataset.tab;await navigate('stock');}
    else if(action==='stock-ledger'){stockState.productId=id;stockState.tab='ledger';closeDetailDialog();await navigate('stock');}
    else if(action==='stock-fulfillment-target'){stockState.kind=element.dataset.kind;stockState.documentId=id;stockState.tab='fulfillment';closeDetailDialog();await navigate('stock');}
    else if(action==='stock-return-target'){stockState.deliveryId=id;stockState.tab='returns';closeDetailDialog();await navigate('stock');}
    else if(action==='stock-account'){state.report='trial';closeDetailDialog();if(await navigate('reports'))await showAccountSources(element.dataset.code);}
    else if(action==='close-dialog')closeDetailDialog();
    else if(action==='pay-document'){state.paymentTab='payments';state.activeDocument=id;closeDetailDialog();await navigate('payments');}
    else if(action==='reverse-confirm')reverseDialog(element.dataset.kind,id);
    else if(action==='correction-check')await showCorrectionForm(id);
    else if(action==='correction-source')await showCorrectionRequest(id);
    else if(action==='period-activity')await showPeriodActivity(id);
    else if(action==='period-confirm')await periodDialog(id);
    else if(action==='report-tab'){state.report=element.dataset.tab;state.reportId=null;await navigate('reports');}
    else if(action==='party-report'||action==='cash-report'){state.report=action==='party-report'?'party':'cash';state.reportId=id;closeDetailDialog();await navigate('reports');}
    else if(action==='metric')showMetric(element.dataset.kind);
    else if(action==='account-sources')await showAccountSources(element.dataset.code);
    else if(action==='trial-report'){state.report='trial';closeDetailDialog();await navigate('reports');}
  } catch(error) {if(error.code!=='CANCELLED_SESSION' && sameBoundary(context))toast(error.message,true);}
});
function allowEntrySelection(control,previous) {
  const selected=control.value;control.value=previous || '';
  if(state.formLeave && !state.formLeave.allowLeave())return false;
  state.formLeave?.reset();
  control.value=selected;return true;
}
document.addEventListener('change',async event=>{
  if(!state.session?.user)return;
  if(event.target.id==='company-select'){
    if(state.documentDraft && !state.documentDraft.allowLeave()){event.target.value=state.companyId || '';return;}
    if(state.formLeave && !state.formLeave.allowLeave()){event.target.value=state.companyId || '';return;}
    state.documentDraft?.reset();
    state.formLeave?.reset();
    state.companyId=event.target.value;state.activeDocument=null;state.reportId=null;clearStockSelection();clearReconciliation();clearCashflow();clearComparison();closeDetailDialog();await navigate();
  } else if(['settlement-kind','settlement-party','settlement-status'].includes(event.target.id) && cashflowState.list){
    const name=event.target.id==='settlement-kind'?'kind':event.target.id==='settlement-party'?'partyId':'status',value=event.target.value;
    if(name==='kind' && !['all','sale','purchase'].includes(value) || name==='partyId' && value!=='all' && !cashflowState.list.rows.some(row=>row.partyId===value) || name==='status' && !['all','open','overdue','due','future','credit','settled','reversed'].includes(value))return;
    cancelCashflowReads();++cashflowState.selectionEpoch;++cashflowState.dialogEpoch;cashflowState.preview=null;cashflowState.previewSources=null;cashflowState[name]=value;
    closeDetailDialog();renderPage();focusContent();
  } else if(event.target.id==='reconciliation-kind'){
    if(!['party','cash'].includes(event.target.value))return;
    if(!allowEntrySelection(event.target,reconciliationState.kind))return;
    Object.assign(reconciliationState,{kind:event.target.value,targetId:null,preview:null,selectionEpoch:reconciliationState.selectionEpoch+1});await navigate('reconciliations');
  } else if(['stock-fulfillment-kind','stock-document','stock-delivery','stock-receipt'].includes(event.target.id)){
    const previous=({'stock-fulfillment-kind':stockState.kind,'stock-document':stockState.documentId,'stock-delivery':stockState.deliveryId,'stock-receipt':stockState.receiptId})[event.target.id];
    if(!allowEntrySelection(event.target,previous))return;
    if(event.target.id==='stock-fulfillment-kind'){stockState.kind=event.target.value;stockState.documentId=null;}
    if(event.target.id==='stock-document')stockState.documentId=event.target.value || null;
    if(event.target.id==='stock-delivery')stockState.deliveryId=event.target.value || null;
    if(event.target.id==='stock-receipt')stockState.receiptId=event.target.value || null;
    await navigate('stock');
  } else if(['refund-document','refund-return'].includes(event.target.id)){
    if(!allowEntrySelection(event.target,event.target.id==='refund-document'?refundState.documentId:refundState.returnId))return;
    if(event.target.id==='refund-document'){refundState.documentId=event.target.value || null;refundState.returnId=null;}
    else refundState.returnId=event.target.value || null;
    await navigate('payments');
  } else if(event.target.name==='productId' && event.target.closest('[data-line],[data-order-line]')){
    const product=state.data.products.find(item=>item.id===event.target.value);
    const description=$('[name="description"]',event.target.closest('[data-line],[data-order-line]'));
    if(product && !description.value.trim())description.value=product.name;
  } else if(event.target.id==='payment-documentId'){
    const doc=state.data.documents.find(d=>d.id===event.target.value);
    const available=payableDocument(doc);
    state.activeDocument=event.target.value || null;
    $('#payment-direction').textContent=available?`${doc.kind==='sale'?'Tahsilat':'Ödeme'} · Açık tutar: ${doc.outstanding} TRY`:'İşlem için açık bir kaynak belge seçin.';
    $('#payment-amount').value=available?doc.outstanding:'';
    $('[data-testid="payment-submit"]').disabled=!available;
    const warning=$('[data-testid="payment-target-unavailable"]');if(warning)warning.hidden=available;
  }
});
$('#detail-dialog').addEventListener('click',event=>{if(event.target===$('#detail-dialog')){const bounds=event.target.getBoundingClientRect();if(event.clientX<bounds.left||event.clientX>bounds.right||event.clientY<bounds.top||event.clientY>bounds.bottom)closeDetailDialog();}});
// Own Escape before the browser's close watcher can issue a non-cancelable
// follow-up request. Keep the same literal-draft decision and close ownership.
$('#detail-dialog').addEventListener('keydown',event=>{if(event.key==='Escape' && !event.defaultPrevented && !event.isComposing && $('#detail-dialog').open){event.preventDefault();if(!event.repeat)closeDetailDialog();}});
$('#detail-dialog').addEventListener('cancel',event=>{if(!allowDetailLeave()){event.preventDefault();return;}invalidateDetailRead();completeDetailClose();++handledDetailCloses;});
$('#detail-dialog').addEventListener('close',()=>{if(handledDetailCloses){--handledDetailCloses;return;}completeDetailClose();});
document.addEventListener('input',event=>{
  if(event.target.closest('[data-form="collection-priority-filter"]') && state.session?.user && state.page==='cashflow'){
    const form=event.target.closest('[data-form="collection-priority-filter"]');prioritySelectionBoundary();priorityState.draft=Object.fromEntries(new FormData(form));priorityState.error=null;const error=$('.form-error',form);if(error)error.textContent='';updatePriorityResults();return;
  }
  if(['cash-comparison-baseline-as-of','cash-comparison-actual-as-of','cash-comparison-horizon-end'].includes(event.target.id) && state.session?.user && state.page==='cashflow'){
    const form=event.target.closest('[data-form="cash-comparison-filter"]');if(!form)return;
    const values=Object.fromEntries(new FormData(form));invalidateComparison();Object.assign(comparisonState,{asOf:values.asOf,actualAsOf:values.actualAsOf,horizonEnd:values.horizonEnd});
    form.setAttribute('aria-busy','false');const submit=$('[type="submit"]',form);if(submit)submit.disabled=false;const error=$('.form-error',form);if(error)error.textContent='';
    const start=$('[data-testid="cash-comparison-window-start"]',form),base=values.asOf,windowStart=base && validFinancialDate(base) && base!=='9999-12-31'?new Date(Date.parse(base+'T00:00:00.000Z')+86400000).toISOString().slice(0,10):null;
    if(start){start.dataset.date=windowStart || '';start.textContent=windowStart?windowStart.slice(8,10)+'.'+windowStart.slice(5,7)+'.'+windowStart.slice(0,4):'Geçerli plan kesimi seçin';}
    if($('#detail-dialog [data-testid="cash-comparison-source-detail"]'))closeDetailDialog();updateComparisonResults();return;
  }
  if(['cashflow-reference-date','cashflow-horizon-end'].includes(event.target.id) && state.session?.user){clearPriority();const host=$('[data-testid="collection-priority-host"]');if(host)host.outerHTML=renderCollectionPrioritySection({priority:priorityState},cashflowHelpers());cancelCashflowReads();++cashflowState.selectionEpoch;++cashflowState.dialogEpoch;cashflowState.preview=null;cashflowState.previewSources=null;return;}
  if(['reconciliation-target','reconciliation-as-of'].includes(event.target.id) && state.session?.user && state.page==='reconciliations'){
    ++reconciliationState.selectionEpoch;
    const form=$('[data-form="reconciliation-create"]');if(form){$('[type="submit"]',form).disabled=true;const error=$('.form-error',form);if(error)error.textContent='Hesap veya mutabakat tarihi değişti. Önce Defteri karşılaştır ile yeni görüntüyü alın.';}
    return;
  }
  if(event.target.id!=='reconciliation-declared' || !state.session?.user)return;
  const preview=reconciliationState.preview,node=$('[data-testid="reconciliation-difference"]');if(!preview || !node)return;
  const declared=normalizeDeclaredBalance(event.target.value);
  if(declared===null){node.textContent='—';return;}
  const cents=value=>BigInt(value.replace('.','')),difference=cents(preview.balance)-cents(declared),absolute=difference<0n?-difference:difference;
  const value=(difference<0n?'-':'')+(absolute/100n)+'.'+String(absolute%100n).padStart(2,'0');node.innerHTML=money(value)+' TRY';
});
async function boot() {
  let context=sessionContext();
  try {
    const session=await api('/api/session');
    if(!sameBoundary(context))return;
    sessionBoundary(session);context=sessionContext();
    const companies=await api('/api/companies');
    if(!sameSession(context))return;
    state.companies=companies;state.companyId=companies[0]?.id;
    await navigate(state.companyId?'overview':admin()?'access':'account');
  } catch(error) {
    if(error.code==='CANCELLED_SESSION' || !sameBoundary(context))return;
    sessionBoundary();renderLogin(error.status===401?'':error.message);
  }
}
addEventListener('beforeunload',event=>{
  if(state.documentDraft?.shouldBlockUnload() || state.formLeave?.dirty()){event.preventDefault();event.returnValue='';}
  cancelCsv({clear:true});releaseDownloadUrls();
});
boot();

// Capacity indicator (round 5): used % of the profile verification capacity, warning above 80 %.
async function refreshCapacityIndicator(){
  const box=document.getElementById('capacity-indicator');if(!box||!state.companyId)return;
  try{
    const response=await fetch('/api/companies/'+encodeURIComponent(state.companyId)+'/capacity',{credentials:'same-origin',headers:{accept:'application/json'}});
    if(!response.ok){box.hidden=true;return;}
    const c=await response.json();
    box.hidden=false;box.className=capacityIndicatorClass(c);box.innerHTML=capacityIndicatorHtml(c,esc);applyCapacityBar(box);
  }catch{box.hidden=true;}
}
new MutationObserver(()=>{const box=document.getElementById('capacity-indicator');if(box&&!box.dataset.loaded){box.dataset.loaded='1';refreshCapacityIndicator();}}).observe(document.documentElement,{childList:true,subtree:true});
