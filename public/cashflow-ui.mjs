import { validateOutcome } from './api-client.mjs';
import { renderAgingSection } from './aging-ui.mjs';

const esc=value=>String(value ?? '').replace(/[&<>"']/g,char=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[char]));
const object=value=>value!==null && typeof value==='object' && !Array.isArray(value);
const keys=(value,names)=>object(value) && Object.keys(value).length===names.length && names.every(name=>Object.hasOwn(value,name));
const text=value=>typeof value==='string' && value.length<=256 && value.isWellFormed() && value.trim().length>0 && !/[\u0000-\u001f\u007f]/u.test(value);
const humanValue=value=>typeof value==='string' && value.isWellFormed() && !/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/u.test(value);
const humanText=value=>humanValue(value) && value.trim().length>0;
const nullableId=value=>value===null || text(value);
const amount=value=>typeof value==='string' && value.length<=256 && /^-?(?:0|[1-9]\d*)\.\d{2}$/.test(value) && value!=='-0.00';
const cents=value=>BigInt(value.replace('.',''));
const decimal=value=>{const negative=value<0n,absolute=negative?-value:value;return (negative?'-':'')+(absolute/100n)+'.'+String(absolute%100n).padStart(2,'0');};
const positive=value=>amount(value) && cents(value)>0n;
const nonnegative=value=>amount(value) && cents(value)>=0n;
const digest=value=>typeof value==='string' && /^[a-f0-9]{64}$/.test(value);
const counter=value=>typeof value==='string' && /^(?:0|[1-9]\d*)$/.test(value);
const date=value=>typeof value==='string' && /^\d{4}-\d{2}-\d{2}$/.test(value) && value>='1900-01-01' && value<='9999-12-31'
  && Number.isFinite(Date.parse(value+'T00:00:00.000Z')) && new Date(value+'T00:00:00.000Z').toISOString().slice(0,10)===value;
const iso=value=>typeof value==='string' && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(value)
  && Number.isFinite(Date.parse(value)) && new Date(value).toISOString()===value;
const days=(from,to)=>(Date.parse(to+'T00:00:00.000Z')-Date.parse(from+'T00:00:00.000Z'))/86400000;
const ruleVersion='CASHFLOW-DUE-SOURCE-v1';
const canonical=value=>Array.isArray(value)?'['+value.map(canonical).join(',')+']':object(value)?'{'+Object.keys(value).sort().map(key=>JSON.stringify(key)+':'+canonical(value[key])).join(',')+'}':JSON.stringify(value);
const equal=(left,right)=>canonical(left)===canonical(right);
async function sha(value){return [...new Uint8Array(await crypto.subtle.digest('SHA-256',new TextEncoder().encode(canonical(value))))].map(byte=>byte.toString(16).padStart(2,'0')).join('');}
const rowKeys=['documentId','number','kind','partyId','partyName','date','dueDate','total','paidAmount','commercialReturnCredit','refundedAmount','outstanding','status','settlementStatus','dueStatus','overdueDays','journalId','reversalJournalId','reversalDate','sourceRefs'];
const documentKeys=['id','number','kind','partyId','date','dueDate','net','tax','total','journalId','status','reversalJournalId','reversalDate','ruleVersion'];
const paymentKeys=['id','number','kind','documentId','cashAccountId','date','amount','journalId','status','reversalJournalId','reversalDate','reversalReason','currency'];
const returnKeys=['id','kind','documentId','date','creditTotal','journalId','status','reversalMovementId','reversalJournalId','reversalDate','ruleVersion'];
const refundKeys=['id','number','kind','documentId','returnId','cashAccountId','date','amount','reason','journalId','sourceJournalId','sourceReturnJournalId','status','reversalJournalId','reversalDate','reversalReason','ruleVersion'];
const ledgerRowKeys=['id','journalId','lineNo','date','accountCode','partyId','cashAccountId','debit','credit','balance','sourceType','sourceId','reversalOf','journalNumber','description','sourceAuditId'];
const sourceKeys=['companyId','asOf','currency','ruleVersion','documents','payments','returns','refunds','ledger'];
const sortedUnique=rows=>Array.isArray(rows) && rows.every((row,index)=>text(row?.id) && (index===0 || rows[index-1].id<row.id));
const visible=(item,asOf)=>date(item.date) && (asOf===null || item.date<=asOf);
function reversalValid(item,asOf,{reason=false,movement=false,nullableJournal=false}={}){
  if(!['posted','reversed'].includes(item.status) || !nullableId(item.reversalJournalId))return false;
  if(item.status==='posted')return item.reversalJournalId===null && item.reversalDate===null && (!reason || item.reversalReason===null) && (!movement || item.reversalMovementId===null);
  return (nullableJournal?nullableId(item.reversalJournalId):text(item.reversalJournalId)) && date(item.reversalDate) && item.reversalDate>=item.date
    && (asOf===null || item.reversalDate<=asOf) && (!reason || humanText(item.reversalReason)) && (!movement || text(item.reversalMovementId));
}
function ledgerValid(ledger,companyId,asOf){
  if(!keys(ledger,['companyId','kind','targetId','asOf','currency','ruleVersion','balance','rows']) || ledger.companyId!==companyId || ledger.targetId!==companyId || ledger.kind!=='company'
    || ledger.asOf!==asOf || ledger.currency!=='TRY' || ledger.ruleVersion!=='RECONCILIATION-LEDGER-PREFIX-v1' || !amount(ledger.balance) || !Array.isArray(ledger.rows))return false;
  let balance=0n;const ids=new Set(),lines=new Set(),journals=new Map();
  for(const row of ledger.rows){
    if(!keys(row,ledgerRowKeys) || !['id','journalId','accountCode','sourceType','sourceId'].every(name=>text(row[name])) || !humanText(row.journalNumber) || !humanValue(row.description)
      || !Number.isSafeInteger(row.lineNo) || row.lineNo<1 || !visible(row,asOf) || !['partyId','cashAccountId','reversalOf'].every(name=>nullableId(row[name]))
      || !(row.sourceAuditId===null || counter(row.sourceAuditId)) || !['debit','credit','balance'].every(name=>amount(row[name])) || cents(row.debit)<0n || cents(row.credit)<0n
      || (cents(row.debit)>0n)===(cents(row.credit)>0n) || ids.has(row.id) || lines.has(row.journalId+':'+row.lineNo))return false;
    ids.add(row.id);lines.add(row.journalId+':'+row.lineNo);balance+=cents(row.debit)-cents(row.credit);if(cents(row.balance)!==balance)return false;
    const group=journals.get(row.journalId);if(group && !['date','sourceType','sourceId','reversalOf','journalNumber','sourceAuditId'].every(name=>row[name]===group.row[name]))return false;
    journals.set(row.journalId,{row,total:(group?.total || 0n)+cents(row.debit)-cents(row.credit)});
  }
  return cents(ledger.balance)===balance && balance===0n && [...journals.values()].every(group=>group.total===0n);
}
function journalBound(snapshot,item,type,sourceId=item.id){
  if(item.journalId===null)return true;
  const rows=snapshot.ledger.rows.filter(row=>row.journalId===item.journalId);
  if(!rows.length || rows.some(row=>row.date!==item.date || row.sourceType!==type || row.sourceId!==sourceId || row.reversalOf!==null))return false;
  if(item.reversalJournalId){
    const reversed=snapshot.ledger.rows.filter(row=>row.journalId===item.reversalJournalId);
    const inverseType=type==='stock-movement'?type:type+'-reversal',inverseId=type==='stock-movement'?item.reversalMovementId:sourceId;
    if(reversed.length!==rows.length || reversed.some(row=>row.date!==item.reversalDate || row.reversalOf!==item.journalId || row.sourceType!==inverseType || row.sourceId!==inverseId))return false;
    for(const original of rows){const inverse=reversed.find(row=>row.lineNo===original.lineNo);if(!inverse || !['accountCode','partyId','cashAccountId'].every(name=>inverse[name]===original[name]) || inverse.debit!==original.credit || inverse.credit!==original.debit)return false;}
  }
  return true;
}
const dimensionEffect=(snapshot,journalId,accountCode,dimension,targetId)=>snapshot.ledger.rows.filter(row=>row.journalId===journalId && row.accountCode===accountCode && row[dimension]===targetId).reduce((sum,row)=>sum+cents(row.debit)-cents(row.credit),0n);
function cashSourceBound(snapshot,item,doc,type,witness){
  // Existing payments and cash refunds have exactly one party leg and one cash
  // leg. Equal overall or account balances do not prove this source binding.
  const rows=snapshot.ledger.rows.filter(row=>row.journalId===item.journalId);
  if(rows.length!==2)return false;
  const incoming=type==='payment'?doc.kind==='sale':doc.kind==='purchase',partyCode=doc.kind==='sale'?'120':'320';
  const party=rows.find(row=>row.accountCode===partyCode && row.partyId===doc.partyId && row.cashAccountId===null);
  const cash=rows.find(row=>['100','102'].includes(row.accountCode) && row.cashAccountId===item.cashAccountId && row.partyId===null);
  if(!party || !cash || party===cash || cash.debit!==(incoming?item.amount:'0.00') || cash.credit!==(incoming?'0.00':item.amount)
    || party.debit!==(incoming?'0.00':item.amount) || party.credit!==(incoming?item.amount:'0.00'))return false;
  if(witness['cash-accounts']!==undefined){
    if(!Array.isArray(witness['cash-accounts']))return false;
    const account=witness['cash-accounts'].find(value=>value.id===item.cashAccountId);
    if(!account || !['cash','bank'].includes(account.kind) || cash.accountCode!==(account.kind==='cash'?'100':'102'))return false;
  }
  if(item.reversalJournalId){
    const inverse=snapshot.ledger.rows.filter(row=>row.journalId===item.reversalJournalId);
    if(inverse.length!==2)return false;
    for(const original of [party,cash]){
      const reversed=inverse.find(row=>row.lineNo===original.lineNo);
      if(!reversed || reversed.accountCode!==original.accountCode || reversed.partyId!==original.partyId || reversed.cashAccountId!==original.cashAccountId
        || reversed.debit!==original.credit || reversed.credit!==original.debit)return false;
    }
  }
  return true;
}
function cashCardsValid(witness,asOf){
  if(!object(witness) || witness.cashAsOf!==asOf || !Array.isArray(witness['cash-accounts']))return false;
  const ids=new Set();
  for(const account of witness['cash-accounts']){
    if(!keys(account,['id','name','kind','currency','balance']) || !text(account.id) || ids.has(account.id) || !humanText(account.name)
      || !['cash','bank'].includes(account.kind) || account.currency!=='TRY' || !amount(account.balance))return false;
    ids.add(account.id);
  }
  return true;
}
function projectedWitness(witness,companyId,asOf,documentId){
  if(!object(witness) || witness.companyId!==companyId || !(witness.asOf===null || witness.asOf===asOf) || documentId!==null && witness.asOf!==null
    || !['documents','payments','stock-movements','refunds','parties'].every(name=>Array.isArray(witness[name])) || documentId!==null && !cashCardsValid(witness,null))return null;
  const ids=new Set(),partyIds=new Set();for(const item of witness.parties){if(!text(item?.id) || !humanText(item.name) || partyIds.has(item.id))return null;partyIds.add(item.id);}
  const docs=witness.documents.filter(item=>visible(item,asOf) && (documentId===null || item.id===documentId));
  for(const doc of docs){if(!text(doc.id) || ids.has(doc.id) || !partyIds.has(doc.partyId))return null;ids.add(doc.id);}
  const linked=items=>items.filter(item=>ids.has(item.documentId) && visible(item,asOf)),inverse=item=>item.status==='reversed' && date(item.reversalDate) && (asOf===null || item.reversalDate<=asOf);
  const sorted=items=>items.sort((a,b)=>a.id<b.id?-1:a.id>b.id?1:0),projection=(item,names)=>Object.fromEntries(names.map(name=>[name,item[name]]));
  const documents=sorted(docs.map(item=>({...projection(item,documentKeys),status:inverse(item)?'reversed':'posted',reversalJournalId:inverse(item)?item.reversalJournalId:null,reversalDate:inverse(item)?item.reversalDate:null})));
  const payments=sorted(linked(witness.payments).map(item=>({...projection(item,paymentKeys),status:inverse(item)?'reversed':'posted',reversalJournalId:inverse(item)?item.reversalJournalId:null,reversalDate:inverse(item)?item.reversalDate:null,reversalReason:inverse(item)?item.reversalReason:null})));
  const returns=sorted(linked(witness['stock-movements']).filter(item=>['customer-return','supplier-return'].includes(item.kind)).map(item=>({...projection(item,returnKeys),status:inverse(item)?'reversed':'posted',reversalMovementId:inverse(item)?item.reversalMovementId:null,reversalJournalId:inverse(item)?item.reversalJournalId:null,reversalDate:inverse(item)?item.reversalDate:null})));
  const refunds=sorted(linked(witness.refunds).map(item=>({...projection(item,refundKeys),status:inverse(item)?'reversed':'posted',reversalJournalId:inverse(item)?item.reversalJournalId:null,reversalDate:inverse(item)?item.reversalDate:null,reversalReason:inverse(item)?item.reversalReason:null})));
  return {documents,payments,returns,refunds,parties:witness.parties,stock:witness['stock-movements'].filter(item=>visible(item,asOf))};
}
function reciprocalSources(snapshot,manifest,{preview=false}={}){
  const claims=new Map(),claim=(journalId,type,sourceId)=>{if(!journalId)return true;if(claims.has(journalId))return false;claims.set(journalId,{type,sourceId});return true;};
  for(const [items,type] of [[snapshot.documents,'document'],[snapshot.payments,'payment'],[snapshot.returns,'stock-movement'],[snapshot.refunds,'refund']])for(const item of items){
    if(!claim(item.journalId,type,item.id) || !claim(item.reversalJournalId,type==='stock-movement'?type:type+'-reversal',type==='stock-movement'?item.reversalMovementId:item.id))return false;
  }
  for(const row of snapshot.ledger.rows){
    const known=claims.get(row.journalId);
    if(known){if(row.sourceType!==known.type || row.sourceId!==known.sourceId)return false;continue;}
    if(['document','document-reversal','payment','payment-reversal','refund','refund-reversal'].includes(row.sourceType) || preview)return false;
    if(row.sourceType==='stock-movement' && !manifest.stock.some(item=>item.id===row.sourceId && item.journalId===row.journalId && !['customer-return','supplier-return'].includes(item.kind)))return false;
  }
  return true;
}
function sourceValid(snapshot,companyId,asOf,{documentId=null,witness}={}){
  if(!keys(snapshot,sourceKeys) || snapshot.companyId!==companyId || snapshot.asOf!==asOf || snapshot.currency!=='TRY' || snapshot.ruleVersion!==ruleVersion
    || !['documents','payments','returns','refunds'].every(name=>sortedUnique(snapshot[name])) || !ledgerValid(snapshot.ledger,companyId,asOf))return false;
  const manifest=projectedWitness(witness,companyId,asOf,documentId);
  if(!manifest || !['documents','payments','returns','refunds'].every(name=>equal(snapshot[name],manifest[name])) || !reciprocalSources(snapshot,manifest,{preview:documentId!==null}))return false;
  const docs=new Map(snapshot.documents.map(item=>[item.id,item])),returns=new Map(snapshot.returns.map(item=>[item.id,item]));
  if(documentId!==null && (snapshot.documents.length!==1 || !docs.has(documentId)))return false;
  for(const item of snapshot.documents){
    if(!keys(item,documentKeys) || !humanText(item.number) || !['sale','purchase'].includes(item.kind) || !text(item.partyId) || !visible(item,asOf) || !date(item.dueDate) || item.dueDate<item.date
      || !['net','tax','total'].every(name=>nonnegative(item[name])) || !positive(item.total) || cents(item.net)+cents(item.tax)!==cents(item.total)
      || !text(item.journalId) || item.ruleVersion!=='TRY-LINE-HALF-UP-v1' || !reversalValid(item,asOf) || !journalBound(snapshot,item,'document')
      || dimensionEffect(snapshot,item.journalId,item.kind==='sale'?'120':'320','partyId',item.partyId)!==(item.kind==='sale'?1n:-1n)*cents(item.total))return false;
  }
  for(const item of snapshot.payments){
    const doc=docs.get(item.documentId);
    if(!keys(item,paymentKeys) || !humanText(item.number) || !doc || item.kind!==(doc.kind==='sale'?'receipt':'payment') || !text(item.cashAccountId) || !visible(item,asOf)
      || item.date<doc.date || !positive(item.amount) || !text(item.journalId) || item.currency!=='TRY' || !reversalValid(item,asOf,{reason:true}) || !journalBound(snapshot,item,'payment')
      || dimensionEffect(snapshot,item.journalId,doc.kind==='sale'?'120':'320','partyId',doc.partyId)!==(doc.kind==='sale'?-1n:1n)*cents(item.amount)
      || !cashSourceBound(snapshot,item,doc,'payment',witness))return false;
  }
  for(const item of snapshot.returns){
    const doc=docs.get(item.documentId);
    if(!keys(item,returnKeys) || !doc || item.kind!==(doc.kind==='sale'?'customer-return':'supplier-return') || !visible(item,asOf) || item.date<doc.date || !nonnegative(item.creditTotal)
      || !nullableId(item.journalId) || positive(item.creditTotal) && item.journalId===null || item.ruleVersion!=='STOCK-MWA-HALF-UP-v1'
      || !reversalValid(item,asOf,{movement:true,nullableJournal:true}) || !journalBound(snapshot,item,'stock-movement')
      || dimensionEffect(snapshot,item.journalId,doc.kind==='sale'?'120':'320','partyId',doc.partyId)!==(doc.kind==='sale'?-1n:1n)*cents(item.creditTotal))return false;
  }
  for(const item of snapshot.refunds){
    const doc=docs.get(item.documentId),returned=returns.get(item.returnId);
    if(!keys(item,refundKeys) || !humanText(item.number) || !humanText(item.reason) || !doc || !returned || returned.documentId!==doc.id
      || item.kind!==(doc.kind==='sale'?'customer-refund':'supplier-refund') || !text(item.cashAccountId) || !visible(item,asOf) || item.date<returned.date
      || !positive(item.amount) || !['journalId','sourceJournalId','sourceReturnJournalId'].every(name=>text(item[name])) || item.sourceJournalId!==doc.journalId || item.sourceReturnJournalId!==returned.journalId
      || item.ruleVersion!=='SOURCE-CREDIT-REFUND-v1' || !reversalValid(item,asOf,{reason:true}) || !journalBound(snapshot,item,'refund')
      || dimensionEffect(snapshot,item.journalId,doc.kind==='sale'?'120':'320','partyId',doc.partyId)!==(doc.kind==='sale'?1n:-1n)*cents(item.amount)
      || !cashSourceBound(snapshot,item,doc,'refund',witness))return false;
  }
  if(documentId!==null){
    const allowed=new Set([...snapshot.documents,...snapshot.payments,...snapshot.returns,...snapshot.refunds].flatMap(item=>[item.journalId,item.reversalJournalId]).filter(Boolean));
    if(snapshot.ledger.rows.some(row=>!allowed.has(row.journalId)))return false;
  }
  return true;
}
function expectedRow(snapshot,doc,referenceDate){
  const linked=name=>snapshot[name].filter(item=>item.documentId===doc.id),sum=(items,key)=>items.filter(item=>item.status==='posted').reduce((total,item)=>total+cents(item[key]),0n);
  const payments=linked('payments'),returns=linked('returns'),refunds=linked('refunds'),paid=sum(payments,'amount'),credit=sum(returns,'creditTotal'),refunded=sum(refunds,'amount');
  const outstanding=doc.status==='posted'?cents(doc.total)-paid-credit+refunded:0n;
  const settlementStatus=doc.status==='reversed'?'reversed':outstanding>0n?'open':outstanding<0n?'credit':'settled';
  const dueStatus=referenceDate===null || settlementStatus!=='open'?'none':doc.dueDate<referenceDate?'overdue':doc.dueDate===referenceDate?'due':'future';
  const sourceRefs=[[doc,'document'],...payments.map(item=>[item,'payment']),...returns.map(item=>[item,'stock-movement']),...refunds.map(item=>[item,'refund'])].map(([item,sourceType])=>({sourceType,sourceId:item.id,journalId:item.journalId,reversalJournalId:item.reversalJournalId}));
  return {documentId:doc.id,number:doc.number,kind:doc.kind,partyId:doc.partyId,date:doc.date,dueDate:doc.dueDate,total:doc.total,paidAmount:decimal(paid),commercialReturnCredit:decimal(credit),refundedAmount:decimal(refunded),outstanding:decimal(outstanding),status:doc.status,settlementStatus,dueStatus,overdueDays:dueStatus==='overdue'?days(doc.dueDate,referenceDate):0,journalId:doc.journalId,reversalJournalId:doc.reversalJournalId,reversalDate:doc.reversalDate,sourceRefs};
}
function rowValid(row,snapshot,referenceDate){
  if(!keys(row,rowKeys) || !humanText(row.partyName) || !text(row.documentId))return false;
  const doc=snapshot.documents.find(item=>item.id===row.documentId);if(!doc)return false;
  const expected=expectedRow(snapshot,doc,referenceDate);
  return Object.keys(expected).every(name=>equal(expected[name],row[name]));
}
const listKeys=['companyId','asOf','referenceDate','currency','ruleVersion','rows','totals','sourceSnapshot','snapshotId','generatedAt'];
const flowKeys=['companyId','asOf','referenceDate','horizonEnd','currency','ruleVersion','openingBalance','forecastInflow','forecastOutflow','closingBalance','overdueInflow','overdueOutflow','outsideHorizonInflow','outsideHorizonOutflow','scheduledRows','buckets','unscheduledCredits','sourceSnapshot','snapshotId','generatedAt'];
const previewKeys=['companyId','asOf','currency','ruleVersion','document','canPostPayment','blockers','sourceSnapshot','snapshotId','generatedAt'];
const reportScope=(value,companyId,asOf)=>value.companyId===companyId && value.asOf===asOf && value.currency==='TRY' && value.ruleVersion===ruleVersion && digest(value.snapshotId) && iso(value.generatedAt);
async function reportHashValid(value){const {snapshotId,generatedAt,...stable}=value;return await sha(stable)===snapshotId;}
function totalsFor(rows){
  const totals={receivables:0n,payables:0n,customerCredits:0n,supplierCredits:0n};
  for(const row of rows){const value=cents(row.outstanding);totals[row.kind==='sale'?(value<0n?'customerCredits':'receivables'):(value<0n?'supplierCredits':'payables')]+=value<0n?-value:value;}
  return Object.fromEntries(Object.entries(totals).map(([key,value])=>[key,decimal(value)]));
}
function cashWitnessValid(snapshot,witness,asOf){
  if(witness.cashAsOf!==asOf || !Array.isArray(witness['cash-accounts']))return false;
  const accounts=witness['cash-accounts'],ids=new Set(),byAccount=new Map();
  for(const account of accounts){if(!text(account?.id) || ids.has(account.id) || !amount(account.balance) || !['cash','bank'].includes(account.kind))return false;ids.add(account.id);byAccount.set(account.id,{account,balance:0n});}
  for(const row of snapshot.ledger.rows)if(row.cashAccountId!==null){const entry=byAccount.get(row.cashAccountId);if(!entry || row.accountCode!==(entry.account.kind==='cash'?'100':'102'))return false;entry.balance+=cents(row.debit)-cents(row.credit);}
  return [...byAccount.values()].every(entry=>entry.balance===cents(entry.account.balance));
}
async function listValid(value,companyId,asOf,referenceDate,witness){
  return keys(value,listKeys) && reportScope(value,companyId,asOf) && value.referenceDate===referenceDate && sourceValid(value.sourceSnapshot,companyId,asOf,{witness})
    && cashWitnessValid(value.sourceSnapshot,witness,asOf)
    && Array.isArray(value.rows) && value.rows.length===value.sourceSnapshot.documents.length && new Set(value.rows.map(row=>row.documentId)).size===value.rows.length
    && value.rows.every(row=>rowValid(row,value.sourceSnapshot,referenceDate) && witness.parties.some(party=>party.id===row.partyId && party.name===row.partyName)) && keys(value.totals,['receivables','payables','customerCredits','supplierCredits'])
    && equal(value.totals,totalsFor(value.rows)) && await reportHashValid(value);
}
async function previewValid(value,companyId,documentId,witness){
  if(!keys(value,previewKeys) || !reportScope(value,companyId,null) || !cashCardsValid(witness,null) || !sourceValid(value.sourceSnapshot,companyId,null,{documentId,witness})
    || !rowValid(value.document,value.sourceSnapshot,null) || value.document.documentId!==documentId || typeof value.canPostPayment!=='boolean' || !Array.isArray(value.blockers))return false;
  const doc=value.document,blockers=doc.status==='reversed'?['SOURCE_REVERSED']:cents(doc.outstanding)<0n?['CREDIT_BALANCE']:cents(doc.outstanding)===0n?['SETTLED']:[];
  if(!witness.parties.some(party=>party.id===doc.partyId && party.name===doc.partyName))return false;
  return equal(value.blockers,blockers) && value.canPostPayment===(blockers.length===0) && await reportHashValid(value);
}
async function flowValid(value,companyId,asOf,referenceDate,horizonEnd,witness){
  if(!keys(value,flowKeys) || !reportScope(value,companyId,asOf) || value.referenceDate!==referenceDate || value.horizonEnd!==horizonEnd || !date(horizonEnd) || horizonEnd<referenceDate || days(referenceDate,horizonEnd)>366
    || !sourceValid(value.sourceSnapshot,companyId,asOf,{witness}) || !cashWitnessValid(value.sourceSnapshot,witness,asOf) || !['openingBalance','forecastInflow','forecastOutflow','closingBalance','overdueInflow','overdueOutflow','outsideHorizonInflow','outsideHorizonOutflow'].every(name=>amount(value[name]))
    || !Array.isArray(value.scheduledRows) || !Array.isArray(value.buckets) || !Array.isArray(value.unscheduledCredits))return false;
  const expected=new Map(),credits=new Map();let inflow=0n,outflow=0n,overdueIn=0n,overdueOut=0n,outsideIn=0n,outsideOut=0n;
  for(const doc of value.sourceSnapshot.documents){
    const row=expectedRow(value.sourceSnapshot,doc,referenceDate),remaining=cents(row.outstanding);if(row.status!=='posted' || remaining===0n)continue;
    if(remaining<0n){credits.set(doc.id,{documentId:doc.id,number:doc.number,kind:doc.kind,partyId:doc.partyId,direction:doc.kind==='sale'?'outflow':'inflow',amount:decimal(-remaining),journalId:doc.journalId});continue;}
    const projectionDate=doc.dueDate<referenceDate?referenceDate:doc.dueDate,direction=doc.kind==='sale'?'inflow':'outflow';
    if(projectionDate>horizonEnd){if(direction==='inflow')outsideIn+=remaining;else outsideOut+=remaining;continue;}
    expected.set(doc.id,{documentId:doc.id,number:doc.number,kind:doc.kind,partyId:doc.partyId,dueDate:doc.dueDate,projectionDate,overdueDays:row.overdueDays,direction,amount:row.outstanding,journalId:doc.journalId});
    if(direction==='inflow'){inflow+=remaining;if(row.dueStatus==='overdue')overdueIn+=remaining;}else{outflow+=remaining;if(row.dueStatus==='overdue')overdueOut+=remaining;}
  }
  if(value.scheduledRows.length!==expected.size || new Set(value.scheduledRows.map(row=>row.documentId)).size!==expected.size || value.unscheduledCredits.length!==credits.size || new Set(value.unscheduledCredits.map(row=>row.documentId)).size!==credits.size)return false;
  for(const row of value.scheduledRows){const known=expected.get(row.documentId);if(!keys(row,['documentId','number','kind','partyId','partyName','dueDate','projectionDate','overdueDays','direction','amount','journalId']) || !humanText(row.partyName) || !known || !witness.parties.some(party=>party.id===row.partyId && party.name===row.partyName) || !Object.keys(known).every(name=>row[name]===known[name]))return false;}
  for(const row of value.unscheduledCredits){const known=credits.get(row.documentId);if(!keys(row,['documentId','number','kind','partyId','partyName','direction','amount','journalId']) || !humanText(row.partyName) || !known || !witness.parties.some(party=>party.id===row.partyId && party.name===row.partyName) || !Object.keys(known).every(name=>row[name]===known[name]))return false;}
  const opening=value.sourceSnapshot.ledger.rows.filter(row=>row.cashAccountId!==null).reduce((sum,row)=>sum+cents(row.debit)-cents(row.credit),0n),dates=[...new Set(value.scheduledRows.map(row=>row.projectionDate))].sort();
  if(value.buckets.length!==dates.length)return false;let cumulative=opening;
  for(let index=0;index<dates.length;index++){
    const bucket=value.buckets[index],rows=value.scheduledRows.filter(row=>row.projectionDate===dates[index]);
    const incoming=rows.filter(row=>row.direction==='inflow').reduce((sum,row)=>sum+cents(row.amount),0n),outgoing=rows.filter(row=>row.direction==='outflow').reduce((sum,row)=>sum+cents(row.amount),0n);cumulative+=incoming-outgoing;
    if(!keys(bucket,['date','inflow','outflow','net','cumulativeBalance','documentIds']) || bucket.date!==dates[index] || bucket.inflow!==decimal(incoming) || bucket.outflow!==decimal(outgoing) || bucket.net!==decimal(incoming-outgoing) || bucket.cumulativeBalance!==decimal(cumulative)
      || !Array.isArray(bucket.documentIds) || new Set(bucket.documentIds).size!==rows.length || bucket.documentIds.length!==rows.length || bucket.documentIds.some(id=>!rows.some(row=>row.documentId===id)))return false;
  }
  return value.openingBalance===decimal(opening) && value.forecastInflow===decimal(inflow) && value.forecastOutflow===decimal(outflow) && value.closingBalance===decimal(opening+inflow-outflow)
    && value.overdueInflow===decimal(overdueIn) && value.overdueOutflow===decimal(overdueOut) && value.outsideHorizonInflow===decimal(outsideIn) && value.outsideHorizonOutflow===decimal(outsideOut) && await reportHashValid(value);
}
export function validateCashflowPair(list,flow){
  if(!list || !flow || list.companyId!==flow.companyId || list.asOf!==flow.asOf || list.referenceDate!==flow.referenceDate || !equal(list.sourceSnapshot,flow.sourceSnapshot))throw invalid(null,'Cash-flow and settlement report sources differ');
  for(const row of [...flow.scheduledRows,...flow.unscheduledCredits]){const source=list.rows.find(item=>item.documentId===row.documentId);if(!source || !['number','kind','partyId','partyName','journalId'].every(name=>source[name]===row[name]))throw invalid(null,'Cash-flow source names differ');}
  return true;
}
function invalid(key,detail){return Object.assign(new Error(key?'Tahsilat / ödeme yanıtı doğrulanamadı. İşlem gerçekleşmiş olabilir; aynı formu değiştirmeden yeniden gönderin. Aynı işlem anahtarı korunur.':'Nakit akışı verisi doğrulanamadı. Veriler gösterilmedi; yeniden yükleyin.'),{code:key?'AMBIGUOUS_RESPONSE':'INVALID_RESPONSE',ambiguous:Boolean(key),detail});}
export const cashflowPath=(path,{method='GET',body}={})=>/^\/api\/companies\/[^/]+\/(?:settlement-list|cash-flow|settlement-preview)(?:\?|$)/.test(path)
  || method==='POST' && object(body) && Object.hasOwn(body,'expectedSnapshot') && /^\/api\/companies\/[^/]+\/payments(?:\?|$)/.test(path);
export const cashflowErrorMessage=error=>({PAYMENT_SOURCE_CHANGED:'Kaynak belgenin ödeme veya iade hareketleri değişti. Bu görüntüyle işlem oluşturulmadı. Önizlemeyi yenileyin, kalan tutarı inceleyin ve formu yeniden doldurun.',CASHFLOW_SOURCE_TOO_LARGE:'Yerel kurulum bu rapor için desteklenen veri boyutunu aşıyor. Rapor oluşturulmadı.',CREDIT_BALANCE:'Bu kaynakta pozitif açık tutar yerine iade bakiyesi var. İade kaynaklarını inceleyin.',SOURCE_REVERSED:'Kaynak belge ters kaydedilmiş. Tahsilat / ödeme oluşturulamaz.',OVERPAYMENT:'Tutar kaynak belgenin güncel açık tutarını aşıyor.'}[error?.code] || error?.message);
export async function validateCashflowOutcome(path,value,context={}){
  const {method='GET',body,key,expectedActor,expectedSettlementPreview,expectedCashflowSources}=context,url=new URL(path,'http://localhost'),match=url.pathname.match(/^\/api\/companies\/([^/]+)\/(settlement-list|cash-flow|settlement-preview|payments)$/);let valid=false;
  if(match){
    const companyId=decodeURIComponent(match[1]),resource=match[2];
    const allowed=resource==='settlement-preview'?['documentId']:resource==='cash-flow'?['asOf','referenceDate','horizonEnd']:resource==='settlement-list'?['asOf','referenceDate']:[];
    if([...url.searchParams.keys()].some((name,index,names)=>!allowed.includes(name) || names.indexOf(name)!==index))throw invalid(key,'Unexpected or repeated cash-flow parameter');
    if(method==='GET' && resource==='settlement-preview' && text(url.searchParams.get('documentId')))valid=await previewValid(value,companyId,url.searchParams.get('documentId'),expectedCashflowSources);
    else if(method==='GET' && ['settlement-list','cash-flow'].includes(resource)){
      const asOf=url.searchParams.get('asOf'),referenceDate=url.searchParams.get('referenceDate') || asOf;
      if(date(asOf) && date(referenceDate) && referenceDate>=asOf)valid=resource==='settlement-list'?await listValid(value,companyId,asOf,referenceDate,expectedCashflowSources):await flowValid(value,companyId,asOf,referenceDate,url.searchParams.get('horizonEnd'),expectedCashflowSources);
    }else if(method==='POST' && resource==='payments'){
      validateOutcome(path,value,context);
      const preview=expectedSettlementPreview,normalized=normalizeSettlementAmount(body?.amount);
      valid=keys(value,['id','number','kind','documentId','cashAccountId','date','amount','status','currentStatus','journalId','reversalJournalId','reversalDate','reversalReason','currency'])
        && expectedActor?.active===true && ['admin','accountant'].includes(expectedActor.role) && Array.isArray(expectedActor.companyIds) && expectedActor.companyIds.includes(companyId) && object(preview) && preview.companyId===companyId && preview.canPostPayment===true
        && await previewValid(preview,companyId,body?.documentId,expectedCashflowSources) && preview.snapshotId===body?.expectedSnapshot && normalized!==null && cents(normalized)>0n && cents(normalized)<=cents(preview.document.outstanding)
        && value.documentId===preview.document.documentId && value.kind===(preview.document.kind==='sale'?'receipt':'payment') && value.cashAccountId===body.cashAccountId
        && value.date===body.date && value.amount===normalized && value.number===body.number.trim() && value.currency==='TRY' && value.status==='posted' && value.currentStatus==='posted'
        && ['reversalJournalId','reversalDate','reversalReason'].every(name=>value[name]===null);
    }
  }
  if(!valid)throw invalid(key,'Unexpected cash-flow or guarded payment outcome');return value;
}
export async function parseCashflowResponse(response,context){
  let value;try{value=JSON.parse(await response.text());}catch{if(response.ok)throw invalid(context.key,'Invalid JSON response');}
  if(!response.ok){const error=new Error(value?.message || value?.error?.message || 'Nakit akışı veya tahsilat / ödeme işlemi tamamlanamadı.');error.status=response.status;error.code=value?.code || value?.error?.code || 'HTTP_ERROR';throw error;}
  if(!/^application\/json(?:\s*;|$)/i.test(response.headers.get('content-type') || ''))throw invalid(context.key,'Unexpected content type');
  return validateCashflowOutcome(context.path,value,context);
}
export function normalizeSettlementAmount(value){
  if(typeof value!=='string' || value.length>64 || !/^\d+(?:\.\d{1,2})?$/.test(value.trim()))return null;
  const [whole,fraction='']=value.trim().split('.');return decimal(BigInt(whole)*100n+BigInt(fraction.padEnd(2,'0')));
}
export function cashflowDates(asOf,referenceDate=null,horizonEnd=null){
  if(!date(asOf))return null;const reference=referenceDate || asOf;
  if(!date(reference) || reference<asOf)return null;
  const suggested=new Date(Math.min(Date.parse(reference+'T00:00:00.000Z')+90*86400000,Date.parse('9999-12-31T00:00:00.000Z'))).toISOString().slice(0,10),horizon=horizonEnd || suggested;
  return date(horizon) && horizon>=reference && days(reference,horizon)<=366?{asOf,referenceDate:reference,horizonEnd:horizon}:null;
}
const settlementLabel=value=>({open:'Açık tutar',settled:'Kapandı',credit:'İade bakiyesi',reversed:'Ters kayıt'}[value] || value);
const dueLabel=value=>({overdue:'Vadesi geçti',due:'Planlama gününde vadeli',future:'İleri vadeli',none:'Vade planına dahil değil'}[value] || value);
const badge=row=>`<span class="status ${row.settlementStatus==='open'?'status-green':row.settlementStatus==='credit'?'status-amber':'status-gray'}">${esc(settlementLabel(row.settlementStatus))}</span>`;
const detailButton=(row,label='Kaynak ve hareketler')=>`<button class="table-link" data-action="settlement-detail" data-id="${esc(row.documentId)}" data-testid="settlement-detail-${esc(row.documentId)}">${esc(label)}</button>`;
const paymentButton=(row,h)=>h.editable() && row.settlementStatus==='open'?`<button class="btn btn-primary btn-small" data-action="settlement-pay" data-id="${esc(row.documentId)}" data-testid="settlement-pay-${esc(row.documentId)}">${row.kind==='sale'?'Tahsilat kaydet':'Ödeme kaydet'}</button>`:'';
const refundButton=(row,h)=>h.editable() && h.refundAvailable(row.documentId)?`<button class="table-link" data-action="settlement-refund" data-id="${esc(row.documentId)}" data-testid="settlement-refund-${esc(row.documentId)}">İade kaynaklarını incele</button>`:'';
function dateFilter(model,h){
  const dates=model.dates;
  return `<form class="cashflow-filter" data-form="cashflow-filter" data-testid="cashflow-filter"><div class="cashflow-filter-fields">${h.field('Kaynakların finansal tarih kesimi','asOf',dates.asOf,{type:'date',readonly:true,id:'cashflow-as-of',test:'cashflow-as-of'})}${h.field('Planlama başlangıcı','referenceDate',dates.referenceDate,{type:'date',minDate:dates.asOf,id:'cashflow-reference-date',test:'cashflow-reference-date'})}${h.field('Planlama sonu','horizonEnd',dates.horizonEnd,{type:'date',minDate:dates.referenceDate,id:'cashflow-horizon-end',test:'cashflow-horizon-end'})}<button class="btn btn-primary" type="submit" data-testid="cashflow-apply">Planı göster</button></div><div class="hint">Kaynak tutarları yalnız finansal tarih kesimine kadar hesaplanır. Planlama başlangıcı bu tarihten önce olamaz; plan en çok 366 gün sürer. Geçmiş vadesi olan açık tutarlar başlangıç gününe taşınır. Varsayılan görünüm 13 haftadır.</div>${h.formError()}</form>`;
}
function trackingFilters(model,h){
  const parties=[...new Map(model.list.rows.map(row=>[row.partyId,row.partyName])).entries()].sort((a,b)=>a[1].localeCompare(b[1],'tr'));
  return `<form class="settlement-filter" data-form="settlement-filter" data-testid="settlement-filter" data-snapshot="${esc(model.list.snapshotId)}" data-as-of="${esc(model.list.asOf)}" data-reference-date="${esc(model.list.referenceDate)}">${h.select('Belge türü','kind',[h.option('all','Tüm satış ve alışlar',model.kind),h.option('sale','Satış / tahsilat',model.kind),h.option('purchase','Alış / ödeme',model.kind)].join(''),{id:'settlement-kind',test:'settlement-kind'})}${h.select('Cari hesap','partyId',h.option('all','Tüm cari hesaplar',model.partyId)+parties.map(([id,name])=>h.option(id,name,model.partyId)).join(''),{id:'settlement-party',test:'settlement-party'})}${h.select('Takip durumu','status',[['all','Tüm durumlar'],['open','Pozitif açık tutar'],['overdue','Vadesi geçmiş açık tutar'],['due','Başlangıç gününde vadeli'],['future','İleri vadeli açık tutar'],['credit','İade bakiyesi'],['settled','Kapanmış'],['reversed','Ters kayıt']].map(([key,label])=>h.option(key,label,model.status)).join(''),{id:'settlement-status',test:'settlement-status'})}</form>`;
}
function trackingRows(model,h){
  return model.list.rows.filter(row=>(model.kind==='all' || row.kind===model.kind) && (model.partyId==='all' || row.partyId===model.partyId)
    && (model.status==='all' || (['overdue','due','future'].includes(model.status)?row.dueStatus===model.status:row.settlementStatus===model.status))).map(row=>
    `<tr data-testid="settlement-row-${esc(row.documentId)}" data-due-status="${esc(row.dueStatus)}" data-settlement-status="${esc(row.settlementStatus)}"><td>${detailButton(row,row.number)}<div class="cell-secondary">${row.kind==='sale'?'Satış':'Alış'} · ${h.date(row.date)}</div></td><td class="cell-primary">${esc(row.partyName)}</td><td><span data-testid="settlement-due-date-${esc(row.documentId)}">${h.date(row.dueDate)}</span><div class="settlement-status-copy">${esc(dueLabel(row.dueStatus))}${row.overdueDays?' · '+esc(row.overdueDays)+' gün':''}</div></td><td class="num money">${h.money(row.total)}<div class="settlement-source-amount">Ödenen ${h.money(row.paidAmount)}</div></td><td class="num money" data-testid="settlement-outstanding-${esc(row.documentId)}">${h.money(row.outstanding)}</td><td>${badge(row)}</td><td><div class="settlement-row-actions">${paymentButton(row,h)}${row.settlementStatus==='credit'?refundButton(row,h):''}</div></td></tr>`);
}
export function renderSettlementTracking({cashflow:model},h){
  const totals=model.list.totals;
  return dateFilter(model,h)+`<div class="settlement-totals" data-testid="settlement-totals"><div><span>Şirket geneli: Satışlardan açık alacak</span><strong>${h.money(totals.receivables)} TRY</strong></div><div><span>Şirket geneli: Alışlardan açık borç</span><strong>${h.money(totals.payables)} TRY</strong></div><div><span>Şirket geneli: Müşteriye iade bakiyesi</span><strong>${h.money(totals.customerCredits)} TRY</strong></div><div><span>Şirket geneli: Tedarikçiden iade alacağı</span><strong>${h.money(totals.supplierCredits)} TRY</strong></div></div>`+trackingFilters(model,h)
    +h.card('Kaynaklara bağlı tahsilat / ödeme takibi',`${model.list.asOf} tarih kesimi · ${model.list.referenceDate} planlama başlangıcı · Tutarlar TRY`,h.table(['Kaynak belge','Cari hesap','Vade',{label:'Toplam / ödenen',num:true},{label:'Kalan tutar',num:true},'Durum','İşlem'],trackingRows(model,h),'settlement-table','Bu filtreye uygun kayıt yok','Filtreyi değiştirerek kaynak belgelerin tahsilat, ödeme ve iade hareketlerini inceleyebilirsiniz.'))
    +renderAgingSection(model.list,h);
}
export function renderCashflowPage({cashflow:model},h){
  const flow=model.flow;
  const summary=`<div class="cashflow-summary" data-testid="cashflow-summary" data-snapshot="${esc(flow.snapshotId)}" data-as-of="${esc(flow.asOf)}" data-reference-date="${esc(flow.referenceDate)}" data-horizon-end="${esc(flow.horizonEnd)}">${[['opening','Kesimdeki kasa / banka',flow.openingBalance],['inflow','Planlanan tahsilat',flow.forecastInflow],['outflow','Planlanan ödeme',flow.forecastOutflow],['closing','Plan sonu tahmini nakit',flow.closingBalance]].map(([key,label,value])=>`<div class="${key==='closing'?'cashflow-projected':''}"><span>${esc(label)}</span><strong data-testid="cashflow-${key}">${h.money(value)} TRY</strong></div>`).join('')}</div>`;
  const buckets=h.table(['Plan günü',{label:'Tahsilat',num:true},{label:'Ödeme',num:true},{label:'Net hareket',num:true},{label:'Tahmini nakit',num:true},'Kaynaklar'],flow.buckets.map(bucket=>`<tr data-testid="cashflow-bucket-${esc(bucket.date)}"><td>${h.date(bucket.date)}</td><td class="num money cashflow-incoming">${h.money(bucket.inflow)}</td><td class="num money cashflow-outgoing">${h.money(bucket.outflow)}</td><td class="num money">${h.money(bucket.net)}</td><td class="num money">${h.money(bucket.cumulativeBalance)}</td><td>${bucket.documentIds.map(id=>detailButton(model.list.rows.find(row=>row.documentId===id))).join('<br>')}</td></tr>`),'cashflow-buckets','Bu plan aralığında açık vade yok','Kaynak belgeler ve plan dışı tutarlar aşağıdaki takip görünümünde korunur.');
  const meta=`<div class="cashflow-meta">Vadesi geçmiş açık alacak: <strong data-testid="cashflow-overdue-inflow">${h.money(flow.overdueInflow)} TRY</strong> · Vadesi geçmiş açık borç: <strong data-testid="cashflow-overdue-outflow">${h.money(flow.overdueOutflow)} TRY</strong><br>Plan sonrasındaki alacak: <strong data-testid="cashflow-outside-inflow">${h.money(flow.outsideHorizonInflow)} TRY</strong> · Plan sonrasındaki borç: <strong data-testid="cashflow-outside-outflow">${h.money(flow.outsideHorizonOutflow)} TRY</strong></div>`;
  const credits=flow.unscheduledCredits.length?`<section class="cashflow-needs-refund" data-testid="cashflow-needs-refund"><strong>İade bakiyeleri için ayrı kaynak incelemesi gerekir</strong><p>Negatif fatura bakiyeleri vade takvimine eklenmez. Aşağıdaki tutarlar müşteriye iade borcu veya tedarikçiden iade alacağıdır; tarih ve uygun ticari iade kaynağı ayrıca seçilir.</p>${h.table(['Kaynak belge','Cari hesap','Yön',{label:'İade bakiyesi',num:true},'Kaynak işlemi'],flow.unscheduledCredits.map(row=>`<tr><td>${detailButton(row,row.number)}</td><td>${esc(row.partyName)}</td><td>${row.direction==='outflow'?'Müşteriye çıkış':'Tedarikçiden giriş'}</td><td class="num money">${h.money(row.amount)}</td><td>${refundButton(row,h)}</td></tr>`),'cashflow-credit-sources')}</section>`:'';
  return h.heading('Vadeli nakit akışı','Belge vadeleri ve kaynaklara bağlı kalan tutarlarla 13 haftalık nakit görünümü.')+h.scopeForm()+h.readonly()+`<div class="cashflow-policy"><strong>Kaynak kesimi ve nakit planı ayrı tarihlerdir</strong><p>Bu plan, kesinleşmiş kaynakların vade tarihinde kapandığını varsayar. Kesimdeki kasa / banka bakiyesi başlangıçtır; açık satışlar giriş, açık alışlar çıkıştır. Yeni fiş veya ödeme talimatı oluşturmaz. Plan dışı tutarlar ve tarihsiz iade bakiyeleri ayrı görünür.</p></div>`+dateFilter(model,h)+summary+h.card('Vade günlerine göre nakit planı',`${flow.asOf} kaynak kesimi · ${flow.referenceDate} — ${flow.horizonEnd} plan aralığı · TRY`,meta+buckets)+`<div class="cashflow-section">${credits}${h.card('Kaynaklara bağlı açık tutarlar','Her belgeyi ve onu değiştiren ödeme, ticari iade, kasa iadesi ve ters kayıtları inceleyin.',trackingFilters(model,h)+h.table(['Kaynak belge','Cari hesap','Vade',{label:'Toplam / ödenen',num:true},{label:'Kalan tutar',num:true},'Durum','İşlem'],trackingRows(model,h),'settlement-table','Bu filtreye uygun kayıt yok','Takip filtrelerini değiştirin.'))}</div><div class="section-gap">${h.foot()}</div>`;
}
const sourceLabel=value=>({document:'Fatura',payment:'Tahsilat / ödeme','stock-movement':'Ticari iade',refund:'Kaynak bağlı kasa iadesi'}[value] || value);
function sourceHistory(row,snapshot,h){
  const sources=[[snapshot.documents.find(item=>item.id===row.documentId),'document'],...snapshot.payments.filter(item=>item.documentId===row.documentId).map(item=>[item,'payment']),...snapshot.returns.filter(item=>item.documentId===row.documentId).map(item=>[item,'stock-movement']),...snapshot.refunds.filter(item=>item.documentId===row.documentId).map(item=>[item,'refund'])].sort((a,b)=>a[0].date.localeCompare(b[0].date) || a[0].id.localeCompare(b[0].id));
  const controls=(item,type,journalId,{inverse=false}={})=>{
    const sourceId=inverse && type==='stock-movement'?item.reversalMovementId:item.id,sourceType=inverse && type!=='stock-movement'?type+'-reversal':type;
    const attrs=`data-id="${esc(sourceId)}" data-kind="${esc(sourceType)}" data-journal-id="${esc(journalId)}" data-as-of="${esc(snapshot.asOf || '')}"`;
    return journalId?`<button class="table-link" data-action="settlement-journal" ${attrs} data-testid="settlement-journal-${esc(journalId)}">${inverse?'Ters kayıt fişi':'Yevmiye fişi'} ${h.icon('arrow')}</button>`:'<span class="muted">Finansal fiş yok</span>';
  };
  return h.table(['Kaynak tarihi','Kaynak işlem',{label:'Kaynak tutarı',num:true},'Kesimdeki durum','Fiş bağlantıları'],sources.map(([item,type])=>{
    const attrs=`data-id="${esc(item.id)}" data-kind="${esc(type)}" data-journal-id="${esc(item.journalId || '')}" data-as-of="${esc(snapshot.asOf || '')}"`;
    return `<tr><td>${h.date(item.date)}</td><td><button class="table-link" data-action="settlement-source" ${attrs} data-testid="settlement-source-${esc(item.id)}">${esc(item.number || sourceLabel(type))}</button><div class="cell-secondary">${esc(sourceLabel(type))}</div></td><td class="num money">${h.money(item.total || item.amount || item.creditTotal)}</td><td>${h.status(item.status)}${item.reversalDate?`<div class="cell-secondary">Ters kayıt ${h.date(item.reversalDate)}</div>`:''}</td><td>${controls(item,type,item.journalId)}${item.reversalJournalId?'<br>'+controls(item,type,item.reversalJournalId,{inverse:true}):''}</td></tr>`;
  }),'settlement-source-history','Kaynak hareketi yok','Kaynak görüntüsünü yenileyin.');
}
function budget(row,h){return `<div class="settlement-budget"><strong>${row.kind==='sale'?'Satış / tahsilat':'Alış / ödeme'} · ${esc(row.number)}</strong><div>Fatura toplamı ${h.money(row.total)} TRY · Etkin tahsilat / ödeme ${h.money(row.paidAmount)} TRY</div><div>Ticari iade kredisi ${h.money(row.commercialReturnCredit)} TRY · Etkin kasa iadesi ${h.money(row.refundedAmount)} TRY</div><div>Kalan tutar: <strong class="money">${h.money(row.outstanding)} TRY</strong></div><p>Kalan tutar = fatura toplamı − etkin tahsilat / ödeme − etkin ticari iade kredisi + etkin kasa iadesi. Ters kaydedilmiş faturanın kalan tutarı sıfırdır.</p></div>`;}
export function settlementDetailBody(row,list,h){
  return `<div data-testid="settlement-detail" data-document-id="${esc(row.documentId)}"><div class="dialog-scope">${esc(list.asOf)} tarihine kadar (dahil) · ${esc(list.referenceDate)} planlama başlangıcı · TRY</div><div class="detail-grid">${h.detailItem('Cari hesap',row.partyName)}${h.detailItem('Belge tarihi',row.date)}${h.detailItem('Vade tarihi',row.dueDate)}${h.detailItem('Takip durumu',settlementLabel(row.settlementStatus))}${h.detailItem('Vade durumu',dueLabel(row.dueStatus))}${h.detailItem('Belge kimliği',row.documentId)}</div>${budget(row,h)}${sourceHistory(row,list.sourceSnapshot,h)}<div class="detail-toolbar">${paymentButton(row,h)}${row.settlementStatus==='credit'?refundButton(row,h):''}</div></div>`;
}
export function settlementPaymentBody(preview,h,{today}={}){
  const row=preview.document;
  const warning=preview.canPostPayment?'':`<div class="target-unavailable" role="status" data-testid="settlement-payment-unavailable"><strong>Bu kaynak için pozitif açık tahsilat / ödeme tutarı yok.</strong><p>${esc(settlementLabel(row.settlementStatus))}. Başka bir belge seçilmedi. Kaynak hareketlerini inceleyin.</p></div>`;
  const form=preview.canPostPayment && h.editable()?`<form class="settlement-payment-form" data-form="settlement-payment" data-testid="settlement-payment-form" data-document-id="${esc(row.documentId)}" data-snapshot="${esc(preview.snapshotId)}">${h.select('Yerel kasa / banka alt hesabı','cashAccountId',h.option('','Hesap seçin','')+h.data()['cash-accounts'].map(item=>h.option(item.id,item.name+' · '+item.balance+' TRY')).join(''),{id:'settlement-payment-cash-account',test:'settlement-payment-cash-account'})}${h.field('Tahsilat / ödeme tarihi','date',today,{type:'date',minDate:row.date,id:'settlement-payment-date',test:'settlement-payment-date'})}${h.field('Tahsilat / ödeme tutarı (TRY)','amount',row.outstanding,{decimal:true,id:'settlement-payment-amount',test:'settlement-payment-amount',hint:'Kısmi tutar girebilirsiniz. En çok iki ondalık ve nokta ayıracı; açık tutar aşılamaz.'})}${h.field('İşlem numarası','number','',{max:80,id:'settlement-payment-number',test:'settlement-payment-number'})}${h.formError()}<button class="btn btn-primary full-width" type="submit" data-testid="settlement-payment-submit">${row.kind==='sale'?'Tahsilatı':'Ödemeyi'} yerel deftere kaydet</button><p class="form-note">Bu işlem yalnız kaynak bağlı yerel kayıt oluşturur. Belgenin ödeme / iade kaynakları değişirse mevcut önizleme reddedilir. İşlem tarihi ve kapalı dönem ayrıca sunucuda kontrol edilir.</p></form>`:'';
  return `<div data-testid="settlement-payment-preview" data-document-id="${esc(row.documentId)}"><div class="dialog-scope">Güncel işlem önizlemesi · Tüm kesinleşmiş finansal tarihler · TRY. Bu tutarlar vade raporunun tarih kesiminden ayrı olarak, seçilen belgenin güncel ödeme ve iade kaynaklarından hesaplanır.</div>${budget(row,h)}${warning}${form}<div class="detail-toolbar"><button class="btn btn-secondary btn-small" type="button" data-action="settlement-pay" data-id="${esc(row.documentId)}" data-testid="settlement-payment-refresh">Önizlemeyi yenile</button></div>${sourceHistory(row,preview.sourceSnapshot,h)}</div>`;
}
