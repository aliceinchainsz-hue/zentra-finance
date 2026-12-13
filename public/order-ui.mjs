const esc=value=>String(value ?? '').replace(/[&<>"']/g,char=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[char]));
const object=value=>value!==null && typeof value==='object' && !Array.isArray(value);
const text=value=>typeof value==='string' && value.trim().length>0;
const fields=(value,names,predicate=text)=>object(value) && names.every(name=>predicate(value[name]));
const money=value=>typeof value==='string' && /^-?(?:0|[1-9]\d*)\.\d{2}$/.test(value);
const quantity=value=>typeof value==='string' && /^-?(?:0|[1-9]\d*)\.\d{3}$/.test(value);
const price=value=>typeof value==='string' && /^(?:0|[1-9]\d*)\.\d{4}$/.test(value);
const date=value=>typeof value==='string' && /^\d{4}-\d{2}-\d{2}$/.test(value);
const nullableId=value=>value===null || text(value);
const units=value=>BigInt(value.replace('.',''));
const normalize=(value,scale)=>{
  if(typeof value!=='string')return null;
  let raw=value.trim();if(raw.startsWith('.'))raw='0'+raw;
  if(!new RegExp('^\\d+(?:\\.\\d{1,'+scale+'})?$').test(raw))return null;
  const [whole,fraction='']=raw.split('.');return whole.replace(/^0+(?=\d)/,'')+'.'+fraction.padEnd(scale,'0');
};
const positive=value=>quantity(value) && units(value)>0n;
const nonnegative=value=>quantity(value) && units(value)>=0n;
export const orderPath=path=>/^\/api\/companies\/[^/]+\/(?:orders|order-events|order-availability)(?:\/|\?|$)/.test(path);
export const orderOpen=order=>Boolean(order) && ['open','partial'].includes(order.currentStatus || order.status);
export function orderErrorMessage(error){
  return ({ORDER_CLOSED:'Sipariş tamamlandı veya kalan işi iptal edildi. Yeni rezervasyon / yerine getirme kaydedilemez.',ORDER_KIND:'Bu işlem seçilen sipariş türüne uygun değil. Yalnız satış siparişine stok rezerve edilebilir.',ORDER_QUANTITY_EXCEEDED:'Seçilen miktar sipariş satırının kalan miktarını aşıyor.',RESERVATION_EXCEEDED:'Bırakılacak miktar bu sipariş satırının etkin rezervasyonunu aşıyor.',INSUFFICIENT_AVAILABLE_STOCK:'Kullanılabilir stok yeterli değil. Diğer siparişlere ayrılan miktar korunuyor.',ORDER_DATE_ORDER:'İşlem tarihi siparişin, ürünün veya rezervasyonun sonraki hareketinden önce olamaz.',ORDER_FULFILLMENT_NOT_LATEST:'Önce bu siparişin sonraki etkin yerine getirmesini ters kaydedin.',ORDER_MANAGED_SOURCE:'Bu kaynak siparişten oluşturuldu. Sipariş hareketi ayrıntısından fatura ve stok hareketini birlikte ters kaydedin.'}[error?.code]) || error?.message;
}
const halfUp=(value,divisor)=>(value+divisor/2n)/divisor;
const signed=(value,delta)=>quantity(value) && units(value)===delta;
const orderLine=line=>fields(line,['id','productId','productCode','productName','unit','description']) && Number.isSafeInteger(line.lineNo) && line.lineNo>0
  && positive(line.quantity) && price(line.unitPrice) && money(line.taxRate) && units(line.taxRate)>=0n && units(line.taxRate)<=10000n
  && ['plannedNet','plannedTax','plannedTotal'].every(name=>money(line[name]) && units(line[name])>=0n)
  && ['fulfilledQuantity','reservedQuantity','remainingQuantity','canceledQuantity'].every(name=>nonnegative(line[name]))
  && units(line.plannedNet)===halfUp(units(line.quantity)*units(line.unitPrice),100000n)
  && units(line.plannedTax)===halfUp(units(line.plannedNet)*units(line.taxRate),10000n)
  && units(line.plannedTotal)===units(line.plannedNet)+units(line.plannedTax)
  && units(line.quantity)===units(line.fulfilledQuantity)+units(line.remainingQuantity)+units(line.canceledQuantity)
  && units(line.reservedQuantity)<=units(line.remainingQuantity);
const eventLine=line=>fields(line,['id','orderLineId','productId']) && Number.isSafeInteger(line.lineNo) && line.lineNo>0
  && ['quantityDelta','reservationDelta'].every(name=>quantity(line[name]))
  && ['documentId','documentLineId','stockMovementId','stockLineId'].every(name=>nullableId(line[name]));
function eventRecord(event,companyId){
  if(!fields(event,['id','companyId','orderId','orderNumber']) || event.companyId!==companyId || !date(event.date)
    || !['reserve','release','fulfill','fulfill-reversal','cancel'].includes(event.kind) || !['posted','reversed'].includes(event.status)
    || !['posted','reversed'].includes(event.currentStatus) || event.currency!=='TRY' || event.ruleVersion!=='ORDER-SNAPSHOT-RESERVE-v1'
    || !['documentId','stockMovementId','documentJournalId','stockJournalId','reversalOf','reversalEventId'].every(name=>nullableId(event[name]))
    || !Array.isArray(event.lines) || !event.lines.every(eventLine) || new Set(event.lines.map(line=>line.orderLineId)).size!==event.lines.length)return false;
  if(event.kind==='fulfill' || event.kind==='fulfill-reversal'){
    if(!text(event.documentId) || !text(event.stockMovementId) || !text(event.documentJournalId) || event.lines.length===0)return false;
    if(event.kind==='fulfill' && event.reversalOf!==null)return false;
    if(event.kind==='fulfill' && (event.status==='posted'?event.reversalEventId!==null:!text(event.reversalEventId)))return false;
    if(event.kind==='fulfill-reversal' && (!text(event.reversalOf) || event.reversalEventId!==null))return false;
    if(event.kind==='fulfill-reversal' && (event.status!=='posted' || event.currentStatus!=='posted'))return false;
    return event.lines.every(line=>line.documentId===event.documentId && line.stockMovementId===event.stockMovementId
      && text(line.documentLineId) && text(line.stockLineId)
      && (event.kind==='fulfill'?units(line.quantityDelta)>0n && units(line.reservationDelta)<=0n:units(line.quantityDelta)<0n && units(line.reservationDelta)===0n));
  }
  if(!text(event.reason) || event.status!=='posted' || event.currentStatus!=='posted' || ['documentId','stockMovementId','documentJournalId','stockJournalId','reversalOf','reversalEventId'].some(name=>event[name]!==null))return false;
  if(event.kind!=='cancel' && event.lines.length===0)return false;
  return event.lines.every(line=>units(line.quantityDelta)===0n && ['documentId','documentLineId','stockMovementId','stockLineId'].every(name=>line[name]===null)
    && (event.kind==='reserve'?units(line.reservationDelta)>0n:units(line.reservationDelta)<0n));
}
function orderRecord(order,companyId){
  if(!fields(order,['id','companyId','kind','number','partyId','partyName']) || order.companyId!==companyId || !['sale','purchase'].includes(order.kind)
    || !date(order.date) || !date(order.expectedDate) || order.expectedDate<order.date || order.currency!=='TRY'
    || order.ruleVersion!=='ORDER-SNAPSHOT-RESERVE-v1' || !['open','partial','fulfilled','canceled'].includes(order.status)
    || !['open','partial','fulfilled','canceled'].includes(order.currentStatus)
    || !['plannedNet','plannedTax','plannedTotal','fulfilledNet','fulfilledTax','fulfilledTotal'].every(name=>money(order[name]) && units(order[name])>=0n)
    || units(order.plannedTotal)<=0n || order.roundingDifference!==null && !money(order.roundingDifference)
    || !Array.isArray(order.lines) || order.lines.length<1 || order.lines.length>100 || !order.lines.every(orderLine)
    || new Set(order.lines.map(line=>line.id)).size!==order.lines.length || new Set(order.lines.map(line=>line.productId)).size!==order.lines.length
    || order.events!==undefined && (!Array.isArray(order.events) || !order.events.every(event=>eventRecord(event,companyId) && event.orderId===order.id && event.orderNumber===order.number)))return false;
  if(['plannedNet','plannedTax','plannedTotal'].some(name=>units(order[name])!==order.lines.reduce((sum,line)=>sum+units(line[name]),0n)))return false;
  if(units(order.fulfilledNet)+units(order.fulfilledTax)!==units(order.fulfilledTotal))return false;
  if(order.status==='fulfilled' && (order.roundingDifference===null || units(order.roundingDifference)!==units(order.fulfilledTotal)-units(order.plannedTotal)))return false;
  if(order.status!=='fulfilled' && order.roundingDifference!==null)return false;
  const canceled=order.status==='canceled';
  if(canceled?!date(order.canceledDate) || !text(order.canceledReason):order.canceledDate!==null || order.canceledReason!==null)return false;
  if(order.lines.some(line=>canceled?line.remainingQuantity!=='0.000' || line.reservedQuantity!=='0.000':line.canceledQuantity!=='0.000'))return false;
  const derived=canceled?'canceled':order.lines.every(line=>line.fulfilledQuantity===line.quantity)?'fulfilled':order.lines.some(line=>units(line.fulfilledQuantity)>0n)?'partial':'open';
  if(order.status!==derived)return false;
  const sources=new Map(order.lines.map(line=>[line.id,line]));
  if(order.events===undefined)return true;
  if(new Set(order.events.map(event=>event.id)).size!==order.events.length || !order.events.every(event=>event.lines.every(line=>sources.get(line.orderLineId)?.productId===line.productId)))return false;
  const running=new Map(order.lines.map(line=>[line.id,{fulfilled:0n,reserved:0n}])),seen=new Map(),reversedSources=new Set();
  let canceledEvent=null,previousDate=order.date,net=0n,tax=0n,total=0n;
  for(const event of order.events){
    if(event.date<previousDate || canceledEvent && ['reserve','release','fulfill','cancel'].includes(event.kind))return false;
    previousDate=event.date;
    if(event.kind==='cancel'){
      if(order.lines.every(line=>running.get(line.id).fulfilled===units(line.quantity)))return false;
      const reserved=order.lines.filter(line=>running.get(line.id).reserved>0n);
      if(reserved.length!==event.lines.length || !reserved.every(line=>event.lines.some(row=>row.orderLineId===line.id && signed(row.reservationDelta,-running.get(line.id).reserved))))return false;
      canceledEvent=event;
    }
    if(event.kind==='fulfill-reversal'){
      const original=seen.get(event.reversalOf);
      if(!original || original.kind!=='fulfill' || reversedSources.has(original.id) || event.documentId!==original.documentId || event.lines.length!==original.lines.length
        || !original.lines.every(line=>event.lines.some(row=>row.orderLineId===line.orderLineId && row.documentLineId===line.documentLineId && signed(row.quantityDelta,-units(line.quantityDelta)))))return false;
      if([...seen.values()].filter(item=>item.kind==='fulfill' && !reversedSources.has(item.id)).at(-1)?.id!==original.id)return false;
      if(original.reversalEventId!==event.id || original.status!=='reversed')return false;
      reversedSources.add(original.id);
    }
    for(const row of event.lines){
      const source=sources.get(row.orderLineId),state=running.get(row.orderLineId),q=units(row.quantityDelta),r=units(row.reservationDelta);
      if(event.kind==='fulfill' && r!==(order.kind==='sale'?-(q<state.reserved?q:state.reserved):0n))return false;
      if(event.kind==='reserve' && order.kind!=='sale' || event.kind==='release' && order.kind!=='sale')return false;
      state.fulfilled+=q;state.reserved+=r;
      if(state.fulfilled<0n || state.fulfilled>units(source.quantity) || state.reserved<0n || state.reserved>units(source.quantity)-state.fulfilled)return false;
      if(q!==0n){
        const unsigned=q<0n?-q:q,sign=q<0n?-1n:1n,n=halfUp(unsigned*units(source.unitPrice),100000n),t=halfUp(n*units(source.taxRate),10000n);
        net+=sign*n;tax+=sign*t;total+=sign*(n+t);
      }
    }
    seen.set(event.id,event);
  }
  if(Boolean(canceledEvent)!==canceled || canceledEvent && (canceledEvent.date!==order.canceledDate || canceledEvent.reason!==order.canceledReason))return false;
  return order.lines.every(source=>running.get(source.id).fulfilled===units(source.fulfilledQuantity) && running.get(source.id).reserved===units(source.reservedQuantity))
    && net===units(order.fulfilledNet) && tax===units(order.fulfilledTax) && total===units(order.fulfilledTotal);
}
function scope(value,url,snapshot=false){
  return fields(value,['companyId','companyName','scope','generatedAt']) && value.companyId===decodeURIComponent(url.pathname.split('/')[3])
    && value.currency==='TRY' && value.asOf===(url.searchParams.get('asOf') || null)
    && (!snapshot || /^[a-f0-9]{64}$/.test(value.snapshotId || ''));
}
const journal=value=>fields(value,['id','number','sourceId','sourceType']) && date(value.date) && Array.isArray(value.lines) && value.lines.length>0
  && value.lines.every(line=>fields(line,['accountCode','accountName']) && money(line.debit) && money(line.credit) && nullableId(line.partyId) && nullableId(line.cashAccountId)
    && units(line.debit)>=0n && units(line.credit)>=0n && (units(line.debit)===0n)!==(units(line.credit)===0n))
  && value.lines.reduce((sum,line)=>sum+units(line.debit)-units(line.credit),0n)===0n;
const vectorLine=(accountCode,debit,credit,partyId=null)=>({accountCode,debit,credit,partyId,cashAccountId:null});
function vectorEquals(journalValue,expected){
  const planned=expected.filter(line=>line.debit!==0n || line.credit!==0n);
  return journal(journalValue) && journalValue.lines.length===planned.length && planned.every(line=>journalValue.lines.filter(actual=>actual.accountCode===line.accountCode
    && actual.partyId===line.partyId && actual.cashAccountId===line.cashAccountId && units(actual.debit)===line.debit && units(actual.credit)===line.credit).length===1);
}
const inverseVector=value=>value.lines.map(line=>({accountCode:line.accountCode,partyId:line.partyId,cashAccountId:line.cashAccountId,debit:units(line.credit),credit:units(line.debit)}));
function sameOrderSources(previous,current,targetEventId){
  if(!previous || previous.id!==current.id || previous.companyId!==current.companyId)return false;
  const header=['kind','number','partyId','date','expectedDate','currency','ruleVersion','plannedNet','plannedTax','plannedTotal'];
  const lineFields=['id','lineNo','productId','description','quantity','unitPrice','taxRate','plannedNet','plannedTax','plannedTotal'];
  if(header.some(name=>previous[name]!==current[name]) || previous.lines.length!==current.lines.length
    || !previous.lines.every(line=>current.lines.some(item=>lineFields.every(name=>item[name]===line[name]))))return false;
  if(!Array.isArray(previous.events))return true;
  // A cached receipt may precede newer events, but it must preserve every known
  // immutable event through its own target. A fresh receipt preserves all known
  // prior events; concurrent new events may only extend that prefix.
  const targetIndex=previous.events.findIndex(event=>event.id===targetEventId);
  const knownPrefix=targetIndex<0?previous.events:previous.events.slice(0,targetIndex+1);
  if(current.events.length<knownPrefix.length)return false;
  const eventFields=['id','companyId','orderId','orderNumber','kind','date','reason','documentId','stockMovementId','documentJournalId','stockJournalId','reversalOf','currency','ruleVersion'];
  const eventLineFields=['id','lineNo','orderLineId','productId','quantityDelta','reservationDelta','documentId','documentLineId','stockMovementId','stockLineId'];
  return knownPrefix.every((event,index)=>{
    const retained=current.events[index];return retained?.id===event.id && eventFields.every(name=>retained[name]===event[name]) && retained.lines.length===event.lines.length
      && event.lines.every(line=>retained.lines.some(item=>eventLineFields.every(name=>item[name]===line[name])));
  });
}
function reservationBefore(order,eventId,lineId){
  let reserved=0n;
  for(const event of order.events){if(event.id===eventId)return reserved;for(const line of event.lines)if(line.orderLineId===lineId)reserved+=units(line.reservationDelta);}
  return null;
}
function linkedSources(event,order,original=null,expectedEvent=null){
  if(!['fulfill','fulfill-reversal'].includes(event.kind))return event.sourceDocument===null && event.sourceStock===null;
  const doc=event.sourceDocument,stock=event.sourceStock,reversed=event.kind==='fulfill-reversal';
  if(!fields(doc,['id','number','partyId','journalId']) || doc.companyId!==undefined && doc.companyId!==event.companyId || doc.id!==event.documentId
    || doc.kind!==order.kind || doc.partyId!==order.partyId || !date(doc.date) || !date(doc.dueDate)
    || !['net','tax','total','outstanding'].every(name=>money(doc[name])) || units(doc.total)<=0n || units(doc.net)+units(doc.tax)!==units(doc.total)
    || !journal(doc.journal) || doc.journal.companyId!==event.companyId || doc.journal.id!==doc.journalId || doc.journal.sourceId!==doc.id
    || doc.journal.sourceType!=='document' || doc.journal.date!==doc.date || doc.journal.reversalOf!==null
    || !Array.isArray(doc.lines) || doc.lines.length!==event.lines.length || !Array.isArray(stock?.lines) || stock.lines.length!==event.lines.length
    || !fields(stock,['id','companyId','number','documentId','sourceJournalId']) || stock.companyId!==event.companyId
    || stock.id!==event.stockMovementId || stock.documentId!==doc.id || stock.sourceJournalId!==doc.journalId || stock.date!==event.date
    || stock.kind!==(reversed?'reversal':order.kind==='sale'?'delivery':'receipt') || !money(stock.cost) || units(stock.cost)<0n
    || ['netCredit','taxCredit','creditTotal','originalReceiptCost','valuationVariance','allocationResidual','refundedAmount','refundableAmount'].some(name=>stock[name]!=='0.00')
    || !(stock.journalId===null?stock.journal===null && stock.cost==='0.00':journal(stock.journal) && stock.journal.id===stock.journalId && stock.journal.sourceId===stock.id))return false;
  if(doc.lines.some(line=>!fields(line,['id','productId','description']) || !positive(line.quantity) || !price(line.unitPrice) || !money(line.taxRate)
    || !['net','tax','total'].every(name=>money(line[name]) && units(line[name])>=0n)
    || units(line.net)!==halfUp(units(line.quantity)*units(line.unitPrice),100000n)
    || units(line.tax)!==halfUp(units(line.net)*units(line.taxRate),10000n) || units(line.total)!==units(line.net)+units(line.tax)))return false;
  if(['net','tax','total'].some(name=>units(doc[name])!==doc.lines.reduce((sum,line)=>sum+units(line[name]),0n)))return false;
  const invoiceVector=order.kind==='sale'?[vectorLine('120',units(doc.total),0n,doc.partyId),vectorLine('600',0n,units(doc.net)),vectorLine('391',0n,units(doc.tax))]
    :[vectorLine('159',units(doc.net),0n),vectorLine('191',units(doc.tax),0n),vectorLine('320',0n,units(doc.total),doc.partyId)];
  if(!vectorEquals(doc.journal,invoiceVector))return false;
  if(!journal(stock.sourceJournal) || stock.sourceJournal.id!==doc.journalId || stock.sourceJournal.companyId!==event.companyId
    || stock.sourceJournal.sourceId!==doc.id || stock.sourceJournal.sourceType!=='document' || stock.sourceJournal.date!==doc.date
    || stock.sourceJournal.reversalOf!==null || !vectorEquals(stock.sourceJournal,invoiceVector))return false;
  if(stock.lines.some(line=>!text(line.id) || !money(line.cost) || units(line.cost)<0n || !money(line.valueDelta)
    || ['netCredit','taxCredit','creditTotal','originalReceiptCost','valuationVariance','allocationResidual'].some(name=>line[name]!=='0.00')
    || !['valueBefore','valueAfter'].every(name=>money(line[name]) && units(line[name])>=0n)
    || !['quantityBefore','quantityAfter'].every(name=>nonnegative(line[name])) || !quantity(line.quantityDelta)
    || units(line.valueAfter)!==units(line.valueBefore)+units(line.valueDelta) || units(line.quantityAfter)!==units(line.quantityBefore)+units(line.quantityDelta)
    || units(line.cost)!==(units(line.valueDelta)<0n?-units(line.valueDelta):units(line.valueDelta))
    || units(line.valueDelta)!==((order.kind==='sale')!==reversed?-units(line.cost):units(line.cost))))return false;
  if(units(stock.cost)!==stock.lines.reduce((sum,line)=>sum+units(line.cost),0n))return false;
  const stockVector=order.kind==='sale'?[vectorLine('621',units(stock.cost),0n),vectorLine('153',0n,units(stock.cost))]
    :[vectorLine('153',units(stock.cost),0n),vectorLine('159',0n,units(stock.cost))];
  const stockExpected=reversed?stockVector.map(line=>({...line,debit:line.credit,credit:line.debit})):stockVector;
  if(stock.journalId!==null && (!vectorEquals(stock.journal,stockExpected) || stock.journal.companyId!==event.companyId
    || stock.journal.sourceType!=='stock-movement' || stock.journal.date!==event.date || stock.journal.reversalOf!==(reversed?original?.stockJournalId:null)))return false;
  if(!reversed && (doc.status!==event.status || stock.status!==event.status || doc.date!==event.date || event.documentJournalId!==doc.journalId || event.stockJournalId!==stock.journalId))return false;
  if(reversed && (!original || original.id!==event.reversalOf || doc.status!=='reversed' || !journal(doc.reversalJournal)
    || event.documentJournalId!==doc.journalId || doc.reversalJournal.id!==doc.reversalJournalId || doc.reversalJournal.reversalOf!==doc.journalId || doc.reversalJournal.date!==event.date || stock.reversalOf!==original.stockMovementId
    || event.documentId!==original.documentId || event.stockJournalId!==stock.journalId))return false;
  if(reversed && (!vectorEquals(doc.reversalJournal,inverseVector(doc.journal)) || doc.reversalJournal.companyId!==event.companyId
    || doc.reversalJournal.sourceId!==doc.id || doc.reversalJournal.sourceType!=='document-reversal'))return false;
  if(reversed && expectedEvent){
    if(expectedEvent.documentId!==doc.id || expectedEvent.documentJournalId!==doc.journalId || expectedEvent.stockMovementId!==stock.reversalOf
      || expectedEvent.sourceStock?.cost!==stock.cost || !expectedEvent.sourceStock?.lines.every(source=>stock.lines.some(line=>line.originalLineId===source.id
        && line.productId===source.productId && line.documentLineId===source.documentLineId && line.cost===source.cost
        && signed(line.quantityDelta,-units(source.quantityDelta)) && money(line.valueDelta) && units(line.valueDelta)===-units(source.valueDelta))))return false;
    if(expectedEvent.stockJournalId!==null && (!journal(expectedEvent.sourceStock.journal) || !vectorEquals(stock.journal,inverseVector(expectedEvent.sourceStock.journal))))return false;
  }
  const byOrder=new Map(order.lines.map(line=>[line.id,line]));
  return event.lines.every(line=>{
    const source=byOrder.get(line.orderLineId),invoiceLine=doc.lines.find(item=>item.id===line.documentLineId),stockLine=stock.lines.find(item=>item.id===line.stockLineId);
    const q=units(line.quantityDelta),absolute=q<0n?-q:q;
    if(!source || !invoiceLine || !stockLine)return false;
    if(!reversed){
      const before=units(stockLine.quantityBefore),expectedCost=order.kind==='purchase'?units(invoiceLine.net):before>0n?(absolute===before?units(stockLine.valueBefore):halfUp(units(stockLine.valueBefore)*absolute,before)):null;
      if(expectedCost===null || units(stockLine.cost)!==expectedCost)return false;
    }
    return line.productId===source.productId && invoiceLine.productId===source.productId
      && invoiceLine.description===source.description && invoiceLine.unitPrice===source.unitPrice && invoiceLine.taxRate===source.taxRate
      && quantity(invoiceLine.quantity) && units(invoiceLine.quantity)===absolute
      && stockLine.documentLineId===invoiceLine.id && stockLine.productId===source.productId
      && quantity(stockLine.quantity) && units(stockLine.quantity)===absolute && quantity(stockLine.quantityDelta)
      && units(stockLine.quantityDelta)===(order.kind==='sale'?-q:q);
  });
}
function invalid(key,detail){
  return Object.assign(new Error(key?'Sipariş yanıtı doğrulanamadı. Kayıt oluşmuş olabilir; aynı formu değiştirmeden tekrar gönderin. Aynı işlem anahtarı korunur.':'Sipariş verisi doğrulanamadı. Veriler gösterilmedi; yeniden yükleyin.'),{code:key?'AMBIGUOUS_RESPONSE':'INVALID_RESPONSE',ambiguous:Boolean(key),detail});
}
export async function parseOrderResponse(response,{path,method='GET',body,key,expectedOrder,expectedEvent}={}){
  let value;
  try{value=JSON.parse(await response.text());}catch{throw invalid(key,'Yanıt akışı veya JSON tamamlanmadı.');}
  if(!response.ok){
    if(!object(value?.error) || !text(value.error.message))throw Object.assign(invalid(null,'HTTP hata yanıtı geçersiz.'),{status:response.status});
    throw Object.assign(new Error(value.error.message),{status:response.status,code:value.error.code,requestId:value.error.requestId});
  }
  if(!/^application\/json(?:\s*;|$)/i.test(response.headers.get('content-type') || ''))throw invalid(key,'JSON içerik türü geçersiz.');
  const url=new URL(path,'http://localhost'),match=url.pathname.match(/^\/api\/companies\/([^/]+)\/(orders|order-events|order-availability)(?:\/([^/]+))?(?:\/(reserve|release|fulfill|cancel|reverse))?$/);
  if(!match)throw invalid(key,'Sipariş yanıt yolu geçersiz.');
  const companyId=decodeURIComponent(match[1]),resource=match[2],id=match[3]?decodeURIComponent(match[3]):null,operation=match[4];let valid=false;
  if(resource==='order-availability'){
    valid=method==='GET' && scope(value,url,true) && value.orderRuleVersion==='ORDER-SNAPSHOT-RESERVE-v1' && value.quantityScale===3
      && Array.isArray(value.rows) && new Set(value.rows.map(row=>row.productId)).size===value.rows.length
      && value.rows.every(row=>fields(row,['productId','code','name','unit']) && ['quantity','reservedQuantity','availableQuantity'].every(name=>nonnegative(row[name]))
        && units(row.availableQuantity)===units(row.quantity)-units(row.reservedQuantity));
  }else if(resource==='orders' && !operation){
    valid=method==='GET' && !id?Array.isArray(value) && value.every(order=>orderRecord(order,companyId) && scope(order,url)):orderRecord(value,companyId) && (!id || value.id===id);
    if(valid && method==='GET' && id)valid=scope(value,url) && Array.isArray(value.events);
    if(valid && method==='POST')valid=value.status==='open' && value.currentStatus==='open' && Array.isArray(value.events) && value.events.length===0
      && ['kind','number','partyId','date','expectedDate'].every(name=>value[name]===String(body?.[name]).trim())
      && ['fulfilledNet','fulfilledTax','fulfilledTotal'].every(name=>value[name]==='0.00') && value.roundingDifference===null
      && Array.isArray(body?.lines) && body.lines.length===value.lines.length && body.lines.every((line,index)=>{
        const source=value.lines.find(item=>item.lineNo===index+1);return source && source.productId===line.productId && source.description===String(line.description).trim()
          && source.quantity===normalize(line.quantity,3) && source.unitPrice===normalize(line.unitPrice,4) && source.taxRate===normalize(line.taxRate,2)
          && ['fulfilledQuantity','reservedQuantity','canceledQuantity'].every(name=>source[name]==='0.000') && source.remainingQuantity===source.quantity;
      });
  }else{
    valid=eventRecord(value,companyId) && orderRecord(value.order,companyId) && Array.isArray(value.order.events) && value.order.id===value.orderId
      && value.order.events.some(event=>event.id===value.id) && linkedSources(value,value.order,value.sourceEvent,method==='POST'?expectedEvent:null);
    if(valid && method==='GET')valid=value.id===id && scope(value,url) && scope(value.order,url)
      && (!value.sourceDocument || scope(value.sourceDocument.journal,url)) && (!value.sourceStock || scope(value.sourceStock,url));
    if(valid && method==='POST'){
      valid=value.status==='posted' && value.currentStatus==='posted' && value.date===body?.date
        && (resource==='orders'?value.orderId===id && value.kind===operation:value.kind==='fulfill-reversal' && value.reversalOf===id)
        && (body?.id===undefined || body.id===id);
      if(valid)valid=value.order.events.at(-1)?.id===value.id;
      if(valid && expectedOrder)valid=sameOrderSources(expectedOrder,value.order,value.id);
      if(valid && operation!=='fulfill')valid=value.reason===String(body?.reason).trim();
      if(valid && operation==='fulfill')valid=value.sourceDocument.number===String(body?.documentNumber).trim() && value.sourceStock.number===String(body?.stockNumber).trim()
        && value.sourceDocument.dueDate===body?.dueDate;
      if(valid && ['reserve','release','fulfill'].includes(operation))valid=Array.isArray(body?.lines) && body.lines.length===value.lines.length && body.lines.every(input=>{
        const line=value.lines.find(item=>item.orderLineId===input.orderLineId),q=normalize(input.quantity,3),source=expectedOrder?.lines.find(item=>item.id===input.orderLineId);
        if(!line || q===null || units(q)<=0n || expectedOrder && (!source || source.productId!==line.productId))return false;
        if(operation==='reserve')return signed(line.quantityDelta,0n) && signed(line.reservationDelta,units(q));
        if(operation==='release')return signed(line.quantityDelta,0n) && signed(line.reservationDelta,-units(q));
        if(!signed(line.quantityDelta,units(q)))return false;
        const reserved=reservationBefore(value.order,value.id,line.orderLineId);
        return reserved!==null && signed(line.reservationDelta,value.order.kind==='sale'?-(units(q)<reserved?units(q):reserved):0n);
      });
      if(valid && operation==='cancel'){
        const reserved=value.order.lines.filter(line=>reservationBefore(value.order,value.id,line.id)>0n);
        valid=value.order.status==='canceled' && reserved.length===value.lines.length && reserved.every(source=>{
          const line=value.lines.find(item=>item.orderLineId===source.id);return line && line.productId===source.productId && signed(line.quantityDelta,0n) && signed(line.reservationDelta,-reservationBefore(value.order,value.id,source.id));
        });
      }
      if(valid && operation==='reverse'){
        const original=expectedEvent || value.sourceEvent;
        valid=eventRecord(value.sourceEvent,companyId) && original?.id===id && original.orderId===value.orderId
          && original.kind==='fulfill' && value.sourceEvent.id===id && original.lines.length===value.lines.length && original.lines.every(source=>{
            const line=value.lines.find(item=>item.orderLineId===source.orderLineId);return line && line.productId===source.productId
              && line.documentLineId===source.documentLineId && signed(line.quantityDelta,-units(source.quantityDelta)) && signed(line.reservationDelta,0n);
          });
      }
    }
  }
  if(valid && method==='GET' && url.searchParams.get('asOf')){
    const cut=url.searchParams.get('asOf'),orders=Array.isArray(value)?value:resource==='orders'?[value]:value.order?[value.order]:[];
    valid=orders.every(order=>order.date<=cut && (!order.canceledDate || order.canceledDate<=cut) && (order.events || []).every(event=>event.date<=cut));
    if(valid && resource==='order-events')valid=value.date<=cut && (!value.sourceDocument?.reversalDate || value.sourceDocument.reversalDate<=cut)
      && (!value.sourceStock?.reversalDate || value.sourceStock.reversalDate<=cut) && (!value.sourceEvent || value.sourceEvent.date<=cut);
  }
  if(!valid)throw invalid(key,'Sipariş, miktar işaretleri veya bağlı kaynaklar istenen kapsamla uyuşmuyor.');
  return value;
}
export function orderStatus(value){
  const label={open:'Açık',partial:'Kısmen yerine getirildi',fulfilled:'Tamamlandı',canceled:'Kalanı iptal edildi',posted:'Kesinleşti',reversed:'Ters kayıt'}[value] || value;
  return '<span class="status '+(value==='partial'?'status-amber':['canceled','reversed'].includes(value)?'status-gray':'status-green')+'">'+esc(label)+'</span>';
}
export function orderPolicy(){
  return '<div class="order-policy"><strong>Geliştirme taslağı · Yerel sentetik sipariş akışı</strong><p>Sipariş tutarı planlanan teklif değeridir; alacak, borç veya gelir kaydı oluşturmaz. Rezervasyon yalnız satış siparişinde fiziksel miktarı ayırır; stok değerini değiştirmez. Yerine getirme, seçilen miktarların faturasını ve stok teslimini / kabulünü birlikte kaydeder. Tahsilat ve ödeme ayrı kaynak işlemleridir. Gerçek sipariş veya dış hesaba talimat gönderilmez.</p></div>';
}
let lineSequence=0;
export function orderLineRow(products,h,values={}){
  const id=++lineSequence;
  return '<div class="line-row order-line-row" data-order-line data-testid="order-line"><div class="line-product">'+h.select('Ürün kartı','productId',h.option('','Ürün seçin',values.productId || '')+products.map(item=>h.option(item.id,item.code+' · '+item.name+' ('+item.unit+')',values.productId)).join(''),{id:'order-line-product-'+id,test:'order-line-product'})+'</div>'
    +h.field('Satır açıklaması','description',values.description || '',{id:'order-description-'+id,test:'order-line-description',max:180})
    +h.field('Sipariş miktarı','quantity',values.quantity || '1.000',{id:'order-quantity-'+id,test:'order-line-quantity',decimal:true,hint:'En çok 3 ondalık'})
    +h.field('Birim fiyat (TRY)','unitPrice',values.unitPrice || '',{id:'order-price-'+id,test:'order-line-price',decimal:true,hint:'En çok 4 ondalık'})
    +h.field('Vergi oranı (%)','taxRate',values.taxRate || '20.00',{id:'order-tax-'+id,test:'order-line-tax',decimal:true,hint:'Örnek oran; en çok 2 ondalık'})
    +'<button class="icon-button" type="button" data-action="remove-order-line" aria-label="Sipariş satırını kaldır">'+h.icon('close')+'</button></div>';
}
function orderForm(model,h){
  return '<form data-form="order" data-testid="order-form" class="wide-form"><div class="document-heading">'
    +h.select('Sipariş türü','kind',h.option('sale','Satış siparişi')+h.option('purchase','Alış siparişi'),{id:'order-kind',test:'order-kind'})
    +h.field('Sipariş numarası','number','',{id:'order-number',test:'order-number',max:80,placeholder:'Örn. SIP-2026-001'})
    +h.select('Cari hesap','partyId',h.option('','Cari hesap seçin')+model.data.parties.map(item=>h.option(item.id,item.code+' · '+item.name)).join(''),{id:'order-party',test:'order-party'})
    +h.field('Sipariş tarihi','date',model.today,{type:'date',id:'order-date',test:'order-date'})
    +h.field('Beklenen teslim / kabul tarihi','expectedDate',model.today,{type:'date',id:'order-expected-date',test:'order-expected-date'})+'</div>'
    +'<div class="lines-label"><h3>Sipariş satırları</h3><button class="btn btn-secondary btn-small" type="button" data-action="add-order-line" data-testid="add-order-line">'+h.icon('plus')+' Satır ekle</button></div>'
    +'<div id="order-lines" data-testid="order-lines">'+orderLineRow(model.data.products,h)+'</div>'+h.formError()
    +'<div class="form-bottom"><div class="hint">Ürün, fiyat, vergi ve açıklama sipariş kaydında korunur. Sonraki kısmi faturalarda miktarı seçersiniz. Her fatura kendi satır tutarını kuruşa yuvarlar; planlanan tutarla oluşan fark ayrı gösterilir.</div><button type="submit" class="btn btn-primary" data-testid="order-submit">'+h.icon('check')+' Siparişi kaydet</button></div></form>';
}
export function orderLink(id,label='Sipariş kaynağı'){
  return '<button class="table-link" data-action="order-detail" data-id="'+esc(id)+'" data-testid="order-detail-'+esc(id)+'">'+esc(label)+'</button>';
}
export function orderEventLink(id,label='Sipariş hareketi'){
  return '<button class="table-link" data-action="order-event-detail" data-id="'+esc(id)+'" data-testid="order-event-detail-'+esc(id)+'">'+esc(label)+'</button>';
}
export function availabilityPanel(availability,h){
  if(!availability)return '';
  const rows=availability.rows.map(row=>'<tr><td><button class="table-link" data-action="stock-ledger" data-id="'+esc(row.productId)+'">'+esc(row.code)+' · '+esc(row.name)+'</button><div class="cell-secondary">'+esc(row.unit)+'</div></td><td class="num mono" data-testid="availability-physical-'+esc(row.productId)+'">'+h.stockQuantity(row.quantity)+'</td><td class="num mono" data-testid="availability-reserved-'+esc(row.productId)+'">'+h.stockQuantity(row.reservedQuantity)+'</td><td class="num mono" data-testid="availability-available-'+esc(row.productId)+'">'+h.stockQuantity(row.availableQuantity)+'</td></tr>');
  return h.card('Fiziksel, rezerve ve kullanılabilir stok','Kullanılabilir = fiziksel miktar − bütün etkin satış rezervasyonları',h.table(['Ürün',{label:'Fiziksel miktar',num:true},{label:'Rezerve miktar',num:true},{label:'Kullanılabilir miktar',num:true}],rows,'order-availability-table','Henüz ürün yok','Ürün ve stok ekranından yerel ürün kartı oluşturabilirsiniz.')+'<div class="table-footer"><span>'+esc(availability.scope)+' · Rezervasyon parasal değer oluşturmaz.</span></div>');
}
export function renderOrdersPage(model,h){
  const tab=!h.editable()?'list':model.order.tab;
  const rows=model.data.orders.map(order=>'<tr><td>'+orderLink(order.id,order.number)+'<div class="cell-secondary">'+(order.kind==='sale'?'Satış':'Alış')+' · '+h.date(order.date)+'</div></td><td>'+esc(order.partyName)+'<div class="cell-secondary">Beklenen '+h.date(order.expectedDate)+'</div></td><td class="num money">'+h.money(order.plannedTotal)+'</td><td class="num money">'+h.money(order.fulfilledTotal)+'</td><td>'+orderStatus(order.status)+'</td></tr>');
  const list=h.card('Sipariş kaynakları','Planlanan tutar mali kayıt değildir; faturalanan tutar etkin yerine getirmelerden gelir',h.table(['Sipariş','Cari hesap / beklenen tarih',{label:'Planlanan · TRY',num:true},{label:'Faturalanan · TRY',num:true},'Durum'],rows,'orders-table','Henüz sipariş yok',h.editable()?'Yeni sipariş sekmesinden satış veya alış siparişi oluşturun.':'Bu şirket ve tarih kapsamı için sipariş kaydı bulunmuyor.'));
  return h.heading('Sipariş ve rezervasyon','Planlanan miktardan kısmi fatura ve stok hareketine.')+h.scopeForm()+h.readonly()+orderPolicy()+availabilityPanel(model.data.availability,h)
    +'<div class="tabs stock-tabs" role="tablist" aria-label="Sipariş görünümü">'+(h.editable()?'<button class="tab'+(tab==='entry'?' active':'')+'" data-action="order-tab" data-tab="entry" data-testid="orders-entry-tab" role="tab" aria-selected="'+(tab==='entry')+'">Yeni sipariş</button>':'')+'<button class="tab'+(tab==='list'?' active':'')+'" data-action="order-tab" data-tab="list" data-testid="orders-list-tab" role="tab" aria-selected="'+(tab==='list')+'">Sipariş listesi ('+model.data.orders.length+')</button></div>'
    +(tab==='entry' && h.editable()?h.card('Yeni satış / alış siparişi','Kaynak satırları kayıttan sonra değiştirilemez; kalan iş gerekçeyle iptal edilir.',orderForm(model,h)):list)+'<div class="section-gap">'+h.foot()+'</div>';
}
const eventNames={reserve:'Rezervasyon',release:'Rezervasyon serbest bırakma',fulfill:'Yerine getirme','fulfill-reversal':'Yerine getirme ters kaydı',cancel:'Kalan işi iptal'};
function eventLinks(event,h){
  return '<div class="detail-toolbar">'+(event.documentId?h.sourceLink(event.documentId,'Bağlı fatura'):'')+(event.stockMovementId?'<button class="table-link" data-action="stock-source" data-id="'+esc(event.stockMovementId)+'">Bağlı stok hareketi</button>':'')+(event.documentJournalId?h.journalLink(event.documentJournalId):'')+(event.stockJournalId?h.journalLink(event.stockJournalId):'')+(event.sourceDocument?.reversalJournalId?h.journalLink(event.sourceDocument.reversalJournalId):'')+(event.reversalOf?orderEventLink(event.reversalOf,'Özgün yerine getirme'):'')+(event.reversalEventId?orderEventLink(event.reversalEventId,'Bağlı ters sipariş hareketi'):'')+'</div>';
}
export function orderDetailBody(order,h){
  const lines=order.lines.map(line=>'<tr><td>'+esc(line.productCode)+' · '+esc(line.productName)+'<div class="cell-secondary">'+esc(line.description)+' · '+esc(line.unit)+'</div></td><td class="num mono">'+h.stockQuantity(line.quantity)+'</td><td class="num mono">'+h.stockQuantity(line.fulfilledQuantity)+'</td><td class="num mono" data-testid="order-line-reserved-'+esc(line.id)+'">'+h.stockQuantity(line.reservedQuantity)+'</td><td class="num mono" data-testid="order-line-remaining-'+esc(line.id)+'">'+h.stockQuantity(line.remainingQuantity)+'</td><td class="num mono">'+h.stockQuantity(line.canceledQuantity)+'</td><td class="num money">'+h.money(line.unitPrice)+'</td><td class="num money">'+h.money(line.taxRate)+'</td></tr>');
  const events=order.events.map(event=>'<tr><td>'+orderEventLink(event.id,eventNames[event.kind] || event.kind)+'<div class="cell-secondary">'+h.date(event.date)+'</div></td><td>'+esc(event.reason || '—')+'</td><td>'+orderStatus(event.status)+'</td><td>'+eventLinks(event,h)+'</td></tr>');
  const actions=h.editable() && orderOpen(order)?'<div class="detail-toolbar">'+(order.kind==='sale'?'<button class="btn btn-secondary" data-action="order-action" data-kind="reserve" data-id="'+esc(order.id)+'" data-testid="order-reserve">Stok rezerve et</button><button class="btn btn-secondary" data-action="order-action" data-kind="release" data-id="'+esc(order.id)+'" data-testid="order-release">Rezervasyonu bırak</button>':'')+'<button class="btn btn-primary" data-action="order-action" data-kind="fulfill" data-id="'+esc(order.id)+'" data-testid="order-fulfill">Kısmi / tam yerine getir</button><button class="btn btn-danger" data-action="order-action" data-kind="cancel" data-id="'+esc(order.id)+'" data-testid="order-cancel">Kalan işi iptal et</button></div>':'';
  return orderPolicy()+'<div data-testid="order-detail" data-id="'+esc(order.id)+'"><div class="detail-grid">'+h.detailItem('Sipariş kimliği',order.id)+h.detailItem('Cari hesap',order.partyName)+h.detailItem('Sipariş tarihi',order.date)+h.detailItem('Beklenen tarih',order.expectedDate)+'<div><div class="label">Seçili tarihte durum</div>'+orderStatus(order.status)+'</div></div>'
    +'<div class="order-totals" data-testid="order-totals"><div><span>Planlanan net / vergi</span><strong>'+h.money(order.plannedNet)+' / '+h.money(order.plannedTax)+' TRY</strong></div><div><span>Planlanan teklif toplamı</span><strong data-testid="order-planned-total">'+h.money(order.plannedTotal)+' TRY</strong></div><div><span>Etkin faturalanan net / vergi</span><strong>'+h.money(order.fulfilledNet)+' / '+h.money(order.fulfilledTax)+' TRY</strong></div><div><span>Etkin faturalanan toplam</span><strong data-testid="order-fulfilled-total">'+h.money(order.fulfilledTotal)+' TRY</strong></div><div><span>Tam yerine getirmede yuvarlama farkı</span><strong data-testid="order-rounding-difference">'+(order.roundingDifference===null?'Henüz tam yerine getirilmedi':h.money(order.roundingDifference)+' TRY')+'</strong></div><p>Her kısmi fatura kendi miktarını kuruşa yuvarlar. Ticari iadeler sipariş miktarını yeniden açmaz; teknik ters kayıt kalan miktarı artırır ve rezervasyonu kendiliğinden yenilemez.</p></div>'
    +h.table(['Kaynak ürün',{label:'Sipariş',num:true},{label:'Yerine getirilen',num:true},{label:'Rezerve',num:true},{label:'Kalan',num:true},{label:'İptal kalan',num:true},{label:'Birim fiyat',num:true},{label:'Vergi %',num:true}],lines,'order-detail-lines')+actions
    +(order.canceledDate?'<div class="source-chain section-gap"><strong>Kalan iş iptal edildi</strong>'+h.date(order.canceledDate)+' · '+esc(order.canceledReason)+'</div>':'')
    +'<div class="section-gap"><h3>Sipariş hareketleri ve kaynak bağlantıları</h3>'+h.table(['Hareket','Gerekçe','Durum','Fatura / stok / fiş'],events,'order-events-table','Henüz sipariş hareketi yok','Rezervasyon, kısmi yerine getirme ve iptal olayları kaynağıyla burada görünür.')+'</div></div>';
}
export function orderActionBody(order,kind,h,today){
  const fulfill=kind==='fulfill',cancel=kind==='cancel',release=kind==='release';
  const lines=cancel?'':order.lines.map(line=>'<div class="stock-line" data-order-action-line data-id="'+esc(line.id)+'"><div><strong>'+esc(line.productCode)+' · '+esc(line.productName)+'</strong><p class="hint">Kalan: '+h.stockQuantity(line.remainingQuantity)+' · Rezerve: '+h.stockQuantity(line.reservedQuantity)+' '+esc(line.unit)+'</p><p class="hint">Korunan birim fiyat: '+h.money(line.unitPrice)+' TRY · Vergi: '+h.money(line.taxRate)+'%</p></div>'+h.field(release?'Bırakılacak miktar':fulfill?'Yerine getirilecek miktar':'Rezerve edilecek miktar','quantity','',{id:'order-action-quantity-'+line.id,test:'order-quantity-'+line.id,decimal:true,required:false,hint:'En çok 3 ondalık. Boş satır işlenmez.'})+'</div>').join('');
  const note=cancel?'İptal, yalnız kalan işi kapatır ve kalan rezervasyonu bırakır. Mevcut fatura, stok, ödeme ve iadeler korunur.':fulfill?(order.kind==='sale'?'Kendi satırınızın rezervasyonu önce tüketilir; kalan miktar diğer rezervasyonları koruyan kullanılabilir stoktan karşılanır.':'Seçilen miktarlar alış faturası ve fiziksel stok kabulü olarak birlikte kaydedilir.')+' Fiyat, vergi ve ürün kaynaktan gelir. Gerçek teslim veya dış sipariş gönderimi yapılmaz.':release?'Yalnız bu sipariş satırının kalan rezervasyonu bırakılır; stok miktarı ve değeri değişmez.':'Yalnız kullanılabilir fiziksel stok ayrılır; mali kayıt oluşturulmaz ve başka siparişin rezervasyonu tüketilmez.';
  return '<div class="'+(cancel?'danger-note':'readonly-note')+'">'+note+'</div><form data-form="order-action" data-testid="order-action-form" data-kind="'+esc(kind)+'" data-id="'+esc(order.id)+'">'+h.field('İşlem tarihi','date',today,{type:'date',minDate:order.date,id:'order-action-date',test:'order-action-date'})
    +(fulfill?h.field('Fatura numarası','documentNumber','',{id:'fulfill-document-number',test:'fulfill-document-number',max:80})+h.field('Stok teslim / kabul numarası','stockNumber','',{id:'fulfill-stock-number',test:'fulfill-stock-number',max:80})+h.field('Fatura vade tarihi','dueDate',today,{type:'date',id:'fulfill-due-date',test:'fulfill-due-date'}):h.field('İşlem gerekçesi','reason','',{id:'order-action-reason',test:'order-action-reason',max:240}))
    +(cancel?'':'<div class="stock-lines">'+lines+'</div>')+h.formError()+'<button type="submit" class="btn '+(cancel?'btn-danger':'btn-primary')+' full-width" data-testid="order-action-submit">'+({reserve:'Rezervasyonu kaydet',release:'Rezervasyonu serbest bırak',fulfill:'Fatura ve stok hareketini birlikte kaydet',cancel:'Kalan işi gerekçesiyle iptal et'}[kind])+'</button></form>';
}
export function orderEventBody(event,order,h){
  const lines=event.lines.map(line=>{const source=order?.lines.find(item=>item.id===line.orderLineId);return '<tr><td>'+esc(source?source.productCode+' · '+source.productName:line.orderLineId)+'</td><td class="num mono">'+h.stockQuantity(line.quantityDelta)+'</td><td class="num mono">'+h.stockQuantity(line.reservationDelta)+'</td><td class="small break">'+esc(line.documentLineId || '—')+'</td><td class="small break">'+esc(line.stockLineId || '—')+'</td></tr>';});
  return '<div data-testid="order-event-detail" data-id="'+esc(event.id)+'"><div class="detail-grid">'+h.detailItem('Hareket kimliği',event.id)+h.detailItem('Sipariş kaynağı',event.orderId)+h.detailItem('Tarih',event.date)+h.detailItem('Gerekçe',event.reason || '—')+'<div><div class="label">Durum</div>'+orderStatus(event.status)+'</div></div><div class="detail-toolbar">'+orderLink(event.orderId,'Sipariş ayrıntısına dön')+'</div>'
    +h.table(['Kaynak ürün',{label:'Yerine getirme miktar etkisi',num:true},{label:'Rezervasyon etkisi',num:true},'Fatura satırı kaynağı','Stok satırı kaynağı'],lines,'order-event-lines','Bu hareket miktar satırı içermiyor','Rezervasyonsuz kalan iş iptali kaynak satırı yaratmaz.')+eventLinks(event,h)
    +(h.editable() && event.kind==='fulfill' && (event.currentStatus || event.status)==='posted'?'<div class="detail-toolbar"><button class="btn btn-danger" data-action="order-event-reverse" data-id="'+esc(event.id)+'" data-testid="order-event-reverse-'+esc(event.id)+'">Yerine getirmeyi birlikte ters kaydet</button></div>':'')
    +'<p class="form-note">Yerine getirme fatura ve fiziksel hareketi aynı kaynağa bağlar. Teknik ters kayıt önce bağlı stok hareketini, sonra faturayı birlikte ters kaydeder. Aktif ödeme, iade veya sonraki stok hareketleri varsa önce bu bağımlılıkları çözün.</p></div>';
}
export function orderReverseBody(event,h,today){
  return '<div class="danger-note">Bağlı stok hareketi ve fatura birlikte ters kaydedilir. Bu, siparişin son etkin yerine getirmesi olmalıdır; stok, ödeme, iade ve dönem kuralları korunur. Rezervasyon otomatik yenilenmez. İptal edilmiş sipariş yeniden açılmaz.</div><form data-form="order-event-reverse" data-testid="order-event-reverse-form" data-id="'+esc(event.id)+'" data-order-id="'+esc(event.orderId)+'">'+h.field('Ters kayıt tarihi','date',today,{type:'date',minDate:event.date,id:'order-event-reverse-date',test:'order-event-reverse-date'})+h.field('Ters kayıt gerekçesi','reason','',{max:240,id:'order-event-reverse-reason',test:'order-event-reverse-reason'})+h.formError()+'<button class="btn btn-danger full-width" type="submit" data-testid="order-event-reverse-submit">Yerine getirmeyi gerekçesiyle ters kaydet</button></form>';
}
