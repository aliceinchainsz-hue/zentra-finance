import test from 'node:test';
import assert from 'node:assert/strict';
import { stockFixture, COMPANY } from './stock-helpers.mjs';
import { ordersProduct, createOrder, reserveOrder, fulfillOrder, fulfillmentInput, supply } from './orders-helpers.mjs';
import { parseOrderResponse } from '../public/order-ui.mjs';

const response=value=>new Response(JSON.stringify(value),{status:201,headers:{'content-type':'application/json'}});
const copied=value=>structuredClone(value);
const ambiguous=error=>error.code==='AMBIGUOUS_RESPONSE'&&error.ambiguous===true;
async function rejected(value,options,change){const changed=copied(value);change(changed);await assert.rejects(parseOrderResponse(response(changed),options),ambiguous);}

test('actual committed partial order receipt checks line money, source quantities and balanced journal vectors; genuine zero-cost delivery retains a null cost journal',async t=>{
  const f=await stockFixture(t),product=ordersProduct(f,'RESPONSE');
  const order=createOrder(f,product,{kind:'purchase',number:'ORD-RESPONSE-BUY',quantity:'4',unitPrice:'5',taxRate:'20'});
  const body=fulfillmentInput(order,'2','ORD-RESPONSE-PART','2026-10-02');
  const result=f.command('order.fulfill',body,'ord-response-key');
  const options={path:`/api/companies/${COMPANY}/orders/${order.id}/fulfill`,method:'POST',body,key:'ord-response-key',expectedOrder:order};
  assert.deepEqual(await parseOrderResponse(response(result),options),result);
  await rejected(result,options,v=>{v.sourceDocument.lines[0].net='99.00';});
  await rejected(result,options,v=>{v.sourceDocument.lines[0].tax='0.00';});
  await rejected(result,options,v=>{v.sourceDocument.lines[0].total='1.00';});
  await rejected(result,options,v=>{v.lines[0].quantityDelta='1.000';});
  await rejected(result,options,v=>{v.sourceStock.lines[0].quantityDelta='1.000';});
  await rejected(result,options,v=>{v.currentStatus='reversed';});
  await rejected(result,options,v=>{v.sourceStock.lines[0].documentLineId='other-source';});
  await rejected(result,options,v=>{
    const lines=v.sourceDocument.journal.lines;
    for(const line of lines){if(line.debit!=='0.00')line.debit='0.01';if(line.credit!=='0.00')line.credit='0.01';}
    // Remove one positive debit so the corrupted vector remains balanced: a
    // balanced wrong journal still does not represent the actual invoice.
    const positive=lines.filter(line=>line.debit!=='0.00');if(positive.length>1)positive.at(-1).debit='0.00';
  });
  await rejected(result,options,v=>{
    for(const line of v.sourceStock.journal.lines){if(line.debit!=='0.00')line.debit='0.01';if(line.credit!=='0.00')line.credit='0.01';}
  });
  await rejected(result,options,v=>{v.sourceDocument.journal.lines.find(line=>line.accountCode==='320').partyId='other-party';});
  const reservedSale=createOrder(f,product,{number:'ORD-RESPONSE-CACHED-SALE',quantity:'3',unitPrice:'10',taxRate:'20'});
  reserveOrder(f,reservedSale,'1','2026-10-02');
  const reservedBody=fulfillmentInput(reservedSale,'1','ORD-RESPONSE-CACHED-PART','2026-10-03');
  const cached=f.command('order.fulfill',reservedBody,'ord-cached-source-key');
  const now=f.read('order',{id:reservedSale.id});assert.equal(now.lines[0].reservedQuantity,'0.000');assert.equal(cached.lines[0].reservationDelta,'-1.000');
  const cachedOptions={path:`/api/companies/${COMPANY}/orders/${reservedSale.id}/fulfill`,method:'POST',body:reservedBody,key:'ord-cached-source-key',expectedOrder:now};
  assert.deepEqual(f.command('order.fulfill',reservedBody,'ord-cached-source-key'),cached);
  assert.deepEqual(await parseOrderResponse(response(cached),cachedOptions),cached,'cached receipt derives pre-event reservation from its immutable event history');
  await rejected(cached,cachedOptions,v=>{v.lines[0].reservationDelta='0.000';v.order.events.find(e=>e.id===v.id).lines[0].reservationDelta='0.000';v.order.lines[0].reservedQuantity='1.000';});
  await rejected(cached,cachedOptions,v=>{
    v.order.events=v.order.events.filter(event=>event.kind!=='reserve');
    v.lines[0].reservationDelta='0.000';v.order.events.find(event=>event.id===v.id).lines[0].reservationDelta='0.000';
    // Correlated omission leaves the forged reply internally consistent. The
    // already-known immutable reservation must still bind this cached receipt.
  });
  reserveOrder(f,reservedSale,'1','2026-10-04');
  const cancelBody={id:reservedSale.id,date:'2026-10-04',reason:'Synthetic cached cancellation'};
  const canceled=f.command('order.cancel',cancelBody,'ord-cached-cancel-key');
  const canceledNow=f.read('order',{id:reservedSale.id});assert.equal(canceledNow.lines[0].reservedQuantity,'0.000');
  const cancelOptions={path:`/api/companies/${COMPANY}/orders/${reservedSale.id}/cancel`,method:'POST',body:cancelBody,key:'ord-cached-cancel-key',expectedOrder:canceledNow};
  assert.deepEqual(await parseOrderResponse(response(canceled),cancelOptions),canceled,'cached cancel releases its pre-event budget without depending on a fresh already-canceled view');
  const tiny=ordersProduct(f,'RESPONSE-ZERO-COST');
  supply(f,tiny,'0.003','3.3333','2026-10-02','RESPONSE-ZERO');
  const sale=createOrder(f,tiny,{number:'ORD-RESPONSE-ZERO-SALE',quantity:'0.001',unitPrice:'10',taxRate:'0'});
  const zeroBody=fulfillmentInput(sale,'0.001','ORD-RESPONSE-ZERO-DELIVERY','2026-10-03');
  const zero=f.command('order.fulfill',zeroBody,'ord-zero-key');
  assert.equal(zero.sourceStock.cost,'0.00');assert.equal(zero.sourceStock.journalId,null);assert.equal(zero.sourceStock.journal,null);
  const zeroOptions={path:`/api/companies/${COMPANY}/orders/${sale.id}/fulfill`,method:'POST',body:zeroBody,key:'ord-zero-key',expectedOrder:sale};
  assert.deepEqual(await parseOrderResponse(response(zero),zeroOptions),zero);
  await rejected(zero,zeroOptions,v=>{v.sourceStock.cost='0.01';});
  assert.equal(f.service.verifyAll().ok,true);
});

