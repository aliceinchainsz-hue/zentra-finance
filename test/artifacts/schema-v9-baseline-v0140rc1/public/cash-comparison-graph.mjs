// Explicit, lossless transport for the v1 financial comparison. This module is
// shared by Node and the browser and has no storage or authority side effects.
export const CASH_COMPARISON_TRANSPORT='source-graph-v2';
export const CASH_COMPARISON_SNAPSHOT_SCHEME='CASH-COMPARISON-GRAPH-SHA256-v2';
export const CASH_COMPARISON_GRAPH_MAX_BYTES=16*1024*1024;
export const CASH_COMPARISON_GRAPH_MAX_RECORDS=100000;
export const CASH_COMPARISON_GRAPH_MAX_REFERENCES=100000;
const TOP=['companyId','asOf','actualAsOf','windowStart','horizonEnd','currency','ruleVersion','plan','actual','totals','events','documents','buckets','snapshotId','generatedAt'];
export const CASH_COMPARISON_GRAPH_KEYS=Object.freeze([...TOP,'transportVersion','snapshotScheme','sourceGraph']);
const SOURCE=['companyId','asOf','currency','ruleVersion','documents','payments','returns','refunds','ledger'];
const LEDGER=['companyId','kind','targetId','asOf','currency','ruleVersion','balance','rows'];
const PLAN=['companyId','asOf','referenceDate','horizonEnd','currency','ruleVersion','openingBalance','forecastInflow','forecastOutflow','closingBalance','overdueInflow','overdueOutflow','outsideHorizonInflow','outsideHorizonOutflow','scheduledRows','buckets','unscheduledCredits','sourceSnapshot','snapshotId','generatedAt'];
const ACTUAL=['companyId','asOf','referenceDate','currency','ruleVersion','rows','totals','sourceSnapshot','snapshotId','generatedAt'];
const EVENT=['journalId','date','sourceType','sourceId','reversalOf','documentId','direction','amount','cashNet','category','cashAccountIds','cashRows'];
const DOCUMENT=['documentId','number','kind','partyId','partyName','category','baseline','actual','plannedAmount','plannedDate','plannedToDateAmount','actualInflow','actualOutflow','actualNet','commercialCreditChange','statusChanged','nonCashChanged','eventIds'];
const BUCKET=['date','observed','plannedInflow','plannedOutflow','plannedNet','actualInflow','actualOutflow','actualNet','variance','plannedClosingBalance','actualClosingBalance','closingDifference','eventIds'];
const TOTAL=['openingBalance','plannedToDateInflow','plannedToDateOutflow','plannedToDateNet','plannedHorizonInflow','plannedHorizonOutflow','plannedHorizonNet','actualInflow','actualOutflow','actualNet','matchedInflow','matchedOutflow','matchedNet','outsideInflow','outsideOutflow','outsideNet','plannedToDateClosingBalance','plannedHorizonClosingBalance','actualClosingBalance','closingDifference','neutralEventCount'];
const SCHEDULE=['documentId','number','kind','partyId','partyName','dueDate','projectionDate','overdueDays','direction','amount','journalId'];
const CREDIT=['documentId','number','kind','partyId','partyName','direction','amount','journalId'];
const PLAN_BUCKET=['date','inflow','outflow','net','cumulativeBalance','documentIds'];
const REF=['sourceType','sourceId','journalId','reversalJournalId'];
const FAMILY_COLUMNS=Object.freeze({
  documents:Object.freeze(['id','number','kind','partyId','date','dueDate','net','tax','total','journalId','status','reversalJournalId','reversalDate','ruleVersion']),
  payments:Object.freeze(['id','number','kind','documentId','cashAccountId','date','amount','journalId','status','reversalJournalId','reversalDate','reversalReason','currency']),
  returns:Object.freeze(['id','kind','documentId','date','creditTotal','journalId','status','reversalMovementId','reversalJournalId','reversalDate','ruleVersion']),
  refunds:Object.freeze(['id','number','kind','documentId','returnId','cashAccountId','date','amount','reason','journalId','sourceJournalId','sourceReturnJournalId','status','reversalJournalId','reversalDate','reversalReason','ruleVersion']),
  ledgerRows:Object.freeze(['id','journalId','lineNo','date','accountCode','partyId','cashAccountId','debit','credit','balance','sourceType','sourceId','reversalOf','journalNumber','description','sourceAuditId']),
  settlementRows:Object.freeze(['documentId','number','kind','partyId','partyName','date','dueDate','total','paidAmount','commercialReturnCredit','refundedAmount','outstanding','status','settlementStatus','dueStatus','overdueDays','journalId','reversalJournalId','reversalDate','sourceRefs']),
});
const FAMILIES=Object.keys(FAMILY_COLUMNS);
const object=value=>value!==null&&typeof value==='object'&&!Array.isArray(value)&&Object.getPrototypeOf(value)===Object.prototype;
const keys=(value,names)=>object(value)&&Object.keys(value).length===names.length&&names.every(name=>Object.hasOwn(value,name));
const scalar=value=>value===null||typeof value==='string'&&value.isWellFormed()||typeof value==='boolean'||Number.isSafeInteger(value);
const sameArray=(left,right)=>Array.isArray(left)&&left.length===right.length&&left.every((value,index)=>value===right[index]);
function invalid(detail){return Object.assign(new Error('Invalid cash comparison source graph.'),{code:'INVALID_RESPONSE',detail});}
function requireShape(value,names,detail){if(!keys(value,names))throw invalid(detail);}
function boundedList(value,detail){if(!Array.isArray(value)||value.length>CASH_COMPARISON_GRAPH_MAX_REFERENCES)throw invalid(detail);return value;}
function scalarFields(value,except=[]){for(const name of Object.keys(value))if(!except.includes(name)&&!scalar(value[name]))throw invalid('Non-scalar graph metadata');}
function identityList(value,detail){boundedList(value,detail);if(!value.every(item=>typeof item==='string'&&item.isWellFormed()))throw invalid(detail);}
export const cashComparisonGraphCanonical=value=>Array.isArray(value)?'['+value.map(cashComparisonGraphCanonical).join(',')+']':object(value)?'{'+Object.keys(value).sort().map(key=>JSON.stringify(key)+':'+cashComparisonGraphCanonical(value[key])).join(',')+'}':JSON.stringify(value);
export function cashComparisonGraphStable(value){
  const {snapshotId,generatedAt,...body}=value;
  const {generatedAt:planTime,...plan}=value.plan;
  const {generatedAt:actualTime,...actual}=value.actual;
  return {...body,plan,actual};
}
function rowValues(record,family){
  const columns=FAMILY_COLUMNS[family];requireShape(record,columns,'Unexpected '+family+' record fields');
  return columns.map(name=>record[name]);
}
function validateCell(value,family,column){
  if(family==='settlementRows'&&column==='sourceRefs'){
    boundedList(value,'Invalid settlement source references');
    for(const item of value){requireShape(item,REF,'Invalid source reference fields');if(!REF.every(name=>item[name]===null||typeof item[name]==='string'&&item[name].isWellFormed()))throw invalid('Invalid source reference cell');}
  }else if(!scalar(value))throw invalid('Non-scalar graph cell');
}
function structuralBody(value){
  requireShape(value.plan,PLAN,'Invalid plan graph fields');requireShape(value.actual,ACTUAL,'Invalid actual graph fields');
  scalarFields(value,['plan','actual','totals','events','documents','buckets','sourceGraph']);
  scalarFields(value.plan,['scheduledRows','buckets','unscheduledCredits','sourceSnapshot']);scalarFields(value.actual,['rows','totals','sourceSnapshot']);
  requireShape(value.totals,TOTAL,'Invalid comparison total fields');scalarFields(value.totals);
  requireShape(value.actual.totals,['receivables','payables','customerCredits','supplierCredits'],'Invalid settlement total fields');scalarFields(value.actual.totals);
  for(const current of [value.plan.sourceSnapshot,value.actual.sourceSnapshot]){requireShape(current,SOURCE,'Invalid source cut fields');requireShape(current.ledger,LEDGER,'Invalid ledger cut fields');scalarFields(current,['documents','payments','returns','refunds','ledger']);scalarFields(current.ledger,['rows']);for(const family of ['documents','payments','returns','refunds'])boundedList(current[family],'Invalid source collection');boundedList(current.ledger.rows,'Invalid ledger collection');}
  for(const [rows,names] of [[value.plan.scheduledRows,SCHEDULE],[value.plan.unscheduledCredits,CREDIT]])for(const row of boundedList(rows,'Invalid planned document rows')){requireShape(row,names,'Invalid planned document fields');scalarFields(row);}
  for(const row of boundedList(value.plan.buckets,'Invalid planned buckets')){requireShape(row,PLAN_BUCKET,'Invalid planned bucket fields');scalarFields(row,['documentIds']);identityList(row.documentIds,'Invalid planned bucket document identities');}
  boundedList(value.events,'Invalid graph events');boundedList(value.documents,'Invalid graph documents');boundedList(value.buckets,'Invalid graph buckets');
  for(const event of value.events){requireShape(event,EVENT,'Invalid event fields');scalarFields(event,['cashAccountIds','cashRows']);identityList(event.cashAccountIds,'Invalid event cash accounts');boundedList(event.cashRows,'Invalid cash row references');}
  for(const document of value.documents){requireShape(document,DOCUMENT,'Invalid document fields');scalarFields(document,['baseline','actual','eventIds']);identityList(document.eventIds,'Invalid document event identities');}
  for(const bucket of value.buckets){requireShape(bucket,BUCKET,'Invalid bucket fields');scalarFields(bucket,['eventIds']);identityList(bucket.eventIds,'Invalid bucket event identities');}
}

