import { parseFixed, formatFixed, addBounded, roundHalfUp } from './money.mjs';
import { isValidGtin, GTIN_MESSAGE } from './gtin.mjs';

// An explicit first-package policy, not a claim about statutory valuation.
export const COST_RULE_VERSION = 'STOCK-MWA-HALF-UP-v1';
const exact = (...values) => values.reduce((sum,value)=>sum+value,0n);
const abs = value => value<0n?-value:value;
const qty = value => parseFixed(value,3,{positive:true,label:'quantity'});
const active = (movement,asOf) => (!asOf||movement.date<=asOf) && (movement.status==='posted'||(asOf&&movement.reversal_date>asOf));

export function cumulativeAllocation(total,quantity,cumulative,already) {
  if(quantity<=0n||cumulative<0n||cumulative>quantity||total<0n||already<0n) throw Object.assign(new Error('Invalid cumulative allocation.'),{status:400,code:'VALIDATION'});
  const target=cumulative===quantity?total:roundHalfUp(total*cumulative,quantity);
  if(target<already) throw Object.assign(new Error('Allocation dependency must be reversed in order.'),{status:409,code:'STOCK_DEPENDENCY'});
  return addBounded(target,-already);
}
export function weightedIssueCost(quantity,value,issued) {
  if(quantity<=0n||issued<=0n||issued>quantity||value<0n) throw Object.assign(new Error('Insufficient stock.'),{status:409,code:'INSUFFICIENT_STOCK'});
  return issued===quantity?value:roundHalfUp(value*issued,quantity);
}
export function displayedUnitCost(value,quantity) {
  return formatFixed(quantity===0n?0n:roundHalfUp(value*100000n,quantity),4);
}

