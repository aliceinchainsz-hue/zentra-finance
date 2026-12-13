import { parseFixed, formatFixed, calculateLines, addBounded } from './money.mjs';

export const ORDER_RULE_VERSION='ORDER-SNAPSHOT-RESERVE-v1';
const contexts=new WeakMap();
const exact=(...values)=>values.reduce((sum,value)=>sum+value,0n);
const qty=value=>parseFixed(value,3,{positive:true,label:'quantity'});
const normalized=value=>Array.isArray(value)?value.map(normalized):value&&typeof value==='object'?Object.fromEntries(Object.keys(value).sort().map(key=>[key,normalized(value[key])])):value;
const same=(a,b)=>JSON.stringify(normalized(a))===JSON.stringify(normalized(b));

/** Immutable order snapshots and reservation events, inside the caller's writer. */
export function orderMethods({id,text,date,fail,now}) {
  return {
    _ordersEnabled() { return Number(this._get('PRAGMA user_version').user_version)>=4; },
    _order(c,orderId) {
      const order=this._get('SELECT o.*,p.name AS party_name FROM orders o JOIN parties p ON p.company_id=o.company_id AND p.id=o.party_id WHERE o.company_id=? AND o.id=?',c,orderId);
      if(!order)fail('NOT_FOUND','Order not found.',404);return order;
    },
    _orderEvent(c,eventId) {
      const event=this._get('SELECT e.*,o.number AS order_number FROM order_events e JOIN orders o ON o.company_id=e.company_id AND o.id=e.order_id WHERE e.company_id=? AND e.id=?',c,eventId);
      if(!event)fail('NOT_FOUND','Order event not found.',404);return event;
    },
    _orderLines(c,orderId) {
      return this._all('SELECT l.*,p.code AS product_code,p.name AS product_name,p.unit FROM order_lines l JOIN products p ON p.company_id=l.company_id AND p.id=l.product_id WHERE l.company_id=? AND l.order_id=? ORDER BY l.line_no',c,orderId);
    },
    _orderEventLines(c,eventId) {
      return this._all('SELECT el.*,l.product_id FROM order_event_lines el JOIN order_lines l ON l.company_id=el.company_id AND l.id=el.order_line_id WHERE el.company_id=? AND el.event_id=? ORDER BY el.line_no',c,eventId);
    },
    _orderTotals(c,orderId,asOf) {
      const events=this._all('SELECT * FROM order_events WHERE company_id=? AND order_id=? ORDER BY seq',c,orderId).filter(e=>!asOf||e.date<=asOf);
      const totals=new Map(this._orderLines(c,orderId).map(l=>[l.id,{fulfilled:0n,reserved:0n}]));
      let canceled=null,net=0n,tax=0n,total=0n;
      for(const event of events){
        if(event.kind==='cancel')canceled=event;
        for(const line of this._orderEventLines(c,event.id)){
          const prior=totals.get(line.order_line_id);prior.fulfilled=exact(prior.fulfilled,line.quantity_delta);prior.reserved=exact(prior.reserved,line.reservation_delta);
        }
        if(['fulfill','fulfill-reversal'].includes(event.kind)){
          const document=this._document(c,event.document_id),sign=event.kind==='fulfill'?1n:-1n;
          net=exact(net,sign*document.net);tax=exact(tax,sign*document.tax);total=exact(total,sign*document.total);
        }
      }
      const lines=this._orderLines(c,orderId),complete=lines.every(l=>totals.get(l.id).fulfilled===l.quantity),partial=lines.some(l=>totals.get(l.id).fulfilled>0n);
      return {events,totals,canceled,net,tax,total,status:canceled?'canceled':complete?'fulfilled':partial?'partial':'open'};
    },
    _reservedQuantity(c,productId,asOf) {
      if(!this._ordersEnabled())return 0n;
      const clauses=['el.company_id=?','l.product_id=?'],args=[c,productId];if(asOf){clauses.push('e.date<=?');args.push(asOf);}
      let total=0n;for(const line of this._all(`SELECT el.reservation_delta FROM order_event_lines el JOIN order_events e ON e.company_id=el.company_id AND e.id=el.event_id JOIN order_lines l ON l.company_id=el.company_id AND l.id=el.order_line_id WHERE ${clauses.join(' AND ')}`,...args))total=exact(total,line.reservation_delta);return total;
    },
    _latestReservationDate(c,productId) {
      if(!this._ordersEnabled())return null;
      return this._get('SELECT MAX(e.date) AS latest FROM order_event_lines el JOIN order_events e ON e.company_id=el.company_id AND e.id=el.event_id JOIN order_lines l ON l.company_id=el.company_id AND l.id=el.order_line_id WHERE el.company_id=? AND l.product_id=? AND el.reservation_delta<>0',c,productId)?.latest??null;
    },
    _stockReservationGuard(c,productId,financialDate,quantityAfter) {
      if(!this._ordersEnabled())return;
      const latest=this._latestReservationDate(c,productId);if(latest&&financialDate<latest)fail('ORDER_DATE_ORDER','Stock date must follow this product reservation history.',409);
      const context=contexts.get(this),consumed=context?.companyId===c?(context.consumption?.get(productId)??0n):0n;
      if(quantityAfter<this._reservedQuantity(c,productId)-consumed)fail('INSUFFICIENT_AVAILABLE_STOCK','Physical movement would consume another order reservation.',409);
    },
    _sourceOrderLink(c,source,kind,asOf) {
      if(!this._ordersEnabled())return null;
      const column=kind==='document'?'document_id':'stock_movement_id';
      const eventKind=kind==='document'?"AND e.kind='fulfill'":"AND e.kind IN ('fulfill','fulfill-reversal')";
      const events=this._all(`SELECT e.*,o.number AS order_number,m.document_id AS stock_document_id,m.date AS stock_date,m.kind AS stock_kind
        FROM order_events e LEFT JOIN orders o ON o.company_id=e.company_id AND o.id=e.order_id
        LEFT JOIN stock_movements m ON m.company_id=e.company_id AND m.id=e.stock_movement_id
        WHERE e.company_id=? AND e.${column}=? ${eventKind}`,c,source.id);
      if(!events.length)return null;
      const e=events[0];
      if(events.length!==1 || !e.order_number || !e.stock_movement_id || e.stock_document_id!==e.document_id
        || e.stock_date!==e.date || e.date!==source.date || asOf && e.date>asOf
        || kind==='stock' && e.document_id!==source.document_id
        || !['receipt','delivery','reversal'].includes(e.stock_kind)
        || (e.kind==='fulfill-reversal')!==(e.stock_kind==='reversal'))fail('SOURCE_INTEGRITY','Order source navigation is inconsistent.',409);
      return {companyId:c,orderId:e.order_id,orderNumber:e.order_number,eventId:e.id,eventKind:e.kind,date:e.date,documentId:e.document_id,stockMovementId:e.stock_movement_id};
    },
    _requireOrderSourceAccess(c,sourceId,kind) {
      if(!this._ordersEnabled())return;
      const column=kind==='document'?'document_id':'stock_movement_id';
      const linked=this._get(`SELECT id FROM order_events WHERE company_id=? AND kind='fulfill' AND ${column}=?`,c,sourceId);
      if(!linked)return;
      const context=contexts.get(this),allowed=context?.companyId===c&&(kind==='document'?context.documentId:context.stockMovementId)===sourceId;
      if(!allowed)fail('ORDER_MANAGED_SOURCE','Reverse an order fulfillment through its combined order command.',409);
    },
    _withOrderContext(context,fn) {
      const prior=contexts.get(this);contexts.set(this,context);try{return fn();}finally{if(prior)contexts.set(this,prior);else contexts.delete(this);}
    },
    _orderDate(c,order,eventDate,productIds) {
      const latest=this._get('SELECT MAX(date) AS latest FROM order_events WHERE company_id=? AND order_id=?',c,order.id)?.latest??order.date;
      if(eventDate<order.date||eventDate<latest)fail('ORDER_DATE_ORDER','Order event must follow its source and event history.',409);
      for(const productId of new Set(productIds)){
        const stockDate=this._stockState(c,productId).date,reservationDate=this._latestReservationDate(c,productId);
        if((stockDate&&eventDate<stockDate)||(reservationDate&&eventDate<reservationDate))fail('ORDER_DATE_ORDER','Order event must follow product physical and reservation history.',409);
      }
      this._openPeriod(c,eventDate);
    },
    _selectedOrderLines(c,order,input) {
      const source=new Map(this._orderLines(c,order.id).map(l=>[l.id,l])),seen=new Set();
      if(!Array.isArray(input.lines)||input.lines.length===0||input.lines.length>100)fail('VALIDATION','Between 1 and 100 order lines are required.');
      return input.lines.map(entry=>{
        if(!entry||typeof entry!=='object'||Array.isArray(entry))fail('VALIDATION','Invalid order line.');
        const lineId=text(entry.orderLineId,'orderLineId',100);if(seen.has(lineId))fail('VALIDATION','Duplicate order source line.');seen.add(lineId);
        const line=source.get(lineId);if(!line)fail('NOT_FOUND','Order source line not found.',404);return {line,quantity:qty(entry.quantity)};
      }).sort((a,b)=>Number(a.line.line_no-b.line.line_no));
    },
    _insertOrderEvent(u,c,order,{eventId=id('order-event'),kind,date:eventDate,reason=null,documentId=null,stockMovementId=null,reversalOf=null,lines=[]}) {
      this._run('INSERT INTO order_events(id,company_id,order_id,kind,date,reason,document_id,stock_movement_id,reversal_of,created_at,created_by) VALUES(?,?,?,?,?,?,?,?,?,?,?)',eventId,c,order.id,kind,eventDate,reason,documentId,stockMovementId,reversalOf,now(),u.id);
      lines.forEach((entry,index)=>this._run('INSERT INTO order_event_lines(id,company_id,event_id,order_line_id,line_no,quantity_delta,reservation_delta,document_id,document_line_id,stock_movement_id,stock_line_id) VALUES(?,?,?,?,?,?,?,?,?,?,?)',id('order-event-line'),c,eventId,entry.orderLineId,BigInt(index+1),entry.quantityDelta,entry.reservationDelta,documentId,entry.documentLineId??null,stockMovementId,entry.stockLineId??null));
      return eventId;
    },
    _orderEventResult(u,c,eventId,action,eventType) {
      const result=this._mapOrderEvent(this._orderEvent(c,eventId),undefined,{detail:true});
      this._audit(u,c,action,'order-event',eventId,result);this._outbox(u,c,eventType,eventId,result);return result;
    },
    _createOrder(u,c,input) {
      if(!['sale','purchase'].includes(input.kind))fail('VALIDATION','Invalid order kind.');
      const party=this._party(c,text(input.partyId,'partyId',100));
      if((input.kind==='sale'&&party.kind==='supplier')||(input.kind==='purchase'&&party.kind==='customer'))fail('PARTY_KIND','Party kind does not match the order.');
      const orderDate=date(input.date),expectedDate=date(input.expectedDate,'expectedDate'),number=text(input.number,'number',80);
      if(expectedDate<orderDate)fail('DATE_ORDER','Expected date cannot precede order date.');this._openPeriod(c,orderDate);
      const calculation=calculateLines(input.lines),seen=new Set();
      const products=input.lines.map(line=>{const product=this._product(c,text(line.productId,'productId',100));if(seen.has(product.id))fail('VALIDATION','Duplicate order product.');seen.add(product.id);return product;});
      const orderId=id('order');
      this._run('INSERT INTO orders(id,company_id,number,kind,party_id,date,expected_date,planned_net,planned_tax,planned_total,rule_version,created_at,created_by) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)',orderId,c,number,input.kind,party.id,orderDate,expectedDate,calculation.net,calculation.tax,calculation.total,ORDER_RULE_VERSION,now(),u.id);
      calculation.lines.forEach((line,index)=>this._run('INSERT INTO order_lines(id,company_id,order_id,line_no,product_id,description,quantity,unit_price,tax_rate,planned_net,planned_tax,planned_total) VALUES(?,?,?,?,?,?,?,?,?,?,?,?)',id('order-line'),c,orderId,BigInt(index+1),products[index].id,line.description,qty(line.quantity),line.unitPrice,line.taxRate,line.net,line.tax,line.total));
      const result=this._mapOrder(this._order(c,orderId),undefined,{detail:true});this._audit(u,c,'order.create','order',orderId,result);this._outbox(u,c,'order.created',orderId,result);return result;
    },
    _reserveOrder(u,c,input,release=false) {
      const order=this._order(c,text(input.id,'id',100)),state=this._orderTotals(c,order.id);
      if(['canceled','fulfilled'].includes(state.status))fail('ORDER_CLOSED','The order has no open work.',409);
      if(order.kind!=='sale')fail('ORDER_KIND','Only sales orders can reserve stock.',409);
      const selected=this._selectedOrderLines(c,order,input),eventDate=date(input.date),reason=text(input.reason,'reason',240);
      this._orderDate(c,order,eventDate,selected.map(entry=>entry.line.product_id));
      const planned=new Map(),lines=selected.map(({line,quantity})=>{
        const current=state.totals.get(line.id);
        if(release){if(quantity>current.reserved)fail('RESERVATION_EXCEEDED','Release exceeds this line reservation.',409);}
        else{
          if(quantity>line.quantity-current.fulfilled-current.reserved)fail('ORDER_QUANTITY_EXCEEDED','Reservation exceeds the remaining unreserved order quantity.',409);
          const previous=planned.get(line.product_id)??0n,available=this._stockState(c,line.product_id).quantity-this._reservedQuantity(c,line.product_id)-previous;
          if(quantity>available)fail('INSUFFICIENT_AVAILABLE_STOCK','Reservation exceeds available physical stock.',409);planned.set(line.product_id,exact(previous,quantity));
        }
        return {orderLineId:line.id,quantityDelta:0n,reservationDelta:release?-quantity:quantity};
      });
      const eventId=this._insertOrderEvent(u,c,order,{kind:release?'release':'reserve',date:eventDate,reason,lines});
      return this._orderEventResult(u,c,eventId,release?'order.release':'order.reserve',release?'order.released':'order.reserved');
    },
    _fulfillOrder(u,c,input) {
      const order=this._order(c,text(input.id,'id',100)),state=this._orderTotals(c,order.id);
      if(['canceled','fulfilled'].includes(state.status))fail('ORDER_CLOSED','The order has no open work.',409);
      const selected=this._selectedOrderLines(c,order,input),eventDate=date(input.date),dueDate=date(input.dueDate,'dueDate');
      if(dueDate<eventDate)fail('DATE_ORDER','Due date cannot precede fulfillment date.');
      this._orderDate(c,order,eventDate,selected.map(entry=>entry.line.product_id));
      const consumption=new Map(),deltas=selected.map(({line,quantity})=>{
        const current=state.totals.get(line.id);if(quantity>line.quantity-current.fulfilled)fail('ORDER_QUANTITY_EXCEEDED','Fulfillment exceeds remaining order quantity.',409);
        const consumed=order.kind==='sale'?(quantity<current.reserved?quantity:current.reserved):0n;
        consumption.set(line.product_id,exact(consumption.get(line.product_id)??0n,consumed));return -consumed;
      });
      const document=this._postDocument(u,c,{kind:order.kind,number:input.documentNumber,partyId:order.party_id,date:eventDate,dueDate,lines:selected.map(({line,quantity})=>({productId:line.product_id,description:line.description,quantity:formatFixed(quantity,3),unitPrice:line.unit_price,taxRate:line.tax_rate}))});
      let eventId;
      this._withOrderContext({companyId:c,consumption},()=>this._postStock(u,c,{documentId:document.id,number:input.stockNumber,date:eventDate,lines:document.lines.map(line=>({documentLineId:line.id,quantity:line.quantity}))},order.kind==='sale'?'delivery':'receipt',{beforePersist:({movementId,lines})=>{
        eventId=this._insertOrderEvent(u,c,order,{kind:'fulfill',date:eventDate,documentId:document.id,stockMovementId:movementId,lines:selected.map(({line,quantity},index)=>({orderLineId:line.id,quantityDelta:quantity,reservationDelta:deltas[index],documentLineId:document.lines[index].id,stockLineId:lines[index].id}))});
      }}));
      return this._orderEventResult(u,c,eventId,'order.fulfill','order.fulfilled');
    },
    _cancelOrder(u,c,input) {
      const order=this._order(c,text(input.id,'id',100)),state=this._orderTotals(c,order.id);
      if(['canceled','fulfilled'].includes(state.status))fail('ORDER_CLOSED','Only an open or partial order can be canceled.',409);
      const eventDate=date(input.date),reason=text(input.reason,'reason',240),source=this._orderLines(c,order.id);
      this._orderDate(c,order,eventDate,source.map(line=>line.product_id));
      const lines=source.filter(line=>state.totals.get(line.id).reserved>0n).map(line=>({orderLineId:line.id,quantityDelta:0n,reservationDelta:-state.totals.get(line.id).reserved}));
      const eventId=this._insertOrderEvent(u,c,order,{kind:'cancel',date:eventDate,reason,lines});return this._orderEventResult(u,c,eventId,'order.cancel','order.canceled');
    },
    _reverseOrderFulfillment(u,c,input) {
      const original=this._orderEvent(c,text(input.id,'id',100));if(original.kind!=='fulfill')fail('VALIDATION','Only an original fulfillment can be reversed.');
      if(this._get('SELECT id FROM order_events WHERE company_id=? AND reversal_of=?',c,original.id))fail('ALREADY_REVERSED','Fulfillment is already reversed.',409);
      const latest=this._get("SELECT e.id FROM order_events e WHERE e.company_id=? AND e.order_id=? AND e.kind='fulfill' AND NOT EXISTS(SELECT 1 FROM order_events r WHERE r.company_id=e.company_id AND r.reversal_of=e.id) ORDER BY e.seq DESC LIMIT 1",c,original.order_id);
      if(latest?.id!==original.id)fail('ORDER_FULFILLMENT_NOT_LATEST','Reverse later active order fulfillments first.',409);
      const order=this._order(c,original.order_id),oldLines=this._orderEventLines(c,original.id),eventDate=date(input.date),reason=text(input.reason,'reason',240);
      this._orderDate(c,order,eventDate,oldLines.map(line=>line.product_id));
      let reversal;
      this._withOrderContext({companyId:c,documentId:original.document_id,stockMovementId:original.stock_movement_id},()=>{
        reversal=this._reverseStock(u,c,{id:original.stock_movement_id,date:eventDate,reason}).reversalMovement;
        this._reverseDocument(u,c,{id:original.document_id,date:eventDate,reason});
      });
      const stockLines=new Map(reversal.lines.map(line=>[line.originalLineId,line]));
      const eventId=this._insertOrderEvent(u,c,order,{kind:'fulfill-reversal',date:eventDate,reason,documentId:original.document_id,stockMovementId:reversal.id,reversalOf:original.id,lines:oldLines.map(line=>({orderLineId:line.order_line_id,quantityDelta:-line.quantity_delta,reservationDelta:0n,documentLineId:line.document_line_id,stockLineId:stockLines.get(line.stock_line_id)?.id}))});
      return this._orderEventResult(u,c,eventId,'order.fulfillment.reverse','order.fulfillment.reversed');
    },
    _mapOrder(order,asOf,{detail=false}={}) {
      const state=this._orderTotals(order.company_id,order.id,asOf),current=asOf?this._orderTotals(order.company_id,order.id):state;
      const result={...this._scope(order.company_id,asOf),id:order.id,number:order.number,kind:order.kind,partyId:order.party_id,partyName:order.party_name,date:order.date,expectedDate:order.expected_date,status:state.status,currentStatus:current.status,ruleVersion:order.rule_version,plannedNet:formatFixed(order.planned_net),plannedTax:formatFixed(order.planned_tax),plannedTotal:formatFixed(order.planned_total),fulfilledNet:formatFixed(state.net),fulfilledTax:formatFixed(state.tax),fulfilledTotal:formatFixed(state.total),roundingDifference:state.status==='fulfilled'?formatFixed(state.total-order.planned_total):null,canceledDate:state.canceled?.date??null,canceledReason:state.canceled?.reason??null};
      result.lines=this._orderLines(order.company_id,order.id).map(line=>{const totals=state.totals.get(line.id),remaining=line.quantity-totals.fulfilled;return {id:line.id,lineNo:Number(line.line_no),productId:line.product_id,productCode:line.product_code,productName:line.product_name,unit:line.unit,description:line.description,quantity:formatFixed(line.quantity,3),unitPrice:line.unit_price,taxRate:line.tax_rate,plannedNet:formatFixed(line.planned_net),plannedTax:formatFixed(line.planned_tax),plannedTotal:formatFixed(line.planned_total),fulfilledQuantity:formatFixed(totals.fulfilled,3),reservedQuantity:formatFixed(totals.reserved,3),remainingQuantity:formatFixed(state.canceled?0n:remaining,3),canceledQuantity:formatFixed(state.canceled?remaining:0n,3)};});
      if(detail)result.events=state.events.map(event=>this._mapOrderEvent(this._orderEvent(order.company_id,event.id),asOf));return result;
    },
    _mapOrderEvent(event,asOf,{detail=false}={}) {
      const reversal=this._get('SELECT * FROM order_events WHERE company_id=? AND reversal_of=?',event.company_id,event.id),visible=reversal&&(!asOf||reversal.date<=asOf);
      const document=event.document_id?this._document(event.company_id,event.document_id):null,stock=event.stock_movement_id?this._stockMovement(event.company_id,event.stock_movement_id):null;
      const result={id:event.id,companyId:event.company_id,orderId:event.order_id,orderNumber:event.order_number,kind:event.kind,date:event.date,reason:event.reason,documentId:event.document_id,stockMovementId:event.stock_movement_id,documentJournalId:document?.journal_id??null,stockJournalId:stock?.journal_id??null,reversalOf:event.reversal_of,reversalEventId:visible?reversal.id:null,status:visible?'reversed':'posted',currentStatus:reversal?'reversed':'posted',ruleVersion:ORDER_RULE_VERSION,currency:'TRY'};
      result.lines=this._orderEventLines(event.company_id,event.id).map(line=>({id:line.id,lineNo:Number(line.line_no),orderLineId:line.order_line_id,productId:line.product_id,quantityDelta:formatFixed(line.quantity_delta,3),reservationDelta:formatFixed(line.reservation_delta,3),documentId:line.document_id,documentLineId:line.document_line_id,stockMovementId:line.stock_movement_id,stockLineId:line.stock_line_id}));
      if(detail){
        Object.assign(result,this._scope(event.company_id,asOf),{ruleVersion:ORDER_RULE_VERSION,order:this._mapOrder(this._order(event.company_id,event.order_id),asOf,{detail:true}),sourceDocument:document?{...this._mapDocument(document,asOf),lines:this._documentLines(event.company_id,document.id,asOf),journal:this._journal(event.company_id,document.journal_id,asOf),reversalJournal:document.reversal_journal_id&&(!asOf||document.reversal_date<=asOf)?this._journal(event.company_id,document.reversal_journal_id,asOf):null}:null,sourceStock:stock?this._mapStockMovement(stock,asOf,{detail:true}):null,sourceEvent:event.reversal_of?this._mapOrderEvent(this._orderEvent(event.company_id,event.reversal_of),asOf):null});
      }
      return result;
    },
    _orderAvailability(c,asOf) {
      const rows=this._all('SELECT * FROM products WHERE company_id=? ORDER BY code,id',c).map(product=>{const physical=this._stockState(c,product.id,asOf).quantity,reserved=this._reservedQuantity(c,product.id,asOf);return {productId:product.id,code:product.code,name:product.name,unit:product.unit,quantity:formatFixed(physical,3),reservedQuantity:formatFixed(reserved,3),availableQuantity:formatFixed(physical-reserved,3)};});
      return this._reportSnapshot({...this._scope(c,asOf),orderRuleVersion:ORDER_RULE_VERSION,quantityScale:3,rows});
    },
    _verifyOrders(c) {
      const errors=[],orders=this._all('SELECT * FROM orders WHERE company_id=? ORDER BY id',c),events=this._all('SELECT * FROM order_events WHERE company_id=? ORDER BY seq',c);
      const orderMap=new Map(),eventMap=new Map(),stockLinks=new Map(),documentLinks=new Map();
      const audits=this._all('SELECT * FROM audit WHERE company_id=? ORDER BY id',c),cache=this._all("SELECT * FROM idempotency WHERE company_id=? AND action LIKE 'order.%'",c),timeline=this._sourceTimeline(c,{schemaVersion:4,materializeControls:false}),replay=[];
      const actionFor=kind=>({reserve:'order.reserve',release:'order.release',fulfill:'order.fulfill','fulfill-reversal':'order.fulfillment.reverse',cancel:'order.cancel'})[kind];
      const outboxFor=action=>({'order.create':'order.created','order.reserve':'order.reserved','order.release':'order.released','order.fulfill':'order.fulfilled','order.fulfillment.reverse':'order.fulfillment.reversed','order.cancel':'order.canceled'})[action];
      const evidence=(entity,action,entityType,expected,lineExpected)=>{
        const mark=message=>errors.push(`${message} ${entity.id}`),found=audits.filter(a=>a.action===action&&a.entity_id===entity.id);
        if(found.length!==1){mark('Order source command must have exactly one audit');return null;}
        const audit=found[0];let payload;try{payload=JSON.parse(audit.payload);}catch{mark('Invalid order audit payload');return null;}
        if(audit.entity_type!==entityType||audit.actor_id!==entity.created_by||!payload||Array.isArray(payload)||typeof payload!=='object'||Object.entries(expected).some(([key,value])=>!same(payload[key],value)))mark('Order source audit identity mismatch');
        if(!Array.isArray(payload?.lines)||!same(payload.lines,lineExpected))mark('Order source audit immutable line mismatch');
        const company=this._get('SELECT tenant_id FROM companies WHERE id=?',c),actor=this._get('SELECT tenant_id FROM users WHERE id=?',entity.created_by);
        if(audit.tenant_id!==company.tenant_id||actor?.tenant_id!==company.tenant_id)mark('Order source audit tenant mismatch');
        const outbox=this._all('SELECT * FROM outbox WHERE company_id=? AND event_type=? AND entity_id=?',c,outboxFor(action),entity.id);
        if(outbox.length!==1||outbox[0]?.tenant_id!==audit.tenant_id)mark('Order source outbox identity mismatch');
        else{let output;try{output=JSON.parse(outbox[0].payload);}catch{}if(!same(output,payload))mark('Order source outbox payload mismatch');}
        const responses=cache.filter(row=>{let response;try{response=JSON.parse(row.response);}catch{return false;}return response?.id===entity.id;});
        if(responses.length!==1||responses[0]?.action!==action||responses[0]?.user_id!==audit.actor_id||responses[0]?.tenant_id!==audit.tenant_id)mark('Order source idempotency identity mismatch');
        else{let response;try{response=JSON.parse(responses[0].response);}catch{}if(!same(response,payload))mark('Order source idempotency response mismatch');}
        return {audit,payload};
      };
      for(const order of orders){
        const mark=message=>errors.push(`${message} ${order.id}`),lines=this._orderLines(c,order.id),party=this._get('SELECT * FROM parties WHERE company_id=? AND id=?',c,order.party_id);
        orderMap.set(order.id,{...order,lines});
        if(!party||order.rule_version!==ORDER_RULE_VERSION||!['sale','purchase'].includes(order.kind)||order.expected_date<order.date||(order.kind==='sale'&&party.kind==='supplier')||(order.kind==='purchase'&&party.kind==='customer'))mark('Order source snapshot mismatch');
        try{
          date(order.date);date(order.expected_date);text(order.number,'number',80);
          const calculated=calculateLines(lines.map(line=>({description:line.description,quantity:formatFixed(line.quantity,3),unitPrice:line.unit_price,taxRate:line.tax_rate})));
          if(calculated.net!==order.planned_net||calculated.tax!==order.planned_tax||calculated.total!==order.planned_total||new Set(lines.map(line=>line.product_id)).size!==lines.length)mark('Order planned total mismatch');
          if(lines.some((line,index)=>line.line_no!==BigInt(index+1)||line.description!==calculated.lines[index].description||line.unit_price!==calculated.lines[index].unitPrice||line.tax_rate!==calculated.lines[index].taxRate||line.planned_net!==calculated.lines[index].net||line.planned_tax!==calculated.lines[index].tax||line.planned_total!==calculated.lines[index].total))mark('Order immutable priced line mismatch');
        }catch{mark('Order exact calculation failure');}
        const lineExpected=lines.map(line=>({id:line.id,lineNo:Number(line.line_no),productId:line.product_id,productCode:line.product_code,productName:line.product_name,unit:line.unit,description:line.description,quantity:formatFixed(line.quantity,3),unitPrice:line.unit_price,taxRate:line.tax_rate,plannedNet:formatFixed(line.planned_net),plannedTax:formatFixed(line.planned_tax),plannedTotal:formatFixed(line.planned_total),fulfilledQuantity:'0.000',reservedQuantity:'0.000',remainingQuantity:formatFixed(line.quantity,3),canceledQuantity:'0.000'}));
        const audited=evidence(order,'order.create','order',{id:order.id,companyId:c,number:order.number,kind:order.kind,partyId:order.party_id,date:order.date,expectedDate:order.expected_date,currency:'TRY',ruleVersion:ORDER_RULE_VERSION,plannedNet:formatFixed(order.planned_net),plannedTax:formatFixed(order.planned_tax),plannedTotal:formatFixed(order.planned_total),fulfilledNet:'0.00',fulfilledTax:'0.00',fulfilledTotal:'0.00',status:'open',currentStatus:'open',roundingDifference:null,canceledDate:null,canceledReason:null,events:[]},lineExpected);
        if(audited)replay.push({ordinal:audited.audit.id,type:'create',orderId:order.id,audited});
      }
      for(const event of events){
        const mark=message=>errors.push(`${message} ${event.id}`),order=orderMap.get(event.order_id),lines=this._orderEventLines(c,event.id),original=event.reversal_of?eventMap.get(event.reversal_of):null,kind=event.kind;
        eventMap.set(event.id,{...event,lines});
        if(!order||!actionFor(kind)||event.date<order?.date){mark('Order event source mismatch');continue;}
        try{date(event.date);if(kind!=='fulfill')text(event.reason,'reason',240);else if(event.reason!==null)mark('Unexpected fulfillment reason');}catch{mark('Order event input mismatch');}
        if(kind!=='cancel'&&lines.length===0)mark('Order event lines are missing');
        if(new Set(lines.map(line=>line.order_line_id)).size!==lines.length||lines.some((line,index)=>line.line_no!==BigInt(index+1)||!order.lines.some(source=>source.id===line.order_line_id)))mark('Order event line source or ordinal mismatch');
        const financial=['fulfill','fulfill-reversal'].includes(kind),document=financial?this._get('SELECT * FROM documents WHERE company_id=? AND id=?',c,event.document_id):null,stock=financial?this._get('SELECT * FROM stock_movements WHERE company_id=? AND id=?',c,event.stock_movement_id):null;
        if(financial){
          if(!document||!stock||document.kind!==order.kind||document.party_id!==order.party_id||stock.document_id!==document.id||stock.date!==event.date||(kind==='fulfill'&&document.date!==event.date)){mark('Order fulfillment financial source mismatch');continue;}
          if(stockLinks.has(stock.id))mark('Order fulfillment stock source reused');else stockLinks.set(stock.id,event);
          const documentLines=this._all('SELECT * FROM document_lines WHERE document_id=? ORDER BY line_no',document.id),stockLines=this._all('SELECT * FROM stock_lines WHERE company_id=? AND movement_id=? ORDER BY line_no',c,stock.id);
          if(lines.length!==documentLines.length||lines.length!==stockLines.length)mark('Order fulfillment full source line count mismatch');
          if(kind==='fulfill'){
            if(event.reversal_of!==null||stock.kind!==(order.kind==='sale'?'delivery':'receipt'))mark('Order fulfillment source direction mismatch');
            if(document.created_by!==event.created_by||stock.created_by!==event.created_by)mark('Order fulfillment source creator mismatch');
            const documentJournal=this._get('SELECT created_by FROM journals WHERE company_id=? AND id=?',c,document.journal_id),stockJournal=stock.journal_id?this._get('SELECT created_by FROM journals WHERE company_id=? AND id=?',c,stock.journal_id):null;
            if(documentJournal?.created_by!==event.created_by||(stock.journal_id&&stockJournal?.created_by!==event.created_by))mark('Order fulfillment source journal creator mismatch');
            const invoiceAudit=audits.filter(a=>a.action==='document.post'&&a.entity_id===document.id),stockAudit=audits.filter(a=>a.action===`stock.${stock.kind}.post`&&a.entity_id===stock.id);
            if(invoiceAudit.length!==1||invoiceAudit[0]?.entity_type!=='document'||invoiceAudit[0]?.actor_id!==event.created_by||stockAudit.length!==1||stockAudit[0]?.entity_type!=='stock-movement'||stockAudit[0]?.actor_id!==event.created_by)mark('Order fulfillment source audit creator mismatch');
            if(documentLinks.has(document.id))mark('Order fulfillment invoice source reused');else documentLinks.set(document.id,event);
            const reversed=events.find(other=>other.reversal_of===event.id);
            if(reversed){if(document.status!=='reversed'||stock.status!=='reversed'||document.reversal_date!==reversed.date||stock.reversal_date!==reversed.date||stock.reversal_movement_id!==reversed.stock_movement_id||document.reversal_reason!==reversed.reason||stock.reversal_reason!==reversed.reason)mark('Order fulfillment combined reversal metadata mismatch');}
            else if(document.status!=='posted'||stock.status!=='posted')mark('Order fulfillment source was reversed outside its order');
          }else{
            if(!original||original.kind!=='fulfill'||original.order_id!==event.order_id||original.document_id!==event.document_id||stock.kind!=='reversal'||stock.reversal_of!==original.stock_movement_id||lines.length!==original.lines.length)mark('Order fulfillment reversal source mismatch');
            if(stock.created_by!==event.created_by)mark('Order fulfillment reversal stock creator mismatch');
            const documentJournal=document.reversal_journal_id?this._get('SELECT created_by FROM journals WHERE company_id=? AND id=?',c,document.reversal_journal_id):null,stockJournal=stock.journal_id?this._get('SELECT created_by FROM journals WHERE company_id=? AND id=?',c,stock.journal_id):null;
            if(documentJournal?.created_by!==event.created_by||(stock.journal_id&&stockJournal?.created_by!==event.created_by))mark('Order fulfillment reversal journal creator mismatch');
            const invoiceAudit=audits.filter(a=>a.action==='document.reverse'&&a.entity_id===document.id),stockAudit=audits.filter(a=>a.action==='stock.reverse'&&a.entity_id===original?.stock_movement_id);
            if(invoiceAudit.length!==1||invoiceAudit[0]?.entity_type!=='document'||invoiceAudit[0]?.actor_id!==event.created_by||stockAudit.length!==1||stockAudit[0]?.entity_type!=='stock-movement'||stockAudit[0]?.actor_id!==event.created_by)mark('Order fulfillment reversal source audit creator mismatch');
          }
          for(const line of lines){
            const source=order.lines.find(candidate=>candidate.id===line.order_line_id),docLine=documentLines.find(candidate=>candidate.id===line.document_line_id),stockLine=stockLines.find(candidate=>candidate.id===line.stock_line_id),quantity=kind==='fulfill'?line.quantity_delta:-line.quantity_delta;
            if(!source||!docLine||!stockLine||line.document_id!==document.id||line.stock_movement_id!==stock.id||source.product_id!==docLine.product_id||source.product_id!==stockLine.product_id||stockLine.document_line_id!==docLine.id||docLine.quantity!==formatFixed(quantity,3)||docLine.description!==source.description||docLine.unit_price!==source.unit_price||docLine.tax_rate!==source.tax_rate||stockLine.quantity_delta!==(order.kind==='sale'?-line.quantity_delta:line.quantity_delta))mark('Order fulfillment immutable source line mismatch');
            if(kind==='fulfill'&&(line.quantity_delta<=0n||line.reservation_delta>0n||line.reservation_delta< -line.quantity_delta||(order.kind==='purchase'&&line.reservation_delta!==0n)))mark('Order fulfillment line direction mismatch');
            if(kind==='fulfill-reversal'){
              const old=original?.lines.find(candidate=>candidate.order_line_id===line.order_line_id);
              if(!old||line.quantity_delta!==-old.quantity_delta||line.reservation_delta!==0n||line.document_line_id!==old.document_line_id||stockLine?.original_line_id!==old.stock_line_id)mark('Order fulfillment reversal exact line mismatch');
            }
          }
        }else{
          if(event.document_id!==null||event.stock_movement_id!==null||event.reversal_of!==null)mark('Unexpected nonfinancial order event source');
          if(lines.some(line=>line.quantity_delta!==0n||line.document_id!==null||line.document_line_id!==null||line.stock_movement_id!==null||line.stock_line_id!==null||(kind==='reserve'?line.reservation_delta<=0n:line.reservation_delta>=0n)))mark('Invalid nonfinancial order event line');
          if(['reserve','release'].includes(kind)&&order.kind!=='sale')mark('Purchase order cannot reserve stock');
        }
        const lineExpected=lines.map(line=>({id:line.id,lineNo:Number(line.line_no),orderLineId:line.order_line_id,productId:line.product_id,quantityDelta:formatFixed(line.quantity_delta,3),reservationDelta:formatFixed(line.reservation_delta,3),documentId:line.document_id,documentLineId:line.document_line_id,stockMovementId:line.stock_movement_id,stockLineId:line.stock_line_id}));
        const audited=evidence(event,actionFor(kind),'order-event',{id:event.id,companyId:c,orderId:event.order_id,orderNumber:order.number,kind,date:event.date,reason:event.reason,documentId:event.document_id,stockMovementId:event.stock_movement_id,documentJournalId:document?.journal_id??null,stockJournalId:stock?.journal_id??null,reversalOf:event.reversal_of,reversalEventId:null,status:'posted',currentStatus:'posted',ruleVersion:ORDER_RULE_VERSION,currency:'TRY'},lineExpected);
        if(audited){
          const payload=audited.payload;
          const parentExpected={id:order.id,companyId:c,number:order.number,kind:order.kind,partyId:order.party_id,date:order.date,expectedDate:order.expected_date,currency:'TRY',ruleVersion:ORDER_RULE_VERSION,plannedNet:formatFixed(order.planned_net),plannedTax:formatFixed(order.planned_tax),plannedTotal:formatFixed(order.planned_total)};
          if(!payload.order||Object.entries(parentExpected).some(([key,value])=>payload.order[key]!==value))mark('Order event audit parent mismatch');
          if(!Array.isArray(payload.order?.lines)||payload.order.lines.length!==order.lines.length||order.lines.some((line,index)=>{const expected={id:line.id,lineNo:Number(line.line_no),productId:line.product_id,productCode:line.product_code,productName:line.product_name,unit:line.unit,description:line.description,quantity:formatFixed(line.quantity,3),unitPrice:line.unit_price,taxRate:line.tax_rate,plannedNet:formatFixed(line.planned_net),plannedTax:formatFixed(line.planned_tax),plannedTotal:formatFixed(line.planned_total)};return Object.entries(expected).some(([key,value])=>payload.order.lines[index]?.[key]!==value);}))mark('Order event audit immutable parent line mismatch');
          if(financial){
            const documentExpected={id:document.id,number:document.number,kind:document.kind,partyId:document.party_id,date:document.date,dueDate:document.due_date,net:formatFixed(document.net),tax:formatFixed(document.tax),total:formatFixed(document.total),journalId:document.journal_id};
            const stockExpected={id:stock.id,number:stock.number,kind:stock.kind,date:stock.date,documentId:stock.document_id,journalId:stock.journal_id,sourceJournalId:stock.source_journal_id,cost:formatFixed(stock.cost),originalReceiptCost:formatFixed(stock.original_receipt_cost),valuationVariance:formatFixed(stock.valuation_variance),allocationResidual:formatFixed(stock.allocation_residual),netCredit:formatFixed(stock.net_credit),taxCredit:formatFixed(stock.tax_credit),creditTotal:formatFixed(stock.credit_total)};
            if(!payload.sourceDocument||Object.entries(documentExpected).some(([key,value])=>payload.sourceDocument[key]!==value)||!payload.sourceStock||Object.entries(stockExpected).some(([key,value])=>payload.sourceStock[key]!==value))mark('Order event audit financial source mismatch');
            const invoiceLines=this._all('SELECT * FROM document_lines WHERE document_id=? ORDER BY line_no',document.id),physicalLines=this._all('SELECT * FROM stock_lines WHERE company_id=? AND movement_id=? ORDER BY line_no',c,stock.id);
            if(!Array.isArray(payload.sourceDocument?.lines)||payload.sourceDocument.lines.length!==invoiceLines.length||invoiceLines.some((line,index)=>{const expected={id:line.id,lineNo:Number(line.line_no),productId:line.product_id,description:line.description,quantity:line.quantity,unitPrice:line.unit_price,taxRate:line.tax_rate,net:formatFixed(line.net),tax:formatFixed(line.tax),total:formatFixed(line.total)};return Object.entries(expected).some(([key,value])=>payload.sourceDocument.lines[index]?.[key]!==value);}))mark('Order event audit invoice snapshot line mismatch');
            if(!Array.isArray(payload.sourceStock?.lines)||payload.sourceStock.lines.length!==physicalLines.length||physicalLines.some((line,index)=>{const expected={id:line.id,lineNo:Number(line.line_no),productId:line.product_id,documentLineId:line.document_line_id,deliveryLineId:line.delivery_line_id,receiptLineId:line.receipt_line_id,originalLineId:line.original_line_id,quantityDelta:formatFixed(line.quantity_delta,3),valueDelta:formatFixed(line.value_delta),quantityBefore:formatFixed(line.quantity_before,3),quantityAfter:formatFixed(line.quantity_after,3),valueBefore:formatFixed(line.value_before),valueAfter:formatFixed(line.value_after),originalReceiptCost:formatFixed(line.original_receipt_cost),valuationVariance:formatFixed(line.valuation_variance),allocationResidual:formatFixed(line.allocation_residual),netCredit:formatFixed(line.net_credit),taxCredit:formatFixed(line.tax_credit)};return Object.entries(expected).some(([key,value])=>payload.sourceStock.lines[index]?.[key]!==value);}))mark('Order event audit stock snapshot line mismatch');
          }else if(payload.sourceDocument!==null||payload.sourceStock!==null)mark('Unexpected order event audited financial source');
          if(kind==='fulfill-reversal'){if(payload.sourceEvent?.id!==event.reversal_of)mark('Order reversal audit source event mismatch');}
          else if(payload.sourceEvent!==null)mark('Unexpected order audit original event');
          replay.push({ordinal:audited.audit.id,type:'event',eventId:event.id,audited});
        }
      }
      for(const audit of audits.filter(a=>a.action.startsWith('order.'))){
        const expected=audit.action==='order.create'?orderMap.has(audit.entity_id):eventMap.has(audit.entity_id)&&actionFor(eventMap.get(audit.entity_id).kind)===audit.action;
        if(!expected)errors.push(`Orphan order audit ${audit.id}`);
      }
      for(const row of cache){let result;try{result=JSON.parse(row.response);}catch{}if(!result?.id||(row.action==='order.create'?!orderMap.has(result.id):!eventMap.has(result.id)))errors.push(`Orphan order idempotency response ${row.key}`);}
      for(const stock of this._all('SELECT * FROM stock_movements WHERE company_id=? ORDER BY seq',c)){
        const lines=this._all('SELECT * FROM stock_lines WHERE company_id=? AND movement_id=? ORDER BY line_no',c,stock.id),audited=this._stockAuditRecord(stock,lines,timeline,{schemaVersion:4});
        if(audited.errors.length||audited.auditId===null){errors.push(`Order physical replay source audit mismatch ${stock.id}`);continue;}
        replay.push({ordinal:audited.auditId,type:'stock',stock:{...stock,lines}});
      }
      // Do not use an unverified source association to justify reservation use.
      if(errors.length)return errors;
      replay.sort((a,b)=>a.ordinal<b.ordinal?-1:a.ordinal>b.ordinal?1:0);
      const orderState=new Map(),physical=new Map(),reservationDate=new Map(),reserved=new Map(),consumed=new Set(),activeFulfillments=new Map();
      let previousEventSeq=0n;
      const totalReserved=productId=>reserved.get(productId)??0n;
      const orderStatus=(order,state)=>state.canceled?'canceled':order.lines.every(line=>state.lines.get(line.id).fulfilled===line.quantity)?'fulfilled':order.lines.some(line=>state.lines.get(line.id).fulfilled>0n)?'partial':'open';
      const applyReservation=(line,delta,eventDate)=>{
        const current=totalReserved(line.product_id),after=exact(current,delta);reserved.set(line.product_id,after);
        if(delta!==0n)reservationDate.set(line.product_id,eventDate);
        if(after<0n||after>(physical.get(line.product_id)?.quantity??0n))errors.push(`Historical order available stock mismatch ${line.product_id}`);
      };
      const checkProductDate=(productId,eventDate,sourceId)=>{
        const stockDate=physical.get(productId)?.date,reservedDate=reservationDate.get(productId);
        if((stockDate&&eventDate<stockDate)||(reservedDate&&eventDate<reservedDate))errors.push(`Order historical product date mismatch ${sourceId}`);
      };
      for(const entry of replay){
        if(entry.type==='create'){
          const order=orderMap.get(entry.orderId);orderState.set(order.id,{lines:new Map(order.lines.map(line=>[line.id,{fulfilled:0n,reserved:0n}])),canceled:null,date:order.date,net:0n,tax:0n,total:0n,events:[]});continue;
        }
        if(entry.type==='stock'){
          const stock=entry.stock,linked=stockLinks.get(stock.id);
          if(linked?.kind==='fulfill'){
            const order=orderMap.get(linked.order_id),state=orderState.get(order.id);
            if(!state||['canceled','fulfilled'].includes(orderStatus(order,state)))errors.push(`Order historical fulfillment source is closed ${linked.id}`);
            else for(const line of eventMap.get(linked.id).lines){
              const source=order.lines.find(candidate=>candidate.id===line.order_line_id),current=state.lines.get(line.order_line_id),consume=order.kind==='sale'?(line.quantity_delta<current.reserved?line.quantity_delta:current.reserved):0n;
              if(line.reservation_delta!==-consume||line.quantity_delta>source.quantity-current.fulfilled)errors.push(`Order historical own reservation consumption mismatch ${linked.id}`);
              checkProductDate(line.product_id,linked.date,linked.id);current.reserved=exact(current.reserved,line.reservation_delta);applyReservation(line,line.reservation_delta,linked.date);
            }
            consumed.add(linked.id);
          }
          for(const line of stock.lines){
            checkProductDate(line.product_id,stock.date,stock.id);
            const previous=physical.get(line.product_id)??{quantity:0n,date:null},quantity=exact(previous.quantity,line.quantity_delta);
            if(line.quantity_before!==previous.quantity||line.quantity_after!==quantity||quantity<totalReserved(line.product_id)||quantity<0n)errors.push(`Order historical physical reservation floor mismatch ${stock.id}`);
            physical.set(line.product_id,{quantity,date:stock.date});
          }
          continue;
        }
        const event=eventMap.get(entry.eventId),order=orderMap.get(event.order_id),state=orderState.get(order.id),mark=message=>errors.push(`${message} ${event.id}`);
        if(!state){mark('Order event precedes its creation');continue;}
        if(event.seq<=previousEventSeq)mark('Order event source and audit sequence mismatch');previousEventSeq=event.seq;
        if(event.date<state.date)mark('Order historical event date order mismatch');
        const statusBefore=orderStatus(order,state);
        if(event.kind!=='fulfill-reversal'&&['canceled','fulfilled'].includes(statusBefore))mark('Order historical event source is closed');
        const related=event.kind==='cancel'?order.lines:event.lines;for(const line of related)checkProductDate(line.product_id,event.date,event.id);
        if(event.kind==='cancel'){
          const expected=order.lines.filter(line=>state.lines.get(line.id).reserved>0n);
          if(expected.length!==event.lines.length||expected.some(line=>!event.lines.some(entry=>entry.order_line_id===line.id&&entry.reservation_delta===-state.lines.get(line.id).reserved)))mark('Order cancellation must release all own reservations');
          state.canceled=event;
        }
        if(event.kind==='fulfill-reversal'){
          const latest=[...activeFulfillments.values()].filter(candidate=>candidate.order_id===order.id).at(-1);
          if(latest?.id!==event.reversal_of)mark('Order historical fulfillment reversal order mismatch');activeFulfillments.delete(event.reversal_of);
        }
        for(const line of event.lines){
          const source=order.lines.find(candidate=>candidate.id===line.order_line_id),current=state.lines.get(line.order_line_id);
          if(event.kind==='reserve'&&line.reservation_delta>source.quantity-current.fulfilled-current.reserved)mark('Order historical reservation quantity cap exceeded');
          if(event.kind==='release'&&-line.reservation_delta>current.reserved)mark('Order historical release exceeds own reservation');
          if(event.kind==='fulfill'){
            if(!consumed.has(event.id)||line.quantity_delta>source.quantity-current.fulfilled)mark('Order historical fulfillment quantity cap exceeded');
          }else{current.reserved=exact(current.reserved,line.reservation_delta);applyReservation(line,line.reservation_delta,event.date);}
          current.fulfilled=exact(current.fulfilled,line.quantity_delta);
          if(current.fulfilled<0n||current.fulfilled>source.quantity||current.reserved<0n||current.reserved>source.quantity-current.fulfilled)mark('Order historical quantity or reservation balance mismatch');
        }
        if(['fulfill','fulfill-reversal'].includes(event.kind)){
          const doc=this._document(c,event.document_id),sign=event.kind==='fulfill'?1n:-1n;state.net=exact(state.net,sign*doc.net);state.tax=exact(state.tax,sign*doc.tax);state.total=exact(state.total,sign*doc.total);
          if(event.kind==='fulfill')activeFulfillments.set(event.id,event);
        }
        state.date=event.date;state.events.push(event);
        const status=orderStatus(order,state),parent=entry.audited.payload.order;
        if(parent.status!==status||parent.currentStatus!==status||parent.fulfilledNet!==formatFixed(state.net)||parent.fulfilledTax!==formatFixed(state.tax)||parent.fulfilledTotal!==formatFixed(state.total)||parent.roundingDifference!==(status==='fulfilled'?formatFixed(state.total-order.planned_total):null)||parent.canceledDate!==(state.canceled?.date??null)||parent.canceledReason!==(state.canceled?.reason??null))mark('Order event audit aggregate snapshot mismatch');
        if(!Array.isArray(parent.lines)||parent.lines.length!==order.lines.length||order.lines.some((line,index)=>{const auditLine=parent.lines[index],current=state.lines.get(line.id),remaining=line.quantity-current.fulfilled;return auditLine?.id!==line.id||auditLine.fulfilledQuantity!==formatFixed(current.fulfilled,3)||auditLine.reservedQuantity!==formatFixed(current.reserved,3)||auditLine.remainingQuantity!==formatFixed(state.canceled?0n:remaining,3)||auditLine.canceledQuantity!==formatFixed(state.canceled?remaining:0n,3);}))mark('Order event audit line aggregate snapshot mismatch');
        if(!Array.isArray(parent.events)||parent.events.length!==state.events.length||parent.events.some((event,index)=>event.id!==state.events[index].id))mark('Order event audit visible source event snapshot mismatch');
      }
      for(const order of orders){
        const state=orderState.get(order.id),current=this._orderTotals(c,order.id);
        if(!state||orderStatus(orderMap.get(order.id),state)!==current.status||state.net!==current.net||state.tax!==current.tax||state.total!==current.total)errors.push(`Order replay current aggregate mismatch ${order.id}`);
        if(state)for(const [lineId,balance] of state.lines){const projected=current.totals.get(lineId);if(balance.fulfilled!==projected.fulfilled||balance.reserved!==projected.reserved)errors.push(`Order replay current line mismatch ${lineId}`);}
      }
      for(const product of this._all('SELECT id FROM products WHERE company_id=?',c))if(totalReserved(product.id)!==this._reservedQuantity(c,product.id)||(physical.get(product.id)?.quantity??0n)!==this._stockState(c,product.id).quantity)errors.push(`Order replay current availability mismatch ${product.id}`);
      return errors;
    },
  };
}
