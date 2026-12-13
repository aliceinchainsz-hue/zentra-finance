import { createHash } from 'node:crypto';
import { formatFixed } from './money.mjs';
import { containsSourceSnapshotReference, sourceSnapshotReference, replaceSourceSnapshot } from './source-snapshot-contract.mjs';

export const RECONCILIATION_RULE_VERSION='RECONCILIATION-LEDGER-PREFIX-v1';
export const RECONCILIATION_MAX_SOURCE_ROWS=100000;
export const RECONCILIATION_MAX_BYTES=16*1024*1024;
const ACTIONS=['reconciliation.create','reconciliation.confirm','reconciliation.void','period.review-close'];
const OUTBOX={'reconciliation.create':'reconciliation.created','reconciliation.confirm':'reconciliation.confirmed','reconciliation.void':'reconciliation.voided','period.review-close':'period.review-closed'};
const FIELDS={'reconciliation.create':['kind','targetId','asOf','declaredBalance','expectedSnapshot','reason'],'reconciliation.confirm':['id','reason','expectedSnapshot'],'reconciliation.void':['id','reason'],'period.review-close':['id','reason','expectedSnapshot']};
const sha=value=>createHash('sha256').update(value).digest('hex');
const isHash=value=>typeof value==='string'&&/^[0-9a-f]{64}$/u.test(value);
const isIso=value=>typeof value==='string'&&/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/u.test(value)&&Number.isFinite(Date.parse(value))&&new Date(value).toISOString()===value;
const exact=(...values)=>values.reduce((sum,value)=>sum+value,0n);

/** Exact signed input, without imposing the per-posting SQLite integer limit. */
export function signedReconciliationBalance(value) {
  if(typeof value!=='string'||value.length===0||value.length>128||!/^-?[0-9]+(?:\.[0-9]{1,2})?$/u.test(value)) {
    const error=new Error('Declared balance must be an exact signed decimal string with at most two fractional digits.');error.code='VALIDATION';error.status=400;throw error;
  }
  const negative=value.startsWith('-'),[whole,fraction='']=(negative?value.slice(1):value).split('.');
  const cents=BigInt(whole+fraction.padEnd(2,'0'));return negative?-cents:cents;
}