/** Methods share FinanceService's authorized transaction; there are no autonomous DB reads. */
export function inventoryMethods({id,text,date,fail,now}) {
  return {
    _product(c,productId) {
      const p=this._get('SELECT * FROM products WHERE company_id=? AND id=?',c,productId);
      if(!p)fail('NOT_FOUND','Product not found.',404);
      return p;
    },
    _createProduct(u,c,input) {
      const p={id:id('product'),code:text(input.code,'code',40),name:text(input.name,'name',160),unit:text(input.unit,'unit',30)};
      // Optional GTIN barcode (schema v10). Absent/empty keeps the pre-v10 receipt shape exactly.
      if(input.barcode!==undefined&&input.barcode!==null&&input.barcode!==''){
        if(!isValidGtin(input.barcode))fail('VALIDATION',GTIN_MESSAGE);
        const owner=this._get('SELECT code FROM products WHERE company_id=? AND barcode=?',c,input.barcode);
        if(owner)fail('BARCODE_DUPLICATE','Bu barkod şirkette başka bir ürüne ait: '+owner.code,409);
        p.barcode=input.barcode;
      }
      this._run('INSERT INTO products(id,company_id,code,name,unit,created_at,created_by,barcode) VALUES(?,?,?,?,?,?,?,?)',p.id,c,p.code,p.name,p.unit,now(),u.id,p.barcode??null);
      this._audit(u,c,'product.create','product',p.id,p);this._outbox(u,c,'product.created',p.id,p);return p;
    },
    _stockMovement(c,movementId) {
      const s=this._get("SELECT * FROM stock_movements WHERE company_id=? AND id=? AND status<>'building'",c,movementId);
      if(!s)fail('NOT_FOUND','Stock movement not found.',404);return s;
    },
    _stockDocumentLine(c,documentId,lineId) {
      const l=this._get('SELECT l.*,p.code AS product_code,p.name AS product_name,p.unit FROM document_lines l JOIN documents d ON d.id=l.document_id JOIN products p ON p.id=l.product_id AND p.company_id=d.company_id WHERE d.company_id=? AND d.id=? AND l.id=?',c,documentId,lineId);
      if(!l)fail('STOCK_LINE_REQUIRED','A product line belonging to this invoice is required.',400);return l;
    },
    _stockRows(c,asOf,productId) {
      const clauses=["s.company_id=?","s.status IN ('posted','reversed')"],args=[c];
      if(asOf){clauses.push('s.date<=?');args.push(asOf);}
      if(productId){clauses.push('l.product_id=?');args.push(productId);}
      return this._all(`SELECT l.*,s.seq,s.number,s.kind,s.date,s.document_id,s.delivery_id,s.receipt_id,s.status,s.reversal_movement_id,s.reversal_date,s.reversal_reason,s.journal_id,s.source_journal_id,s.rule_version,s.reason,p.code AS product_code,p.name AS product_name,p.unit FROM stock_lines l JOIN stock_movements s ON s.company_id=l.company_id AND s.id=l.movement_id JOIN products p ON p.company_id=l.company_id AND p.id=l.product_id WHERE ${clauses.join(' AND ')} ORDER BY s.seq,l.line_no`,...args);
    },
    _stockBudget(c,asOf,productId,maxSourceRows) {
      if(maxSourceRows===undefined)return;
      if(!Number.isSafeInteger(maxSourceRows)||maxSourceRows<0||maxSourceRows>100000)fail('VALIDATION','Invalid stock report source limit.');
      const clauses=["s.company_id=?","s.status IN ('posted','reversed')"],args=[c];
      if(asOf){clauses.push('s.date<=?');args.push(asOf);}if(productId){clauses.push('l.product_id=?');args.push(productId);}
      let count=this._get(`SELECT COUNT(*) AS count FROM stock_lines l JOIN stock_movements s ON s.company_id=l.company_id AND s.id=l.movement_id WHERE ${clauses.join(' AND ')}`,...args).count;
      if(!productId){
        const financialCutoff=asOf?' AND j.date<=?':'',documentCutoff=asOf?' AND d.date<=?':'',cutoffArgs=asOf?[c,asOf]:[c];
        count+=this._get('SELECT COUNT(*) AS count FROM products WHERE company_id=?',c).count;
        count+=this._get(`SELECT COUNT(*) AS count FROM document_lines l JOIN documents d ON d.id=l.document_id WHERE d.company_id=? AND l.product_id IS NOT NULL${documentCutoff}`,...cutoffArgs).count;
        count+=this._get(`SELECT COUNT(*) AS count FROM journal_lines l JOIN journals j ON j.id=l.journal_id AND j.company_id=l.company_id WHERE l.company_id=? AND j.status='posted' AND l.account_code IN ('153','159','621','689')${financialCutoff}`,...cutoffArgs).count;
      }
      if(count>BigInt(maxSourceRows))fail('CSV_EXPORT_TOO_LARGE','Stock report exceeds the source row limit.',413);
    },
    _stockState(c,productId,asOf) {
      const args=[c,productId],cutoff=asOf?' AND s.date<=?':'';if(asOf)args.push(asOf);
      const latest=this._get(`SELECT l.quantity_after,l.value_after,s.date FROM stock_lines l JOIN stock_movements s ON s.company_id=l.company_id AND s.id=l.movement_id WHERE l.company_id=? AND l.product_id=? AND s.status IN ('posted','reversed')${cutoff} ORDER BY s.seq DESC,l.line_no DESC LIMIT 1`,...args);
      return {quantity:latest?.quantity_after??0n,value:latest?.value_after??0n,date:latest?.date??null};
    },
    _stockActivity(c,{documentLineId,deliveryLineId,receiptLineId,kind,asOf}) {
      const clauses=['l.company_id=?',"s.kind<>'reversal'"],args=[c];
      if(documentLineId){clauses.push('l.document_line_id=?');args.push(documentLineId);}
      if(deliveryLineId){clauses.push('l.delivery_line_id=?');args.push(deliveryLineId);}
      if(receiptLineId){clauses.push('l.receipt_line_id=?');args.push(receiptLineId);}
      if(kind){clauses.push('s.kind=?');args.push(kind);}
      const rows=this._all(`SELECT l.*,s.status,s.date,s.reversal_date FROM stock_lines l JOIN stock_movements s ON s.company_id=l.company_id AND s.id=l.movement_id WHERE ${clauses.join(' AND ')}`,...args);
      let quantity=0n,cost=0n,sourceCost=0n,net=0n,tax=0n;
      for(const l of rows)if(active(l,asOf)){quantity=exact(quantity,abs(l.quantity_delta));cost=exact(cost,abs(l.value_delta));sourceCost=exact(sourceCost,l.original_receipt_cost??0n);net=exact(net,l.net_credit);tax=exact(tax,l.tax_credit);}
      return {quantity,cost,sourceCost,net,tax};
    },
    _commercialCredit(c,documentId,asOf) {
      let total=0n;
      for(const s of this._all("SELECT * FROM stock_movements WHERE company_id=? AND document_id=? AND kind IN ('customer-return','supplier-return')",c,documentId))if(active(s,asOf))total=exact(total,s.credit_total);
      return total;
    },
    _latestCommercialDate(c,documentId) {
      const rows=this._all("SELECT date,reversal_date FROM stock_movements WHERE company_id=? AND document_id=? AND kind IN ('customer-return','supplier-return')",c,documentId);
      return rows.flatMap(s=>[s.date,s.reversal_date]).filter(Boolean).sort().at(-1)??null;
    },
    _stockFinancialDate(c,doc,financialDate) {
      const latest=this._latestCommercialDate(c,doc.id);
      if(latest&&financialDate<latest)fail('STOCK_DATE_ORDER','Payment date must follow the latest commercial return and reversal.',409);
      const refundDate=this._latestRefundDate(c,{documentId:doc.id});
      if(refundDate&&financialDate<refundDate)fail('REFUND_DATE_ORDER','Financial date must follow invoice refund and reversal history.',409);
    },
    _supplierReturnTotals(c,asOf) {
      let sourceCost=0n,variance=0n,residual=0n;
      for(const s of this._all("SELECT * FROM stock_movements WHERE company_id=? AND kind='supplier-return'",c))if(active(s,asOf)){sourceCost=exact(sourceCost,s.original_receipt_cost);variance=exact(variance,s.valuation_variance);residual=exact(residual,s.allocation_residual);}
      return {sourceCost,variance,residual};
    },
    _returnFinancialDate(c,doc,financialDate) {
      const refundDate=this._latestRefundDate(c,{documentId:doc.id});
      if(refundDate&&financialDate<refundDate)fail('REFUND_DATE_ORDER','Return must follow invoice refund and reversal history.',409);
      const paymentDates=this._all('SELECT date,reversal_date FROM payments WHERE company_id=? AND document_id=?',c,doc.id).flatMap(p=>[p.date,p.reversal_date]).filter(Boolean);
      if(paymentDates.some(d=>financialDate<d))fail('STOCK_DATE_ORDER','Return must follow all associated payment and payment reversal dates.',409);
      this._stockFinancialDate(c,doc,financialDate);
      if(financialDate<this._invoiceLastActivityDate(c,doc.id))fail('STOCK_DATE_ORDER','Return must follow all previous invoice activities.',409);
    },
    _documentLines(c,documentId,asOf) {
      return this._all('SELECT l.*,p.code AS product_code,p.name AS product_name,p.unit FROM document_lines l LEFT JOIN products p ON p.id=l.product_id AND p.company_id=? WHERE l.document_id=? ORDER BY l.line_no',c,documentId).map(l=>{
        const doc=this._get('SELECT kind FROM documents WHERE id=? AND company_id=?',documentId,c);
        const fulfilled=l.product_id?this._stockActivity(c,{documentLineId:l.id,kind:doc.kind==='sale'?'delivery':'receipt',asOf}).quantity:null;
        const returned=l.product_id?this._stockActivity(c,{documentLineId:l.id,kind:doc.kind==='sale'?'customer-return':'supplier-return',asOf}).quantity:null;
        return {id:l.id,lineNo:Number(l.line_no),description:l.description,quantity:l.quantity,unitPrice:l.unit_price,taxRate:l.tax_rate,net:formatFixed(l.net),tax:formatFixed(l.tax),total:formatFixed(l.total),productId:l.product_id,productCode:l.product_code??null,productName:l.product_name??null,unit:l.unit??null,fulfilledQuantity:fulfilled===null?null:formatFixed(fulfilled,3),remainingQuantity:fulfilled===null?null:formatFixed(parseFixed(l.quantity,3)-fulfilled,3),returnedQuantity:returned===null?null:formatFixed(returned,3)};
      });
    },
    _mapStockMovement(s,asOf,{detail=false}={}) {
      const reversalVisible=s.status==='reversed'&&(!asOf||s.reversal_date<=asOf);
      const reverse=reversalVisible?this._stockMovement(s.company_id,s.reversal_movement_id):null;
      const capacity=['customer-return','supplier-return'].includes(s.kind)?this._sourceRefundCapacity(s,asOf):{refunded:0n,refundable:0n};
      const result={id:s.id,number:s.number,kind:s.kind,date:s.date,documentId:s.document_id,deliveryId:s.delivery_id,receiptId:s.receipt_id,reversalOf:s.reversal_of,status:reversalVisible?'reversed':'posted',currentStatus:s.status,cost:formatFixed(s.cost),originalReceiptCost:formatFixed(s.original_receipt_cost),valuationVariance:formatFixed(s.valuation_variance),allocationResidual:formatFixed(s.allocation_residual),netCredit:formatFixed(s.net_credit),taxCredit:formatFixed(s.tax_credit),creditTotal:formatFixed(s.credit_total),refundedAmount:formatFixed(capacity.refunded),refundableAmount:formatFixed(capacity.refundable),journalId:s.journal_id,sourceJournalId:s.source_journal_id,ruleVersion:s.rule_version,costRuleVersion:s.rule_version,reason:s.reason,reversalMovementId:reverse?.id??null,reversalJournalId:reverse?.journal_id??null,reversalDate:reversalVisible?s.reversal_date:null,reversalReason:reversalVisible?s.reversal_reason:null,currency:'TRY'};
      const lines=this._all('SELECT l.*,p.code AS product_code,p.name AS product_name,p.unit FROM stock_lines l JOIN products p ON p.id=l.product_id AND p.company_id=l.company_id WHERE l.company_id=? AND l.movement_id=? ORDER BY l.line_no',s.company_id,s.id);
      result.lines=lines.map(l=>{
        const returns=s.kind==='delivery'?this._stockActivity(s.company_id,{deliveryLineId:l.id,kind:'customer-return',asOf}):s.kind==='receipt'?this._stockActivity(s.company_id,{receiptLineId:l.id,kind:'supplier-return',asOf}):null;
        return {id:l.id,lineNo:Number(l.line_no),productId:l.product_id,productCode:l.product_code,productName:l.product_name,unit:l.unit,documentLineId:l.document_line_id,deliveryLineId:l.delivery_line_id,receiptLineId:l.receipt_line_id,originalLineId:l.original_line_id,quantity:formatFixed(abs(l.quantity_delta),3),cost:formatFixed(abs(l.value_delta)),originalReceiptCost:formatFixed(l.original_receipt_cost),valuationVariance:formatFixed(l.valuation_variance),allocationResidual:formatFixed(l.allocation_residual),quantityDelta:formatFixed(l.quantity_delta,3),valueDelta:formatFixed(l.value_delta),quantityBefore:formatFixed(l.quantity_before,3),quantityAfter:formatFixed(l.quantity_after,3),valueBefore:formatFixed(l.value_before),valueAfter:formatFixed(l.value_after),netCredit:formatFixed(l.net_credit),taxCredit:formatFixed(l.tax_credit),creditTotal:formatFixed(l.net_credit+l.tax_credit),returnedQuantity:returns?formatFixed(returns.quantity,3):null,returnableQuantity:returns?formatFixed(abs(l.quantity_delta)-returns.quantity,3):null};
      });
      if(detail){result.journal=s.journal_id?this._journal(s.company_id,s.journal_id,asOf):null;result.sourceJournal=this._journal(s.company_id,s.source_journal_id,asOf);result.reversalJournal=reverse?.journal_id?this._journal(s.company_id,reverse.journal_id,asOf):null;Object.assign(result,this._scope(s.company_id,asOf),{ruleVersion:s.rule_version});}
      return result;
    },
    _stockInputLines(input,key) {
      if(!Array.isArray(input.lines)||input.lines.length===0||input.lines.length>100)fail('VALIDATION','Between 1 and 100 stock lines are required.');
      const seen=new Set();
      return input.lines.map(l=>{
        if(!l||typeof l!=='object'||Array.isArray(l))fail('VALIDATION','Invalid stock line.');
        const source=text(l[key],key,100);if(seen.has(source))fail('VALIDATION','Duplicate source line in one movement.');seen.add(source);
        return {source,quantity:qty(l.quantity)};
      });
    },
    _persistStock(u,c,{movementId=id('stock'),number,kind,date:financialDate,document,deliveryId=null,receiptId=null,reversalOf=null,reason=null,lines,journalLines=null,reverseJournal=null}) {
      let cost=0n,sourceCost=0n,variance=0n,residual=0n,net=0n,tax=0n;
      for(const l of lines){cost=addBounded(cost,abs(l.valueDelta));sourceCost=addBounded(sourceCost,abs(l.originalReceiptCost??0n));variance=addBounded(variance,l.valuationVariance??0n);residual=addBounded(residual,l.allocationResidual??0n);net=addBounded(net,l.netCredit);tax=addBounded(tax,l.taxCredit);}
      const credit=addBounded(net,tax),journalId=cost>0n||credit!==0n||sourceCost!==0n||variance!==0n||residual!==0n?id('journal'):null;
      this._run("INSERT INTO stock_movements(id,company_id,number,kind,date,document_id,delivery_id,receipt_id,reversal_of,status,journal_id,source_journal_id,cost,original_receipt_cost,valuation_variance,allocation_residual,net_credit,tax_credit,credit_total,rule_version,reason,created_at,created_by) VALUES(?,?,?,?,?,?,?,?,?,'building',?,?,?,?,?,?,?,?,?,?,?,?,?)",movementId,c,number,kind,financialDate,document.id,deliveryId,receiptId,reversalOf,journalId,document.journal_id,cost,sourceCost,variance,residual,net,tax,credit,COST_RULE_VERSION,reason,now(),u.id);
      lines.forEach((l,i)=>this._run('INSERT INTO stock_lines(id,company_id,movement_id,line_no,product_id,document_line_id,delivery_line_id,receipt_line_id,original_line_id,quantity_delta,value_delta,quantity_before,quantity_after,value_before,value_after,original_receipt_cost,valuation_variance,allocation_residual,net_credit,tax_credit) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)',l.id??id('sline'),c,movementId,BigInt(i+1),l.productId,l.documentLineId,l.deliveryLineId??null,l.receiptLineId??null,l.originalLineId??null,l.quantityDelta,l.valueDelta,l.quantityBefore,l.quantityAfter,l.valueBefore,l.valueAfter,l.originalReceiptCost??0n,l.valuationVariance??0n,l.allocationResidual??0n,l.netCredit,l.taxCredit));
      if(journalId){
        const financialLines=reverseJournal?this._all('SELECT * FROM journal_lines WHERE company_id=? AND journal_id=? ORDER BY line_no',c,reverseJournal).map(l=>({accountCode:l.account_code,partyId:l.party_id,cashAccountId:l.cash_account_id,debit:l.credit,credit:l.debit})):journalLines(cost,net,tax,credit,sourceCost,variance,residual);
        this._postJournal(u,c,{journalId,date:financialDate,description:`Stock ${kind} ${number}`,sourceType:'stock-movement',sourceId:movementId,reversalOf:reverseJournal,lines:financialLines});
      }
      this._run("UPDATE stock_movements SET status='posted' WHERE company_id=? AND id=?",c,movementId);
      return this._stockMovement(c,movementId);
    },
    _stockPlanBalance(c,states,productId,financialDate,quantityDelta,valueDelta) {
      const state=states.get(productId)??this._stockState(c,productId);
      if(state.date&&financialDate<state.date)fail('STOCK_DATE_ORDER','Stock movements must follow all previous physical and reversal dates.',409);
      const quantityAfter=addBounded(state.quantity,quantityDelta),valueAfter=addBounded(state.value,valueDelta);
      if(quantityAfter<0n||valueAfter<0n)fail('INSUFFICIENT_STOCK','Stock quantity and value cannot be negative.',409);
      if(quantityAfter===0n&&valueAfter!==0n)fail('STOCK_DEPENDENCY','An empty quantity cannot retain inventory value.',409);
      this._stockReservationGuard(c,productId,financialDate,quantityAfter);
      states.set(productId,{quantity:quantityAfter,value:valueAfter,date:financialDate});
      return {quantityBefore:state.quantity,quantityAfter,valueBefore:state.value,valueAfter};
    },
    _postStock(u,c,input,kind,options={}) {
      const document=this._document(c,text(input.documentId,'documentId',100));
      if(document.status!=='posted')fail('SOURCE_REVERSED','The invoice is reversed.',409);
      if(document.kind!==(kind==='receipt'?'purchase':'sale'))fail('DOCUMENT_KIND','Invoice kind does not match the stock movement.');
      const financialDate=date(input.date),number=text(input.number,'number',80);
      if(financialDate<document.date)fail('STOCK_DATE_ORDER','Movement precedes invoice date.',409);this._openPeriod(c,financialDate);
      const states=new Map(),lines=this._stockInputLines(input,'documentLineId').map(entry=>{
        const l=this._stockDocumentLine(c,document.id,entry.source),limit=parseFixed(l.quantity,3),previous=this._stockActivity(c,{documentLineId:l.id,kind});
        if(exact(previous.quantity,entry.quantity)>limit)fail('QUANTITY_EXCEEDED','Movement exceeds the remaining invoice quantity.',409);
        const state=states.get(l.product_id)??this._stockState(c,l.product_id);
        if(kind==='delivery'&&entry.quantity>state.quantity)fail('INSUFFICIENT_STOCK','Delivery exceeds available stock.',409);
        const cost=kind==='receipt'?cumulativeAllocation(l.net,limit,previous.quantity+entry.quantity,previous.cost):weightedIssueCost(state.quantity,state.value,entry.quantity);
        const quantityDelta=kind==='receipt'?entry.quantity:-entry.quantity,valueDelta=kind==='receipt'?cost:-cost;
        return {productId:l.product_id,documentLineId:l.id,quantityDelta,valueDelta,netCredit:0n,taxCredit:0n,...this._stockPlanBalance(c,states,l.product_id,financialDate,quantityDelta,valueDelta)};
      });
      const movementId=id('stock');for(const line of lines)line.id=id('sline');
      if(options.beforePersist)options.beforePersist({movementId,lines});
      const s=this._persistStock(u,c,{movementId,number,kind,date:financialDate,document,lines,journalLines:cost=>kind==='receipt'?[{accountCode:'153',debit:cost,credit:0n},{accountCode:'159',debit:0n,credit:cost}]:[{accountCode:'621',debit:cost,credit:0n},{accountCode:'153',debit:0n,credit:cost}]});
      const result=this._mapStockMovement(s);this._audit(u,c,`stock.${kind}.post`,'stock-movement',s.id,result);this._outbox(u,c,`stock.${kind}.posted`,s.id,result);return result;
    },
    _postStockReturn(u,c,input) {
      const delivery=this._stockMovement(c,text(input.deliveryId,'deliveryId',100));
      if(delivery.kind!=='delivery')fail('DOCUMENT_KIND','A sales delivery is required.');if(delivery.status!=='posted')fail('SOURCE_REVERSED','Delivery is reversed.',409);
      const document=this._document(c,delivery.document_id);if(document.status!=='posted')fail('SOURCE_REVERSED','Invoice is reversed.',409);
      const financialDate=date(input.date),number=text(input.number,'number',80),reason=text(input.reason,'reason',240);
      if(financialDate<delivery.date||financialDate<document.date)fail('STOCK_DATE_ORDER','Return precedes invoice or delivery.',409);
      this._returnFinancialDate(c,document,financialDate);
      this._openPeriod(c,financialDate);
      const states=new Map(),commercial=new Map(),lines=this._stockInputLines(input,'deliveryLineId').map(entry=>{
        const issued=this._get('SELECT * FROM stock_lines WHERE company_id=? AND movement_id=? AND id=?',c,delivery.id,entry.source);
        if(!issued)fail('NOT_FOUND','Delivery line not found.',404);
        const l=this._stockDocumentLine(c,document.id,issued.document_line_id),returned=this._stockActivity(c,{deliveryLineId:issued.id,kind:'customer-return'}),delivered=abs(issued.quantity_delta);
        if(returned.quantity+entry.quantity>delivered)fail('QUANTITY_EXCEEDED','Return exceeds original delivered quantity.',409);
        const invoiceQuantity=parseFixed(l.quantity,3),prior=commercial.get(l.id)??this._stockActivity(c,{documentLineId:l.id,kind:'customer-return'}),cumulative=prior.quantity+entry.quantity;
        const netCredit=cumulativeAllocation(l.net,invoiceQuantity,cumulative,prior.net),taxCredit=cumulativeAllocation(l.tax,invoiceQuantity,cumulative,prior.tax);
        const cost=cumulativeAllocation(abs(issued.value_delta),delivered,returned.quantity+entry.quantity,returned.cost);
        commercial.set(l.id,{quantity:cumulative,net:prior.net+netCredit,tax:prior.tax+taxCredit});
        return {productId:l.product_id,documentLineId:l.id,deliveryLineId:issued.id,quantityDelta:entry.quantity,valueDelta:cost,netCredit,taxCredit,...this._stockPlanBalance(c,states,l.product_id,financialDate,entry.quantity,cost)};
      });
      const s=this._persistStock(u,c,{number,kind:'customer-return',date:financialDate,document,deliveryId:delivery.id,reason,lines,journalLines:(cost,net,tax,credit)=>[{accountCode:'153',debit:cost,credit:0n},{accountCode:'621',debit:0n,credit:cost},{accountCode:'600',debit:net,credit:0n},{accountCode:'391',debit:tax,credit:0n},{accountCode:'120',partyId:document.party_id,debit:0n,credit}]});
      const result=this._mapStockMovement(s);this._audit(u,c,'stock.return.post','stock-movement',s.id,result);this._outbox(u,c,'stock.return.posted',s.id,result);return result;
    },
    _postSupplierReturn(u,c,input) {
      const receipt=this._stockMovement(c,text(input.receiptId,'receiptId',100));
      if(receipt.kind!=='receipt')fail('DOCUMENT_KIND','An original purchase receipt is required.');if(receipt.status!=='posted')fail('SOURCE_REVERSED','Receipt is reversed.',409);
      const document=this._document(c,receipt.document_id);if(document.status!=='posted')fail('SOURCE_REVERSED','Invoice is reversed.',409);
      const financialDate=date(input.date),number=text(input.number,'number',80),reason=text(input.reason,'reason',240);
      if(financialDate<receipt.date||financialDate<document.date)fail('STOCK_DATE_ORDER','Supplier return precedes receipt or invoice.',409);this._returnFinancialDate(c,document,financialDate);this._openPeriod(c,financialDate);
      const states=new Map(),commercial=new Map(),lines=this._stockInputLines(input,'receiptLineId').map(entry=>{
        const received=this._get('SELECT * FROM stock_lines WHERE company_id=? AND movement_id=? AND id=?',c,receipt.id,entry.source);if(!received)fail('NOT_FOUND','Receipt line not found.',404);
        const l=this._stockDocumentLine(c,document.id,received.document_line_id),returned=this._stockActivity(c,{receiptLineId:received.id,kind:'supplier-return'}),accepted=received.quantity_delta;
        if(returned.quantity+entry.quantity>accepted)fail('QUANTITY_EXCEEDED','Supplier return exceeds the original receipt remaining quantity.',409);
        const state=states.get(l.product_id)??this._stockState(c,l.product_id);if(entry.quantity>state.quantity)fail('INSUFFICIENT_STOCK','Supplier return exceeds available physical stock.',409);
        const invoiceQty=parseFixed(l.quantity,3),prior=commercial.get(l.id)??this._stockActivity(c,{documentLineId:l.id,kind:'supplier-return'}),cumulative=prior.quantity+entry.quantity;
        const netCredit=cumulativeAllocation(l.net,invoiceQty,cumulative,prior.net),taxCredit=cumulativeAllocation(l.tax,invoiceQty,cumulative,prior.tax),sourceCost=cumulativeAllocation(received.value_delta,accepted,returned.quantity+entry.quantity,returned.sourceCost),cost=weightedIssueCost(state.quantity,state.value,entry.quantity),variance=addBounded(cost,-sourceCost),residual=addBounded(sourceCost,-netCredit);
        commercial.set(l.id,{quantity:cumulative,net:prior.net+netCredit,tax:prior.tax+taxCredit});
        return {productId:l.product_id,documentLineId:l.id,receiptLineId:received.id,quantityDelta:-entry.quantity,valueDelta:-cost,originalReceiptCost:sourceCost,valuationVariance:variance,allocationResidual:residual,netCredit,taxCredit,...this._stockPlanBalance(c,states,l.product_id,financialDate,-entry.quantity,-cost)};
      });
      const s=this._persistStock(u,c,{number,kind:'supplier-return',date:financialDate,document,receiptId:receipt.id,reason,lines,journalLines:(cost,net,tax,credit,sourceCost,variance,residual)=>[
        {accountCode:'320',partyId:document.party_id,debit:credit,credit:0n},{accountCode:'191',debit:0n,credit:tax},{accountCode:'153',debit:0n,credit:cost},
        {accountCode:'159',debit:residual>0n?residual:0n,credit:residual<0n?-residual:0n},{accountCode:'689',debit:variance>0n?variance:0n,credit:variance<0n?-variance:0n},
      ]});
      const result=this._mapStockMovement(s);this._audit(u,c,'stock.supplier-return.post','stock-movement',s.id,result);this._outbox(u,c,'stock.supplier-return.posted',s.id,result);return result;
    },
    _reverseStock(u,c,input) {
      const original=this._stockMovement(c,text(input.id,'id',100));if(original.kind==='reversal'||original.status!=='posted')fail('ALREADY_REVERSED','Only an active original movement can be reversed.',409);
      this._requireOrderSourceAccess(c,original.id,'stock');
      const document=this._document(c,original.document_id),financialDate=date(input.date),reason=text(input.reason,'reason',240);this._openPeriod(c,financialDate);
      this._requireNoRefunds(c,document.id);
      if(financialDate<original.date)fail('STOCK_DATE_ORDER','Reversal precedes original movement.',409);
      if(['customer-return','supplier-return'].includes(original.kind))this._returnFinancialDate(c,document,financialDate);
      const refundDate=this._latestRefundDate(c,{documentId:document.id});if(refundDate&&financialDate<refundDate)fail('REFUND_DATE_ORDER','Stock reversal precedes refund history.',409);
      const oldLines=this._all('SELECT * FROM stock_lines WHERE company_id=? AND movement_id=? ORDER BY line_no DESC',c,original.id),states=new Map();
      if(original.kind==='delivery'&&this._get("SELECT id FROM stock_movements WHERE company_id=? AND delivery_id=? AND kind='customer-return' AND status='posted' LIMIT 1",c,original.id))fail('STOCK_DEPENDENCY','Reverse linked customer returns first.',409);
      if(original.kind==='receipt'&&this._get("SELECT id FROM stock_movements WHERE company_id=? AND receipt_id=? AND kind='supplier-return' AND status='posted' LIMIT 1",c,original.id))fail('STOCK_DEPENDENCY','Reverse linked supplier returns first.',409);
      for(const productId of new Set(oldLines.map(l=>l.product_id))){
        const latest=this._get("SELECT s.id FROM stock_movements s JOIN stock_lines l ON l.company_id=s.company_id AND l.movement_id=s.id WHERE s.company_id=? AND l.product_id=? AND s.status='posted' AND s.kind<>'reversal' ORDER BY s.seq DESC LIMIT 1",c,productId);
        if(latest?.id!==original.id)fail('STOCK_NOT_LATEST','Reverse later active product movements first.',409);
      }
      const lines=oldLines.map(l=>({productId:l.product_id,documentLineId:l.document_line_id,deliveryLineId:l.delivery_line_id,receiptLineId:l.receipt_line_id,originalLineId:l.id,quantityDelta:-l.quantity_delta,valueDelta:-l.value_delta,originalReceiptCost:-l.original_receipt_cost,valuationVariance:-l.valuation_variance,allocationResidual:-l.allocation_residual,netCredit:-l.net_credit,taxCredit:-l.tax_credit,...this._stockPlanBalance(c,states,l.product_id,financialDate,-l.quantity_delta,-l.value_delta)}));
      const reversal=this._persistStock(u,c,{number:`REV-${original.number}-${id('r').slice(-8)}`,kind:'reversal',date:financialDate,document,deliveryId:original.delivery_id,receiptId:original.receipt_id,reversalOf:original.id,reason,lines,reverseJournal:original.journal_id});
      this._run("UPDATE stock_movements SET status='reversed',reversal_movement_id=?,reversal_date=?,reversal_reason=? WHERE company_id=? AND id=?",reversal.id,financialDate,reason,c,original.id);
      const result=this._mapStockMovement(this._stockMovement(c,original.id));result.reversalMovement=this._mapStockMovement(reversal);
      this._audit(u,c,'stock.reverse','stock-movement',original.id,result);this._outbox(u,c,'stock.reversed',original.id,result);return result;
    },
    _stockLedger(c,productId,asOf) {
      const product=this._product(c,productId),source=this._stockRows(c,asOf,productId);let quantity=0n,value=0n;
      const rows=source.map(l=>{quantity=exact(quantity,l.quantity_delta);value=exact(value,l.value_delta);const visible=l.status==='reversed'&&(!asOf||l.reversal_date<=asOf);return {id:l.id,lineNo:Number(l.line_no),movementId:l.movement_id,sourceType:'stock-movement',sourceId:l.movement_id,documentId:l.document_id,deliveryId:l.delivery_id,receiptId:l.receipt_id,documentLineId:l.document_line_id,deliveryLineId:l.delivery_line_id,receiptLineId:l.receipt_line_id,originalLineId:l.original_line_id,date:l.date,number:l.number,kind:l.kind,status:visible?'reversed':'posted',currentStatus:l.status,productId:l.product_id,productCode:l.product_code,productName:l.product_name,unit:l.unit,journalId:l.journal_id,sourceJournalId:l.source_journal_id,reversalMovementId:visible?l.reversal_movement_id:null,quantityDelta:formatFixed(l.quantity_delta,3),valueDelta:formatFixed(l.value_delta),originalReceiptCost:formatFixed(l.original_receipt_cost),valuationVariance:formatFixed(l.valuation_variance),allocationResidual:formatFixed(l.allocation_residual),quantityBefore:formatFixed(l.quantity_before,3),quantityAfter:formatFixed(l.quantity_after,3),valueBefore:formatFixed(l.value_before),valueAfter:formatFixed(l.value_after),quantityBalance:formatFixed(quantity,3),valueBalance:formatFixed(value),unitCost:displayedUnitCost(value,quantity),netCredit:formatFixed(l.net_credit),taxCredit:formatFixed(l.tax_credit)};});
      return this._reportSnapshot({...this._scope(c,asOf),costRuleVersion:COST_RULE_VERSION,productId:product.id,productCode:product.code,productName:product.name,name:product.name,unit:product.unit,quantity:formatFixed(quantity,3),value:formatFixed(value),unitCost:displayedUnitCost(value,quantity),rows});
    },
    _inventoryOverview(c,asOf) {
      const products=this._all('SELECT * FROM products WHERE company_id=? ORDER BY code,id',c),rows=[];let pendingReceiptLineCount=0,pendingDeliveryLineCount=0;
      for(const p of products){
        const state=this._stockState(c,p.id,asOf);let pendingReceipt=0n,pendingDelivery=0n,invoicedSale=0n,delivered=0n,returned=0n,supplierReturned=0n;
        const invoiceCutoff=asOf?' AND d.date<=?':'',invoiceArgs=asOf?[c,p.id,asOf]:[c,p.id];
        for(const l of this._all(`SELECT l.*,d.kind,d.status,d.date,d.reversal_date FROM document_lines l JOIN documents d ON d.id=l.document_id WHERE d.company_id=? AND l.product_id=?${invoiceCutoff} ORDER BY d.date,d.id,l.line_no`,...invoiceArgs))if(active(l,asOf)){
          const invoiceQty=parseFixed(l.quantity,3),fulfilled=this._stockActivity(c,{documentLineId:l.id,kind:l.kind==='sale'?'delivery':'receipt',asOf}).quantity,remaining=invoiceQty-fulfilled;
          if(l.kind==='purchase'){pendingReceipt=exact(pendingReceipt,remaining);supplierReturned=exact(supplierReturned,this._stockActivity(c,{documentLineId:l.id,kind:'supplier-return',asOf}).quantity);if(remaining>0n)pendingReceiptLineCount++;}
          else{pendingDelivery=exact(pendingDelivery,remaining);invoicedSale=exact(invoicedSale,invoiceQty);delivered=exact(delivered,fulfilled);returned=exact(returned,this._stockActivity(c,{documentLineId:l.id,kind:'customer-return',asOf}).quantity);if(remaining>0n)pendingDeliveryLineCount++;}
        }
        rows.push({productId:p.id,code:p.code,name:p.name,unit:p.unit,quantity:formatFixed(state.quantity,3),value:formatFixed(state.value),unitCost:displayedUnitCost(state.value,state.quantity),pendingReceiptQuantity:formatFixed(pendingReceipt,3),pendingDeliveryQuantity:formatFixed(pendingDelivery,3),invoicedSaleQuantity:formatFixed(invoicedSale,3),deliveredQuantity:formatFixed(delivered,3),returnedQuantity:formatFixed(returned,3),supplierReturnedQuantity:formatFixed(supplierReturned,3)});
      }
      const financialCutoff=asOf?' AND j.date<=?':'',financialArgs=asOf?[c,asOf]:[c];
      const totals={'153':0n,'159':0n,'621':0n,'689':0n};for(const l of this._all(`SELECT l.account_code,l.debit,l.credit FROM journal_lines l JOIN journals j ON j.company_id=l.company_id AND j.id=l.journal_id WHERE l.company_id=? AND j.status='posted' AND l.account_code IN ('153','159','621','689')${financialCutoff} ORDER BY j.date,j.id,l.line_no`,...financialArgs))totals[l.account_code]=exact(totals[l.account_code],l.debit,-l.credit);
      const allocation=this._supplierReturnTotals(c,asOf);
      return this._reportSnapshot({...this._scope(c,asOf),costRuleVersion:COST_RULE_VERSION,rows,inventoryValue:formatFixed(totals['153']),costOfGoodsSold:formatFixed(totals['621']),purchaseClearing:formatFixed(totals['159']),pendingReceiptValue:formatFixed(totals['159']-allocation.residual),returnAllocationResidual:formatFixed(allocation.residual),valuationVariance:formatFixed(totals['689']),pendingReceiptLineCount,pendingDeliveryLineCount,hasPendingDeliveries:pendingDeliveryLineCount>0,valuationGap:pendingDeliveryLineCount>0?'Invoiced sales include undelivered quantities; delivered cost is not a fully matched gross profit.':'All active stock sale quantities have been delivered; cash settlement is separate.'});
    },
    _verifyStock(c,{schemaVersion=3}={}) {
      const errors=[],states=new Map(),activeMovements=new Map(),knownMovements=new Map(),knownLines=new Map(),receipts=new Map(),deliveries=new Map(),returnByDelivery=new Map(),returnByInvoice=new Map(),returnByReceipt=new Map(),supplierByInvoice=new Map();
      const timeline=this._sourceTimeline(c,{schemaVersion,materializeControls:false});
      const empty=()=>({quantity:0n,cost:0n,sourceCost:0n,net:0n,tax:0n});
      const adjust=(map,key,l,sign=1n)=>{const p=map.get(key)??empty();map.set(key,{quantity:p.quantity+sign*abs(l.quantity_delta),cost:p.cost+sign*abs(l.value_delta),sourceCost:p.sourceCost+sign*(l.original_receipt_cost??0n),net:p.net+sign*l.net_credit,tax:p.tax+sign*l.tax_credit});};
      const movements=this._all('SELECT * FROM stock_movements WHERE company_id=? ORDER BY seq',c);
      for(const s of movements){
        const mark=message=>errors.push(`${message} ${s.id}`);
        const document=this._get('SELECT * FROM documents WHERE company_id=? AND id=?',c,s.document_id),lines=this._all('SELECT * FROM stock_lines WHERE company_id=? AND movement_id=? ORDER BY line_no',c,s.id),original=s.kind==='reversal'?knownMovements.get(s.reversal_of):null;
        knownMovements.set(s.id,{...s,lines});
        if(s.status==='building'||!lines.length||s.rule_version!==COST_RULE_VERSION||!document||s.source_journal_id!==document.journal_id||s.date<document.date){mark('Invalid stock source');continue;}
        if((['receipt','supplier-return'].includes(s.kind)&&document.kind!=='purchase')||(['delivery','customer-return'].includes(s.kind)&&document.kind!=='sale'))mark('Stock invoice kind mismatch');
        const audited=this._stockAuditRecord(s,lines,timeline,{schemaVersion});for(const error of audited.errors)mark(error);
        const commercial=['customer-return','supplier-return'].includes(s.kind)||(s.kind==='reversal'&&['customer-return','supplier-return'].includes(original?.kind));
        if(audited.auditId!==null){
          // The immutable audit sequence orders zero-valued physical events too.
          // Archived v2 DTOs retain their original payment-date policy; 0.4 DTOs
          // explicitly carry valuation fields and use the stricter invoice rule.
          // This is local compatibility evidence, not an external attestation.
          if(commercial){
            const all=schemaVersion>=3&&(audited.newPolicy||s.kind==='supplier-return'||original?.kind==='supplier-return'),prior=this._priorInvoiceAuditDate(timeline,s.document_id,audited.auditId,{all});
            if(prior&&s.date<prior)mark('Stock historical financial date order mismatch');
          }
          if(schemaVersion>=3&&s.kind==='reversal'&&this._activeRefundsAtAudit(timeline,s.document_id,audited.auditId).size)mark('Stock reversal has active cash refund dependency');
          if(schemaVersion>=3&&s.kind==='reversal'){
            const priorRefund=this._priorInvoiceAuditDate(timeline,s.document_id,audited.auditId,{refundsOnly:true});if(priorRefund&&s.date<priorRefund)mark('Stock reversal historical refund date order mismatch');
          }
        }
        if(s.kind==='customer-return'){
          const linked=activeMovements.get(s.delivery_id);if(!linked||linked.kind!=='delivery'||linked.document_id!==s.document_id||s.date<linked.date)mark('Invalid active return delivery');
        }
        if(s.kind==='supplier-return'){
          const linked=activeMovements.get(s.receipt_id);if(!linked||linked.kind!=='receipt'||linked.document_id!==s.document_id||s.date<linked.date)mark('Invalid active supplier return receipt');
        }
        if(s.kind==='reversal'){
          if(!original||!activeMovements.has(s.reversal_of)||original.kind==='reversal'||original.document_id!==s.document_id||original.delivery_id!==s.delivery_id||s.date<original.date||s.cost!==original.cost||s.net_credit!==-original.net_credit||s.tax_credit!==-original.tax_credit||(schemaVersion>=3&&(original.receipt_id!==s.receipt_id||s.original_receipt_cost!==original.original_receipt_cost||s.valuation_variance!==-original.valuation_variance||s.allocation_residual!==-original.allocation_residual)))mark('Invalid stock reversal source');
          if(original){
            const old=original.lines.slice().reverse();
            if(old.length!==lines.length||lines.some((l,i)=>l.original_line_id!==old[i]?.id||l.product_id!==old[i]?.product_id||l.document_line_id!==old[i]?.document_line_id||l.delivery_line_id!==old[i]?.delivery_line_id||l.quantity_delta!==-old[i]?.quantity_delta||l.value_delta!==-old[i]?.value_delta||l.net_credit!==-old[i]?.net_credit||l.tax_credit!==-old[i]?.tax_credit||(schemaVersion>=3&&(l.receipt_line_id!==old[i]?.receipt_line_id||l.original_receipt_cost!==-old[i]?.original_receipt_cost||l.valuation_variance!==-old[i]?.valuation_variance||l.allocation_residual!==-old[i]?.allocation_residual))))mark('Stock reversal line mismatch');
            for(const productId of new Set(original.lines.map(l=>l.product_id))){const latest=[...activeMovements.values()].filter(m=>m.lines.some(l=>l.product_id===productId)).at(-1);if(latest?.id!==original.id)mark('Stock reversal dependency mismatch');}
          }
        }
        let cost=0n,sourceCost=0n,variance=0n,residual=0n,net=0n,tax=0n;
        for(const l of lines){
          knownLines.set(l.id,l);
          const state=states.get(l.product_id)??{quantity:0n,value:0n,date:null},docLine=this._get('SELECT * FROM document_lines WHERE document_id=? AND id=?',s.document_id,l.document_line_id),product=this._get('SELECT id FROM products WHERE company_id=? AND id=?',c,l.product_id);
          if(!docLine||docLine.product_id!==l.product_id||!product){mark('Invalid stock product line');continue;}
          if((state.date&&s.date<state.date)||l.quantity_before!==state.quantity||l.value_before!==state.value||l.quantity_after!==state.quantity+l.quantity_delta||l.value_after!==state.value+l.value_delta||l.quantity_after<0n||l.value_after<0n||(l.quantity_after===0n&&l.value_after!==0n))mark('Stock balance or chronology mismatch');
          try{
            const limit=parseFixed(docLine.quantity,3),quantity=abs(l.quantity_delta);
            if(schemaVersion>=3&&!['supplier-return','reversal'].includes(s.kind)&&(s.receipt_id!==null||l.receipt_line_id!==null||l.original_receipt_cost!==0n||l.valuation_variance!==0n||l.allocation_residual!==0n))mark('Unexpected supplier valuation fields');
            if(s.kind==='receipt'){
              const prior=receipts.get(l.document_line_id)??empty(),expected=cumulativeAllocation(docLine.net,limit,prior.quantity+quantity,prior.cost);
              if(l.quantity_delta<=0n||l.value_delta!==expected||l.net_credit||l.tax_credit||l.delivery_line_id||l.original_line_id)mark('Receipt allocation mismatch');adjust(receipts,l.document_line_id,l);
            }else if(s.kind==='delivery'){
              const prior=deliveries.get(l.document_line_id)??empty(),expected=weightedIssueCost(state.quantity,state.value,quantity);
              if(prior.quantity+quantity>limit||l.quantity_delta>=0n||l.value_delta!==-expected||l.net_credit||l.tax_credit||l.delivery_line_id||l.original_line_id)mark('Delivery allocation mismatch');adjust(deliveries,l.document_line_id,l);
            }else if(s.kind==='customer-return'){
              const issued=knownLines.get(l.delivery_line_id),prior=returnByDelivery.get(l.delivery_line_id)??empty(),commercial=returnByInvoice.get(l.document_line_id)??empty();
              if(!issued||issued.movement_id!==s.delivery_id||issued.product_id!==l.product_id||issued.document_line_id!==l.document_line_id)throw new Error('Return source');
              const expectedCost=cumulativeAllocation(abs(issued.value_delta),abs(issued.quantity_delta),prior.quantity+quantity,prior.cost),expectedNet=cumulativeAllocation(docLine.net,limit,commercial.quantity+quantity,commercial.net),expectedTax=cumulativeAllocation(docLine.tax,limit,commercial.quantity+quantity,commercial.tax);
              if(l.quantity_delta<=0n||l.value_delta!==expectedCost||l.net_credit!==expectedNet||l.tax_credit!==expectedTax||l.original_line_id)mark('Return allocation mismatch');adjust(returnByDelivery,l.delivery_line_id,l);adjust(returnByInvoice,l.document_line_id,l);
            }else if(s.kind==='supplier-return'){
              const received=knownLines.get(l.receipt_line_id),prior=returnByReceipt.get(l.receipt_line_id)??empty(),commercial=supplierByInvoice.get(l.document_line_id)??empty();
              if(!received||received.movement_id!==s.receipt_id||received.product_id!==l.product_id||received.document_line_id!==l.document_line_id)throw new Error('Supplier receipt source');
              const expectedCost=weightedIssueCost(state.quantity,state.value,quantity),expectedOriginal=cumulativeAllocation(received.value_delta,received.quantity_delta,prior.quantity+quantity,prior.sourceCost),expectedNet=cumulativeAllocation(docLine.net,limit,commercial.quantity+quantity,commercial.net),expectedTax=cumulativeAllocation(docLine.tax,limit,commercial.quantity+quantity,commercial.tax);
              if(l.quantity_delta>=0n||l.value_delta!==-expectedCost||l.original_receipt_cost!==expectedOriginal||l.net_credit!==expectedNet||l.tax_credit!==expectedTax||l.valuation_variance!==expectedCost-expectedOriginal||l.allocation_residual!==expectedOriginal-expectedNet||l.delivery_line_id||l.original_line_id)mark('Supplier return three-base allocation mismatch');adjust(returnByReceipt,l.receipt_line_id,l);adjust(supplierByInvoice,l.document_line_id,l);
            }else if(s.kind==='reversal'&&original){
              const old=knownLines.get(l.original_line_id);if(!old)throw new Error('Reversal source');
              if(original.kind==='receipt')adjust(receipts,l.document_line_id,old,-1n);
              if(original.kind==='delivery')adjust(deliveries,l.document_line_id,old,-1n);
              if(original.kind==='customer-return'){adjust(returnByDelivery,l.delivery_line_id,old,-1n);adjust(returnByInvoice,l.document_line_id,old,-1n);}
              if(original.kind==='supplier-return'){adjust(returnByReceipt,l.receipt_line_id,old,-1n);adjust(supplierByInvoice,l.document_line_id,old,-1n);}
            }
          }catch{mark('Stock exact allocation failure');}
          states.set(l.product_id,{quantity:l.quantity_after,value:l.value_after,date:s.date});cost=exact(cost,abs(l.value_delta));sourceCost=exact(sourceCost,abs(l.original_receipt_cost??0n));variance=exact(variance,l.valuation_variance??0n);residual=exact(residual,l.allocation_residual??0n);net=exact(net,l.net_credit);tax=exact(tax,l.tax_credit);
        }
        if(cost!==s.cost||net!==s.net_credit||tax!==s.tax_credit||net+tax!==s.credit_total)mark('Stock header total mismatch');
        if(schemaVersion>=3&&(sourceCost!==s.original_receipt_cost||variance!==s.valuation_variance||residual!==s.allocation_residual))mark('Stock valuation header total mismatch');
        const journal=s.journal_id?this._get('SELECT * FROM journals WHERE company_id=? AND id=?',c,s.journal_id):null;
        if((cost>0n||s.credit_total!==0n||sourceCost!==0n||variance!==0n||residual!==0n)!==Boolean(journal))mark('Stock financial effect journal mismatch');
        if(journal){
          if(journal.status!=='posted'||journal.date!==s.date||journal.source_type!=='stock-movement'||journal.source_id!==s.id||journal.reversal_of!==(s.kind==='reversal'?original?.journal_id:null))mark('Stock journal source mismatch');
          if(s.kind!=='reversal'){
            const expected=s.kind==='receipt'?[['153',cost,0n,null],['159',0n,cost,null]]:s.kind==='delivery'?[['621',cost,0n,null],['153',0n,cost,null]]:s.kind==='supplier-return'?[['320',net+tax,0n,document.party_id],['191',0n,tax,null],['153',0n,cost,null],['159',residual>0n?residual:0n,residual<0n?-residual:0n,null],['689',variance>0n?variance:0n,variance<0n?-variance:0n,null]]:[['153',cost,0n,null],['621',0n,cost,null],['600',net,0n,null],['391',tax,0n,null],['120',0n,net+tax,document.party_id]];
            const financial=this._all('SELECT * FROM journal_lines WHERE company_id=? AND journal_id=?',c,journal.id),nonzero=expected.filter(e=>e[1]||e[2]);
            if(nonzero.length!==financial.length||nonzero.some(([code,debit,credit,party])=>!financial.some(l=>l.account_code===code&&l.debit===debit&&l.credit===credit&&l.party_id===party&&l.cash_account_id===null)))mark('Stock journal vector mismatch');
          }
        }
        if(schemaVersion>=3&&s.kind==='reversal'&&s.journal_id&&this._refundsAtJournal(c,s.document_id,s.journal_id).length)mark('Stock reversal has active cash refund dependency');
        if(s.kind==='reversal')activeMovements.delete(s.reversal_of);else activeMovements.set(s.id,{...s,lines});
        if(s.status==='reversed'){
          const reversal=this._get("SELECT * FROM stock_movements WHERE company_id=? AND id=? AND kind='reversal' AND status='posted'",c,s.reversal_movement_id);
          if(!reversal||reversal.reversal_of!==s.id||reversal.date!==s.reversal_date||reversal.reason!==s.reversal_reason||!s.reversal_reason?.trim())mark('Stock reversal metadata mismatch');
        }else if(s.reversal_movement_id!==null||s.reversal_date!==null||s.reversal_reason!==null)mark('Unexpected stock reversal metadata');
      }
      let inventory=0n,clearing=0n,cogs=0n,variance=0n;for(const state of states.values())inventory=exact(inventory,state.value);
      for(const d of this._all("SELECT * FROM documents WHERE company_id=? AND kind='purchase' AND status='posted'",c))for(const l of this._all('SELECT net FROM document_lines WHERE document_id=? AND product_id IS NOT NULL',d.id))clearing=exact(clearing,l.net);
      for(const movement of activeMovements.values()){
        if(movement.status!=='posted')errors.push(`Unlinked stock reversal ${movement.id}`);
        if(movement.kind==='receipt')clearing=exact(clearing,-movement.cost);
        if(movement.kind==='delivery')cogs=exact(cogs,movement.cost);
        if(movement.kind==='customer-return')cogs=exact(cogs,-movement.cost);
        if(movement.kind==='supplier-return'){clearing=exact(clearing,movement.allocation_residual);variance=exact(variance,movement.valuation_variance);}
      }
      const financial={'153':0n,'159':0n,'621':0n,'689':0n};for(const l of this._postedLines(c))if(Object.hasOwn(financial,l.account_code))financial[l.account_code]=exact(financial[l.account_code],l.debit,-l.credit);
      if(financial['153']!==inventory||financial['159']!==clearing||financial['621']!==cogs||financial['689']!==variance)errors.push('Stock quantity/value and financial control accounts do not reconcile');
      return errors;
    },
  };
}