test('actual canceled-order technical reversal preserves canceled state, exact source dimensions and financial vectors without recreating reservations',async t=>{
  const f=await stockFixture(t),product=ordersProduct(f,'RESPONSE-REVERSE');
  const order=createOrder(f,product,{kind:'purchase',number:'ORD-RESPONSE-REVERSE',quantity:'4',unitPrice:'5',taxRate:'20'});
  const original=fulfillOrder(f,order,'2','ORD-RESPONSE-ORIGINAL','2026-10-02');
  f.command('order.cancel',{id:order.id,date:'2026-10-03',reason:'Synthetic remaining order cancellation'});
  const body={id:original.id,date:'2026-10-04',reason:'Synthetic combined order reversal'};
  const value=f.command('order.fulfillment.reverse',body,'ord-reverse-key');
  const options={path:`/api/companies/${COMPANY}/order-events/${original.id}/reverse`,method:'POST',body,key:'ord-reverse-key',expectedEvent:original};
  assert.deepEqual(await parseOrderResponse(response(value),options),value);
  assert.equal(value.order.status,'canceled');assert.equal(value.order.lines[0].canceledQuantity,'4.000');assert.equal(value.lines[0].reservationDelta,'0.000');
  await rejected(value,options,v=>{v.lines[0].reservationDelta='2.000';});
  await rejected(value,options,v=>{v.lines[0].quantityDelta='2.000';});
  await rejected(value,options,v=>{v.sourceDocument.reversalJournal.reversalOf='other-journal';});
  await rejected(value,options,v=>{v.sourceStock.lines[0].originalLineId='other-original-line';});
  await rejected(value,options,v=>{
    for(const line of v.sourceDocument.reversalJournal.lines){if(line.debit!=='0.00')line.debit='0.01';if(line.credit!=='0.00')line.credit='0.01';}
    const positive=v.sourceDocument.reversalJournal.lines.filter(line=>line.credit!=='0.00');if(positive.length>1)positive.at(-1).credit='0.00';
  });
  const cut='2026-10-02',list=f.read('orders',{asOf:cut});
  const listOptions={path:`/api/companies/${COMPANY}/orders?asOf=${cut}`,method:'GET'};
  const readResponse=data=>new Response(JSON.stringify(data),{status:200,headers:{'content-type':'application/json'}});
  assert.deepEqual(await parseOrderResponse(readResponse(list),listOptions),list);
  const wrongList=copied(list);wrongList[0].asOf='2026-10-04';
  await assert.rejects(parseOrderResponse(readResponse(wrongList),listOptions),error=>error.code==='INVALID_RESPONSE');
  const historical=f.read('order-event',{id:original.id,asOf:cut});
  const historicOptions={path:`/api/companies/${COMPANY}/order-events/${original.id}?asOf=${cut}`,method:'GET'};
  assert.deepEqual(await parseOrderResponse(readResponse(historical),historicOptions),historical);
  const wrongParent=copied(historical);wrongParent.order.asOf='2026-10-04';
  await assert.rejects(parseOrderResponse(readResponse(wrongParent),historicOptions),error=>error.code==='INVALID_RESPONSE');
  await rejected(value,options,v=>{
    for(const line of v.sourceStock.journal.lines){if(line.debit!=='0.00')line.debit='0.01';if(line.credit!=='0.00')line.credit='0.01';}
  });
  assert.equal(f.service.verifyAll().ok,true);
});