export function reconciliationMethods({id,text,date,fail,now,canonical}) {
  const same=(a,b)=>canonical(a)===canonical(b);
  const object=(value,keys)=>value&&typeof value==='object'&&!Array.isArray(value)&&Object.getPrototypeOf(value)===Object.prototype&&Object.keys(value).length===keys.length&&keys.every(key=>Object.hasOwn(value,key));
  const parsed=value=>JSON.parse(value);
  return {
    _reconciliationSize(value,{copies=1}={}) {
      if(Buffer.byteLength(canonical(value),'utf8')*copies>RECONCILIATION_MAX_BYTES)fail('RECONCILIATION_SOURCE_TOO_LARGE','The reconciliation snapshot/report exceeds the supported byte budget.',413);
      return value;
    },
    _reconciliationStoredCopies() {return Number(this._get('PRAGMA user_version').user_version)>=7?1:3;},
    _normalizeReconciliationInput(action,input) {
      if(!object(input,FIELDS[action]))fail('VALIDATION','Unknown or missing reconciliation command fields.');
      const result={...input,reason:text(input.reason,'reason',200)};
      if(action==='reconciliation.create') {
        if(!['party','cash'].includes(input.kind))fail('VALIDATION','Reconciliation kind must be party or cash.');
        result.targetId=text(input.targetId,'targetId',100);result.asOf=date(input.asOf,'asOf');result.declaredBalance=formatFixed(signedReconciliationBalance(input.declaredBalance));
      } else result.id=text(input.id,'id',100);
      if(action!=='reconciliation.void'&&!isHash(input.expectedSnapshot))fail('VALIDATION','An exact source snapshot digest is required.');
      return result;
    },
    _captureReconciliationBaselines(companyId) {
      if(Number(this._get('PRAGMA user_version').user_version)<6)return;
      const anchor=this._get('SELECT COALESCE(MAX(id),0) AS id FROM audit').id;
      const companies=companyId===undefined?this._all('SELECT id FROM companies ORDER BY id'):this._all('SELECT id FROM companies WHERE id=?',companyId);
      for(const company of companies) {
        if(this._get('SELECT company_id FROM reconciliation_baselines WHERE company_id=?',company.id))continue;
        const snapshot={companyId:company.id,journalIds:this._all('SELECT id FROM journals WHERE company_id=? ORDER BY id',company.id).map(j=>j.id),partyIds:this._all('SELECT id FROM parties WHERE company_id=? ORDER BY id',company.id).map(p=>p.id),cashAccountIds:this._all('SELECT id FROM cash_accounts WHERE company_id=? ORDER BY id',company.id).map(a=>a.id),closedPeriods:this._all("SELECT id,start_date,end_date,closed_at,closed_by FROM periods WHERE company_id=? AND status='closed' ORDER BY id",company.id).map(p=>({id:p.id,start:p.start_date,end:p.end_date,closedAt:p.closed_at,closedBy:p.closed_by}))};
        const tenantId=this._get('SELECT tenant_id FROM companies WHERE id=?',company.id).tenant_id;
        this._run('INSERT INTO reconciliation_baselines(company_id,audit_anchor_id,snapshot,created_at) VALUES(?,?,?,?)',company.id,anchor,this._storeProof(tenantId,company.id,canonical(snapshot)),now());
      }
    },
    _reconciliationAuditRows() {return this._sourceReadAuditRows();},
    _reconciliationJournalAudit(j,a,payload,facts) {
      // This recognizes a typed origin CLAIM. A corrupted creator must not
      // erase that claim and turn a future journal into an unaudited baseline.
      // Creator equality is enforced separately after the claim is found.
      if(a.company_id!==j.company_id)return false;
      const simple={document:['document.post','document','journalId'],'document-reversal':['document.reverse','document','reversalJournalId'],payment:['payment.post','payment','journalId'],'payment-reversal':['payment.reverse','payment','reversalJournalId'],transfer:['transfer.post','transfer','journalId'],refund:['refund.post','refund','journalId'],'refund-reversal':['refund.reverse','refund','reversalJournalId']};
      const spec=simple[j.source_type];
      if(spec)return a.action===spec[0]&&a.entity_type===spec[1]&&a.entity_id===j.source_id&&payload?.id===j.source_id&&payload?.[spec[2]]===j.id;
      if(j.source_type==='stock-movement') {
        const movement=facts?facts.stockMovements.get(j.source_id):this._get('SELECT * FROM stock_movements WHERE id=? AND company_id=?',j.source_id,j.company_id);if(!movement||a.entity_type!=='stock-movement')return false;
        if(movement.kind==='reversal')return a.action==='stock.reverse'&&a.entity_id===movement.reversal_of&&payload?.id===movement.reversal_of&&payload?.reversalMovement?.id===movement.id&&payload.reversalMovement.journalId===j.id;
        const action={receipt:'stock.receipt.post',delivery:'stock.delivery.post','customer-return':'stock.return.post','supplier-return':'stock.supplier-return.post'}[movement.kind];
        return a.action===action&&a.entity_id===movement.id&&payload?.id===movement.id&&payload.journalId===j.id;
      }
      return false;
    },
    _reconciliationJournalCreator(j,facts) {
      const table={document:'documents',payment:'payments',transfer:'transfers',refund:'refunds','stock-movement':'stock_movements'}[j.source_type];
      // Reversal documents/payments/refunds retain the original creator. Their
      // new journal's creator is instead bound to its typed reversal audit.
      return table?(facts?facts.creators.get(table)?.get(j.source_id)?.created_by:this._get(`SELECT created_by FROM ${table} WHERE id=? AND company_id=?`,j.source_id,j.company_id)?.created_by):null;
    },
    _reconciliationFacts(c,{auditRows}={}) {
      const audit=auditRows??this._reconciliationAuditRows(),pass=this._sourceReadPass,shared=pass&&audit===pass.auditRows;
      if(shared&&pass.companies.has(c))return pass.companies.get(c);
      const baseline=this._get('SELECT * FROM reconciliation_baselines WHERE company_id=?',c);
      if(!baseline)fail('INTEGRITY_FAILED','The company reconciliation foundation is missing.',409);
      const foundation=parsed(baseline.snapshot),allJournals=this._all('SELECT * FROM journals WHERE company_id=? ORDER BY id',c),journalMap=new Map(allJournals.map(j=>[j.id,j])),reviewRows=this._all('SELECT * FROM period_close_reviews WHERE company_id=?',c),creators=new Map();
      const stockMovements=new Map(this._all('SELECT * FROM stock_movements WHERE company_id=? ORDER BY id',c).map(row=>[row.id,row]));
      for(const table of new Set(allJournals.map(j=>({document:'documents',payment:'payments',transfer:'transfers',refund:'refunds','stock-movement':'stock_movements'})[j.source_type]).filter(Boolean)))creators.set(table,table==='stock_movements'?stockMovements:new Map(this._all(`SELECT id,company_id,created_by FROM "${table}" WHERE company_id=? ORDER BY id`,c).map(row=>[row.id,row])));
      const facts={companyId:c,baseline,foundation,audit,journalMap,reviewRows,creators,stockMovements,origins:new Map(),entries:[],datePeriods:new Map(),periodRows:new Map(),parties:new Map(this._all('SELECT * FROM parties WHERE company_id=? ORDER BY id',c).map(row=>[row.id,row])),cashAccounts:new Map(this._all('SELECT * FROM cash_accounts WHERE company_id=? ORDER BY id',c).map(row=>[row.id,row])),orders:new Map(this._all('SELECT id,company_id,date FROM orders WHERE company_id=? ORDER BY id',c).map(row=>[row.id,row])),orderEvents:new Map(this._all('SELECT id,company_id,date FROM order_events WHERE company_id=? ORDER BY id',c).map(row=>[row.id,row]))};
      facts.reviewsByPeriod=new Map();facts.reviewAudits=new Map();
      for(const review of reviewRows){const list=facts.reviewsByPeriod.get(review.period_id)??[];list.push(review);facts.reviewsByPeriod.set(review.period_id,list);}
      // Preserve all matching audit rows, including duplicates and wrong entity
      // types. The previous .some predicate checked these exact three fields.
      for(const a of audit)if(a.company_id===c&&a.action==='period.review-close'){const list=facts.reviewAudits.get(a.entity_id)??[];list.push(a);facts.reviewAudits.set(a.entity_id,list);}
      for(const a of audit)if(a.company_id===c) {
        let payload;try{payload=parsed(a.payload);}catch{fail('INTEGRITY_FAILED','Malformed source audit payload.',409);}
        const journals=[];
        for(const journalId of new Set([payload?.journalId,payload?.reversalJournalId,payload?.reversalMovement?.journalId].filter(value=>typeof value==='string'))) {
          const j=journalMap.get(journalId);if(!j||!this._reconciliationJournalAudit(j,a,payload,facts))continue;
          if(a.actor_id!==j.created_by)fail('INTEGRITY_FAILED','A journal typed origin has a different creator.',409);
          const sourceCreator=this._reconciliationJournalCreator(j,facts);
          if(sourceCreator!==null&&sourceCreator!==j.created_by)fail('INTEGRITY_FAILED','A journal creator differs from its original source creator.',409);
          const list=facts.origins.get(journalId)??[];list.push(a);facts.origins.set(journalId,list);journals.push(j);
        }
        facts.entries.push({a,payload,journals});
      }
      if(shared)pass.companies.set(c,facts);return facts;
    },
    _reconciliationContext(c,anchor,{auditRows}={}) {
      return this._withSourceReadPass(()=>this._reconciliationContextPass(c,anchor,{auditRows}));
    },
    _reconciliationContextPass(c,anchor,{auditRows}={}) {
      const facts=this._reconciliationFacts(c,{auditRows}),{baseline,foundation,audit,journalMap,reviewRows,origins}=facts,last=audit.at(-1)?.id??0n;
      anchor=anchor===undefined?last:BigInt(anchor);
      if(anchor<baseline.audit_anchor_id||anchor>last)fail('INTEGRITY_FAILED','Invalid reconciliation audit prefix.',409);
      const journalIds=new Set(foundation.journalIds),partyIds=new Set(foundation.partyIds),cashAccountIds=new Set(foundation.cashAccountIds),sourceAudit=new Map(foundation.journalIds.map(journalId=>[journalId,null]));
      for(const journalId of journalIds) {
        const source=origins.get(journalId)??[];
        if(source.length===0&&journalMap.get(journalId)?.source_type!=='opening')fail('INTEGRITY_FAILED','A supported foundation journal is missing its typed creation origin.',409);
        if(source.length>1||source.some(a=>a.id>baseline.audit_anchor_id))fail('INTEGRITY_FAILED','A foundation journal has a future or duplicate typed creation origin.',409);
      }
      const closedAtOrdinal=(financialDate,ordinal)=>{
        // Preserve the actual SQL first-match rule, including corrupt overlaps.
        // Intern the returned row once; dates never retain duplicate full rows.
        if(!facts.datePeriods.has(financialDate)) {
          const selected=this._get('SELECT * FROM periods WHERE company_id=? AND ? BETWEEN start_date AND end_date',c,financialDate);
          if(selected&&!facts.periodRows.has(selected.id))facts.periodRows.set(selected.id,selected);
          facts.datePeriods.set(financialDate,selected?facts.periodRows.get(selected.id):null);
        }
        const period=facts.datePeriods.get(financialDate);
        if(!period)return true;
        if(foundation.closedPeriods.some(p=>p.id===period.id))return true;
        return (facts.reviewsByPeriod.get(period.id)??[]).some(review=>(facts.reviewAudits.get(review.id)??[]).some(a=>a.id<ordinal));
      };
      for(const {a,payload,journals} of facts.entries)if(a.id>baseline.audit_anchor_id&&a.id<=anchor) {
        if(a.action==='party.create'&&a.entity_type==='party') {
          const p=facts.parties.get(a.entity_id);
          if(!p||partyIds.has(p.id)||!same(payload,{id:p.id,code:p.code,name:p.name,kind:p.kind}))fail('INTEGRITY_FAILED','Party creation source mismatch.',409);partyIds.add(p.id);
        }
        if(a.action==='cash-account.create'&&a.entity_type==='cash-account') {
          const account=facts.cashAccounts.get(a.entity_id);
          if(!account||cashAccountIds.has(account.id)||!same(payload,{id:account.id,name:account.name,kind:account.kind,currency:account.currency,balance:'0.00'}))fail('INTEGRITY_FAILED','Cash account creation source mismatch.',409);cashAccountIds.add(account.id);
        }
        // One audit can expose the same inverse both at the top level and in
        // its nested movement DTO. These are one claim, not separate origins.
        for(const j of journals) {
          if(foundation.journalIds.includes(j.id))continue;
          if(journalIds.has(j.id)||(origins.get(j.id)?.length??0)!==1)fail('INTEGRITY_FAILED','A journal has duplicate creation evidence.',409);
          if(closedAtOrdinal(j.date,a.id))fail('INTEGRITY_FAILED','A financial journal was posted after its period was closed.',409);
          journalIds.add(j.id);sourceAudit.set(j.id,a.id.toString());
        }
        // Physical and reservation commands use the same financial period
        // gate even when they create no journal or have zero valuation.
        let operationalDate=null;
        if(a.entity_type==='stock-movement'&&a.action.startsWith('stock.')) {
          const movementId=a.action==='stock.reverse'?payload?.reversalMovement?.id:a.entity_id;
          operationalDate=facts.stockMovements.get(movementId??'')?.date??null;
        } else if(a.action==='order.create'&&a.entity_type==='order')operationalDate=facts.orders.get(a.entity_id)?.date??null;
        else if(a.entity_type==='order-event'&&a.action.startsWith('order.'))operationalDate=facts.orderEvents.get(a.entity_id)?.date??null;
        if(operationalDate&&closedAtOrdinal(operationalDate,a.id))fail('INTEGRITY_FAILED','A physical/order source was created after its period was closed.',409);
        if(a.entity_type==='stock-movement'&&a.action.startsWith('stock.')&&!operationalDate)fail('INTEGRITY_FAILED','A physical source audit has no exact movement.',409);
        if((a.action==='order.create'||(a.entity_type==='order-event'&&a.action.startsWith('order.')))&&!operationalDate)fail('INTEGRITY_FAILED','An order source audit has no exact dated source.',409);
      }
      return {companyId:c,anchor,baseline,foundation,journalIds,partyIds,cashAccountIds,sourceAudit,audit};
    },
    _reconciliationSnapshot(c,kind,targetId,asOf,context) {
      const ctx=context??this._reconciliationContext(c),dimension=kind==='party'?'party_id':kind==='cash'?'cash_account_id':undefined;
      if(kind==='party'&&(!ctx.partyIds.has(targetId)||!this._get('SELECT id FROM parties WHERE company_id=? AND id=?',c,targetId)))fail('NOT_FOUND','Party did not exist in this source prefix.',404);
      if(kind==='cash'&&(!ctx.cashAccountIds.has(targetId)||!this._get('SELECT id FROM cash_accounts WHERE company_id=? AND id=?',c,targetId)))fail('NOT_FOUND','Cash account did not exist in this source prefix.',404);
      let balance=0n;
      const scope=this._lineScope(c,asOf,dimension,targetId),journalBudget=canonical([...ctx.journalIds].sort()),where=`${scope.where} AND l.journal_id IN (SELECT value FROM json_each(?))`,args=[...scope.params,journalBudget];
      const count=this._get(`SELECT COUNT(*) AS count FROM journal_lines l JOIN journals j ON j.id=l.journal_id WHERE ${where}`,...args).count;
      if(count>BigInt(RECONCILIATION_MAX_SOURCE_ROWS))fail('RECONCILIATION_SOURCE_TOO_LARGE','The source prefix exceeds 100000 ledger lines.',413);
      const rows=this._all(`SELECT l.*,j.date,j.source_type,j.source_id,j.reversal_of,j.number AS journal_number FROM journal_lines l JOIN journals j ON j.id=l.journal_id WHERE ${where} ORDER BY j.date,j.created_at,j.id,l.line_no`,...args).map(line=>{
        balance=exact(balance,line.debit,-line.credit);
        return {id:line.id,journalId:line.journal_id,lineNo:Number(line.line_no),date:line.date,accountCode:line.account_code,partyId:line.party_id,cashAccountId:line.cash_account_id,debit:formatFixed(line.debit),credit:formatFixed(line.credit),balance:formatFixed(balance),sourceType:line.source_type,sourceId:line.source_id,reversalOf:line.reversal_of,journalNumber:line.journal_number,description:line.description,sourceAuditId:ctx.sourceAudit.get(line.journal_id)??null};
      });
      return this._reconciliationSize({companyId:c,kind,targetId,asOf,currency:'TRY',ruleVersion:RECONCILIATION_RULE_VERSION,balance:formatFixed(balance),rows});
    },
    _reconciliationPreview(c,params) {
      if(!['party','cash'].includes(params.kind))fail('VALIDATION','Reconciliation kind must be party or cash.');
      const snapshot=this._reconciliationSnapshot(c,params.kind,text(params.targetId,'targetId',100),date(params.asOf,'asOf'));
      const target=snapshot.kind==='party'?this._party(c,snapshot.targetId):this._cash(c,snapshot.targetId);
      return this._reconciliationSize({...snapshot,sourceDigest:sha(canonical(snapshot)),sourceSnapshot:snapshot,targetName:target.name});
    },
    _reconciliation(c,reconciliationId) {
      const row=this._get('SELECT * FROM reconciliations WHERE company_id=? AND id=?',c,reconciliationId);if(!row)fail('NOT_FOUND','Reconciliation not found.',404);return row;
    },
    _reconciliationEventDTO(event) {return {id:event.id,companyId:event.company_id,reconciliationId:event.reconciliation_id,kind:event.kind,reason:event.reason,sourceDigest:event.source_digest,auditAnchorId:event.audit_anchor_id.toString(),createdAt:event.created_at,createdBy:event.created_by};},
    _reconciliationDTO(c,row,{detail=true,context,events,currentSnapshot,capturedSnapshot}={}) {
      return this._withSourceReadPass(()=>this._reconciliationDTOPass(c,row,{detail,context,events,currentSnapshot,capturedSnapshot}));
    },
    _reconciliationDTOPass(c,row,{detail=true,context,events,currentSnapshot,capturedSnapshot}={}) {
      const selected=events??this._all('SELECT * FROM reconciliation_events WHERE company_id=? AND reconciliation_id=? ORDER BY rowid',c,row.id),confirmed=selected.find(event=>event.kind==='confirm'),voided=selected.find(event=>event.kind==='void');
      const targetId=row.kind==='party'?row.party_id:row.cash_account_id,source=currentSnapshot??this._reconciliationSnapshot(c,row.kind,targetId,row.as_of,context),currentDigest=sha(canonical(source));
      if(source.companyId!==c||source.kind!==row.kind||source.targetId!==targetId||source.asOf!==row.as_of||source.currency!=='TRY'||source.ruleVersion!==RECONCILIATION_RULE_VERSION)fail('INTEGRITY_FAILED','A local snapshot differs from its exact reconciliation owner.',409);
      const result={id:row.id,companyId:c,kind:row.kind,targetId,asOf:row.as_of,currency:'TRY',declaredBalance:row.declared_balance,ledgerBalance:row.ledger_balance,difference:row.difference,sourceDigest:row.source_digest,reason:row.reason,createdAt:row.created_at,createdBy:row.created_by,auditAnchorId:row.audit_anchor_id.toString(),ruleVersion:RECONCILIATION_RULE_VERSION,status:voided?'void':confirmed?'confirmed':'created',confirmationEventId:confirmed?.id??null,voidEventId:voided?.id??null,freshness:{currentDigest,isCurrent:currentDigest===row.source_digest}};
      if(detail){const tenantId=this._get('SELECT tenant_id FROM companies WHERE id=?',c).tenant_id;result.sourceSnapshot=this._sourceStoredValue(row.source_snapshot,{tenantId,companyId:c},[],{snapshot:capturedSnapshot});result.events=selected.map(event=>this._reconciliationEventDTO(event));}return this._reconciliationSize(result);
    },
    _createReconciliation(u,c,input) {
      this._openPeriod(c,input.asOf);
      const existing=this._all('SELECT r.id FROM reconciliations r WHERE r.company_id=? AND r.kind=? AND r.as_of=? AND COALESCE(r.party_id,r.cash_account_id)=? AND NOT EXISTS(SELECT 1 FROM reconciliation_events e WHERE e.reconciliation_id=r.id AND e.kind=\'void\')',c,input.kind,input.asOf,input.targetId);
      if(existing.length)fail('ACTIVE_RECONCILIATION','Void the existing active target/date reconciliation before creating another.',409);
      const context=this._reconciliationContext(c),snapshot=this._reconciliationSnapshot(c,input.kind,input.targetId,input.asOf,context),sourceDigest=sha(canonical(snapshot));
      if(sourceDigest!==input.expectedSnapshot)fail('RECONCILIATION_STALE','The ledger changed; read a fresh preview.',409);
      const reconciliationId=id('recon'),declared=signedReconciliationBalance(input.declaredBalance),ledger=signedReconciliationBalance(snapshot.balance),createdAt=now();
      const row={id:reconciliationId,company_id:c,kind:input.kind,party_id:input.kind==='party'?input.targetId:null,cash_account_id:input.kind==='cash'?input.targetId:null,as_of:input.asOf,declared_balance:formatFixed(declared),ledger_balance:snapshot.balance,difference:formatFixed(ledger-declared),source_snapshot:canonical(snapshot),source_digest:sourceDigest,audit_anchor_id:context.anchor,reason:input.reason,created_at:createdAt,created_by:u.id};
      const result=this._reconciliationDTO(c,row,{context,events:[],currentSnapshot:snapshot,capturedSnapshot:snapshot});this._reconciliationSize(result,{copies:this._reconciliationStoredCopies()});
      const storedSnapshot=this._storedSourceSnapshot(c,snapshot,context.anchor,'canonical-v1');
      this._run('INSERT INTO reconciliations(id,company_id,kind,party_id,cash_account_id,as_of,declared_balance,ledger_balance,difference,source_snapshot,source_digest,audit_anchor_id,reason,created_at,created_by) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)',row.id,c,row.kind,row.party_id,row.cash_account_id,row.as_of,row.declared_balance,row.ledger_balance,row.difference,this._storeProof(u.tenantId,c,storedSnapshot),row.source_digest,row.audit_anchor_id,row.reason,row.created_at,row.created_by);
      this._audit(u,c,'reconciliation.create','reconciliation',reconciliationId,result);this._outbox(u,c,OUTBOX['reconciliation.create'],reconciliationId,result);return result;
    },
    _changeReconciliation(u,c,input,kind) {
      const reconciliation=this._reconciliation(c,input.id);this._openPeriod(c,reconciliation.as_of);
      const events=this._all('SELECT * FROM reconciliation_events WHERE company_id=? AND reconciliation_id=? ORDER BY rowid',c,reconciliation.id),voided=events.some(event=>event.kind==='void');
      if(voided)fail(kind==='confirm'?'RECONCILIATION_VOID':'NO_CHANGE','The reconciliation is already void.',409);
      if(kind==='confirm'&&events.some(event=>event.kind==='confirm'))fail('NO_CHANGE','The reconciliation is already confirmed.',409);
      const context=this._reconciliationContext(c),source=this._reconciliationSnapshot(c,reconciliation.kind,reconciliation.party_id??reconciliation.cash_account_id,reconciliation.as_of,context),currentDigest=sha(canonical(source));
      if(kind==='confirm') {
        if(reconciliation.difference!=='0.00')fail('RECONCILIATION_DIFFERENCE','A nonzero difference cannot be confirmed.',409);
        if(input.expectedSnapshot!==reconciliation.source_digest||currentDigest!==reconciliation.source_digest)fail('RECONCILIATION_STALE','The source snapshot is no longer current.',409);
      }
      const eventId=id('recon-event'),createdAt=now(),action=`reconciliation.${kind}`;
      const event={id:eventId,company_id:c,reconciliation_id:reconciliation.id,kind,reason:input.reason,source_digest:reconciliation.source_digest,audit_anchor_id:context.anchor,created_at:createdAt,created_by:u.id},result={companyId:c,action,event:this._reconciliationEventDTO(event),reconciliation:this._reconciliationDTO(c,reconciliation,{context,events:[...events,event],currentSnapshot:source})};this._reconciliationSize(result,{copies:this._reconciliationStoredCopies()});
      this._run('INSERT INTO reconciliation_events(id,company_id,reconciliation_id,kind,reason,source_digest,audit_anchor_id,created_at,created_by) VALUES(?,?,?,?,?,?,?,?,?)',event.id,c,event.reconciliation_id,event.kind,event.reason,event.source_digest,event.audit_anchor_id,event.created_at,event.created_by);
      this._audit(u,c,action,'reconciliation-event',eventId,result);this._outbox(u,c,OUTBOX[action],eventId,result);return result;
    },
    _reconciliationActorAt(c,userId,anchor) {
      const company=this._get('SELECT tenant_id FROM companies WHERE id=?',c),baseline=company&&this._get('SELECT * FROM access_baselines WHERE tenant_id=?',company.tenant_id);
      if(!baseline||anchor<baseline.audit_anchor_id)return null;
      const users=new Map(parsed(baseline.snapshot).users.map(user=>[user.id,user]));
      for(const a of this._all('SELECT * FROM audit WHERE tenant_id=? AND id>? AND id<=? ORDER BY id',company.tenant_id,baseline.audit_anchor_id,anchor)) {
        if(a.entity_type==='access-event') {
          const event=this._get('SELECT tenant_id,company_id,after_state FROM access_events WHERE id=?',a.entity_id);if(event){const after=parsed(event.after_state);users.set(after.id,after);}
        } else if(a.action==='company.create') {
          const actor=users.get(a.actor_id);if(actor)users.set(actor.id,{...actor,companyIds:[...new Set([...actor.companyIds,a.entity_id])].sort()});
        }
      }
      return users.get(userId)??null;
    },
    _reconciliationProofs(c) {
      const audit=this._reconciliationAuditRows(),previous=new Map(audit.map((a,index)=>[a.id,audit[index-1]?.id??0n])),byId=new Map();
      for(const a of audit)if(a.company_id===c&&ACTIONS.includes(a.action)) {
        if(byId.has(a.entity_id))fail('INTEGRITY_FAILED','Duplicate reconciliation source audit.',409);byId.set(a.entity_id,a);
      }
      return {audit,previous,byId};
    },
    _reconciliationEventsAt(c,reconciliationId,anchor,proofs) {
      return this._all('SELECT * FROM reconciliation_events WHERE company_id=? AND reconciliation_id=?',c,reconciliationId).filter(event=>{const a=proofs.byId.get(event.id);return a&&a.id<=anchor;}).sort((a,b)=>Number(proofs.byId.get(a.id).id-proofs.byId.get(b.id).id));
    },
    _periodStateAt(c,period,anchor,context,proofs) {
      if(context.foundation.closedPeriods.some(p=>p.id===period.id))return 'closed';
      const review=this._get('SELECT id FROM period_close_reviews WHERE company_id=? AND period_id=?',c,period.id);
      return review&&proofs.byId.get(review.id)?.id<=anchor?'closed':'open';
    },
    _periodReadiness(c,periodId,{anchor,integrity=true}={}) {
      return this._withSourceReadPass(()=>this._periodReadinessPass(c,periodId,{anchor,integrity}));
    },
    _periodReadinessPass(c,periodId,{anchor,integrity=true}={}) {
      const period=this._get('SELECT * FROM periods WHERE company_id=? AND id=?',c,periodId);if(!period)fail('NOT_FOUND','Period not found.',404);
      const context=this._reconciliationContext(c,anchor),proofs=this._reconciliationProofs(c),status=this._periodStateAt(c,period,context.anchor,context,proofs),sourceSnapshot=this._reconciliationSnapshot(c,'company',c,period.end_date,context),sourceDigest=sha(canonical(sourceSnapshot));
      const targets=new Map();for(const row of sourceSnapshot.rows)for(const [kind,targetId] of [['party',row.partyId],['cash',row.cashAccountId]])if(targetId)targets.set(`${kind}:${targetId}`,{kind,targetId});
      const blockers=[],requirements=[];
      for(const {kind,targetId} of [...targets.values()].sort((a,b)=>`${a.kind}:${a.targetId}`.localeCompare(`${b.kind}:${b.targetId}`))) {
        const snapshot=this._reconciliationSnapshot(c,kind,targetId,period.end_date,context),digest=sha(canonical(snapshot));
        const candidates=this._all('SELECT * FROM reconciliations WHERE company_id=? AND kind=? AND as_of=? AND COALESCE(party_id,cash_account_id)=?',c,kind,period.end_date,targetId).filter(row=>{const proof=proofs.byId.get(row.id);return proof&&proof.id<=context.anchor;}).map(row=>({row,events:this._reconciliationEventsAt(c,row.id,context.anchor,proofs)})).sort((a,b)=>Number(proofs.byId.get(b.row.id).id-proofs.byId.get(a.row.id).id));
        const selected=candidates.find(candidate=>!candidate.events.some(event=>event.kind==='void'))??candidates[0],row=selected?.row,confirmation=selected?.events.find(event=>event.kind==='confirm'),voided=selected?.events.some(event=>event.kind==='void'),state=!row?'missing':voided?'void':confirmation?'confirmed':'created',isCurrent=Boolean(row&&row.source_digest===digest);
        const requirement={kind,targetId,asOf:period.end_date,ledgerBalance:snapshot.balance,sourceDigest:digest,reconciliationId:row?.id??null,status:state,declaredBalance:row?.declared_balance??null,difference:row?.difference??null,reconciliationSourceDigest:row?.source_digest??null,confirmationEventId:confirmation?.id??null,isCurrent,sourceRowCount:snapshot.rows.length};requirements.push(requirement);
        const codes=[];if(!row)codes.push('MISSING_RECONCILIATION');else {if(state==='void')codes.push('RECONCILIATION_VOID');else if(state!=='confirmed')codes.push('RECONCILIATION_UNCONFIRMED');if(row.difference!=='0.00')codes.push('RECONCILIATION_DIFFERENCE');if(!isCurrent)codes.push('RECONCILIATION_STALE');}
        blockers.push(...codes.map(code=>({code,kind,targetId,reconciliationId:row?.id??null})));
      }
      if(status==='closed')blockers.push({code:'PERIOD_CLOSED',kind:null,targetId:null,reconciliationId:null});
      const integrityOk=!integrity||(this._verifyCompany(c).ok&&this._verifyReconciliationGlobal({schemaVersion:Number(this._get('PRAGMA user_version').user_version)}).ok&&this._verifyAccess({schemaVersion:Number(this._get('PRAGMA user_version').user_version)}).ok),trialBalanceDifference=sourceSnapshot.balance;
      if(!integrityOk)blockers.push({code:'INTEGRITY_FAILED',kind:null,targetId:null,reconciliationId:null});
      if(trialBalanceDifference!=='0.00')blockers.push({code:'UNBALANCED_JOURNAL',kind:null,targetId:null,reconciliationId:null});
      const snapshot={companyId:c,periodId:period.id,start:period.start_date,end:period.end_date,status,currency:'TRY',ruleVersion:RECONCILIATION_RULE_VERSION,sourceDigest,sourceSnapshot,requirements,blockers,ready:blockers.length===0,integrityOk,trialBalanceDifference};
      let openDocumentCount=0,openOrderCount=0;
      if(integrity){openDocumentCount=this._all('SELECT * FROM documents WHERE company_id=? AND date<=?',c,period.end_date).filter(d=>this._outstanding(d,period.end_date)!==0n).length;openOrderCount=this._all('SELECT id FROM orders WHERE company_id=? AND date<=?',c,period.end_date).filter(o=>['open','partial'].includes(this._orderTotals(c,o.id,period.end_date).status)).length;}
      return this._reconciliationSize({...snapshot,snapshotId:sha(canonical(snapshot)),generatedAt:now(),information:{openDocumentCount,openOrderCount}});
    },
    _closeReviewedPeriod(u,c,input) {
      const period=this._get('SELECT * FROM periods WHERE company_id=? AND id=?',c,input.id);if(!period)fail('NOT_FOUND','Period not found.',404);if(period.status==='closed')fail('PERIOD_CLOSED','Period is already closed.',409);
      const readiness=this._periodReadiness(c,period.id);
      // Readiness already ran these complete verifiers in the same unchanged
      // writer transaction. The post-write precommit pass remains independent.
      if(!readiness.integrityOk)fail('INTEGRITY_FAILED','Source integrity prevents period close.',409);
      if(input.expectedSnapshot!==readiness.snapshotId)fail('PERIOD_REVIEW_STALE','Readiness changed; read the current review.',409);
      if(!readiness.ready)fail('PERIOD_NOT_READY','Every active ledger dimension requires a current zero-difference confirmation.',409);
      const {snapshotId,generatedAt,information,...snapshot}=readiness,reviewId=id('period-review'),anchor=this._get('SELECT COALESCE(MAX(id),0) AS id FROM audit').id,createdAt=now();
      const review={id:reviewId,companyId:c,periodId:period.id,reason:input.reason,readinessDigest:snapshotId,readinessSnapshot:snapshot,auditAnchorId:anchor.toString(),createdAt,createdBy:u.id},result={id:period.id,start:period.start_date,end:period.end_date,status:'closed',review};
      this._reconciliationSize(result,{copies:this._reconciliationStoredCopies()});
      const storedSnapshot=this._sourceContractEnabled()?replaceSourceSnapshot(snapshot,['sourceSnapshot'],parsed(this._storedSourceSnapshot(c,snapshot.sourceSnapshot,anchor,'ledger-v1'))):snapshot;
      this._run('INSERT INTO period_close_reviews(id,company_id,period_id,reason,readiness_snapshot,readiness_digest,audit_anchor_id,created_at,created_by) VALUES(?,?,?,?,?,?,?,?,?)',reviewId,c,period.id,input.reason,this._storeProof(u.tenantId,c,canonical(storedSnapshot)),snapshotId,anchor,createdAt,u.id);
      this._run("UPDATE periods SET status='closed',closed_at=?,closed_by=? WHERE company_id=? AND id=?",createdAt,u.id,c,period.id);
      this._audit(u,c,'period.review-close','period-close-review',reviewId,result);this._outbox(u,c,OUTBOX['period.review-close'],reviewId,result);return result;
    },
    _verifyLegacyPeriodClosures(c,{periodIds}={}) {
      const errors=[];
      for(const period of this._all('SELECT * FROM periods WHERE company_id=?',c)) {
        if(periodIds&&!periodIds.has(period.id))continue;
        if(period.status==='open'){if(period.closed_at!==null||period.closed_by!==null)errors.push(`Open period has closure metadata ${period.id}`);continue;}
        const result={id:period.id,start:period.start_date,end:period.end_date,status:'closed'},audit=this._all("SELECT * FROM audit WHERE company_id=? AND action='period.close' AND entity_id=?",c,period.id),out=this._all("SELECT * FROM outbox WHERE company_id=? AND event_type='period.closed' AND entity_id=?",c,period.id),cache=this._all("SELECT * FROM idempotency WHERE company_id=? AND action='period.close'",c).filter(r=>{try{return parsed(r.response).id===period.id;}catch{return false;}}),company=this._get('SELECT tenant_id FROM companies WHERE id=?',c),actor=this._get('SELECT tenant_id FROM users WHERE id=?',period.closed_by);
        if(!isIso(period.closed_at)||!actor||actor.tenant_id!==company.tenant_id||audit.length!==1||audit[0].entity_type!=='period'||audit[0].actor_id!==period.closed_by||audit[0].tenant_id!==company.tenant_id||!isIso(audit[0].occurred_at)||audit[0].occurred_at<period.closed_at||!same(parsed(audit[0].payload),result)||out.length!==1||out[0].tenant_id!==company.tenant_id||!same(parsed(out[0].payload),result)||cache.length!==1||cache[0].user_id!==period.closed_by||cache[0].tenant_id!==company.tenant_id||!same(parsed(cache[0].response),result)||!isHash(cache[0].payload_hash))errors.push(`Legacy period closure source mismatch ${period.id}`);
        if(audit.length===1&&Number(this._get('PRAGMA user_version').user_version)>=5) {
          const accessBaseline=this._get('SELECT audit_anchor_id FROM access_baselines WHERE tenant_id=?',company.tenant_id);
          if(accessBaseline&&audit[0].id>accessBaseline.audit_anchor_id) {
            const preceding=this._get('SELECT COALESCE(MAX(id),0) AS id FROM audit WHERE id<?',audit[0].id).id,past=this._reconciliationActorAt(c,period.closed_by,preceding);
            if(!past||!past.active||past.role!=='admin'||past.tenantId!==company.tenant_id||!past.companyIds.includes(c))errors.push(`Legacy period closure historical authority mismatch ${period.id}`);
          }
          // Before the access baseline there is no reconstructible role or
          // membership history. Keep that explicit imported-source boundary;
          // today's role/active state never substitutes for historical proof.
        }
      }
      return errors;
    },
    _verifyReconciliationGlobal({schemaVersion=6}={}) {
      if(schemaVersion<6)return {ok:true,errors:[]};
      const errors=[],companies=new Map(this._all('SELECT id,tenant_id FROM companies').map(c=>[c.id,c])),rows=new Map([...this._all('SELECT id,company_id FROM reconciliations').map(r=>[r.id,{...r,action:'reconciliation.create',type:'reconciliation'}]),...this._all('SELECT id,company_id,kind FROM reconciliation_events').map(r=>[r.id,{...r,action:`reconciliation.${r.kind}`,type:'reconciliation-event'}]),...this._all('SELECT id,company_id FROM period_close_reviews').map(r=>[r.id,{...r,action:'period.review-close',type:'period-close-review'}])]);
      for(const a of this._reconciliationAuditRows().filter(a=>ACTIONS.includes(a.action)||['reconciliation','reconciliation-event','period-close-review'].includes(a.entity_type))) {
        const row=rows.get(a.entity_id);if(!row||row.company_id!==a.company_id||row.action!==a.action||row.type!==a.entity_type||companies.get(a.company_id)?.tenant_id!==a.tenant_id)errors.push(`Orphan reconciliation audit ${a.id}`);
      }
      for(const out of this._all('SELECT * FROM outbox').filter(out=>Object.values(OUTBOX).includes(out.event_type))) {const row=rows.get(out.entity_id);if(!row||row.company_id!==out.company_id||OUTBOX[row.action]!==out.event_type||companies.get(out.company_id)?.tenant_id!==out.tenant_id)errors.push(`Orphan reconciliation outbox ${out.id}`);}
      for(const cache of this._all('SELECT * FROM idempotency').filter(cache=>ACTIONS.includes(cache.action))) {
        let result;try{result=parsed(cache.response);}catch{errors.push('Malformed reconciliation receipt');continue;}
        const sourceId=cache.action==='reconciliation.create'?result.id:cache.action==='period.review-close'?result.review?.id:result.event?.id,row=rows.get(sourceId);
        if(!row||row.company_id!==cache.company_id||row.action!==cache.action||companies.get(cache.company_id)?.tenant_id!==cache.tenant_id)errors.push(`Orphan reconciliation receipt ${sourceId}`);
      }
      return {ok:errors.length===0,errors};
    },
    _verifyReconciliations(c,{schemaVersion=6}={}) {
      try {return this._withSourceReadPass(()=>this._verifyReconciliationSource(c,{schemaVersion}));}
      catch(error){return ['Malformed reconciliation source; verification refused. '+(error?.message??'Unknown source verification failure.')];}
    },
    _verifyReconciliationSource(c,{schemaVersion=6}={}) {
      if(schemaVersion<6)return this._verifyLegacyPeriodClosures(c);
      const errors=[],context=this._reconciliationContext(c),baseline=context.baseline,foundation=context.foundation,proofs=this._reconciliationProofs(c),company=this._get('SELECT tenant_id FROM companies WHERE id=?',c);
      const keys=['companyId','journalIds','partyIds','cashAccountIds','closedPeriods'];
      if(!object(foundation,keys)||foundation.companyId!==c||!isIso(baseline.created_at))errors.push('Invalid reconciliation foundation topology');
      for(const [key,table] of [['journalIds','journals'],['partyIds','parties'],['cashAccountIds','cash_accounts']]) {
        const list=foundation[key];if(!Array.isArray(list)||new Set(list).size!==list.length||!same(list,[...list].sort())||list.some(item=>typeof item!=='string'||!this._get(`SELECT id FROM ${table} WHERE id=? AND company_id=?`,item,c)))errors.push(`Invalid reconciliation foundation ${key}`);
      }
      if(!Array.isArray(foundation.closedPeriods)||!same(foundation.closedPeriods.map(p=>p.id),foundation.closedPeriods.map(p=>p.id).sort())||new Set(foundation.closedPeriods.map(p=>p.id)).size!==foundation.closedPeriods.length)errors.push('Invalid legacy closed-period foundation');
      for(const closed of foundation.closedPeriods) {
        const p=this._get('SELECT * FROM periods WHERE id=? AND company_id=?',closed.id,c);if(!object(closed,['id','start','end','closedAt','closedBy'])||!p||p.status!=='closed'||p.start_date!==closed.start||p.end_date!==closed.end||p.closed_at!==closed.closedAt||p.closed_by!==closed.closedBy)errors.push(`Legacy closed period projection mismatch ${closed.id}`);
      }
      errors.push(...this._verifyLegacyPeriodClosures(c,{periodIds:new Set(foundation.closedPeriods.map(p=>p.id))}));
      for(const [budget,table] of [[context.journalIds,'journals'],[context.partyIds,'parties'],[context.cashAccountIds,'cash_accounts']])if(!same([...budget].sort(),this._all(`SELECT id FROM ${table} WHERE company_id=? ORDER BY id`,c).map(row=>row.id)))errors.push(`Unanchored current source ${table}`);
      const reconciliations=this._all('SELECT * FROM reconciliations WHERE company_id=?',c),events=this._all('SELECT * FROM reconciliation_events WHERE company_id=?',c),reviews=this._all('SELECT * FROM period_close_reviews WHERE company_id=?',c),sourceRows=[...reconciliations.map(row=>({row,action:'reconciliation.create',type:'reconciliation'})),...events.map(row=>({row,action:`reconciliation.${row.kind}`,type:'reconciliation-event'})),...reviews.map(row=>({row,action:'period.review-close',type:'period-close-review'}))],active=new Map();
      sourceRows.sort((a,b)=>Number((proofs.byId.get(a.row.id)?.id??0n)-(proofs.byId.get(b.row.id)?.id??0n)));
      for(const {row,action,type} of sourceRows) {
        const proof=proofs.byId.get(row.id),actor=proof&&this._reconciliationActorAt(c,row.created_by,row.audit_anchor_id);
        if(!proof||proof.action!==action||proof.entity_type!==type||proof.actor_id!==row.created_by||proof.tenant_id!==company.tenant_id||proofs.previous.get(proof.id)!==row.audit_anchor_id||!isIso(row.created_at)||!isIso(proof.occurred_at)||proof.occurred_at<row.created_at||row.audit_anchor_id<baseline.audit_anchor_id||!actor||!actor.active||actor.tenantId!==company.tenant_id||!actor.companyIds.includes(c)||!(action==='period.review-close'?['admin']:['admin','accountant']).includes(actor.role)){errors.push(`Reconciliation source authority/anchor mismatch ${row.id}`);continue;}
        const prefix=this._reconciliationContext(c,row.audit_anchor_id);let result,input;
        if(action==='reconciliation.create') {
          const targetId=row.party_id??row.cash_account_id,snapshot=this._reconciliationSnapshot(c,row.kind,targetId,row.as_of,prefix),digest=sha(canonical(snapshot)),key=`${row.kind}:${targetId}:${row.as_of}`,period=this._get('SELECT * FROM periods WHERE company_id=? AND ? BETWEEN start_date AND end_date',c,row.as_of);
          const saved=parsed(row.source_snapshot),expected=containsSourceSnapshotReference(saved)?sourceSnapshotReference(snapshot,{tenantId:company.tenant_id,companyId:c,anchorId:row.audit_anchor_id,anchorHash:row.audit_anchor_id===0n?'0'.repeat(64):proofs.audit.find(a=>a.id===row.audit_anchor_id)?.hash,order:'canonical-v1'}):snapshot;
          if(!period||this._periodStateAt(c,period,row.audit_anchor_id,prefix,proofs)!=='open'||active.has(key)||!same(saved,expected)||row.source_digest!==digest||row.ledger_balance!==snapshot.balance||formatFixed(signedReconciliationBalance(row.declared_balance))!==row.declared_balance||row.difference!==formatFixed(signedReconciliationBalance(snapshot.balance)-signedReconciliationBalance(row.declared_balance))){errors.push(`Reconciliation capture source mismatch ${row.id}`);continue;}
          active.set(key,row.id);result=this._reconciliationDTO(c,row,{context:prefix,events:[],currentSnapshot:snapshot,capturedSnapshot:snapshot});input={kind:row.kind,targetId,asOf:row.as_of,declaredBalance:row.declared_balance,expectedSnapshot:row.source_digest,reason:row.reason};
        } else if(action==='reconciliation.confirm'||action==='reconciliation.void') {
          const reconciliation=this._reconciliation(c,row.reconciliation_id),previous=this._reconciliationEventsAt(c,reconciliation.id,row.audit_anchor_id,proofs),createdProof=proofs.byId.get(reconciliation.id),period=this._get('SELECT * FROM periods WHERE company_id=? AND ? BETWEEN start_date AND end_date',c,reconciliation.as_of),snapshot=this._reconciliationSnapshot(c,reconciliation.kind,reconciliation.party_id??reconciliation.cash_account_id,reconciliation.as_of,prefix);
          if(!createdProof||createdProof.id>row.audit_anchor_id||!period||this._periodStateAt(c,period,row.audit_anchor_id,prefix,proofs)!=='open'||previous.some(event=>event.kind==='void')||row.source_digest!==reconciliation.source_digest||(row.kind==='confirm'&&(previous.some(event=>event.kind==='confirm')||reconciliation.difference!=='0.00'||sha(canonical(snapshot))!==reconciliation.source_digest))){errors.push(`Reconciliation transition source mismatch ${row.id}`);continue;}
          if(row.kind==='void')active.delete(`${reconciliation.kind}:${reconciliation.party_id??reconciliation.cash_account_id}:${reconciliation.as_of}`);
          const event=this._reconciliationEventDTO(row);result={companyId:c,action,event,reconciliation:this._reconciliationDTO(c,reconciliation,{context:prefix,events:[...previous,row],currentSnapshot:snapshot})};input={id:reconciliation.id,reason:row.reason,...(row.kind==='confirm'?{expectedSnapshot:row.source_digest}:{})};
        } else {
          const period=this._get('SELECT * FROM periods WHERE company_id=? AND id=?',c,row.period_id),readiness=this._periodReadiness(c,row.period_id,{anchor:row.audit_anchor_id,integrity:false}),{snapshotId,generatedAt,information,...snapshot}=readiness;
          const saved=parsed(row.readiness_snapshot),expected=containsSourceSnapshotReference(saved)?replaceSourceSnapshot(snapshot,['sourceSnapshot'],sourceSnapshotReference(snapshot.sourceSnapshot,{tenantId:company.tenant_id,companyId:c,anchorId:row.audit_anchor_id,anchorHash:row.audit_anchor_id===0n?'0'.repeat(64):proofs.audit.find(a=>a.id===row.audit_anchor_id)?.hash,order:'ledger-v1'})):snapshot;
          if(!period||period.status!=='closed'||period.closed_at!==row.created_at||period.closed_by!==row.created_by||!snapshot.ready||snapshot.status!=='open'||row.readiness_digest!==snapshotId||!same(saved,expected)){errors.push(`Period review source mismatch ${row.id}`);continue;}
          const review={id:row.id,companyId:c,periodId:row.period_id,reason:row.reason,readinessDigest:row.readiness_digest,readinessSnapshot:snapshot,auditAnchorId:row.audit_anchor_id.toString(),createdAt:row.created_at,createdBy:row.created_by};result={id:period.id,start:period.start_date,end:period.end_date,status:'closed',review};input={id:period.id,reason:row.reason,expectedSnapshot:row.readiness_digest};
        }
        this._reconciliationSize(result,{copies:schemaVersion>=7?1:3});
        if(text(row.reason,'reason',200)!==row.reason)errors.push(`Noncanonical reconciliation reason ${row.id}`);
        const out=this._all('SELECT * FROM outbox WHERE entity_id=?',row.id),cache=this._all('SELECT * FROM idempotency WHERE company_id=? AND action=?',c,action).filter(receipt=>{try{const saved=parsed(receipt.response);return (action==='reconciliation.create'?saved.id:action==='period.review-close'?saved.review?.id:saved.event?.id)===row.id;}catch{return false;}});
        const owner={tenantId:company.tenant_id,companyId:c},typed=[proof.payload,...out.map(row=>row.payload),...cache.map(row=>row.response)].some(value=>containsSourceSnapshotReference(parsed(value))),expectedTemplate=typed?this._expectedSourceProof(action,result,owner):undefined;
        if(!this._sourceProofMatches(proof.payload,result,owner,{action,expectedTemplate})||out.length!==1||out[0].tenant_id!==company.tenant_id||out[0].company_id!==c||out[0].event_type!==OUTBOX[action]||!isIso(out[0].created_at)||out[0].created_at<row.created_at||!this._sourceProofMatches(out[0].payload,result,owner,{action,expectedTemplate})||cache.length!==1||cache[0].tenant_id!==company.tenant_id||cache[0].user_id!==row.created_by||cache[0].payload_hash!==sha(canonical(input))||!isIso(cache[0].created_at)||cache[0].created_at<row.created_at||!this._sourceProofMatches(cache[0].response,result,owner,{action,serializer:'json',expectedTemplate}))errors.push(`Reconciliation audit/outbox/receipt mismatch ${row.id}`);
      }
      const legacyClosed=new Set(foundation.closedPeriods.map(p=>p.id));
      for(const p of this._all('SELECT * FROM periods WHERE company_id=?',c)) {
        if(p.status==='open'&&(p.closed_at!==null||p.closed_by!==null||reviews.some(r=>r.period_id===p.id)))errors.push(`Open period review projection mismatch ${p.id}`);
        if(p.status==='closed'&&!legacyClosed.has(p.id)&&reviews.filter(r=>r.period_id===p.id).length!==1)errors.push(`Closed period lacks review source ${p.id}`);
      }
      for(const a of this._all("SELECT * FROM audit WHERE company_id=? AND action='period.close'",c))if(a.id>baseline.audit_anchor_id||!legacyClosed.has(a.entity_id))errors.push(`New legacy close bypass ${a.id}`);
      return errors;
    },
  };
}
