import { Buffer } from 'node:buffer';
import { PROFILE_CAPACITY_BYTES, PROFILE_CAPACITY_ROWS, PROFILE_CAPACITY_MIB } from './capacity-limits.mjs';
import { formatFixed } from './money.mjs';
import { verifySchema,SCHEMA_VERSION } from './schema.mjs';
import { RECONCILIATION_RULE_VERSION } from './reconciliation.mjs';
import { measureVerificationBudget } from './verification-budget.mjs';
import { measureProofWorkBudget } from './proof-storage.mjs';

export const CASHFLOW_RULE_VERSION='CASHFLOW-DUE-SOURCE-v1';
export const CASHFLOW_MAX_SOURCE_ROWS=PROFILE_CAPACITY_ROWS;
export const CASHFLOW_MAX_BYTES=PROFILE_CAPACITY_BYTES;
const DAY=86400000;
const day=value=>Date.parse(`${value}T00:00:00.000Z`)/DAY;
const reversed=(source,asOf)=>source.status==='reversed'&&(asOf===null||source.reversal_date<=asOf);
const ordered=items=>items.sort((a,b)=>a.id<b.id?-1:a.id>b.id?1:0);

/** Read-only, source-backed due-date scenarios; these create no financial model. */
export function cashflowMethods({text,date,fail,now,canonical}) {
  return {
    _cashflowParams(resource,params) {
      const allowed=resource==='settlement-preview'?['documentId']:resource==='cash-flow'?['asOf','referenceDate','horizonEnd']:['asOf','referenceDate'];
      if(!params||typeof params!=='object'||Array.isArray(params)||Object.getPrototypeOf(params)!==Object.prototype||Object.keys(params).some(key=>!allowed.includes(key)))fail('VALIDATION','Unknown cash-flow resource parameters.');
      if(resource==='settlement-preview')return {documentId:text(params.documentId,'documentId',100)};
      const asOf=date(params.asOf,'asOf'),referenceDate=params.referenceDate===undefined?asOf:date(params.referenceDate,'referenceDate');
      if(referenceDate<asOf)fail('VALIDATION','Reference date cannot precede the financial cutoff.');
      const result={asOf,referenceDate};
      if(resource==='cash-flow') {
        const horizonEnd=date(params.horizonEnd,'horizonEnd');
        if(horizonEnd<referenceDate||day(horizonEnd)-day(referenceDate)>366)fail('VALIDATION','Cash-flow horizon must be within 366 days of the reference date.');
        result.horizonEnd=horizonEnd;
      }
      return result;
    },
    _cashflowSize(value) {
      if(Buffer.byteLength(canonical(value),'utf8')>CASHFLOW_MAX_BYTES)fail('CASHFLOW_SOURCE_TOO_LARGE',`Cash-flow source or report exceeds the ${PROFILE_CAPACITY_MIB} MiB JSON budget.`,413);
      return value;
    },
    _cashflowSnapshot(report) {
      // Validate the complete DTO before hashing or returning it.
      this._cashflowSize(report);
      return this._cashflowSize(this._reportSnapshot(report));
    },
    _cashflowVerificationBudget() {
      // Only a successful bounded measurement belongs to the active, write-free
      // SQL snapshot. Every new read or post-write pass measures the graph anew.
      const pass=this._sourceReadPass;if(pass?.verificationBudget)return pass.verificationBudget;
      // These reports verify global audit/access and company source graphs.
      // Their verification budget therefore covers all registered data, even
      // when the requested financial cutoff or document scope is narrow.
      if(!verifySchema(this.db,{version:pass?.schemaVersion??SCHEMA_VERSION}).ok)fail('INTEGRITY_FAILED','Schema validation failed before cash-flow source loading.',409);
      // This complete field/value envelope counts proof JSON once, rather than
      // measuring an unused all-table container that quotes JSON strings again.
      // Raw bytes, row count and normalized bytes retain their original limits.
      // Physical carriers and metadata count in full before any proof expands.
      // Aggregates have no proof-column origin metadata and therefore remain
      // physical SQL values; retaining these read hooks preserves guard tests.
      const physical=measureVerificationBudget({all:this._all.bind(this),get:this._get.bind(this)});
      const proofWork=measureProofWorkBudget(this.db,{maxBytes:CASHFLOW_MAX_BYTES});
      const result={...physical,proofWork};if(pass)pass.verificationBudget=result;return result;
    },
    _cashflowPreflight(c,asOf,documentId) {
      this._cashflowVerificationBudget();
      const specs=[
        ['documents','d',['id','number','kind','party_id','date','due_date','net','tax','total','status','journal_id','reversal_journal_id','reversal_date','reversal_reason','rule_version','created_at','created_by']],
        ['payments','p',['id','number','kind','document_id','cash_account_id','date','amount','status','journal_id','reversal_journal_id','reversal_date','reversal_reason','created_at','created_by']],
        ['stock_movements','s',['id','kind','document_id','date','credit_total','status','journal_id','reversal_movement_id','reversal_date','rule_version','created_at','created_by']],
        ['refunds','r',['id','number','kind','document_id','return_id','cash_account_id','date','amount','reason','journal_id','source_journal_id','source_return_journal_id','status','reversal_journal_id','reversal_date','reversal_reason','rule_version','created_at','created_by']],
      ];
      let count=0n,bytes=0n;
      for(const [table,alias,fields] of specs) {
        let where=`${alias}.company_id=?`,args=[c];
        if(asOf!==null){where+=` AND ${alias}.date<=?`;args.push(asOf);}
        if(documentId!==undefined){where+=` AND ${alias}.${table==='documents'?'id':'document_id'}=?`;args.push(documentId);}
        if(table==='stock_movements')where+=` AND ${alias}.kind IN ('customer-return','supplier-return')`;
        const json=`json_object(${fields.map(field=>`'${field}',${alias}.${field}`).join(',')})`;
        const result=this._get(`SELECT COUNT(*) AS count,COALESCE(SUM(length(CAST(${json} AS BLOB))),0) AS bytes FROM ${table} ${alias} WHERE ${where}`,...args);
        count+=result.count;bytes+=result.bytes;
        if(count>BigInt(CASHFLOW_MAX_SOURCE_ROWS)||bytes>BigInt(CASHFLOW_MAX_BYTES))fail('CASHFLOW_SOURCE_TOO_LARGE','Cash-flow source exceeds its row or UTF-8 byte budget before loading.',413);
      }
      let where="l.company_id=? AND j.status='posted'",args=[c];
      if(asOf!==null){where+=' AND j.date<=?';args.push(asOf);}
      if(documentId!==undefined) {
        where+=` AND ((j.source_type IN ('document','document-reversal') AND j.source_id=?) OR (j.source_type IN ('payment','payment-reversal') AND j.source_id IN (SELECT id FROM payments WHERE company_id=? AND document_id=?)) OR (j.source_type='stock-movement' AND j.source_id IN (SELECT id FROM stock_movements WHERE company_id=? AND document_id=? AND (kind IN ('customer-return','supplier-return') OR reversal_of IN (SELECT id FROM stock_movements WHERE company_id=? AND document_id=? AND kind IN ('customer-return','supplier-return'))))) OR (j.source_type IN ('refund','refund-reversal') AND j.source_id IN (SELECT id FROM refunds WHERE company_id=? AND document_id=?)))`;
        args.push(documentId,c,documentId,c,documentId,c,documentId,c,documentId);
      }
      const result=this._get(`SELECT COUNT(*) AS count,COALESCE(SUM(length(CAST(json_object('id',l.id,'journalId',l.journal_id,'lineNo',l.line_no,'date',j.date,'accountCode',l.account_code,'partyId',l.party_id,'cashAccountId',l.cash_account_id,'debit',l.debit,'credit',l.credit,'sourceType',j.source_type,'sourceId',j.source_id,'reversalOf',j.reversal_of,'journalNumber',j.number,'description',l.description) AS BLOB))),0) AS bytes FROM journal_lines l JOIN journals j ON j.company_id=l.company_id AND j.id=l.journal_id WHERE ${where}`,...args);
      count+=result.count;bytes+=result.bytes;
      if(count>BigInt(CASHFLOW_MAX_SOURCE_ROWS)||bytes>BigInt(CASHFLOW_MAX_BYTES))fail('CASHFLOW_SOURCE_TOO_LARGE','Cash-flow source exceeds its row or UTF-8 byte budget before loading.',413);
      // Repeated labels belong to this requested report's source scope. They
      // are not retained alongside the unrelated global verification envelope.
      let labelWhere='d.company_id=?',labelArgs=[c];
      if(asOf!==null){labelWhere+=' AND d.date<=?';labelArgs.push(asOf);}
      if(documentId!==undefined){labelWhere+=' AND d.id=?';labelArgs.push(documentId);}
      const labels=this._get(`SELECT COUNT(*) AS count,COALESCE(SUM(3*(length(CAST(json_quote(p.name) AS BLOB))+length(CAST(json_quote(d.number) AS BLOB)))),0) AS bytes FROM documents d JOIN parties p ON p.company_id=d.company_id AND p.id=d.party_id WHERE ${labelWhere}`,...labelArgs),displayBytes=labels.bytes+labels.count*192n;
      if(displayBytes>BigInt(CASHFLOW_MAX_BYTES)||bytes+displayBytes>BigInt(CASHFLOW_MAX_BYTES))fail('CASHFLOW_SOURCE_TOO_LARGE','Cash-flow scoped source and repeated display fields exceed the supported byte budget before loading.',413);
      return {where,args,budget:{sourceRows:Number(count),sourceBytes:Number(bytes),displayRows:Number(labels.count),displayBytes:Number(displayBytes),sourceAndDisplayBytes:Number(bytes+displayBytes)}};
    },
    _cashflowIntegrity(c) {
      return this._withSourceReadPass(()=>{
        const company=this._verifyCompany(c),global=this._verifyReconciliationGlobal(),access=this._verifyAccess();
        if(!company.ok||!global.ok||!access.ok)fail('INTEGRITY_FAILED','Cash-flow source integrity validation failed.',409);
      });
    },
    _cashflowModel(c,asOf,documentId) {
      const lineScope=this._cashflowPreflight(c,asOf,documentId);
      this._cashflowIntegrity(c);
      const docWhere=`d.company_id=?${asOf===null?'':' AND d.date<=?'}${documentId===undefined?'':' AND d.id=?'}`,docArgs=[c,...(asOf===null?[]:[asOf]),...(documentId===undefined?[]:[documentId])];
      const documents=ordered(this._all(`SELECT d.*,p.name AS party_name FROM documents d JOIN parties p ON p.company_id=d.company_id AND p.id=d.party_id WHERE ${docWhere}`, ...docArgs));
      if(documentId!==undefined&&!documents.length)fail('NOT_FOUND','Settlement document not found.',404);
      const ids=new Set(documents.map(d=>d.id));
      const load=(table,extra='')=>ordered(this._all(`SELECT * FROM ${table} WHERE company_id=?${asOf===null?'':' AND date<=?'}${documentId===undefined?'':' AND document_id=?'}${extra}`,c,...(asOf===null?[]:[asOf]),...(documentId===undefined?[]:[documentId])).filter(record=>ids.has(record.document_id)));
      const payments=load('payments'),returns=load('stock_movements'," AND kind IN ('customer-return','supplier-return')"),refunds=load('refunds');
      const documentSources=documents.map(d=>({id:d.id,number:d.number,kind:d.kind,partyId:d.party_id,date:d.date,dueDate:d.due_date,net:formatFixed(d.net),tax:formatFixed(d.tax),total:formatFixed(d.total),journalId:d.journal_id,status:reversed(d,asOf)?'reversed':'posted',reversalJournalId:reversed(d,asOf)?d.reversal_journal_id:null,reversalDate:reversed(d,asOf)?d.reversal_date:null,ruleVersion:d.rule_version}));
      const paymentSources=payments.map(p=>({id:p.id,number:p.number,kind:p.kind,documentId:p.document_id,cashAccountId:p.cash_account_id,date:p.date,amount:formatFixed(p.amount),journalId:p.journal_id,status:reversed(p,asOf)?'reversed':'posted',reversalJournalId:reversed(p,asOf)?p.reversal_journal_id:null,reversalDate:reversed(p,asOf)?p.reversal_date:null,reversalReason:reversed(p,asOf)?p.reversal_reason:null,currency:'TRY'}));
      const returnSources=returns.map(s=>{
        const inverse=reversed(s,asOf)?this._get('SELECT journal_id FROM stock_movements WHERE company_id=? AND id=?',c,s.reversal_movement_id):null;
        return {id:s.id,kind:s.kind,documentId:s.document_id,date:s.date,creditTotal:formatFixed(s.credit_total),journalId:s.journal_id,status:reversed(s,asOf)?'reversed':'posted',reversalMovementId:reversed(s,asOf)?s.reversal_movement_id:null,reversalJournalId:inverse?.journal_id??null,reversalDate:reversed(s,asOf)?s.reversal_date:null,ruleVersion:s.rule_version};
      });
      const refundSources=refunds.map(r=>({id:r.id,number:r.number,kind:r.kind,documentId:r.document_id,returnId:r.return_id,cashAccountId:r.cash_account_id,date:r.date,amount:formatFixed(r.amount),reason:r.reason,journalId:r.journal_id,sourceJournalId:r.source_journal_id,sourceReturnJournalId:r.source_return_journal_id,status:reversed(r,asOf)?'reversed':'posted',reversalJournalId:reversed(r,asOf)?r.reversal_journal_id:null,reversalDate:reversed(r,asOf)?r.reversal_date:null,reversalReason:reversed(r,asOf)?r.reversal_reason:null,ruleVersion:r.rule_version}));
      const context=this._reconciliationContext(c);let balance=0n;
      const ledgerRows=this._all(`SELECT l.*,j.date,j.source_type,j.source_id,j.reversal_of,j.number AS journal_number FROM journal_lines l JOIN journals j ON j.company_id=l.company_id AND j.id=l.journal_id WHERE ${lineScope.where} ORDER BY j.date,j.created_at,j.id,l.line_no`,...lineScope.args).map(l=>{
        balance+=l.debit-l.credit;
        return {id:l.id,journalId:l.journal_id,lineNo:Number(l.line_no),date:l.date,accountCode:l.account_code,partyId:l.party_id,cashAccountId:l.cash_account_id,debit:formatFixed(l.debit),credit:formatFixed(l.credit),balance:formatFixed(balance),sourceType:l.source_type,sourceId:l.source_id,reversalOf:l.reversal_of,journalNumber:l.journal_number,description:l.description,sourceAuditId:context.sourceAudit.get(l.journal_id)??null};
      });
      const ledger={companyId:c,kind:'company',targetId:c,asOf,currency:'TRY',ruleVersion:RECONCILIATION_RULE_VERSION,balance:formatFixed(balance),rows:ledgerRows};
      const sourceSnapshot=this._cashflowSize({companyId:c,asOf,currency:'TRY',ruleVersion:CASHFLOW_RULE_VERSION,documents:documentSources,payments:paymentSources,returns:returnSources,refunds:refundSources,ledger});
      const paymentByDoc=new Map(),returnByDoc=new Map(),refundByDoc=new Map(),refsByDoc=new Map();
      for(const d of documents)refsByDoc.set(d.id,[{sourceType:'document',sourceId:d.id,journalId:d.journal_id,reversalJournalId:reversed(d,asOf)?d.reversal_journal_id:null}]);
      const accumulate=(raw,sources,field,map,sourceType)=>raw.forEach((record,index)=>{
        if(!reversed(record,asOf))map.set(record.document_id,(map.get(record.document_id)??0n)+record[field]);
        const source=sources[index];refsByDoc.get(record.document_id).push({sourceType,sourceId:record.id,journalId:record.journal_id,reversalJournalId:source.reversalJournalId});
      });
      accumulate(payments,paymentSources,'amount',paymentByDoc,'payment');accumulate(returns,returnSources,'credit_total',returnByDoc,'stock-movement');accumulate(refunds,refundSources,'amount',refundByDoc,'refund');
      return {documents,sourceSnapshot,paymentByDoc,returnByDoc,refundByDoc,refsByDoc};
    },
    _cashflowRows(model,asOf,referenceDate) {
      return model.documents.map(d=>{
        const paid=model.paymentByDoc.get(d.id)??0n,credit=model.returnByDoc.get(d.id)??0n,refunded=model.refundByDoc.get(d.id)??0n,isReversed=reversed(d,asOf),outstanding=isReversed?0n:d.total-paid-credit+refunded;
        const settlementStatus=isReversed?'reversed':outstanding>0n?'open':outstanding<0n?'credit':'settled';
        const dueStatus=referenceDate===null||settlementStatus!=='open'?'none':d.due_date<referenceDate?'overdue':d.due_date===referenceDate?'due':'future';
        return {documentId:d.id,number:d.number,kind:d.kind,partyId:d.party_id,partyName:d.party_name,date:d.date,dueDate:d.due_date,total:formatFixed(d.total),paidAmount:formatFixed(paid),commercialReturnCredit:formatFixed(credit),refundedAmount:formatFixed(refunded),outstanding:formatFixed(outstanding),status:isReversed?'reversed':'posted',settlementStatus,dueStatus,overdueDays:dueStatus==='overdue'?day(referenceDate)-day(d.due_date):0,journalId:d.journal_id,reversalJournalId:isReversed?d.reversal_journal_id:null,reversalDate:isReversed?d.reversal_date:null,sourceRefs:model.refsByDoc.get(d.id)};
      });
    },
    _settlementList(c,params) {
      const {asOf,referenceDate}=this._cashflowParams('settlement-list',params),model=this._cashflowModel(c,asOf),rows=this._cashflowRows(model,asOf,referenceDate);
      let receivables=0n,payables=0n,customerCredits=0n,supplierCredits=0n;
      for(const row of rows){const amount=this._cashflowCents(row.outstanding);if(row.kind==='sale'){if(amount>0n)receivables+=amount;else customerCredits-=amount;}else{if(amount>0n)payables+=amount;else supplierCredits-=amount;}}
      return this._cashflowSnapshot({companyId:c,asOf,referenceDate,currency:'TRY',ruleVersion:CASHFLOW_RULE_VERSION,rows,totals:{receivables:formatFixed(receivables),payables:formatFixed(payables),customerCredits:formatFixed(customerCredits),supplierCredits:formatFixed(supplierCredits)},sourceSnapshot:model.sourceSnapshot,generatedAt:now()});
    },
    _settlementPreview(c,params) {
      const {documentId}=this._cashflowParams('settlement-preview',params),model=this._cashflowModel(c,null,documentId),document=this._cashflowRows(model,null,null)[0];
      const blockers=document.status==='reversed'?['SOURCE_REVERSED']:document.settlementStatus==='credit'?['CREDIT_BALANCE']:document.settlementStatus==='settled'?['SETTLED']:[];
      return this._cashflowSnapshot({companyId:c,asOf:null,currency:'TRY',ruleVersion:CASHFLOW_RULE_VERSION,document,canPostPayment:blockers.length===0,blockers,sourceSnapshot:model.sourceSnapshot,generatedAt:now()});
    },
    _cashflowReport(c,params) {
      const {asOf,referenceDate,horizonEnd}=this._cashflowParams('cash-flow',params),model=this._cashflowModel(c,asOf),rows=this._cashflowRows(model,asOf,referenceDate);
      let openingBalance=0n,forecastInflow=0n,forecastOutflow=0n,overdueInflow=0n,overdueOutflow=0n,outsideHorizonInflow=0n,outsideHorizonOutflow=0n;
      for(const row of model.sourceSnapshot.ledger.rows)if(row.cashAccountId!==null)openingBalance+=this._cashflowCents(row.debit)-this._cashflowCents(row.credit);
      const scheduledRows=[],unscheduledCredits=[];
      for(const row of rows) {
        const outstanding=this._cashflowCents(row.outstanding);
        if(row.status==='reversed'||outstanding===0n)continue;
        const common={documentId:row.documentId,number:row.number,kind:row.kind,partyId:row.partyId,partyName:row.partyName};
        if(outstanding<0n){unscheduledCredits.push({...common,direction:row.kind==='sale'?'outflow':'inflow',amount:formatFixed(-outstanding),journalId:row.journalId});continue;}
        const direction=row.kind==='sale'?'inflow':'outflow',projectionDate=row.dueDate<referenceDate?referenceDate:row.dueDate;
        if(projectionDate>horizonEnd){if(direction==='inflow')outsideHorizonInflow+=outstanding;else outsideHorizonOutflow+=outstanding;continue;}
        scheduledRows.push({...common,dueDate:row.dueDate,projectionDate,overdueDays:row.overdueDays,direction,amount:formatFixed(outstanding),journalId:row.journalId});
        if(direction==='inflow'){forecastInflow+=outstanding;if(row.overdueDays>0)overdueInflow+=outstanding;}else{forecastOutflow+=outstanding;if(row.overdueDays>0)overdueOutflow+=outstanding;}
      }
      scheduledRows.sort((a,b)=>a.projectionDate.localeCompare(b.projectionDate)||a.documentId.localeCompare(b.documentId));
      const grouped=new Map();
      for(const row of scheduledRows){const bucket=grouped.get(row.projectionDate)??{date:row.projectionDate,inflow:0n,outflow:0n,documentIds:[]};bucket[row.direction]+=this._cashflowCents(row.amount);bucket.documentIds.push(row.documentId);grouped.set(row.projectionDate,bucket);}
      let cumulativeBalance=openingBalance;
      const buckets=[...grouped.values()].map(bucket=>{const net=bucket.inflow-bucket.outflow;cumulativeBalance+=net;return {date:bucket.date,inflow:formatFixed(bucket.inflow),outflow:formatFixed(bucket.outflow),net:formatFixed(net),cumulativeBalance:formatFixed(cumulativeBalance),documentIds:bucket.documentIds};});
      return this._cashflowSnapshot({companyId:c,asOf,referenceDate,horizonEnd,currency:'TRY',ruleVersion:CASHFLOW_RULE_VERSION,openingBalance:formatFixed(openingBalance),forecastInflow:formatFixed(forecastInflow),forecastOutflow:formatFixed(forecastOutflow),closingBalance:formatFixed(openingBalance+forecastInflow-forecastOutflow),overdueInflow:formatFixed(overdueInflow),overdueOutflow:formatFixed(overdueOutflow),outsideHorizonInflow:formatFixed(outsideHorizonInflow),outsideHorizonOutflow:formatFixed(outsideHorizonOutflow),scheduledRows,buckets,unscheduledCredits,sourceSnapshot:model.sourceSnapshot,generatedAt:now()});
    },
    _cashflowCents(value) {return value.startsWith('-')?-BigInt(value.slice(1).replace('.','')):BigInt(value.replace('.',''));},
    _checkPaymentSnapshot(c,documentId,expectedSnapshot) {
      if(typeof expectedSnapshot!=='string'||!/^[0-9a-f]{64}$/u.test(expectedSnapshot))fail('VALIDATION','Expected settlement snapshot must be a canonical SHA-256 digest.');
      if(this._settlementPreview(c,{documentId}).snapshotId!==expectedSnapshot)fail('PAYMENT_SOURCE_CHANGED','Settlement sources changed; refresh the payment preview.',409);
    },
  };
}