/** Input contains full v1 semantics, but needs no outer v1 hash or JSON string. */
export function encodeCashComparisonGraph(report){
  const inputNames=Object.hasOwn(report,'snapshotId')?TOP:TOP.filter(name=>name!=='snapshotId');
  requireShape(report,inputNames,'Invalid comparison encoder envelope');structuralBody(report);
  const sourceGraph=Object.fromEntries(FAMILIES.map(family=>[family,{columns:[...FAMILY_COLUMNS[family]],rows:[]}]));
  const indexes=Object.fromEntries(FAMILIES.map(family=>[family,new Map()]));let records=0,references=0;
  const intern=(record,family)=>{
    if(++references>CASH_COMPARISON_GRAPH_MAX_REFERENCES)throw invalid('Graph reference count exceeds bound');
    const row=rowValues(record,family);row.forEach((value,index)=>validateCell(value,family,FAMILY_COLUMNS[family][index]));
    const key=cashComparisonGraphCanonical(row),known=indexes[family].get(key);if(known!==undefined)return known;
    if(++records>CASH_COMPARISON_GRAPH_MAX_RECORDS)throw invalid('Graph record count exceeds bound');
    const index=sourceGraph[family].rows.length;sourceGraph[family].rows.push(row);indexes[family].set(key,index);return index;
  };
  const cut=source=>({...source,...Object.fromEntries(['documents','payments','returns','refunds'].map(family=>[family,source[family].map(record=>intern(record,family))])),ledger:{...source.ledger,rows:source.ledger.rows.map(row=>intern(row,'ledgerRows'))}});
  // This traversal defines canonical pool ordering and is also enforced by the decoder.
  const plan={...report.plan,sourceSnapshot:cut(report.plan.sourceSnapshot)},actual={...report.actual,sourceSnapshot:cut(report.actual.sourceSnapshot)};
  actual.rows=report.actual.rows.map(row=>intern(row,'settlementRows'));
  const documents=report.documents.map(document=>({...document,baseline:document.baseline===null?null:intern(document.baseline,'settlementRows'),actual:intern(document.actual,'settlementRows')}));
  const events=report.events.map(event=>({...event,cashRows:event.cashRows.map(row=>intern(row,'ledgerRows'))}));
  return {...report,plan,actual,documents,events,snapshotId:'0'.repeat(64),transportVersion:CASH_COMPARISON_TRANSPORT,snapshotScheme:CASH_COMPARISON_SNAPSHOT_SCHEME,sourceGraph};
}

