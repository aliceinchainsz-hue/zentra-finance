import test from 'node:test';
import assert from 'node:assert/strict';
import { calculateLines, formatFixed } from '../src/core/money.mjs';
import { parseApiResponse, validateOutcome } from '../public/api-client.mjs';
import { documentReceiptMatches } from '../public/document-receipt.mjs';

const path = '/api/companies/synthetic-company/documents';
const request = () => ({ kind: 'purchase', number: 'SYN-RECEIPT', partyId: 'synthetic-party', date: '2026-10-07', dueDate: '2026-10-20',
  lines: [
    { description: ' Synthetic service ', quantity: '1.250', unitPrice: '4.0000', taxRate: '20.00' },
    { description: 'Synthetic stock', quantity: '2', unitPrice: '3.5', taxRate: '0', productId: 'synthetic-product' },
  ] });
// The unchanged server calculation is the oracle, not the browser validator.
function receipt(body) {
  const calculation = calculateLines(body.lines);
  const amounts = value => Object.fromEntries(['net','tax','total'].map(name => [name,formatFixed(value[name])]));
  return { id: 'synthetic-document', journalId: 'synthetic-journal', ...body, ...amounts(calculation), outstanding: formatFixed(calculation.total),
    status: 'posted', currentStatus: 'posted', currency: 'TRY', ruleVersion: 'TRY-LINE-HALF-UP-v1',
    lines: calculation.lines.map((line,index) => ({ ...line, ...amounts(line), id: 'synthetic-line-' + index, lineNo: index + 1,
      productId: body.lines[index].productId == null ? null : body.lines[index].productId.trim() })) };
}
const context = body => ({ path, method: 'POST', body, key: 'synthetic-retry-key' });
const response = value => new Response(JSON.stringify(value), { status: 201, headers: { 'Content-Type':'application/json' } });
const ambiguous = error => {
  assert.equal(error.code, 'AMBIGUOUS_RESPONSE'); assert.equal(error.ambiguous, true); assert.equal(error.status, undefined); return true;
};

test('complete multi-line creation receipt matches the frozen server contract without mutating caller data', async () => {
  const body = request(), value = receipt(body), before = structuredClone({ body, value });
  assert.equal(value.total, '13.00'); assert.equal(value.tax, '1.00');
  assert.equal(validateOutcome(path,value,context(body)),value);
  assert.deepEqual(await parseApiResponse(response(value),context(body)),value);
  assert.deepEqual({body,value},before);
});

test('shape-valid but unrelated totals, lines and reversal state remain ambiguous', async t => {
  const body = request(), value = receipt(body);
  const changes = [
    ['aggregate net', v => { v.net='10.00'; }], ['aggregate tax', v => { v.tax='0.00'; }],
    ['aggregate total', v => { v.total='12.99'; }], ['original outstanding', v => { v.outstanding='0.00'; }],
    ['description', v => { v.lines[0].description='Different source'; }], ['quantity', v => { v.lines[0].quantity='1.000'; }],
    ['unit price', v => { v.lines[0].unitPrice='4.0001'; }], ['tax rate', v => { v.lines[0].taxRate='0.00'; }],
    ['line net', v => { v.lines[0].net='4.99'; }], ['line tax', v => { v.lines[0].tax='0.99'; }],
    ['line total', v => { v.lines[0].total='5.99'; }], ['swapped lines', v => { v.lines.reverse(); }],
    ['missing line', v => { v.lines.pop(); }], ['extra line', v => { v.lines.push(v.lines[0]); }],
    ['missing lines', v => { delete v.lines; }], ['array-like lines', v => { v.lines={0:v.lines[0],length:2}; }],
    ['reversed', v => { v.status='reversed';v.currentStatus='reversed'; }], ['missing current status', v => { delete v.currentStatus; }],
    ['unsupported rule', v => { v.ruleVersion='TRY-LINE-HALF-UP-v2'; }], ['missing rule', v => { delete v.ruleVersion; }],
    ['wrong currency', v => { v.currency='USD'; }], ['missing currency', v => { delete v.currency; }],
    ['stock product substitution', v => { v.lines[1].productId='other-product'; }], ['stock product removed', v => { v.lines[1].productId=null; }],
    ['service changed to stock', v => { v.lines[0].productId='synthetic-product'; }], ['missing nullable product', v => { delete v.lines[0].productId; }],
    ['incorrect explicit line number', v => { v.lines[0].lineNo=2; }], ['noncanonical line decimal', v => { v.lines[0].quantity='1.25'; }],
    ['signed negative total', v => { v.total='-13.00'; }], ['header mismatch', v => { v.number='OTHER'; }],
  ];
  for (const [name,change] of changes) await t.test(name,async () => {
    const changed = structuredClone(value); change(changed);
    await assert.rejects(parseApiResponse(response(changed),context(body)),ambiguous);
  });
});

