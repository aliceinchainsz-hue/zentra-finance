import { createHash } from 'node:crypto';
import { formatFixed } from './money.mjs';
import { CASH_COMPARISON_TRANSPORT, encodeCashComparisonGraph, cashComparisonGraphStable, cashComparisonGraphCanonical } from '../../public/cash-comparison-graph.mjs';

export const CASH_COMPARISON_RULE_VERSION='CASH-COMPARISON-SOURCE-v1';
export const CASH_COMPARISON_KEYS=Object.freeze({
  top:Object.freeze(['companyId','asOf','actualAsOf','windowStart','horizonEnd','currency','ruleVersion','plan','actual','totals','events','documents','buckets','snapshotId','generatedAt']),
  totals:Object.freeze(['openingBalance','plannedToDateInflow','plannedToDateOutflow','plannedToDateNet','plannedHorizonInflow','plannedHorizonOutflow','plannedHorizonNet','actualInflow','actualOutflow','actualNet','matchedInflow','matchedOutflow','matchedNet','outsideInflow','outsideOutflow','outsideNet','plannedToDateClosingBalance','plannedHorizonClosingBalance','actualClosingBalance','closingDifference','neutralEventCount']),
  event:Object.freeze(['journalId','date','sourceType','sourceId','reversalOf','documentId','direction','amount','cashNet','category','cashAccountIds','cashRows']),
  document:Object.freeze(['documentId','number','kind','partyId','partyName','category','baseline','actual','plannedAmount','plannedDate','plannedToDateAmount','actualInflow','actualOutflow','actualNet','commercialCreditChange','statusChanged','nonCashChanged','eventIds']),
  bucket:Object.freeze(['date','observed','plannedInflow','plannedOutflow','plannedNet','actualInflow','actualOutflow','actualNet','variance','plannedClosingBalance','actualClosingBalance','closingDifference','eventIds']),
});
const DAY=86400000;
const midnight=value=>Date.parse(`${value}T00:00:00.000Z`);
const lexical=(a,b)=>a<b?-1:a>b?1:0;
const absolute=value=>value<0n?-value:value;

