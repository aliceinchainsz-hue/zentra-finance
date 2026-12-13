import test from 'node:test';
import assert from 'node:assert/strict';
import { stockFixture,postStockDocument,COMPANY } from './stock-helpers.mjs';
import { returnsProduct,stockReceipt,supplierReturn,supplierScenario,refundInput } from './returns-helpers.mjs';
import { parseStockResponse } from '../public/stock-ui.mjs';
import { parseRefundResponse } from '../public/refund-ui.mjs';
const response=value=>new Response(JSON.stringify(value),{status:201,headers:{'content-type':'application/json'}});
const ambiguous=error=>error.code==='AMBIGUOUS_RESPONSE'&&error.ambiguous===true;

test('successful stock responses preserve retry ambiguity when a C-only financial effect loses its journal, while genuine zero-effect receipts remain valid',async t=>{
  const f=await stockFixture(t),product=returnsProduct(f,'RESPONSE-PENNIES');
  const purchase=postStockDocument(f,{productId:product.id,number:'RESP-TINY-BUY',quantity:'0.003',unitPrice:'3.3333',date:'2026-10-01'});
  const first=stockReceipt(f,purchase,'0.001','2026-10-02','RESP-TINY-R1');
  const second=stockReceipt(f,purchase,'0.002','2026-10-02','RESP-TINY-R2');
  const returned=supplierReturn(f,second,'0.001','2026-10-03','RESP-TINY-S1');
  assert.deepEqual([returned.cost,returned.creditTotal,returned.originalReceiptCost,returned.valuationVariance,returned.allocationResidual],['0.00','0.00','0.01','-0.01','0.01']);
  const context={path:`/api/companies/${COMPANY}/supplier-returns`,method:'POST',key:'synthetic-unresolved-stock-key',
    body:{receiptId:second.id,number:returned.number,date:returned.date,reason:returned.reason,lines:[{receiptLineId:second.lines[0].id,quantity:'0.001'}]}};
  assert.equal((await parseStockResponse(response(returned),context)).id,returned.id);
  await assert.rejects(parseStockResponse(response({...returned,journalId:null}),context),ambiguous);
  supplierReturn(f,second,'0.001','2026-10-03','RESP-TINY-S2');
  const zero=supplierReturn(f,first,'0.001','2026-10-03','RESP-TINY-S3');
  assert.equal(zero.journalId,null);assert.equal(zero.cost,'0.00');assert.equal(zero.creditTotal,'0.00');
  const zeroContext={...context,body:{receiptId:first.id,number:zero.number,date:zero.date,reason:zero.reason,lines:[{receiptLineId:first.lines[0].id,quantity:'0.001'}]}};
  assert.equal((await parseStockResponse(response(zero),zeroContext)).id,zero.id);
});

test('refund success and reversal receipts require their exact resulting status and cannot discard the unresolved command key on contradictory metadata',async t=>{
  const f=await stockFixture(t),scenario=supplierScenario(f,'RESPONSE-REFUND');
  const returned=supplierReturn(f,scenario.receiptA,'1','2026-10-03','RESP-REFUND-RETURN');
  const input=refundInput(scenario.a,returned,'2','2026-10-04','RESP-REFUND');
  const posted=f.command('refund.post',input);
  const context={path:`/api/companies/${COMPANY}/refunds`,method:'POST',body:input,key:'synthetic-unresolved-refund-key',expectedKind:'supplier-refund'};
  assert.equal((await parseRefundResponse(response(posted),context)).id,posted.id);
  for(const changed of [{...posted,status:'reversed'},{...posted,reversalJournalId:'contradictory-journal'},
    {...posted,reversalDate:'2026-10-05'},{...posted,reversalReason:'contradictory reason'}])
    await assert.rejects(parseRefundResponse(response(changed),context),ambiguous);
  const reverseInput={id:posted.id,date:'2026-10-05',reason:'Synthetic response reversal'};
  const reversed=f.command('refund.reverse',reverseInput);
  const reverseContext={...context,path:`/api/companies/${COMPANY}/refunds/${posted.id}/reverse`,body:reverseInput};
  assert.equal((await parseRefundResponse(response(reversed),reverseContext)).status,'reversed');
  await assert.rejects(parseRefundResponse(response({...reversed,status:'posted'}),reverseContext),ambiguous);
  assert.equal(f.service.verifyAll().ok,true);
});