test('equal aggregate totals cannot disguise per-line swaps or compensating line amount corruption', () => {
  const body=request(), value=receipt(body);
  value.lines[0].net='4.99';value.lines[0].total='5.99';value.lines[1].net='7.01';value.lines[1].total='7.01';
  assert.equal(value.total,'13.00'); assert.throws(() => validateOutcome(path,value,context(body)),ambiguous);
});

test('canonical leading-zero inputs, omitted/null tax and product defaults match genuine receipts', () => {
  for (const taxRate of [undefined,null,'00020.00']) {
    const body=request();body.lines[0].quantity='0001.25';body.lines[0].unitPrice='0004.0000';body.lines[0].taxRate=taxRate;
    body.lines[0].productId=null;body.lines[1].productId=' synthetic-product ';
    assert.equal(documentReceiptMatches(receipt(body),body),true);
  }
});

test('exact per-line rounding, 100-line sums and values beyond Number precision agree with the unchanged server', () => {
  const vectors = [
    [{description:'Half cent',quantity:'1',unitPrice:'0.005',taxRate:'100'}],
    [{description:'Below half',quantity:'1',unitPrice:'0.0049',taxRate:'0'}, {description:'Minimum',quantity:'0.001',unitPrice:'5',taxRate:'0'}],
    [{description:'Exact large',quantity:'1',unitPrice:'900719925474.0991',taxRate:'20'}],
    [{description:'Near storage bound',quantity:'10000',unitPrice:'9223372036854.7758',taxRate:'0'}],
    Array.from({length:100},(_,i)=>({description:'Per-line rounding '+i,quantity:'1',unitPrice:'0.005',taxRate:'100'})),
  ];
  for(let i=1;i<=100;i++)vectors.push([{description:'Decimal vector '+i,quantity:(BigInt(i)*137n).toString()+'.123',unitPrice:'3.0123',taxRate:(i%100)+'.25'}]);
  // The last generated tax remains within 100%; all vector generation is exact.
  for(const lines of vectors) {
    const body={...request(),lines}, value=receipt(body);
    assert.equal(documentReceiptMatches(value,body),true);
    value.total=formatFixed(calculateLines(lines).total+1n);
    assert.equal(documentReceiptMatches(value,body),false);
  }
});

test('invalid request arithmetic/limits cannot turn even a plausible 2xx into success', async t => {
  const validBody=request(), validReceipt=receipt(validBody);
  const changes = [
    ['missing request', () => undefined], ['no lines', b => ({...b,lines:[]})],
    ['101 lines', b => ({...b,lines:Array.from({length:101},()=>b.lines[0])})],
    ['zero quantity', b => { b.lines[0].quantity='0';return b; }],
    ['quantity precision', b => { b.lines[0].quantity='1.0001';return b; }],
    ['price precision', b => { b.lines[0].unitPrice='4.00001';return b; }],
    ['tax precision', b => { b.lines[0].taxRate='20.001';return b; }],
    ['tax over 100', b => { b.lines[0].taxRate='100.01';return b; }],
    ['signed amount', b => { b.lines[0].unitPrice='-4';return b; }],
    ['exponent amount', b => { b.lines[0].unitPrice='4e0';return b; }],
    ['numeric amount', b => { b.lines[0].unitPrice=4;return b; }],
    ['too long decimal', b => { b.lines[0].quantity='0'.repeat(64)+'1';return b; }],
    ['overflow operand', b => { b.lines[0].unitPrice='922337203685477.5808';return b; }],
    ['overflow line total', b => { b.lines[0].quantity='9223372036854775.807';b.lines[0].unitPrice='10';return b; }],
    ['empty description', b => { b.lines[0].description=' ';return b; }],
    ['long description', b => { b.lines[0].description='x'.repeat(201);return b; }],
    ['control description', b => { b.lines[0].description='x\u0001';return b; }],
    ['unpaired surrogate', b => { b.lines[0].description='x\ud800';return b; }],
    ['invalid product type', b => { b.lines[0].productId=1;return b; }],
    ['control product', b => { b.lines[0].productId='x\u0001';return b; }],
    ['unpaired product surrogate', b => { b.lines[0].productId='x\ud800';return b; }],
  ];
  for(const [name,change] of changes) await t.test(name, async () => {
    const body=change(request());await assert.rejects(parseApiResponse(response(validReceipt),context(body)),ambiguous);
  });
  const zero={...request(),lines:[{description:'Zero',quantity:'1',unitPrice:'0',taxRate:'0'}]};
  assert.equal(documentReceiptMatches(validReceipt,zero),false);
  // A forged receipt echoing invalid identifiers is still impossible under the
  // server contract; do not depend solely on a different expected product.
  for(const productId of ['x\u0001','x\ud800']) {
    const body=request(), value=receipt(body);body.lines[0].productId=productId;value.lines[0].productId=productId;
    assert.equal(documentReceiptMatches(value,body),false);
  }
});

