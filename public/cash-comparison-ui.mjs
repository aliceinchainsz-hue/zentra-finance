import { validateOutcome } from './api-client.mjs';
import { validateCashflowOutcome } from './cashflow-ui.mjs';
import { CASH_COMPARISON_TRANSPORT, CASH_COMPARISON_SNAPSHOT_SCHEME, CASH_COMPARISON_GRAPH_KEYS, decodeCashComparisonGraph, cashComparisonGraphStable } from './cash-comparison-graph.mjs';

const RULE='CASH-COMPARISON-SOURCE-v1',MAX_BYTES=16*1024*1024,DAY=86400000;
const object=value=>value!==null && typeof value==='object' && !Array.isArray(value);
const keys=(value,names)=>object(value) && Object.keys(value).length===names.length && names.every(name=>Object.hasOwn(value,name));
const text=value=>typeof value==='string' && value.length<=256 && value.isWellFormed() && value.trim().length>0 && !/[\u0000-\u001f\u007f]/u.test(value);
const human=value=>typeof value==='string' && value.isWellFormed() && !/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/u.test(value);
const humanText=value=>human(value) && value.trim().length>0;
const date=value=>typeof value==='string' && /^\d{4}-\d{2}-\d{2}$/.test(value) && value>='1900-01-01' && value<='9999-12-31' && Number.isFinite(Date.parse(value+'T00:00:00.000Z')) && new Date(value+'T00:00:00.000Z').toISOString().slice(0,10)===value;
const iso=value=>typeof value==='string' && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(value) && Number.isFinite(Date.parse(value)) && new Date(value).toISOString()===value;
const amount=value=>typeof value==='string' && value.length<=256 && /^-?(?:0|[1-9]\d*)\.\d{2}$/.test(value) && value!=='-0.00';
const cents=value=>BigInt(value.replace('.',''));
const decimal=value=>{const negative=value<0n,absolute=negative?-value:value;return (negative?'-':'')+absolute/100n+'.'+String(absolute%100n).padStart(2,'0');};
const digest=value=>typeof value==='string' && /^[a-f0-9]{64}$/.test(value);
const canonical=value=>Array.isArray(value)?'['+value.map(canonical).join(',')+']':object(value)?'{'+Object.keys(value).sort().map(key=>JSON.stringify(key)+':'+canonical(value[key])).join(',')+'}':JSON.stringify(value);
const equal=(left,right)=>canonical(left)===canonical(right);
const esc=value=>String(value ?? '').replace(/[&<>"']/g,char=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[char]));
const sorted=(a,b)=>a<b?-1:a>b?1:0;
const days=(start,end)=>(Date.parse(end+'T00:00:00.000Z')-Date.parse(start+'T00:00:00.000Z'))/DAY;
const shift=(value,count)=>new Date(Date.parse(value+'T00:00:00.000Z')+count*DAY).toISOString().slice(0,10);
async function sha(value){return [...new Uint8Array(await crypto.subtle.digest('SHA-256',new TextEncoder().encode(canonical(value))))].map(byte=>byte.toString(16).padStart(2,'0')).join('');}
const TOP=['companyId','asOf','actualAsOf','windowStart','horizonEnd','currency','ruleVersion','plan','actual','totals','events','documents','buckets','snapshotId','generatedAt'];
function invalid(detail){return Object.assign(new Error('Karşılaştırma kaynakları doğrulanamadı. Sonuç gösterilmedi; karşılaştırmayı yeniden yükleyin.'),{code:'INVALID_RESPONSE',detail});}
export const cashComparisonPath=path=>/^\/api\/companies\/[^/]+\/cash-comparison(?:\?|$)/.test(path);
export const cashComparisonErrorMessage=error=>({CASHFLOW_SOURCE_TOO_LARGE:'Yerel kurulum bu rapor için desteklenen veri boyutunu aşıyor. Karşılaştırma oluşturulmadı.',INTEGRITY_FAILED:'Yerel kaynak bütünlüğü doğrulanamadı. Karşılaştırma oluşturulmadı.'}[error?.code] || error?.message);
export function comparisonDates({asOf,actualAsOf,horizonEnd},maxActual=null){
  if(!date(asOf) || asOf==='9999-12-31' || !date(actualAsOf) || actualAsOf<asOf || maxActual!==null && (!date(maxActual) || actualAsOf>maxActual))return null;
  const windowStart=shift(asOf,1);
  if(!date(horizonEnd) || horizonEnd<windowStart || horizonEnd<actualAsOf || days(windowStart,horizonEnd)>366)return null;
  return {asOf,actualAsOf,windowStart,horizonEnd};
}
export function comparisonDefaults(actualAsOf){
  if(!date(actualAsOf))return null;
  const asOf=actualAsOf==='1900-01-01'?actualAsOf:shift(actualAsOf,-1),windowStart=shift(asOf,1);
  const horizonEnd=new Date(Math.min(Date.parse(windowStart+'T00:00:00.000Z')+90*DAY,Date.parse('9999-12-31T00:00:00.000Z'))).toISOString().slice(0,10);
  return {asOf,actualAsOf,horizonEnd};
}
function requestScope(path,{method='GET',expectedActor}={}){
  const url=new URL(path,'http://localhost'),match=url.pathname.match(/^\/api\/companies\/([^/]+)\/cash-comparison$/);
  const graph=url.searchParams.has('transport'),names=['asOf','actualAsOf','horizonEnd',...(graph?['transport']:[])];
  if(!match || method!=='GET' || [...url.searchParams.keys()].length!==names.length || names.some(name=>url.searchParams.getAll(name).length!==1)
    || [...url.searchParams.keys()].some(name=>!names.includes(name)) || graph&&url.searchParams.get('transport')!==CASH_COMPARISON_TRANSPORT)throw invalid('Unexpected comparison route or query');
  const companyId=decodeURIComponent(match[1]),dates=comparisonDates(Object.fromEntries(url.searchParams));
  if(!text(companyId) || !dates || !object(expectedActor) || expectedActor.active!==true || !['admin','accountant','viewer'].includes(expectedActor.role)
    || !Array.isArray(expectedActor.companyIds) || !expectedActor.companyIds.includes(companyId))throw invalid('Unexpected comparison authority or date scope');
  return {companyId,...dates,...(graph?{transport:CASH_COMPARISON_TRANSPORT}:{})};
}
function envelopeValid(value,scope){
  const graph=scope.transport===CASH_COMPARISON_TRANSPORT;
  return keys(value,graph?CASH_COMPARISON_GRAPH_KEYS:TOP) && (!graph || value.transportVersion===CASH_COMPARISON_TRANSPORT && value.snapshotScheme===CASH_COMPARISON_SNAPSHOT_SCHEME)
    && value.companyId===scope.companyId && ['asOf','actualAsOf','windowStart','horizonEnd'].every(name=>value[name]===scope[name]) && value.currency==='TRY' && value.ruleVersion===RULE && digest(value.snapshotId) && iso(value.generatedAt);
}
function graphView(value){try{return decodeCashComparisonGraph(value);}catch(error){throw invalid(error.detail || 'Invalid bounded source graph');}}
async function readBoundedJson(response,maxBytes=MAX_BYTES){
  const contentLength=response.headers.get('content-length');if(contentLength!==null && /^\d+$/.test(contentLength) && BigInt(contentLength)>BigInt(maxBytes))throw invalid('Comparison exceeds response byte budget');
  let raw;
  if(response.body?.getReader){
    const reader=response.body.getReader(),decoder=new TextDecoder('utf-8',{fatal:true});let count=0;const chunks=[];
    try{while(true){const chunk=await reader.read();if(chunk.done)break;count+=chunk.value.byteLength;if(count>maxBytes){await reader.cancel();throw invalid('Comparison exceeds streamed byte budget');}chunks.push(decoder.decode(chunk.value,{stream:true}));}chunks.push(decoder.decode());raw=chunks.join('');}
    catch(error){if(error.code==='INVALID_RESPONSE')throw error;throw invalid('Incomplete comparison response');}finally{reader.releaseLock();}
  }else{raw=await response.text();if(new TextEncoder().encode(raw).byteLength>maxBytes)throw invalid('Comparison exceeds response byte budget');}
  try{return JSON.parse(raw);}catch{throw invalid('Invalid comparison JSON');}
}
export async function readCashComparisonCandidate(response,context){
  const scope=requestScope(context.path,context),value=await readBoundedJson(response,response.ok?MAX_BYTES:65536);
  if(!response.ok)throw Object.assign(new Error(value?.message || value?.error?.message || 'Karşılaştırma yüklenemedi.'),{status:response.status,code:value?.code || value?.error?.code || 'HTTP_ERROR'});
  if(!/^application\/json(?:\s*;|$)/i.test(response.headers.get('content-type') || '') || !envelopeValid(value,scope))throw invalid('Unexpected comparison envelope');
  // Reject structural/ref/fanout failures before requesting native witnesses.
  if(scope.transport===CASH_COMPARISON_TRANSPORT)graphView(value);
  return value;
}
const multiset=items=>{const result=new Map();for(const item of items){const key=canonical(item);result.set(key,(result.get(key) || 0)+1);}return result;};
const sameMultiset=(left,right)=>left.size===right.size && [...left].every(([key,count])=>right.get(key)===count);
const financialProjection=row=>Object.fromEntries(['accountCode','date','journalId','journalNumber','sourceType','sourceId','reversalOf','description','debit','credit'].map(name=>[name,row[name]]));
function validateFullNativeSources(companyId,asOf,ledger,witness){
  if(!object(witness) || witness.companyId!==companyId || witness.asOf!==asOf || witness.cashAsOf!==asOf || !Array.isArray(witness.transfers) || !Array.isArray(witness.journals) || !object(witness['trial-balance']))throw invalid('Missing dated native comparison witness');
  const prefix='/api/companies/'+encodeURIComponent(companyId)+'/',query='?asOf='+encodeURIComponent(asOf);
  validateOutcome(prefix+'journals'+query,witness.journals,{method:'GET'});validateOutcome(prefix+'transfers'+query,witness.transfers,{method:'GET'});validateOutcome(prefix+'trial-balance'+query,witness['trial-balance'],{method:'GET'});
  const groups=new Map();for(const row of ledger.rows){const group=groups.get(row.journalId) || [];group.push(row);groups.set(row.journalId,group);}
  const headers=new Map();
  for(const header of witness.journals){
    if(!keys(header,['id','number','date','description','sourceType','sourceId','reversalOf','status','ruleVersion','createdAt']) || !text(header.id) || headers.has(header.id) || !humanText(header.number) || !human(header.description)
      || !date(header.date) || header.date>asOf || !text(header.sourceType) || !text(header.sourceId) || !(header.reversalOf===null || text(header.reversalOf)) || header.status!=='posted' || header.ruleVersion!=='TRY-LINE-HALF-UP-v1' || !iso(header.createdAt))throw invalid('Invalid native journal header');
    const rows=groups.get(header.id);if(!rows || rows.some(row=>row.journalNumber!==header.number || row.date!==header.date || row.sourceType!==header.sourceType || row.sourceId!==header.sourceId || row.reversalOf!==header.reversalOf))throw invalid('Native journal and ledger metadata differ');headers.set(header.id,header);
  }
  if(headers.size!==groups.size)throw invalid('Journal header set is incomplete');
  const trial=witness['trial-balance'],nativeLines=[];let totalDebit=0n,totalCredit=0n;const accountCodes=new Set();
  for(const row of trial.rows){
    if(!text(row.accountCode) || accountCodes.has(row.accountCode) || !humanText(row.accountName) || !['debit','credit','balance'].every(name=>amount(row[name])) || !Array.isArray(row.sources))throw invalid('Invalid native trial balance row');accountCodes.add(row.accountCode);
    let debit=0n,credit=0n;for(const source of row.sources){
      if(!keys(source,['date','sourceType','sourceId','journalId','journalNumber','description','debit','credit','reversalOf']) || !date(source.date) || source.date>asOf || !['sourceType','sourceId','journalId'].every(name=>text(source[name])) || !humanText(source.journalNumber) || !human(source.description)
        || !amount(source.debit) || !amount(source.credit) || cents(source.debit)<0n || cents(source.credit)<0n || (cents(source.debit)>0n)===(cents(source.credit)>0n) || !(source.reversalOf===null || text(source.reversalOf)))throw invalid('Invalid native trial balance source');
      debit+=cents(source.debit);credit+=cents(source.credit);nativeLines.push(financialProjection({accountCode:row.accountCode,...source}));
    }
    if(row.debit!==decimal(debit) || row.credit!==decimal(credit) || row.balance!==decimal(debit-credit))throw invalid('Native trial balance arithmetic differs');totalDebit+=debit;totalCredit+=credit;
  }
  if(trial.totalDebit!==decimal(totalDebit) || trial.totalCredit!==decimal(totalCredit) || trial.difference!==decimal(totalDebit-totalCredit) || totalDebit!==totalCredit || !sameMultiset(multiset(nativeLines),multiset(ledger.rows.map(financialProjection))))throw invalid('Complete native financial source multiset differs');
  const transfers=new Map(),cards=new Map(witness['cash-accounts'].map(card=>[card.id,card]));
  for(const item of witness.transfers){
    if(!keys(item,['id','date','fromCashAccountId','toCashAccountId','amount','reference','journalId','status']) || !text(item.id) || transfers.has(item.id) || !date(item.date) || item.date>asOf || !amount(item.amount) || cents(item.amount)<=0n || item.status!=='posted' || !human(item.reference) || ![item.fromCashAccountId,item.toCashAccountId,item.journalId].every(text) || item.fromCashAccountId===item.toCashAccountId)throw invalid('Invalid native transfer');
    const rows=groups.get(item.journalId),from=cards.get(item.fromCashAccountId),to=cards.get(item.toCashAccountId);
    if(!rows || rows.length!==2 || !from || !to || rows.some(row=>row.sourceType!=='transfer' || row.sourceId!==item.id || row.date!==item.date || row.reversalOf!==null || row.partyId!==null))throw invalid('Transfer source journal differs');
    const outgoing=rows.find(row=>row.cashAccountId===item.fromCashAccountId),incoming=rows.find(row=>row.cashAccountId===item.toCashAccountId);
    if(!outgoing || !incoming || outgoing===incoming || outgoing.accountCode!==(from.kind==='bank'?'102':'100') || incoming.accountCode!==(to.kind==='bank'?'102':'100') || outgoing.debit!=='0.00' || outgoing.credit!==item.amount || incoming.debit!==item.amount || incoming.credit!=='0.00')throw invalid('Transfer cash legs differ');transfers.set(item.id,item);
  }
  for(const row of ledger.rows)if(row.sourceType==='transfer' && (!transfers.has(row.sourceId) || transfers.get(row.sourceId).journalId!==row.journalId))throw invalid('Unclaimed transfer journal');
  return groups;
}
function deriveComparison(plan,actual,scope){
  const baseline=new Map(plan.sourceSnapshot.documents.map(doc=>[doc.id,doc])),baselineRows=new Map();
  // A validated baseline settlement row has the same source equation as the
  // current row. Its due status is measured at the next-day planning reference.
  const baseSource=plan.sourceSnapshot;
  const indexed=(items)=>{const result=new Map();for(const item of items){const list=result.get(item.documentId) || [];list.push(item);result.set(item.documentId,list);}return result;};
  const basePayments=indexed(baseSource.payments),baseReturns=indexed(baseSource.returns),baseRefunds=indexed(baseSource.refunds);
  for(const doc of baseSource.documents){
    const payments=basePayments.get(doc.id) || [],returns=baseReturns.get(doc.id) || [],refunds=baseRefunds.get(doc.id) || [];
    const sum=(list,key)=>list.reduce((value,item)=>value+(item.status==='posted'?cents(item[key]):0n),0n),paid=sum(payments,'amount'),credit=sum(returns,'creditTotal'),refund=sum(refunds,'amount');
    const outstanding=doc.status==='posted'?cents(doc.total)-paid-credit+refund:0n,status=doc.status==='reversed'?'reversed':outstanding>0n?'open':outstanding<0n?'credit':'settled',due=status!=='open'?'none':doc.dueDate<scope.windowStart?'overdue':doc.dueDate===scope.windowStart?'due':'future';
    const refs=[[doc,'document'],...payments.map(item=>[item,'payment']),...returns.map(item=>[item,'stock-movement']),...refunds.map(item=>[item,'refund'])].map(([item,sourceType])=>({sourceType,sourceId:item.id,journalId:item.journalId,reversalJournalId:item.reversalJournalId}));
    baselineRows.set(doc.id,{documentId:doc.id,number:doc.number,kind:doc.kind,partyId:doc.partyId,partyName:null,date:doc.date,dueDate:doc.dueDate,total:doc.total,paidAmount:decimal(paid),commercialReturnCredit:decimal(credit),refundedAmount:decimal(refund),outstanding:decimal(outstanding),status:doc.status,settlementStatus:status,dueStatus:due,overdueDays:due==='overdue'?days(doc.dueDate,scope.windowStart):0,journalId:doc.journalId,reversalJournalId:doc.reversalJournalId,reversalDate:doc.reversalDate,sourceRefs:refs});
  }
  const planned=new Map(plan.scheduledRows.map(row=>[row.documentId,row])),journalDocuments=new Map();
  for(const [items,isDocument] of [[actual.sourceSnapshot.documents,true],[actual.sourceSnapshot.payments,false],[actual.sourceSnapshot.returns,false],[actual.sourceSnapshot.refunds,false]])for(const item of items){const id=isDocument?item.id:item.documentId;if(item.journalId)journalDocuments.set(item.journalId,id);if(item.reversalJournalId)journalDocuments.set(item.reversalJournalId,id);}
  const category=id=>planned.has(id)?'planned-document':baseline.has(id)?'known-unplanned-document':'new-document';
  const groups=new Map();for(const row of actual.sourceSnapshot.ledger.rows){if(row.cashAccountId===null || row.date<=scope.asOf || row.date>scope.actualAsOf)continue;const group=groups.get(row.journalId) || [];group.push(row);groups.set(row.journalId,group);}
  const events=[...groups].map(([journalId,rows])=>{
    rows.sort((a,b)=>a.lineNo-b.lineNo || sorted(a.id,b.id));const first=rows[0],cashNet=rows.reduce((sum,row)=>sum+cents(row.debit)-cents(row.credit),0n),documentId=journalDocuments.get(journalId) ?? null;
    return {journalId,date:first.date,sourceType:first.sourceType,sourceId:first.sourceId,reversalOf:first.reversalOf,documentId,direction:cashNet>0n?'inflow':cashNet<0n?'outflow':'neutral',amount:decimal(cashNet<0n?-cashNet:cashNet),cashNet:decimal(cashNet),category:documentId===null?'other-cash':category(documentId),cashAccountIds:[...new Set(rows.map(row=>row.cashAccountId))].sort(sorted),cashRows:rows};
  }).sort((a,b)=>sorted(a.date,b.date) || sorted(a.journalId,b.journalId));
  const sums=(items)=>{let inflow=0n,outflow=0n;for(const item of items){const net=cents(item.cashNet);if(net>0n)inflow+=net;else outflow-=net;}return {inflow,outflow,net:inflow-outflow};};
  const observed=planned.values(),plannedToDate=[...observed].filter(row=>row.projectionDate<=scope.actualAsOf);
  const planSums=rows=>{let inflow=0n,outflow=0n;for(const row of rows){if(row.direction==='inflow')inflow+=cents(row.amount);else outflow+=cents(row.amount);}return {inflow,outflow,net:inflow-outflow};};
  const toDate=planSums(plannedToDate),horizon=planSums([...planned.values()]),actualSums=sums(events),matched=sums(events.filter(event=>event.category==='planned-document')),outside=sums(events.filter(event=>event.category!=='planned-document'));
  const opening=cents(plan.openingBalance),closing=actual.sourceSnapshot.ledger.rows.filter(row=>row.cashAccountId!==null).reduce((sum,row)=>sum+cents(row.debit)-cents(row.credit),0n);
  const totals={openingBalance:decimal(opening),plannedToDateInflow:decimal(toDate.inflow),plannedToDateOutflow:decimal(toDate.outflow),plannedToDateNet:decimal(toDate.net),plannedHorizonInflow:decimal(horizon.inflow),plannedHorizonOutflow:decimal(horizon.outflow),plannedHorizonNet:decimal(horizon.net),actualInflow:decimal(actualSums.inflow),actualOutflow:decimal(actualSums.outflow),actualNet:decimal(actualSums.net),matchedInflow:decimal(matched.inflow),matchedOutflow:decimal(matched.outflow),matchedNet:decimal(matched.net),outsideInflow:decimal(outside.inflow),outsideOutflow:decimal(outside.outflow),outsideNet:decimal(outside.net),plannedToDateClosingBalance:decimal(opening+toDate.net),plannedHorizonClosingBalance:decimal(opening+horizon.net),actualClosingBalance:decimal(closing),closingDifference:decimal(closing-opening-toDate.net),neutralEventCount:events.filter(event=>event.direction==='neutral').length};
  const eventsByDocument=indexed(events),eventsByDate=new Map(),plansByDate=new Map();
  for(const event of events){const list=eventsByDate.get(event.date) || [];list.push(event);eventsByDate.set(event.date,list);}
  for(const schedule of planned.values()){const list=plansByDate.get(schedule.projectionDate) || [];list.push(schedule);plansByDate.set(schedule.projectionDate,list);}
  const documents=actual.rows.map(row=>{
    const before=baselineRows.get(row.documentId) || null;if(before)before.partyName=row.partyName;
    const schedule=planned.get(row.documentId),linked=eventsByDocument.get(row.documentId) || [],cash=sums(linked),credit=cents(row.commercialReturnCredit)-cents(before?.commercialReturnCredit || '0.00'),statusChanged=before!==null && before.status!==row.status;
    return {documentId:row.documentId,number:row.number,kind:row.kind,partyId:row.partyId,partyName:row.partyName,category:category(row.documentId),baseline:before,actual:row,plannedAmount:schedule?.amount || '0.00',plannedDate:schedule?.projectionDate || null,plannedToDateAmount:schedule && schedule.projectionDate<=scope.actualAsOf?schedule.amount:'0.00',actualInflow:decimal(cash.inflow),actualOutflow:decimal(cash.outflow),actualNet:decimal(cash.net),commercialCreditChange:decimal(credit),statusChanged,nonCashChanged:before===null || statusChanged || credit!==0n,eventIds:linked.map(event=>event.journalId)};
  }).sort((a,b)=>sorted(a.documentId,b.documentId));
  const buckets=[];let plannedClosing=opening,actualClosing=opening;
  for(let index=0;index<=days(scope.windowStart,scope.horizonEnd);index++){
    const current=shift(scope.windowStart,index),scheduled=plansByDate.get(current) || [],cashEvents=eventsByDate.get(current) || [],projected=planSums(scheduled),cash=sums(cashEvents),isObserved=current<=scope.actualAsOf;
    plannedClosing+=projected.net;if(isObserved)actualClosing+=cash.net;
    buckets.push({date:current,observed:isObserved,plannedInflow:decimal(projected.inflow),plannedOutflow:decimal(projected.outflow),plannedNet:decimal(projected.net),actualInflow:isObserved?decimal(cash.inflow):null,actualOutflow:isObserved?decimal(cash.outflow):null,actualNet:isObserved?decimal(cash.net):null,variance:isObserved?decimal(cash.net-projected.net):null,plannedClosingBalance:decimal(plannedClosing),actualClosingBalance:isObserved?decimal(actualClosing):null,closingDifference:isObserved?decimal(actualClosing-plannedClosing):null,eventIds:isObserved?cashEvents.map(event=>event.journalId):[]});
  }
  return {totals,events,documents,buckets};
}
export async function validateCashComparisonOutcome(path,value,context={}){
  const scope=requestScope(path,context),witness=context.expectedComparisonSources;
  if(!envelopeValid(value,scope) || !object(witness))throw invalid('Unexpected comparison envelope');
  const graph=scope.transport===CASH_COMPARISON_TRANSPORT;
  if(graph){
    const wire=value;value=graphView(wire);
    if(await sha(cashComparisonGraphStable(wire))!==wire.snapshotId)throw invalid('Graph snapshot digest differs');
  }
  const prefix='/api/companies/'+encodeURIComponent(scope.companyId)+'/';
  await validateCashflowOutcome(prefix+'cash-flow?'+new URLSearchParams({asOf:scope.asOf,referenceDate:scope.windowStart,horizonEnd:scope.horizonEnd}),value.plan,{expectedCashflowSources:witness.baseline});
  await validateCashflowOutcome(prefix+'settlement-list?'+new URLSearchParams({asOf:scope.actualAsOf,referenceDate:scope.actualAsOf}),value.actual,{expectedCashflowSources:witness.actual});
  validateFullNativeSources(scope.companyId,scope.asOf,value.plan.sourceSnapshot.ledger,witness.baseline);validateFullNativeSources(scope.companyId,scope.actualAsOf,value.actual.sourceSnapshot.ledger,witness.actual);
  const derived=deriveComparison(value.plan,value.actual,scope);
  // Party names are source witnesses at their own cutoff, independent from the
  // actual snapshot's names even when a future editing feature is introduced.
  const baselineParties=new Map(witness.baseline.parties.map(party=>[party.id,party.name]));for(const doc of derived.documents)if(doc.baseline)doc.baseline.partyName=baselineParties.get(doc.baseline.partyId);
  // Compare records separately so the graph path never constructs a complete
  // expanded comparison JSON/canonical string merely to validate it.
  const sameRecords=(left,right)=>Array.isArray(left)&&left.length===right.length&&left.every((row,index)=>equal(row,right[index]));
  if(!equal(value.totals,derived.totals) || !['events','documents','buckets'].every(name=>graph?sameRecords(value[name],derived[name]):equal(value[name],derived[name])))throw invalid('Comparison derivation differs from validated sources');
  const before=new Map(witness.baseline['cash-accounts'].map(account=>[account.id,cents(account.balance)])),after=new Map(witness.actual['cash-accounts'].map(account=>[account.id,cents(account.balance)])),cashDelta=new Map();
  for(const event of derived.events)for(const row of event.cashRows)cashDelta.set(row.cashAccountId,(cashDelta.get(row.cashAccountId) || 0n)+cents(row.debit)-cents(row.credit));
  for(const id of new Set([...before.keys(),...after.keys(),...cashDelta.keys()]))if((after.get(id) || 0n)-(before.get(id) || 0n)!==(cashDelta.get(id) || 0n))throw invalid('Cash dimension comparison bridge differs');
  if(cents(derived.totals.actualClosingBalance)-cents(derived.totals.openingBalance)!==cents(derived.totals.actualNet) || cents(derived.totals.actualNet)!==cents(derived.totals.matchedNet)+cents(derived.totals.outsideNet))throw invalid('Cash comparison bridge differs');
  if(!graph){const stable=structuredClone(value);delete stable.snapshotId;delete stable.generatedAt;delete stable.plan.generatedAt;delete stable.actual.generatedAt;
    if(await sha(stable)!==value.snapshotId)throw invalid('Comparison snapshot digest differs');}
  return value;
}
export async function parseCashComparisonResponse(response,context){return validateCashComparisonOutcome(context.path,await readCashComparisonCandidate(response,context),context);}
export function validateCashComparisonJournal(value,{companyId,asOf,header,rows}){
  if(!header || !Array.isArray(rows) || rows.length===0 || value.companyId!==companyId || value.asOf!==asOf || value.currency!=='TRY' || value.ruleVersion!=='TRY-LINE-HALF-UP-v1' || !iso(value.generatedAt)
    || !Object.keys(header).every(key=>equal(value[key],header[key])) || !Array.isArray(value.lines) || value.lines.length!==rows.length)throw invalid('Comparison journal scope or header differs');
  const names=['id','lineNo','accountCode','debit','credit','partyId','cashAccountId','description'],project=value=>Object.fromEntries(names.map(key=>[key,value[key]]));
  if(value.lines.some(line=>!keys(line,[...names,'accountName']) || !humanText(line.accountName)) || !equal(value.lines.map(project),rows.slice().sort((a,b)=>a.lineNo-b.lineNo || sorted(a.id,b.id)).map(project)))throw invalid('Comparison journal financial dimensions differ');
  return value;
}
export function validateCashComparisonSource(value,{companyId,asOf,source}){
  if(!source || value.companyId!==companyId || value.asOf!==asOf || value.currency!=='TRY' || value.ruleVersion!==(source.ruleVersion || 'TRY-LINE-HALF-UP-v1') || !iso(value.generatedAt)
    || !Object.keys(source).filter(key=>key!=='currentStatus').every(key=>equal(value[key],source[key])))throw invalid('Comparison source differs from the selected dated witness');
  return value;
}

const categoryName=value=>({'planned-document':'Planlı belge','known-unplanned-document':'Bilinen, plan dışı belge','new-document':'Yeni belge','other-cash':'Diğer nakit'}[value] || value);
const directionName=value=>({inflow:'Giriş',outflow:'Çıkış',neutral:'Nötr transfer'}[value] || value);
const sourceName=value=>({payment:'Tahsilat / ödeme','payment-reversal':'Tahsilat / ödeme ters fişi',refund:'Kasa iadesi','refund-reversal':'Kasa iadesi ters fişi',transfer:'Hesaplar arası transfer',opening:'Açılış'}[value] || value);
const sourceButton=({sourceId,sourceType,journalId,asOf,label,test})=>`<button type="button" class="table-link" data-action="comparison-source" data-id="${esc(sourceId)}" data-kind="${esc(sourceType)}" data-journal-id="${esc(journalId || '')}" data-as-of="${esc(asOf)}" data-testid="${esc(test)}">${esc(label)}</button>`;
const journalButton=(event,asOf)=>`<button type="button" class="table-link" data-action="comparison-journal" data-id="${esc(event.sourceId)}" data-kind="${esc(event.sourceType)}" data-journal-id="${esc(event.journalId)}" data-as-of="${esc(asOf)}" data-testid="comparison-journal-${esc(event.journalId)}">Yevmiye fişi</button>`;
const totalCell=(report,key,h)=>`<span class="money" data-testid="comparison-total-${esc(key)}">${key==='neutralEventCount'?esc(report.totals[key]):h.money(report.totals[key])}</span>`;
export function renderCashComparisonResults(comparison,h){
  if(comparison.loading)return '<div class="comparison-notice" role="status" data-testid="cash-comparison-loading"><span class="spinner" aria-hidden="true"></span> İki tarih kesiminin kaynakları doğrulanıyor…</div>';
  if(comparison.error)return `<div class="comparison-notice comparison-error" role="alert" data-testid="cash-comparison-error"><strong>Karşılaştırma gösterilemedi</strong><p>${esc(comparison.error.message)}${comparison.error.code?' ('+esc(comparison.error.code)+')':''}</p><button type="button" class="btn btn-secondary btn-small" data-action="comparison-retry" data-testid="cash-comparison-retry">Karşılaştırmayı yeniden yükle</button></div>`;
  const report=comparison.report;
  if(!report)return '<p class="comparison-notice" data-testid="cash-comparison-idle">Tarihleri seçip Karşılaştır ile planı ve kayıtlardaki nakit hareketlerini birlikte inceleyin.</p>';
  const main=[['actualClosingBalance','Gerçekleşen kesimde nakit'],['plannedToDateClosingBalance','Aynı tarihe kadar planlanan kapanış'],['closingDifference','Gerçekleşen − aynı tarihe kadar plan'],['plannedHorizonClosingBalance','Ufuk sonunda planlanan kapanış']];
  const summary=`<div class="comparison-summary" data-testid="cash-comparison-summary" data-snapshot="${esc(report.snapshotId)}" data-as-of="${esc(report.asOf)}" data-actual-as-of="${esc(report.actualAsOf)}" data-horizon-end="${esc(report.horizonEnd)}">${main.map(([key,label])=>`<div><span>${esc(label)} (TRY)</span><strong>${totalCell(report,key,h)}</strong></div>`).join('')}</div>`;
  const totalsRows=[['Giriş','plannedToDateInflow','plannedHorizonInflow','actualInflow'],['Çıkış','plannedToDateOutflow','plannedHorizonOutflow','actualOutflow'],['Net','plannedToDateNet','plannedHorizonNet','actualNet']].map(([label,...fields])=>`<tr><td>${label}</td>${fields.map(key=>`<td class="num">${totalCell(report,key,h)}</td>`).join('')}</tr>`);
  const totals=h.table(['TRY',{label:'Plan: gerçekleşen kesime kadar',num:true},{label:'Plan: ufuk sonuna kadar',num:true},{label:'Kayıtlardaki gerçekleşen',num:true}],totalsRows,'comparison-totals');
  const outside=h.table(['Kaynak grubu',{label:'Giriş',num:true},{label:'Çıkış',num:true},{label:'Net',num:true}],[['Planlı belgelerin nakdi','matchedInflow','matchedOutflow','matchedNet'],['Plan dışı kaynakların nakdi','outsideInflow','outsideOutflow','outsideNet']].map(([label,...fields])=>`<tr><td>${label}</td>${fields.map(key=>`<td class="num">${totalCell(report,key,h)}</td>`).join('')}</tr>`),'comparison-source-totals');
  const opening=`<div class="comparison-meta"><span>Plan kesimindeki nakit açılışı: <strong>${totalCell(report,'openingBalance',h)} TRY</strong></span><span>Nötr transfer fişi: <strong>${totalCell(report,'neutralEventCount',h)}</strong></span><button type="button" class="table-link" data-action="comparison-opening" data-testid="comparison-opening-sources">Açılışın kaynak fişleri</button></div>`;
  const observedMoney=value=>value===null?'<span class="comparison-unobserved">Henüz gözlenmedi</span>':h.money(value);
  const buckets=report.buckets.map(row=>`<tr data-testid="comparison-bucket-${esc(row.date)}" data-observed="${row.observed}"><td class="nowrap">${h.date(row.date)}</td><td class="num money">${h.money(row.plannedInflow)}</td><td class="num money">${h.money(row.plannedOutflow)}</td><td class="num money">${observedMoney(row.actualInflow)}</td><td class="num money">${observedMoney(row.actualOutflow)}</td><td class="num money">${observedMoney(row.variance)}</td><td class="num money">${h.money(row.plannedClosingBalance)}</td><td class="num money">${observedMoney(row.actualClosingBalance)}</td></tr>`);
  const bucketTable=h.table(['Tarih',{label:'Plan giriş',num:true},{label:'Plan çıkış',num:true},{label:'Gerçekleşen giriş',num:true},{label:'Gerçekleşen çıkış',num:true},{label:'Net fark',num:true},{label:'Plan kapanışı',num:true},{label:'Gerçek kapanış',num:true}],buckets,'comparison-buckets');
  const events=report.events.map(event=>`<tr data-testid="comparison-event-${esc(event.journalId)}" data-source-id="${esc(event.sourceId)}" data-category="${esc(event.category)}" data-date="${esc(event.date)}" data-direction="${esc(event.direction)}"><td class="nowrap">${h.date(event.date)}</td><td>${sourceButton({...event,asOf:report.actualAsOf,label:sourceName(event.sourceType),test:'comparison-event-source-'+event.journalId})}<div class="cell-secondary">${esc(categoryName(event.category))}${event.reversalOf?' · Ters fiş':''}</div></td><td>${esc(directionName(event.direction))}</td><td class="num money" data-testid="comparison-event-amount-${esc(event.journalId)}">${h.money(event.amount)}</td><td class="num money" data-testid="comparison-event-net-${esc(event.journalId)}">${h.money(event.cashNet)}</td><td>${journalButton(event,report.actualAsOf)}</td></tr>`);
  const eventTable=h.table(['Tarih','Nakit kaynağı','Yön',{label:'Tutar',num:true},{label:'Nakit neti',num:true},'Fiş'],events,'comparison-events','Bu aralıkta nakit hareketi yok','Plan kesiminden sonraki nakit fişleri kendi mali tarihlerinde burada görünür.');
  const documents=report.documents.map(doc=>`<tr data-testid="comparison-document-row-${esc(doc.documentId)}" data-category="${esc(doc.category)}" data-non-cash-changed="${doc.nonCashChanged}"><td>${esc(doc.number)}<div class="cell-secondary">${esc(doc.partyName)} · ${doc.kind==='sale'?'Satış':'Alış'}</div><div class="cell-secondary">${esc(categoryName(doc.category))}</div></td><td class="num"><span class="money" data-testid="comparison-document-baseline-${esc(doc.documentId)}">${doc.baseline?h.money(doc.baseline.outstanding):'Bu kesimde yok'}</span>${doc.baseline?'<div class="cell-secondary">'+esc(doc.baseline.settlementStatus)+'</div>':''}</td><td class="num"><span class="money" data-testid="comparison-document-actual-${esc(doc.documentId)}">${h.money(doc.actual.outstanding)}</span><div class="cell-secondary">${esc(doc.actual.settlementStatus)}</div></td><td class="num money">${h.money(doc.plannedAmount)}<div class="cell-secondary">${doc.plannedDate?h.date(doc.plannedDate):'Vadeli planda yok'}</div></td><td class="num money">${h.money(doc.actualNet)}</td><td>${doc.nonCashChanged?`<span class="comparison-flag">${doc.baseline===null?'Yeni belge':doc.statusChanged?'Belge durumu değişti':'Ticari kredi değişti'}</span><div class="cell-secondary">Ticari kredi farkı: ${h.money(doc.commercialCreditChange)} TRY</div>`:'<span class="muted">—</span>'}</td><td class="comparison-source-actions">${doc.baseline?sourceButton({sourceId:doc.documentId,sourceType:'document',journalId:doc.baseline.journalId,asOf:report.asOf,label:'Plan kesimi',test:'comparison-document-'+doc.documentId+'-baseline'}):''}${sourceButton({sourceId:doc.documentId,sourceType:'document',journalId:doc.actual.journalId,asOf:report.actualAsOf,label:'Gerçekleşen kesim',test:'comparison-document-'+doc.documentId+'-actual'})}</td></tr>`);
  const docTable=h.table(['Belge',{label:'Plan kesiminde kalan',num:true},{label:'Gerçekleşen kesimde kalan',num:true},{label:'Ufuk planı',num:true},{label:'Gerçekleşen nakit neti',num:true},'Nakitsiz değişiklik','Kaynak kesimi'],documents,'comparison-documents','Bu kesimlerde belge yok','Tarih kesimlerine dahil olan belgeler burada karşılaştırılır.');
  return summary+h.card('Plan ve gerçekleşen tutarlar','Gerçekleşen nakit yalnız '+report.windowStart+' – '+report.actualAsOf+' aralığına aittir.',opening+totals+outside)+`<div class="comparison-section">${h.card('Günlük karşılaştırma','Gerçekleşen kesimden sonraki günlerin nakdi ve farkı henüz gözlenmemiştir.','<div class="comparison-scroll">'+bucketTable+'</div>')}</div><div class="comparison-section">${h.card('Nakit olayları','Özgün ve ters fişler kendi tarihlerinde korunur; transfer iki ayağıyla nötr kalır.','<div class="comparison-scroll">'+eventTable+'</div>')}</div><div class="comparison-section">${h.card('Belge ve kaynak karşılaştırması','Ticari iade veya belge ters kaydı tek başına nakit gerçekleşmesi sayılmaz.','<div class="comparison-scroll">'+docTable+'</div>')}</div>`;
}
export function renderCashComparisonSection({comparison,maxActual=null},h){
  const values={asOf:comparison.asOf,actualAsOf:comparison.actualAsOf,horizonEnd:comparison.horizonEnd},dates=comparisonDates(values,maxActual),windowStart=date(values.asOf) && values.asOf!=='9999-12-31'?shift(values.asOf,1):null;
  return `<section class="cash-comparison" data-testid="cash-comparison-host"><div class="comparison-heading"><span class="eyebrow">Plan ve gerçekleşen</span><h2>Vadeli planı kayıtlardaki nakitle karşılaştırın</h2><p>Plan, seçilen kesimdeki kaynaklardan yeniden hesaplanır. Geçmişe tarihli yeni kayıtlar planı değiştirebilir. Banka teyidi veya tahsilat garantisi değildir.</p></div><form class="comparison-filter" data-form="cash-comparison-filter" data-testid="cash-comparison-filter"><div class="comparison-filter-fields">${h.field('Planın kaynak kesimi','asOf',values.asOf,{id:'cash-comparison-baseline-as-of',type:'date',test:'cash-comparison-baseline-as-of',maxDate:'9999-12-30'})}${h.field('Gerçekleşen kaynak kesimi','actualAsOf',values.actualAsOf,{id:'cash-comparison-actual-as-of',type:'date',test:'cash-comparison-actual-as-of',maxDate:maxActual || '9999-12-31'})}${h.field('Plan ufkunun sonu','horizonEnd',values.horizonEnd,{id:'cash-comparison-horizon-end',type:'date',test:'cash-comparison-horizon-end'})}<button class="btn btn-secondary" type="submit" data-testid="cash-comparison-apply">Karşılaştır</button></div><div class="comparison-filter-meta">Gözlem başlangıcı (plan kesiminden sonraki gün): <strong data-testid="cash-comparison-window-start" data-date="${esc(windowStart || '')}">${windowStart?h.date(windowStart):'Geçerli plan kesimi seçin'}</strong>${maxActual?' · Genel tarih görünümünde gerçekleşen kesim en çok '+h.date(maxActual)+'.':''}</div><div class="hint">Gerçekleşen kesim plan kesiminden önce olamaz. Ufuk sonu gözlem başlangıcından en çok 366 gün sonra ve gerçekleşen kesimden önce olmamalıdır.</div>${h.formError()}</form><div data-testid="cash-comparison-results"${dates?' data-window-start="'+esc(dates.windowStart)+'"':''}>${renderCashComparisonResults(comparison,h)}</div></section>`;
}