/** A read-only comparison of existing reports and immutable cash journal legs. */
export function cashComparisonMethods({date,fail,now,canonical}) {
  return {
    _cashComparisonParams(params) {
      const fields=['asOf','actualAsOf','horizonEnd'],graph=params!==null&&typeof params==='object'&&Object.hasOwn(params,'transport');
      if(graph)fields.push('transport');
      if(!params||typeof params!=='object'||Array.isArray(params)||Object.getPrototypeOf(params)!==Object.prototype||Object.keys(params).length!==fields.length||!fields.every(field=>Object.hasOwn(params,field))||graph&&params.transport!==CASH_COMPARISON_TRANSPORT)fail('VALIDATION','Cash comparison requires asOf, actualAsOf, horizonEnd and optionally transport=source-graph-v2.');
      const asOf=date(params.asOf,'asOf'),actualAsOf=date(params.actualAsOf,'actualAsOf'),horizonEnd=date(params.horizonEnd,'horizonEnd');
      if(asOf==='9999-12-31')fail('VALIDATION','The baseline date must permit a following calendar day.');
      const windowStart=new Date(midnight(asOf)+DAY).toISOString().slice(0,10);
      if(actualAsOf<asOf||horizonEnd<windowStart||horizonEnd<actualAsOf||(midnight(horizonEnd)-midnight(windowStart))/DAY>366)fail('VALIDATION','Comparison dates must form a valid observation window and a horizon within 366 days.');
      return {asOf,actualAsOf,windowStart,horizonEnd,...(graph?{transport:CASH_COMPARISON_TRANSPORT}:{})};
    },
    _cashComparisonSnapshot(report) {
      // Reserve the final digest field before hashing the complete compound DTO.
      this._cashflowSize({...report,snapshotId:'0'.repeat(64)});
      const {generatedAt:topTime,snapshotId:previousSnapshot,...stable}=report;
      const {generatedAt:planTime,...plan}=report.plan;
      const {generatedAt:actualTime,...actual}=report.actual;
      const snapshotId=createHash('sha256').update(canonical({...stable,plan,actual})).digest('hex');
      return {...report,snapshotId};
    },
    _cashComparisonGraphSnapshot(report) {
      let graph;try{graph=encodeCashComparisonGraph(report);}catch(error){
        if(['Graph reference count exceeds bound','Graph record count exceeds bound'].includes(error.detail))fail('CASHFLOW_SOURCE_TOO_LARGE','Cash comparison graph exceeds the supported record/reference budget.',413);
        throw error;
      }
      // The explicit v2 wire, including the digest placeholder, owns the same
      // final 16 MiB limit. No expanded v1 outer JSON is constructed or hashed.
      this._cashflowSize(graph);
      const snapshotId=createHash('sha256').update(cashComparisonGraphCanonical(cashComparisonGraphStable(graph))).digest('hex');
      return {...graph,snapshotId};
    },
    _cashComparison(c,params) {
      const {asOf,actualAsOf,windowStart,horizonEnd,transport}=this._cashComparisonParams(params);
      // The authorized service read already owns one snapshot transaction.
      // These helpers retain the existing global/scoped source preflight,
      // integrity checks, exact arithmetic and source identities.
      const plan=this._cashflowReport(c,{asOf,referenceDate:windowStart,horizonEnd});
      const actual=this._settlementList(c,{asOf:actualAsOf,referenceDate:actualAsOf});
      if(transport===undefined)this._cashflowSize({plan,actual});
      const cents=value=>this._cashflowCents(value);
      const baselineDocuments=new Map(plan.sourceSnapshot.documents.map(document=>[document.id,document]));
      const actualRows=new Map(actual.rows.map(row=>[row.documentId,row]));
      const plannedDocuments=new Map(plan.scheduledRows.map(row=>[row.documentId,row]));
      // Derive baseline rows with the same existing settlement semantics, without
      // another read transaction or another copy of the company source graph.
      const baselineRows=new Map();
      const baselinePaid=new Map(),baselineCredit=new Map(),baselineRefunded=new Map(),baselineRefs=new Map();
      for(const source of plan.sourceSnapshot.documents)baselineRefs.set(source.id,[{sourceType:'document',sourceId:source.id,journalId:source.journalId,reversalJournalId:source.reversalJournalId}]);
      for(const [sources,map,amountKey,sourceType] of [[plan.sourceSnapshot.payments,baselinePaid,'amount','payment'],[plan.sourceSnapshot.returns,baselineCredit,'creditTotal','stock-movement'],[plan.sourceSnapshot.refunds,baselineRefunded,'amount','refund']])for(const source of sources) {
        if(source.status==='posted')map.set(source.documentId,(map.get(source.documentId)??0n)+cents(source[amountKey]));
        baselineRefs.get(source.documentId).push({sourceType,sourceId:source.id,journalId:source.journalId,reversalJournalId:source.reversalJournalId});
      }
      for(const source of plan.sourceSnapshot.documents) {
        const current=actualRows.get(source.id);
        if(!current)fail('INTEGRITY_FAILED','A baseline document is absent from the later source cutoff.',409);
        const paid=baselinePaid.get(source.id)??0n,credit=baselineCredit.get(source.id)??0n,refunded=baselineRefunded.get(source.id)??0n,outstanding=source.status==='reversed'?0n:cents(source.total)-paid-credit+refunded;
        const settlementStatus=source.status==='reversed'?'reversed':outstanding>0n?'open':outstanding<0n?'credit':'settled';
        const dueStatus=settlementStatus!=='open'?'none':source.dueDate<windowStart?'overdue':source.dueDate===windowStart?'due':'future';
        baselineRows.set(source.id,{documentId:source.id,number:source.number,kind:source.kind,partyId:source.partyId,partyName:current.partyName,date:source.date,dueDate:source.dueDate,total:source.total,paidAmount:formatFixed(paid),commercialReturnCredit:formatFixed(credit),refundedAmount:formatFixed(refunded),outstanding:formatFixed(outstanding),status:source.status,settlementStatus,dueStatus,overdueDays:dueStatus==='overdue'?(midnight(windowStart)-midnight(source.dueDate))/DAY:0,journalId:source.journalId,reversalJournalId:source.reversalJournalId,reversalDate:source.reversalDate,sourceRefs:baselineRefs.get(source.id)});
      }
      const category=documentId=>documentId===null?'other-cash':plannedDocuments.has(documentId)?'planned-document':baselineDocuments.has(documentId)?'known-unplanned-document':'new-document';
      const journalDocuments=new Map();
      for(const source of actual.sourceSnapshot.documents) {
        journalDocuments.set(source.journalId,source.id);
        if(source.reversalJournalId!==null)journalDocuments.set(source.reversalJournalId,source.id);
      }
      for(const sources of [actual.sourceSnapshot.payments,actual.sourceSnapshot.returns,actual.sourceSnapshot.refunds])for(const source of sources) {
        if(source.journalId!==null)journalDocuments.set(source.journalId,source.documentId);
        if(source.reversalJournalId!==null)journalDocuments.set(source.reversalJournalId,source.documentId);
      }
      const baselineCash=new Map(),actualCash=new Map(),windowCash=new Map(),groups=new Map();
      const cashAdd=(map,row)=>map.set(row.cashAccountId,(map.get(row.cashAccountId)??0n)+cents(row.debit)-cents(row.credit));
      for(const row of plan.sourceSnapshot.ledger.rows)if(row.cashAccountId!==null)cashAdd(baselineCash,row);
      for(const row of actual.sourceSnapshot.ledger.rows)if(row.cashAccountId!==null) {
        cashAdd(actualCash,row);
        if(row.date<=asOf||row.date>actualAsOf)continue;
        cashAdd(windowCash,row);
        const group=groups.get(row.journalId)??{first:row,rows:[],net:0n};
        if(['date','sourceType','sourceId','reversalOf','journalNumber','sourceAuditId'].some(field=>row[field]!==group.first[field]))fail('INTEGRITY_FAILED','Cash journal metadata is inconsistent.',409);
        group.rows.push(row);group.net+=cents(row.debit)-cents(row.credit);groups.set(row.journalId,group);
      }
      for(const cashId of new Set([...baselineCash.keys(),...actualCash.keys(),...windowCash.keys()]))if((actualCash.get(cashId)??0n)-(baselineCash.get(cashId)??0n)!==(windowCash.get(cashId)??0n))fail('INTEGRITY_FAILED','Cash-account cutoffs do not reconcile to interval source rows.',409);
      const events=[...groups.entries()].map(([journalId,group])=>{
        const documentId=journalDocuments.get(journalId)??null;
        return {journalId,date:group.first.date,sourceType:group.first.sourceType,sourceId:group.first.sourceId,reversalOf:group.first.reversalOf,documentId,direction:group.net>0n?'inflow':group.net<0n?'outflow':'neutral',amount:formatFixed(absolute(group.net)),cashNet:formatFixed(group.net),category:category(documentId),cashAccountIds:[...new Set(group.rows.map(row=>row.cashAccountId))].sort(lexical),cashRows:group.rows.sort((a,b)=>a.lineNo-b.lineNo||lexical(a.id,b.id))};
      }).sort((a,b)=>lexical(a.date,b.date)||lexical(a.journalId,b.journalId));
      const eventsByDate=new Map(),eventsByDocument=new Map();
      let actualInflow=0n,actualOutflow=0n,matchedInflow=0n,matchedOutflow=0n,outsideInflow=0n,outsideOutflow=0n,neutralEventCount=0;
      for(const event of events) {
        const dayEvents=eventsByDate.get(event.date)??[];dayEvents.push(event);eventsByDate.set(event.date,dayEvents);
        if(event.documentId!==null){const documentEvents=eventsByDocument.get(event.documentId)??[];documentEvents.push(event);eventsByDocument.set(event.documentId,documentEvents);}
        const amount=cents(event.amount),matched=event.category==='planned-document';
        if(event.direction==='inflow'){actualInflow+=amount;if(matched)matchedInflow+=amount;else outsideInflow+=amount;}
        else if(event.direction==='outflow'){actualOutflow+=amount;if(matched)matchedOutflow+=amount;else outsideOutflow+=amount;}
        else neutralEventCount++;
      }
      const openingBalance=cents(plan.openingBalance),actualClosingBalance=[...actualCash.values()].reduce((sum,value)=>sum+value,0n),actualNet=actualInflow-actualOutflow;
      if(actualClosingBalance!==openingBalance+actualNet)fail('INTEGRITY_FAILED','Actual cash closing does not reconcile to the baseline and interval.',409);
      let plannedToDateInflow=0n,plannedToDateOutflow=0n;
      const plannedByDate=new Map();
      for(const bucket of plan.buckets) {
        plannedByDate.set(bucket.date,bucket);
        if(bucket.date<=actualAsOf){plannedToDateInflow+=cents(bucket.inflow);plannedToDateOutflow+=cents(bucket.outflow);}
      }
      const plannedToDateNet=plannedToDateInflow-plannedToDateOutflow,plannedHorizonInflow=cents(plan.forecastInflow),plannedHorizonOutflow=cents(plan.forecastOutflow),plannedHorizonNet=plannedHorizonInflow-plannedHorizonOutflow;
      const documents=actual.rows.map(row=>{
        const baseline=baselineRows.get(row.documentId)??null,planned=plannedDocuments.get(row.documentId),documentEvents=eventsByDocument.get(row.documentId)??[];
        let inflow=0n,outflow=0n;for(const event of documentEvents){if(event.direction==='inflow')inflow+=cents(event.amount);else if(event.direction==='outflow')outflow+=cents(event.amount);}
        const creditChange=cents(row.commercialReturnCredit)-(baseline===null?0n:cents(baseline.commercialReturnCredit)),statusChanged=baseline!==null&&baseline.status!==row.status;
        return {documentId:row.documentId,number:row.number,kind:row.kind,partyId:row.partyId,partyName:row.partyName,category:category(row.documentId),baseline,actual:row,plannedAmount:planned?.amount??'0.00',plannedDate:planned?.projectionDate??null,plannedToDateAmount:planned&&planned.projectionDate<=actualAsOf?planned.amount:'0.00',actualInflow:formatFixed(inflow),actualOutflow:formatFixed(outflow),actualNet:formatFixed(inflow-outflow),commercialCreditChange:formatFixed(creditChange),statusChanged,nonCashChanged:baseline===null||statusChanged||creditChange!==0n,eventIds:documentEvents.map(event=>event.journalId)};
      }).sort((a,b)=>lexical(a.documentId,b.documentId));
      const buckets=[];let plannedClosingBalance=openingBalance,observedClosingBalance=openingBalance;
      for(let time=midnight(windowStart);time<=midnight(horizonEnd);time+=DAY) {
        const bucketDate=new Date(time).toISOString().slice(0,10),planned=plannedByDate.get(bucketDate),dayEvents=eventsByDate.get(bucketDate)??[],observed=bucketDate<=actualAsOf;
        const plannedInflow=planned?cents(planned.inflow):0n,plannedOutflow=planned?cents(planned.outflow):0n,plannedNet=plannedInflow-plannedOutflow;
        let inflow=0n,outflow=0n;for(const event of dayEvents){if(event.direction==='inflow')inflow+=cents(event.amount);else if(event.direction==='outflow')outflow+=cents(event.amount);}
        const net=inflow-outflow;plannedClosingBalance+=plannedNet;if(observed)observedClosingBalance+=net;
        buckets.push({date:bucketDate,observed,plannedInflow:formatFixed(plannedInflow),plannedOutflow:formatFixed(plannedOutflow),plannedNet:formatFixed(plannedNet),actualInflow:observed?formatFixed(inflow):null,actualOutflow:observed?formatFixed(outflow):null,actualNet:observed?formatFixed(net):null,variance:observed?formatFixed(net-plannedNet):null,plannedClosingBalance:formatFixed(plannedClosingBalance),actualClosingBalance:observed?formatFixed(observedClosingBalance):null,closingDifference:observed?formatFixed(observedClosingBalance-plannedClosingBalance):null,eventIds:dayEvents.map(event=>event.journalId)});
      }
      const totals={openingBalance:formatFixed(openingBalance),plannedToDateInflow:formatFixed(plannedToDateInflow),plannedToDateOutflow:formatFixed(plannedToDateOutflow),plannedToDateNet:formatFixed(plannedToDateNet),plannedHorizonInflow:formatFixed(plannedHorizonInflow),plannedHorizonOutflow:formatFixed(plannedHorizonOutflow),plannedHorizonNet:formatFixed(plannedHorizonNet),actualInflow:formatFixed(actualInflow),actualOutflow:formatFixed(actualOutflow),actualNet:formatFixed(actualNet),matchedInflow:formatFixed(matchedInflow),matchedOutflow:formatFixed(matchedOutflow),matchedNet:formatFixed(matchedInflow-matchedOutflow),outsideInflow:formatFixed(outsideInflow),outsideOutflow:formatFixed(outsideOutflow),outsideNet:formatFixed(outsideInflow-outsideOutflow),plannedToDateClosingBalance:formatFixed(openingBalance+plannedToDateNet),plannedHorizonClosingBalance:formatFixed(openingBalance+plannedHorizonNet),actualClosingBalance:formatFixed(actualClosingBalance),closingDifference:formatFixed(actualClosingBalance-openingBalance-plannedToDateNet),neutralEventCount};
      const report={companyId:c,asOf,actualAsOf,windowStart,horizonEnd,currency:'TRY',ruleVersion:CASH_COMPARISON_RULE_VERSION,plan,actual,totals,events,documents,buckets,generatedAt:now()};
      return transport===CASH_COMPARISON_TRANSPORT?this._cashComparisonGraphSnapshot(report):this._cashComparisonSnapshot(report);
    },
  };
}