test('otherwise matching receipts cannot bypass actual line, line-total or accumulated int64 overflow', () => {
  const max=9223372036854775807n;
  for(const [label,price,rate,lineNet,lineTax,count] of [
    ['line net','20','0',2n*max,0n,1],
    ['line total','10','100',max,max,1],
    ['accumulated total','6','0',5534023222112865484n,0n,2],
  ]) {
    const body={...request(),lines:Array.from({length:count},()=>({description:label,quantity:'9223372036854775.807',unitPrice:price,taxRate:rate}))};
    assert.throws(()=>calculateLines(body.lines),error=>error.code==='VALIDATION');
    const value={...receipt(request()),...body,net:formatFixed(lineNet*BigInt(count)),tax:formatFixed(lineTax*BigInt(count)),
      total:formatFixed((lineNet+lineTax)*BigInt(count)),outstanding:formatFixed((lineNet+lineTax)*BigInt(count)),
      lines:body.lines.map((line,i)=>({...line,quantity:'9223372036854775.807',unitPrice:price+'.0000',taxRate:rate+'.00',productId:null,lineNo:i+1,
        net:formatFixed(lineNet),tax:formatFixed(lineTax),total:formatFixed(lineNet+lineTax)}))};
    assert.equal(documentReceiptMatches(value,body),false,label);
  }
  const body={...request(),lines:[{description:'Zero',quantity:'1',unitPrice:'0',taxRate:'0'}]};
  const value={...receipt(request()),...body,net:'0.00',tax:'0.00',total:'0.00',outstanding:'0.00',
    lines:[{...body.lines[0],quantity:'1.000',unitPrice:'0.0000',taxRate:'0.00',productId:null,lineNo:1,net:'0.00',tax:'0.00',total:'0.00'}]};
  assert.throws(()=>calculateLines(body.lines),error=>error.code==='VALIDATION');
  assert.equal(documentReceiptMatches(value,body),false,'Matching zero total is invalid');
});

test('original saved POST receipt remains valid after a later GET shows settlement or reversal', () => {
  const body=request(), saved=receipt(body), later={...saved,status:'reversed',currentStatus:'reversed',outstanding:'0.00'};
  assert.equal(documentReceiptMatches(saved,body),true);assert.equal(documentReceiptMatches(later,body),false);
  assert.equal(validateOutcome(path,saved,context(body)),saved);
});

test('document GET/list and addressed reversal retain their existing contracts', () => {
  const body=request(), value=receipt(body), {lines,...summary}=value;
  const list=[summary];assert.equal(validateOutcome(path,list),list);
  const reversed={...summary,status:'reversed',reversalJournalId:'synthetic-reversal',reversalDate:'2026-10-08',reversalReason:'Synthetic correction'};
  const reversePath=path+'/'+value.id+'/reverse';
  assert.equal(validateOutcome(reversePath,reversed,{method:'POST',key:'synthetic-reverse',body:{date:'2026-10-08',reason:'Synthetic correction'}}),reversed);
});

test('definite HTTP rejections still keep their server status/code', async () => {
  const rejected=new Response(JSON.stringify({error:{code:'DATE_ORDER',message:'Synthetic definite rejection'}}),{status:400,headers:{'Content-Type':'application/json'}});
  await assert.rejects(parseApiResponse(rejected,context(request())),error=>error.status===400 && error.code==='DATE_ORDER' && error.ambiguous!==true);
});
