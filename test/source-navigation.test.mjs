import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createContext,runInContext } from 'node:vm';
import { sourceOrderMatches } from '../public/source-order.mjs';
import { validateOutcome } from '../public/api-client.mjs';
import { parseStockResponse } from '../public/stock-ui.mjs';
import { stockFixture,postStockDocument,expectDomain,COMPANY } from './stock-helpers.mjs';
import { ordersProduct,createOrder,fulfillOrder,reverseFulfillment,counts,supply } from './orders-helpers.mjs';

const source=readFileSync(new URL('../public/app.mjs',import.meta.url),'utf8');
const deferred=()=>{let resolve,reject;const promise=new Promise((yes,no)=>{resolve=yes;reject=no;});return {promise,resolve,reject};};
function ownerHarness() {
  const state={session:{user:{role:'admin'}},companyId:'synthetic-company',asOf:null,epoch:1};
  const reads=[],dialog={open:true,close(){this.open=false;}};
  const vm=createContext({state,location:{origin:'http://localhost'},URL,
    orderState:{dialogEpoch:0},accessState:{dialogEpoch:0},reconciliationState:{dialogEpoch:0},cashflowState:{dialogEpoch:0},
    cancelCashflowReads(){},invalidateComparisonDialog(){},invalidatePriorityDialog(){},
    sessionContext:()=>({sessionGeneration:1}),sameSession:()=>true,$:()=>dialog,
    api:()=>{const read=deferred();reads.push(read);return read.promise;}});
  runInContext(source.slice(source.indexOf('const hasWriteRole ='),source.indexOf('const scopeLabel ='))
    +'\nglobalThis.owner={detailContext,sameDetail,detailApi,closeDetailDialog,invalidateDetailRead};',vm);
  return {state,reads,dialog,...vm.owner};
}
test('ordinary detail reads preserve the last selection and discard stale read errors',async()=>{
  const h=ownerHarness(),a=h.detailContext(),first=h.detailApi('documents/A',a);
  const b=h.detailContext(),second=h.detailApi('documents/B',b);
  h.reads[1].resolve('B');assert.equal(await second,'B');assert.equal(h.sameDetail(b),true);
  h.reads[0].reject(new Error('Synthetic old request failed'));assert.equal(await first,undefined);
  assert.equal(h.sameDetail(a),false);assert.equal(h.sameDetail(b),true);
});
test('close intent retires a read immediately; a new read after closing keeps its ownership',async()=>{
  const h=ownerHarness(),old=h.detailContext();h.closeDetailDialog();assert.equal(h.dialog.open,false);assert.equal(h.sameDetail(old),false);
  const next=h.detailContext();assert.equal(h.sameDetail(next),true);
  for(const field of ['companyId','asOf','epoch']){const original=h.state[field];h.state[field]=field==='epoch'?2:'changed';assert.equal(h.sameDetail(next),false);h.state[field]=original;}
});
test('a current read failure remains visible to the caller',async()=>{
  const h=ownerHarness(),context=h.detailContext(),read=h.detailApi('documents/A',context);
  const error=new Error('Synthetic current request failed');h.reads[0].reject(error);await assert.rejects(read,e=>e===error);
});

test('direct source details expose the owning fulfillment without changing command receipts or persistent tables',async t=>{
  const f=await stockFixture(t),product=ordersProduct(f,'NAV-LINK');supply(f,product,'2');
  const order=createOrder(f,product,{quantity:'1'}),event=fulfillOrder(f,order,'1','NAV-LINK','2026-10-04');
  assert.equal(Object.hasOwn(event.sourceDocument,'orderSource'),false);
  assert.equal(Object.hasOwn(event.sourceStock,'orderSource'),false);
  const before=counts(f),doc=f.read('document',{id:event.documentId}),stock=f.read('stock-movement',{id:event.stockMovementId});
  const expected={companyId:COMPANY,orderId:order.id,orderNumber:order.number,eventId:event.id,eventKind:'fulfill',date:event.date,documentId:event.documentId,stockMovementId:event.stockMovementId};
  assert.deepEqual(doc.orderSource,expected);assert.deepEqual(stock.orderSource,expected);assert.deepEqual(counts(f),before);
  assert.equal(validateOutcome(`/api/companies/${COMPANY}/documents/${doc.id}`,doc),doc);
  const path=`/api/companies/${COMPANY}/stock-movements/${stock.id}`;
  const response=value=>({ok:true,status:200,headers:{get:()=> 'application/json'},text:async()=>JSON.stringify(value)});
  assert.deepEqual(await parseStockResponse(response(stock),{path}),stock);
  for(const field of ['companyId','documentId','date','eventKind']) {
    const invalid=structuredClone(doc);invalid.orderSource[field]='wrong';assert.throws(()=>validateOutcome(`/api/companies/${COMPANY}/documents/${doc.id}`,invalid),e=>e.code==='INVALID_RESPONSE');
  }
  const invalid=structuredClone(stock);invalid.orderSource.stockMovementId='wrong';await assert.rejects(parseStockResponse(response(invalid),{path}),e=>e.code==='INVALID_RESPONSE');
  assert.throws(()=>f.read('document',{id:doc.id,asOf:'2026-10-03'}),expectDomain('OUTSIDE_DATE_SCOPE',404));
  const reversal=reverseFulfillment(f,event),counter=f.read('stock-movement',{id:reversal.stockMovementId});
  assert.equal(counter.orderSource.eventKind,'fulfill-reversal');assert.equal(counter.orderSource.eventId,reversal.id);
  assert.equal(f.read('document',{id:doc.id}).orderSource.eventId,event.id);
  assert.equal(f.read('document',{id:doc.id,asOf:'2026-10-04'}).orderSource.eventId,event.id);
  assert.equal(f.service.verifyAll().ok,true);
});
test('ordinary source metadata is null and another company cannot obtain the source',async t=>{
  const f=await stockFixture(t),doc=postStockDocument(f,{number:'NAV-ORDINARY',quantity:'1',unitPrice:'10',lines:[{description:'Synthetic ordinary line',quantity:'1',unitPrice:'10',taxRate:'0'}]});
  assert.equal(doc.orderSource,null);
  const other=f.service.createCompany(f.admin,{name:'Synthetic other company'},'nav-other-company');
  const actor=f.service.getUser(f.admin.id);
  assert.throws(()=>f.service.read(actor,other.id,'document',{id:doc.id}),expectDomain('NOT_FOUND',404));
});
test('read metadata permits legacy absence and rejects incomplete, extra or incompatible source identities',()=>{
  const context={companyId:'C',id:'D',date:'2026-10-04',kind:'document'};
  assert.equal(sourceOrderMatches({},context),true);assert.equal(sourceOrderMatches({orderSource:null},context),true);
  const orderSource={companyId:'C',orderId:'O',orderNumber:'ORDER',eventId:'E',eventKind:'fulfill',date:'2026-10-04',documentId:'D',stockMovementId:'S'};
  assert.equal(sourceOrderMatches({orderSource},context),true);
  assert.equal(sourceOrderMatches({orderSource},{...context,asOf:'2026-10-03'}),false);
  assert.equal(sourceOrderMatches({orderSource:{...orderSource,extra:true}},context),false);
  assert.equal(sourceOrderMatches({orderSource:{...orderSource,eventId:''}},context),false);
  assert.equal(sourceOrderMatches({kind:'customer-return',orderSource},{...context,kind:'stock',id:'S',documentId:'D'}),false);
});