/** Returns a bounded view sharing pool records; never serializes the whole view. */
export function decodeCashComparisonGraph(wire){
  requireShape(wire,CASH_COMPARISON_GRAPH_KEYS,'Invalid graph envelope');
  if(wire.transportVersion!==CASH_COMPARISON_TRANSPORT||wire.snapshotScheme!==CASH_COMPARISON_SNAPSHOT_SCHEME)throw invalid('Unknown graph or snapshot scheme');
  requireShape(wire.sourceGraph,FAMILIES,'Invalid graph families');structuralBody(wire);
  let count=0,references=0,sourceReferences=0;const pools={},seen={},next={};
  for(const family of FAMILIES){
    const pool=wire.sourceGraph[family];requireShape(pool,['columns','rows'],'Invalid graph pool fields');
    if(!sameArray(pool.columns,FAMILY_COLUMNS[family])||!Array.isArray(pool.rows)||(count+=pool.rows.length)>CASH_COMPARISON_GRAPH_MAX_RECORDS)throw invalid('Invalid columns or pool record count');
    const distinct=new Set(),versions=new Map();
    pools[family]=pool.rows.map(row=>{
      if(!Array.isArray(row)||row.length!==pool.columns.length)throw invalid('Invalid graph row width');
      if(family==='settlementRows'){const refs=row[pool.columns.indexOf('sourceRefs')];boundedList(refs,'Invalid settlement source references');sourceReferences+=refs.length;if(sourceReferences>CASH_COMPARISON_GRAPH_MAX_REFERENCES)throw invalid('Excessive nested source references');}
      row.forEach((value,index)=>validateCell(value,family,pool.columns[index]));
      const signature=cashComparisonGraphCanonical(row);if(distinct.has(signature))throw invalid('Duplicate complete pool record');distinct.add(signature);
      const identity=row[0];if(typeof identity!=='string'||identity.length===0||(versions.get(identity)??0)>=2)throw invalid('Invalid graph record identity or versions');versions.set(identity,(versions.get(identity)??0)+1);
      return Object.fromEntries(pool.columns.map((name,index)=>[name,row[index]]));
    });seen[family]=new Set();next[family]=0;
  }
  // Count actual wire bytes, including all metadata and the final digest. The
  // individually reconstructed native reports have their own unchanged caps.
  if(new TextEncoder().encode(JSON.stringify(wire)).byteLength>CASH_COMPARISON_GRAPH_MAX_BYTES)throw invalid('Graph exceeds wire byte budget');
  const resolve=(index,family)=>{
    if(++references>CASH_COMPARISON_GRAPH_MAX_REFERENCES||!Number.isSafeInteger(index)||index<0||index>=pools[family].length)throw invalid('Invalid or excessive graph reference');
    if(!seen[family].has(index)){if(index!==next[family]++)throw invalid('Non-canonical pool order');seen[family].add(index);}return pools[family][index];
  };
  const list=(refs,family)=>{
    boundedList(refs,'Invalid graph reference list');const identities=new Set();
    return refs.map(index=>{const row=resolve(index,family),id=family==='settlementRows'?row.documentId:row.id;if(identities.has(id))throw invalid('Duplicate identity within source cut');identities.add(id);return row;});
  };
  const cut=source=>({...source,...Object.fromEntries(['documents','payments','returns','refunds'].map(family=>[family,list(source[family],family)])),ledger:{...source.ledger,rows:list(source.ledger.rows,'ledgerRows')}});
  const plan={...wire.plan,sourceSnapshot:cut(wire.plan.sourceSnapshot)},actual={...wire.actual,sourceSnapshot:cut(wire.actual.sourceSnapshot)};actual.rows=list(wire.actual.rows,'settlementRows');
  const actualByDocument=new Map(actual.rows.map(row=>[row.documentId,row])),documentIds=new Set();
  const documents=wire.documents.map(document=>{
    if(typeof document.documentId!=='string'||documentIds.has(document.documentId))throw invalid('Duplicate comparison document identity');documentIds.add(document.documentId);
    const baseline=document.baseline===null?null:resolve(document.baseline,'settlementRows'),current=resolve(document.actual,'settlementRows');
    if(current.documentId!==document.documentId||actualByDocument.get(document.documentId)!==current||baseline!==null&&baseline.documentId!==document.documentId)throw invalid('Document references differ from actual row or baseline identity');
    return {...document,baseline,actual:current};
  });
  if(documentIds.size!==actualByDocument.size)throw invalid('Incomplete comparison document references');
  const eventIds=new Set(),eventCashRows=new Set();
  const events=wire.events.map(event=>{
    if(typeof event.journalId!=='string'||eventIds.has(event.journalId))throw invalid('Duplicate cash event identity');eventIds.add(event.journalId);
    const cashRows=list(event.cashRows,'ledgerRows');for(const row of cashRows){if(eventCashRows.has(row.id)||row.journalId!==event.journalId||row.cashAccountId===null)throw invalid('Duplicate or unrelated event cash row');eventCashRows.add(row.id);}return {...event,cashRows};
  });
  if(FAMILIES.some(family=>seen[family].size!==pools[family].length))throw invalid('Unused graph pool record');
  for(const current of [plan,actual])if(new TextEncoder().encode(JSON.stringify(current)).byteLength>CASH_COMPARISON_GRAPH_MAX_BYTES)throw invalid('Individual native report exceeds byte budget');
  const {transportVersion,snapshotScheme,sourceGraph,...body}=wire,view={...body,plan,actual,documents,events};
  Object.defineProperties(view,{transportVersion:{value:transportVersion},snapshotScheme:{value:snapshotScheme}});
  return view;
}
