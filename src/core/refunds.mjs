import { money, formatFixed } from './money.mjs';
import { measureSourceMaterialization } from './source-snapshot-contract.mjs';

export const REFUND_RULE_VERSION='SOURCE-CREDIT-REFUND-v1';
const exact=(...values)=>values.reduce((sum,value)=>sum+value,0n);
const active=(row,asOf)=>(!asOf||row.date<=asOf)&&(row.status==='posted'||(asOf&&row.reversal_date>asOf));

/** Invoice and return constrained synthetic cash movements; no bank connector. */
export function refundMethods({id,text,date,fail,now}) {
  return {
    _refund(c,refundId) {
      const r=this._get('SELECT r.*,d.party_id,d.number AS document_number,p.name AS party_name,a.name AS cash_name,s.number AS return_number FROM refunds r JOIN documents d ON d.company_id=r.company_id AND d.id=r.document_id JOIN parties p ON p.id=d.party_id AND p.company_id=d.company_id JOIN cash_accounts a ON a.company_id=r.company_id AND a.id=r.cash_account_id JOIN stock_movements s ON s.company_id=r.company_id AND s.id=r.return_id WHERE r.company_id=? AND r.id=?',c,refundId);
      if(!r)fail('NOT_FOUND','Refund not found.',404);return r;
    },
    _refundAmount(c,documentId,asOf) {
      let total=0n;for(const r of this._all('SELECT amount,date,status,reversal_date FROM refunds WHERE company_id=? AND document_id=?',c,documentId))if(active(r,asOf))total=exact(total,r.amount);return total;
    },
    _returnRefundAmount(c,returnId,asOf) {
      let total=0n;for(const r of this._all('SELECT amount,date,status,reversal_date FROM refunds WHERE company_id=? AND return_id=?',c,returnId))if(active(r,asOf))total=exact(total,r.amount);return total;
    },
    _sourceRefundCapacity(s,asOf) {
      const refunded=this._returnRefundAmount(s.company_id,s.id,asOf);
      if(!['customer-return','supplier-return'].includes(s.kind)||!active(s,asOf))return {refunded,refundable:0n};
      const document=this._document(s.company_id,s.document_id),outstanding=this._outstanding(document,asOf),sourceRemaining=s.credit_total-refunded;
      const invoiceRemaining=outstanding<0n?-outstanding:0n;
      return {refunded,refundable:sourceRemaining>0n?(sourceRemaining<invoiceRemaining?sourceRemaining:invoiceRemaining):0n};
    },
    _latestRefundDate(c,{documentId,cashAccountId}) {
      const column=documentId?'document_id':'cash_account_id',value=documentId??cashAccountId;
      const rows=this._all(`SELECT date,reversal_date FROM refunds WHERE company_id=? AND ${column}=?`,c,value);
      return rows.flatMap(r=>[r.date,r.reversal_date]).filter(Boolean).sort().at(-1)??null;
    },
    _cashRefundDate(c,cashId,financialDate) {
      const latest=this._latestRefundDate(c,{cashAccountId:cashId});
      if(latest&&financialDate<latest)fail('REFUND_DATE_ORDER','Cash movement must follow this cash account refund and reversal history.',409);
    },
    _requireNoRefunds(c,documentId) {
      if(this._get("SELECT id FROM refunds WHERE company_id=? AND document_id=? AND status='posted' LIMIT 1",c,documentId))fail('ACTIVE_REFUNDS','Reverse the invoice cash refunds first.',409);
    },
    _invoiceLastActivityDate(c,documentId) {
      const dates=[this._document(c,documentId).date];
      dates.push(...this._all('SELECT date,reversal_date FROM payments WHERE company_id=? AND document_id=?',c,documentId).flatMap(p=>[p.date,p.reversal_date]));
      dates.push(...this._all('SELECT date,reversal_date FROM stock_movements WHERE company_id=? AND document_id=?',c,documentId).flatMap(s=>[s.date,s.reversal_date]));
      dates.push(this._latestRefundDate(c,{documentId}));
      return dates.filter(Boolean).sort().at(-1);
    },
    _cashBalance(c,cashId,beforeOrdinal) {
      const cutoff=beforeOrdinal===undefined?'':' AND j.rowid<?',args=beforeOrdinal===undefined?[c,cashId]:[c,cashId,beforeOrdinal];
      let balance=0n;for(const l of this._all(`SELECT l.debit,l.credit FROM journal_lines l JOIN journals j ON j.company_id=l.company_id AND j.id=l.journal_id WHERE l.company_id=? AND l.cash_account_id=? AND j.status='posted'${cutoff}`,...args))balance=exact(balance,l.debit,-l.credit);return balance;
    },
    _refundDate(c,doc,cash,financialDate) {
      const invoiceDate=this._invoiceLastActivityDate(c,doc.id),cashDate=this._get("SELECT MAX(j.date) AS latest FROM journal_lines l JOIN journals j ON j.company_id=l.company_id AND j.id=l.journal_id WHERE l.company_id=? AND l.cash_account_id=? AND j.status='posted'",c,cash.id)?.latest;
      if(financialDate<invoiceDate||(cashDate&&financialDate<cashDate))fail('REFUND_DATE_ORDER','Refund must follow invoice activity and all posted cash dates.',409);
      this._openPeriod(c,financialDate);
    },
    _postRefund(u,c,input) {
      const document=this._document(c,text(input.documentId,'documentId',100)),source=this._stockMovement(c,text(input.returnId,'returnId',100)),cash=this._cash(c,text(input.cashAccountId,'cashAccountId',100));
      if(source.document_id!==document.id)fail('REFUND_SOURCE_MISMATCH','Return does not belong to the selected invoice.');
      if(!['customer-return','supplier-return'].includes(source.kind))fail('REFUND_SOURCE_KIND','A commercial customer or supplier return is required.');
      if(document.status!=='posted'||source.status!=='posted')fail('SOURCE_REVERSED','Invoice or return is reversed.',409);
      const kind=source.kind==='customer-return'?'customer-refund':'supplier-refund';
      if(document.kind!==(kind==='customer-refund'?'sale':'purchase'))fail('REFUND_SOURCE_MISMATCH','Return and invoice direction do not match.');
      const amount=money(input.amount,{positive:true,label:'amount'}),number=text(input.number,'number',80),reason=text(input.reason,'reason',240),financialDate=date(input.date);
      this._refundDate(c,document,cash,financialDate);
      if(amount>source.credit_total-this._returnRefundAmount(c,source.id))fail('REFUND_EXCEEDS_SOURCE','Refund exceeds this return remaining commercial credit.',409);
      const outstanding=this._outstanding(document);
      if(outstanding>=0n||amount>-outstanding)fail('REFUND_EXCEEDS_CREDIT','Refund exceeds the negative invoice credit balance.',409);
      if(kind==='customer-refund'&&this._cashBalance(c,cash.id)<amount)fail('INSUFFICIENT_CASH','Customer refund exceeds available synthetic cash.',409);
      if(!source.journal_id)fail('INTEGRITY_FAILED','Commercial credit source journal is missing.',409);
      const refundId=id('refund'),journalId=id('journal'),cashCode=cash.kind==='bank'?'102':'100';
      this._run("INSERT INTO refunds(id,company_id,number,kind,document_id,return_id,cash_account_id,date,amount,reason,journal_id,source_journal_id,source_return_journal_id,status,rule_version,created_at,created_by) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,'posted',?,?,?)",refundId,c,number,kind,document.id,source.id,cash.id,financialDate,amount,reason,journalId,document.journal_id,source.journal_id,REFUND_RULE_VERSION,now(),u.id);
      const lines=kind==='customer-refund'?[{accountCode:'120',partyId:document.party_id,debit:amount,credit:0n},{accountCode:cashCode,cashAccountId:cash.id,debit:0n,credit:amount}]:[{accountCode:cashCode,cashAccountId:cash.id,debit:amount,credit:0n},{accountCode:'320',partyId:document.party_id,debit:0n,credit:amount}];
      this._postJournal(u,c,{journalId,date:financialDate,description:`Synthetic ${kind} ${number}: ${reason}`,sourceType:'refund',sourceId:refundId,lines});
      const result=this._mapRefund(this._refund(c,refundId));this._audit(u,c,'refund.post','refund',refundId,result);this._outbox(u,c,'refund.posted',refundId,result);return result;
    },
    _reverseRefund(u,c,input) {
      const refund=this._refund(c,text(input.id,'id',100));if(refund.status!=='posted')fail('ALREADY_REVERSED','Refund is already reversed.',409);
      const document=this._document(c,refund.document_id),source=this._stockMovement(c,refund.return_id),cash=this._cash(c,refund.cash_account_id);
      if(document.status!=='posted'||source.status!=='posted')fail('SOURCE_REVERSED','Invoice or return is reversed.',409);
      for(const [column,value] of [['document_id',refund.document_id],['cash_account_id',refund.cash_account_id]]){
        const latest=this._get(`SELECT id FROM refunds WHERE company_id=? AND ${column}=? AND status='posted' ORDER BY seq DESC LIMIT 1`,c,value);
        if(latest?.id!==refund.id)fail('REFUND_NOT_LATEST','Reverse later active invoice and cash-account refunds first.',409);
      }
      const financialDate=date(input.date),reason=text(input.reason,'reason',240);this._refundDate(c,document,cash,financialDate);
      if(refund.kind==='supplier-refund'&&this._cashBalance(c,cash.id)<refund.amount)fail('INSUFFICIENT_CASH','Supplier refund reversal exceeds available synthetic cash.',409);
      const journalId=this._reverseJournal(u,c,refund.journal_id,financialDate,reason,'refund-reversal',refund.id);
      this._run("UPDATE refunds SET status='reversed',reversal_journal_id=?,reversal_date=?,reversal_reason=? WHERE company_id=? AND id=?",journalId,financialDate,reason,c,refund.id);
      const result=this._mapRefund(this._refund(c,refund.id));this._audit(u,c,'refund.reverse','refund',refund.id,result);this._outbox(u,c,'refund.reversed',refund.id,result);return result;
    },
    _mapRefund(r,asOf,{detail=false}={}) {
      const visible=r.status==='reversed'&&(!asOf||r.reversal_date<=asOf);
      const result={id:r.id,number:r.number,kind:r.kind,documentId:r.document_id,documentNumber:r.document_number,returnId:r.return_id,returnNumber:r.return_number,cashAccountId:r.cash_account_id,cashAccountName:r.cash_name,partyId:r.party_id,partyName:r.party_name,date:r.date,amount:formatFixed(r.amount),reason:r.reason,journalId:r.journal_id,sourceJournalId:r.source_journal_id,sourceReturnJournalId:r.source_return_journal_id,status:visible?'reversed':'posted',currentStatus:r.status,reversalJournalId:visible?r.reversal_journal_id:null,reversalDate:visible?r.reversal_date:null,reversalReason:visible?r.reversal_reason:null,ruleVersion:r.rule_version,currency:'TRY'};
      if(detail){Object.assign(result,this._scope(r.company_id,asOf),{ruleVersion:r.rule_version,journal:this._journal(r.company_id,r.journal_id,asOf),sourceJournal:this._journal(r.company_id,r.source_journal_id,asOf),sourceReturnJournal:this._journal(r.company_id,r.source_return_journal_id,asOf),reversalJournal:result.reversalJournalId?this._journal(r.company_id,result.reversalJournalId,asOf):null,sourceDocument:this._mapDocument(this._document(r.company_id,r.document_id),asOf),sourceReturn:this._mapStockMovement(this._stockMovement(r.company_id,r.return_id),asOf)});}
      return result;
    },
    _refundsAtJournal(c,documentId,journalId) {
      const journal=this._get('SELECT rowid AS ordinal FROM journals WHERE company_id=? AND id=?',c,journalId);if(!journal)return [];
      return this._all('SELECT r.id FROM refunds r JOIN journals j ON j.company_id=r.company_id AND j.id=r.journal_id LEFT JOIN journals v ON v.company_id=r.company_id AND v.id=r.reversal_journal_id WHERE r.company_id=? AND r.document_id=? AND j.rowid<? AND (v.rowid IS NULL OR v.rowid>?)',c,documentId,journal.ordinal,journal.ordinal);
    },
    _invoiceBalanceBeforeJournal(c,document,beforeOrdinal) {
      const code=document.kind==='sale'?'120':'320';let balance=0n;
      const rows=this._all("SELECT l.debit,l.credit FROM journal_lines l JOIN journals j ON j.company_id=l.company_id AND j.id=l.journal_id LEFT JOIN documents d ON d.company_id=j.company_id AND d.id=j.source_id AND j.source_type IN ('document','document-reversal') LEFT JOIN payments p ON p.company_id=j.company_id AND p.id=j.source_id AND j.source_type IN ('payment','payment-reversal') LEFT JOIN stock_movements s ON s.company_id=j.company_id AND s.id=j.source_id AND j.source_type='stock-movement' LEFT JOIN refunds r ON r.company_id=j.company_id AND r.id=j.source_id AND j.source_type IN ('refund','refund-reversal') WHERE l.company_id=? AND l.account_code=? AND COALESCE(d.id,p.document_id,s.document_id,r.document_id)=? AND j.status='posted' AND j.rowid<?",c,code,document.id,beforeOrdinal);
      for(const l of rows)balance=exact(balance,document.kind==='sale'?l.debit-l.credit:l.credit-l.debit);return balance;
    },
    _sourceTimeline(c,{schemaVersion=3,materializeControls=true}={}) {
      if(materializeControls&&!this._sourceReadPass)return this._withSourceReadPass(()=>this._sourceTimeline(c,{schemaVersion,materializeControls}));
      const documents=new Map(this._all('SELECT * FROM documents WHERE company_id=?',c).map(d=>[d.id,d]));
      const payments=new Map(this._all('SELECT * FROM payments WHERE company_id=?',c).map(p=>[p.id,p]));
      const stock=new Map(this._all('SELECT * FROM stock_movements WHERE company_id=?',c).map(s=>[s.id,s]));
      const refunds=schemaVersion>=3?new Map(this._all('SELECT * FROM refunds WHERE company_id=?',c).map(r=>[r.id,r])):new Map();
      const stockActions=new Set(['stock.receipt.post','stock.delivery.post','stock.return.post','stock.supplier-return.post','stock.reverse']);
      const audits=this._all('SELECT tenant_id,company_id,id,action,entity_id,payload FROM audit WHERE company_id=? ORDER BY id',c);
      if(materializeControls)measureSourceMaterialization(audits.map(a=>a.payload));
      const records=audits.map(a=>{
        let payload=null;try{payload=JSON.parse(a.payload);}catch{}
        if(materializeControls&&payload!==null)payload=this._materializeSourceValue(payload,{tenantId:a.tenant_id,companyId:a.company_id,action:a.action});
        let source=null,documentId=null,financialDate=null;
        if(a.action==='document.post'||a.action==='document.reverse'){source=documents.get(a.entity_id);documentId=source?.id;financialDate=a.action==='document.post'?source?.date:source?.reversal_date;}
        if(a.action==='payment.post'||a.action==='payment.reverse'){source=payments.get(a.entity_id);documentId=source?.document_id;financialDate=a.action==='payment.post'?source?.date:source?.reversal_date;}
        if(stockActions.has(a.action)){source=stock.get(a.entity_id);if(a.action==='stock.reverse')source=stock.get(source?.reversal_movement_id);documentId=source?.document_id;financialDate=source?.date;}
        if(a.action==='refund.post'||a.action==='refund.reverse'){source=refunds.get(a.entity_id);documentId=source?.document_id;financialDate=a.action==='refund.post'?source?.date:source?.reversal_date;}
        return {...a,payload,source,documentId,financialDate};
      });
      return records;
    },
    _priorInvoiceAuditDate(timeline,documentId,boundary,{all=false,refundsOnly=false}={}) {
      const dates=timeline.filter(a=>a.id<boundary&&a.documentId===documentId&&a.financialDate&&(all||a.action.startsWith('refund.')||(!refundsOnly&&a.action.startsWith('payment.')))).map(a=>a.financialDate);
      return dates.sort().at(-1)??null;
    },
    _activeRefundsAtAudit(timeline,documentId,boundary) {
      const activeIds=new Set();for(const a of timeline)if(a.id<boundary&&a.documentId===documentId){if(a.action==='refund.post')activeIds.add(a.entity_id);if(a.action==='refund.reverse')activeIds.delete(a.entity_id);}return activeIds;
    },
    _stockAuditRecord(s,lines,timeline,{schemaVersion=3}={}) {
      const action=s.kind==='reversal'?'stock.reverse':s.kind==='customer-return'?'stock.return.post':`stock.${s.kind}.post`,entityId=s.kind==='reversal'?s.reversal_of:s.id;
      const records=timeline.filter(a=>a.action===action&&a.entity_id===entityId),errors=[];
      if(records.length!==1)return {errors:['Stock source command must have exactly one audit event.'],auditId:null,newPolicy:false};
      const event=records[0],payload=s.kind==='reversal'?event.payload?.reversalMovement:event.payload;
      if(!payload||typeof payload!=='object'||Array.isArray(payload)||payload.id!==s.id||payload.kind!==s.kind||payload.documentId!==s.document_id||payload.date!==s.date||payload.journalId!==s.journal_id||payload.sourceJournalId!==s.source_journal_id||payload.cost!==formatFixed(s.cost)||payload.netCredit!==formatFixed(s.net_credit)||payload.taxCredit!==formatFixed(s.tax_credit)||payload.creditTotal!==formatFixed(s.credit_total))errors.push('Stock source audit identity or financial date does not match.');
      const newPolicy=Boolean(payload&&Object.hasOwn(payload,'originalReceiptCost'));
      if(schemaVersion>=3&&newPolicy&&(payload.receiptId!==s.receipt_id||payload.originalReceiptCost!==formatFixed(s.original_receipt_cost)||payload.valuationVariance!==formatFixed(s.valuation_variance)||payload.allocationResidual!==formatFixed(s.allocation_residual)))errors.push('Stock source audit valuation fields do not match.');
      if(!Array.isArray(payload?.lines)||payload.lines.length!==lines.length)errors.push('Stock source audit line count does not match.');
      else if(lines.some((l,i)=>{const p=payload.lines[i];return !p||p.id!==l.id||p.productId!==l.product_id||p.documentLineId!==l.document_line_id||p.deliveryLineId!==l.delivery_line_id||p.originalLineId!==l.original_line_id||p.quantityDelta!==formatFixed(l.quantity_delta,3)||p.valueDelta!==formatFixed(l.value_delta)||p.netCredit!==formatFixed(l.net_credit)||p.taxCredit!==formatFixed(l.tax_credit)||(schemaVersion>=3&&newPolicy&&(p.receiptLineId!==l.receipt_line_id||p.originalReceiptCost!==formatFixed(l.original_receipt_cost)||p.valuationVariance!==formatFixed(l.valuation_variance)||p.allocationResidual!==formatFixed(l.allocation_residual)));}))errors.push('Stock source audit immutable lines do not match.');
      return {errors,auditId:event.id,newPolicy};
    },
    _priorFinancialDates(c,document,cashId,beforeOrdinal) {
      const invoice=this._get("SELECT MAX(j.date) AS latest FROM journals j LEFT JOIN documents d ON d.company_id=j.company_id AND d.id=j.source_id AND j.source_type IN ('document','document-reversal') LEFT JOIN payments p ON p.company_id=j.company_id AND p.id=j.source_id AND j.source_type IN ('payment','payment-reversal') LEFT JOIN stock_movements s ON s.company_id=j.company_id AND s.id=j.source_id AND j.source_type='stock-movement' LEFT JOIN refunds r ON r.company_id=j.company_id AND r.id=j.source_id AND j.source_type IN ('refund','refund-reversal') WHERE j.company_id=? AND j.status='posted' AND j.rowid<? AND COALESCE(d.id,p.document_id,s.document_id,r.document_id)=?",c,beforeOrdinal,document.id)?.latest;
      const cash=this._get("SELECT MAX(j.date) AS latest FROM journal_lines l JOIN journals j ON j.company_id=l.company_id AND j.id=l.journal_id WHERE l.company_id=? AND l.cash_account_id=? AND j.status='posted' AND j.rowid<?",c,cashId,beforeOrdinal)?.latest;
      return {invoice,cash};
    },
    _verifyRefunds(c) {
      const errors=[],refunds=this._all('SELECT * FROM refunds WHERE company_id=? ORDER BY seq',c),sumByDoc=new Map(),sumByReturn=new Map(),timeline=this._sourceTimeline(c,{materializeControls:false});
      for(const r of refunds){
        const mark=message=>errors.push(`${message} ${r.id}`),doc=this._get('SELECT * FROM documents WHERE company_id=? AND id=?',c,r.document_id),source=this._get('SELECT * FROM stock_movements WHERE company_id=? AND id=?',c,r.return_id),cash=this._get('SELECT * FROM cash_accounts WHERE company_id=? AND id=?',c,r.cash_account_id),journal=this._get('SELECT rowid AS ordinal,* FROM journals WHERE company_id=? AND id=?',c,r.journal_id);
        if(!doc||!source||!cash||!journal||source.document_id!==doc.id||source.journal_id!==r.source_return_journal_id||doc.journal_id!==r.source_journal_id||source.kind!==(r.kind==='customer-refund'?'customer-return':'supplier-return')||doc.kind!==(r.kind==='customer-refund'?'sale':'purchase')||r.amount<=0n||r.rule_version!==REFUND_RULE_VERSION||!r.reason?.trim()){mark('Refund source mismatch');continue;}
        if(journal.source_type!=='refund'||journal.source_id!==r.id||journal.date!==r.date||journal.reversal_of!==null||r.date<source.date)mark('Refund journal source mismatch');
        const postedAudits=timeline.filter(a=>a.action==='refund.post'&&a.entity_id===r.id),postedAudit=postedAudits[0];
        if(postedAudits.length!==1||!postedAudit?.payload||postedAudit.payload.id!==r.id||postedAudit.payload.documentId!==r.document_id||postedAudit.payload.returnId!==r.return_id||postedAudit.payload.date!==r.date||postedAudit.payload.amount!==formatFixed(r.amount)||postedAudit.payload.journalId!==r.journal_id||postedAudit.payload.sourceJournalId!==r.source_journal_id||postedAudit.payload.sourceReturnJournalId!==r.source_return_journal_id)mark('Refund source audit identity mismatch');
        const priorDates=this._priorFinancialDates(c,doc,cash.id,journal.ordinal),priorAuditDate=postedAudit?this._priorInvoiceAuditDate(timeline,doc.id,postedAudit.id,{all:true}):null;
        if((priorDates.invoice&&r.date<priorDates.invoice)||(priorDates.cash&&r.date<priorDates.cash)||(priorAuditDate&&r.date<priorAuditDate))mark('Refund historical financial date order mismatch');
        const cashCode=cash.kind==='bank'?'102':'100',out=r.kind==='customer-refund',financial=this._all('SELECT * FROM journal_lines WHERE company_id=? AND journal_id=?',c,journal.id);
        if(financial.length!==2||!financial.some(l=>l.account_code===cashCode&&l.cash_account_id===cash.id&&l.party_id===null&&l.debit===(out?0n:r.amount)&&l.credit===(out?r.amount:0n))||!financial.some(l=>l.account_code===(out?'120':'320')&&l.party_id===doc.party_id&&l.cash_account_id===null&&l.debit===(out?r.amount:0n)&&l.credit===(out?0n:r.amount)))mark('Refund journal vector mismatch');
        const sourceJournal=this._get('SELECT rowid AS ordinal FROM journals WHERE company_id=? AND id=?',c,source.journal_id),sourceReversal=source.reversal_movement_id?this._get('SELECT j.rowid AS ordinal FROM stock_movements s JOIN journals j ON j.company_id=s.company_id AND j.id=s.journal_id WHERE s.company_id=? AND s.id=?',c,source.reversal_movement_id):null;
        const previous=this._all('SELECT r.amount,j.rowid AS ordinal,v.rowid AS reversed_ordinal FROM refunds r JOIN journals j ON j.company_id=r.company_id AND j.id=r.journal_id LEFT JOIN journals v ON v.company_id=r.company_id AND v.id=r.reversal_journal_id WHERE r.company_id=? AND r.return_id=? AND j.rowid<?',c,source.id,journal.ordinal);
        let priorRefunded=0n;for(const p of previous)if(p.reversed_ordinal===null||p.reversed_ordinal>journal.ordinal)priorRefunded=exact(priorRefunded,p.amount);
        const before=this._invoiceBalanceBeforeJournal(c,doc,journal.ordinal);
        if(!sourceJournal||sourceJournal.ordinal>=journal.ordinal||(sourceReversal&&sourceReversal.ordinal<journal.ordinal)||r.amount>source.credit_total-priorRefunded||before>=0n||r.amount>-before)mark('Refund historical credit budget mismatch');
        if(out&&this._cashBalance(c,cash.id,journal.ordinal)<r.amount)mark('Refund historical cash budget mismatch');
        if(r.status==='posted'){
          if(doc.status!=='posted'||source.status!=='posted'||r.reversal_journal_id!==null||r.reversal_date!==null||r.reversal_reason!==null)mark('Refund active source or reversal metadata mismatch');
          sumByDoc.set(doc.id,exact(sumByDoc.get(doc.id)??0n,r.amount));sumByReturn.set(source.id,exact(sumByReturn.get(source.id)??0n,r.amount));
        }else{
          const reversal=this._get('SELECT rowid AS ordinal,* FROM journals WHERE company_id=? AND id=?',c,r.reversal_journal_id);
          if(!reversal||reversal.source_type!=='refund-reversal'||reversal.source_id!==r.id||reversal.reversal_of!==r.journal_id||reversal.date!==r.reversal_date||reversal.date<r.date||!r.reversal_reason?.trim())mark('Refund reversal metadata mismatch');
          if(reversal){
            const reversedAudits=timeline.filter(a=>a.action==='refund.reverse'&&a.entity_id===r.id),reversedAudit=reversedAudits[0],priorDates=this._priorFinancialDates(c,doc,cash.id,reversal.ordinal),priorAuditDate=reversedAudit?this._priorInvoiceAuditDate(timeline,doc.id,reversedAudit.id,{all:true}):null;
            if(reversedAudits.length!==1||!reversedAudit?.payload||reversedAudit.payload.id!==r.id||reversedAudit.payload.reversalJournalId!==r.reversal_journal_id||reversedAudit.payload.reversalDate!==r.reversal_date)mark('Refund reversal audit identity mismatch');
            if((priorDates.invoice&&r.reversal_date<priorDates.invoice)||(priorDates.cash&&r.reversal_date<priorDates.cash)||(priorAuditDate&&r.reversal_date<priorAuditDate))mark('Refund reversal historical financial date order mismatch');
            if(!out&&this._cashBalance(c,cash.id,reversal.ordinal)<r.amount)mark('Supplier refund reversal cash budget mismatch');
            const newer=this._all('SELECT q.id,j.rowid AS ordinal,v.rowid AS reversed_ordinal FROM refunds q JOIN journals j ON j.company_id=q.company_id AND j.id=q.journal_id LEFT JOIN journals v ON v.company_id=q.company_id AND v.id=q.reversal_journal_id WHERE q.company_id=? AND q.seq>? AND (q.document_id=? OR q.cash_account_id=?)',c,r.seq,r.document_id,r.cash_account_id);
            if(newer.some(q=>q.ordinal<reversal.ordinal&&(q.reversed_ordinal===null||q.reversed_ordinal>reversal.ordinal)))mark('Refund reversal order mismatch');
          }
        }
      }
      for(const [returnId,total] of sumByReturn){const source=this._get('SELECT credit_total FROM stock_movements WHERE company_id=? AND id=?',c,returnId);if(total>source.credit_total)errors.push(`Refund source credit total mismatch ${returnId}`);}
      for(const [docId,total] of sumByDoc){const doc=this._document(c,docId),credit=exact(this._paid(c,docId),this._commercialCredit(c,docId),-doc.total);if(total>credit)errors.push(`Refund invoice credit total mismatch ${docId}`);}
      return errors;
    },
  };
}
