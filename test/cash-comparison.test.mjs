import test from 'node:test';
import assert from 'node:assert/strict';
import { comparisonFixture, comparisonSources, compareParams, cashflowDocument, cashflowPayment, cashflowCounts,
  financialFingerprint, stableComparison, assertComparisonHash, independentCents, COMPANY } from './cash-comparison-helpers.mjs';
import { customerScenario, supplierScenario, supplierReturn, refundInput } from './returns-helpers.mjs';

const read = (f, params = compareParams) => f.read('cash-comparison', params);
const event = (report, id, type) => report.events.find(row => row.sourceId === id && (!type || row.sourceType === type));
const subset = (value, names) => Object.fromEntries(names.map(name => [name, value[name]]));

test('comparison preserves partial planned cash, known/new unplanned cash and a two-leg neutral transfer without gross double counting', async t => {
  const f = await comparisonFixture(t), sources = comparisonSources(f), before = cashflowCounts(f.service), fingerprint = financialFingerprint(f.service);
  const report = read(f); assertComparisonHash(report);
  assert.deepEqual(subset(report, ['companyId','asOf','actualAsOf','windowStart','horizonEnd','currency','ruleVersion']), {
    companyId: COMPANY, asOf: '2026-10-01', actualAsOf: '2026-10-04', windowStart: '2026-10-02', horizonEnd: '2026-10-06', currency: 'TRY', ruleVersion: 'CASH-COMPARISON-SOURCE-v1' });
  assert.deepEqual(report.totals, { openingBalance: '20000.00', plannedToDateInflow: '1200.00', plannedToDateOutflow: '600.00', plannedToDateNet: '600.00',
    plannedHorizonInflow: '1200.00', plannedHorizonOutflow: '600.00', plannedHorizonNet: '600.00', actualInflow: '550.00', actualOutflow: '250.00', actualNet: '300.00',
    matchedInflow: '400.00', matchedOutflow: '250.00', matchedNet: '150.00', outsideInflow: '150.00', outsideOutflow: '0.00', outsideNet: '150.00',
    plannedToDateClosingBalance: '20600.00', plannedHorizonClosingBalance: '20600.00', actualClosingBalance: '20300.00', closingDifference: '-300.00', neutralEventCount: 1 });
  assert.equal(report.plan.referenceDate, report.windowStart); assert.equal(report.actual.asOf, report.actualAsOf);
  assert.equal(report.events.length, 5);
  for (const [source, category, direction, amount] of [[sources.receipt,'planned-document','inflow','400.00'],[sources.paid,'planned-document','outflow','250.00'],
    [sources.known,'known-unplanned-document','inflow','100.00'],[sources.newReceipt,'new-document','inflow','50.00'],[sources.transfer,'other-cash','neutral','0.00']]) {
    const actual = event(report, source.id); assert.ok(actual); assert.equal(actual.journalId, source.journalId); assert.equal(actual.category, category); assert.equal(actual.direction, direction); assert.equal(actual.amount, amount);
  }
  const neutral = event(report, sources.transfer.id); assert.equal(neutral.cashNet, '0.00'); assert.equal(neutral.documentId, null);
  assert.deepEqual(neutral.cashAccountIds, ['demo-bank','demo-cash']); assert.equal(neutral.cashRows.length, 2);
  assert.equal(neutral.cashRows.reduce((sum, row) => sum + independentCents(row.debit) - independentCents(row.credit), 0n), 0n);
  assert.deepEqual(neutral.cashRows.map(row => [row.cashAccountId,row.accountCode,row.debit,row.credit]).sort(), [['demo-bank','102','0.00','20.00'],['demo-cash','100','20.00','0.00']]);
  assert.equal(independentCents(report.totals.actualClosingBalance) - independentCents(report.totals.openingBalance), report.events.reduce((n, row) => n + independentCents(row.cashNet), 0n));
  assert.deepEqual(report.documents.map(row => [row.documentId,row.category,row.actual.outstanding]).sort(), [[sources.sale.id,'planned-document','800.00'],[sources.purchase.id,'planned-document','350.00'],[sources.outside.id,'known-unplanned-document','0.00'],[sources.added.id,'new-document','0.00']].sort());
  assert.deepEqual(report.buckets.map(row => row.date), ['2026-10-02','2026-10-03','2026-10-04','2026-10-05','2026-10-06']);
  assert.deepEqual(subset(report.buckets[0], ['observed','plannedNet','actualNet','variance','plannedClosingBalance','actualClosingBalance']), { observed:true,plannedNet:'0.00',actualNet:'300.00',variance:'300.00',plannedClosingBalance:'20000.00',actualClosingBalance:'20300.00' });
  assert.deepEqual(report.buckets.slice(3).map(row => subset(row, ['observed','actualInflow','actualOutflow','actualNet','variance','actualClosingBalance','closingDifference','eventIds'])), [0,1].map(() => ({ observed:false,actualInflow:null,actualOutflow:null,actualNet:null,variance:null,actualClosingBalance:null,closingDifference:null,eventIds:[] })));
  assert.deepEqual(cashflowCounts(f.service), before); assert.equal(financialFingerprint(f.service), fingerprint); assert.deepEqual(stableComparison(read(f)), stableComparison(report));
});

test('cash originals and dated inverse journals are separate events and an original outside the observation window contributes only its in-window inverse', async t => {
  const f = await comparisonFixture(t), sale = cashflowDocument(f, { number:'COMPARE-INVERSE-SALE' });
  const old = cashflowPayment(f, sale, { amount:'400',date:'2026-10-01',number:'COMPARE-OUTSIDE-ORIGINAL' });
  const oldInverse = f.command('payment.reverse',{id:old.id,date:'2026-10-02',reason:'Synthetic original outside window'});
  const current = cashflowPayment(f,sale,{amount:'100',date:'2026-10-03',number:'COMPARE-WINDOW-ORIGINAL'});
  const currentInverse = f.command('payment.reverse',{id:current.id,date:'2026-10-04',reason:'Synthetic inverse inside window'});
  const report = read(f); assertComparisonHash(report);
  assert.deepEqual(subset(report.totals,['openingBalance','actualInflow','actualOutflow','actualNet','actualClosingBalance','plannedToDateNet','closingDifference']), {
    openingBalance:'20400.00',actualInflow:'100.00',actualOutflow:'500.00',actualNet:'-400.00',actualClosingBalance:'20000.00',plannedToDateNet:'800.00',closingDifference:'-1200.00' });
  assert.equal(report.events.length,3); assert.equal(event(report,old.id,'payment'),undefined);
  for (const [source, inverse] of [[old,oldInverse],[current,currentInverse]]) {
    const row=event(report,source.id,'payment-reversal'); assert.equal(row.journalId,inverse.reversalJournalId); assert.equal(row.reversalOf,source.journalId); assert.equal(row.direction,'outflow');
  }
  assert.equal(event(report,current.id,'payment').direction,'inflow');
  const earlier=read(f,{...compareParams,actualAsOf:'2026-10-02'}); assert.equal(earlier.events.length,1); assert.equal(earlier.totals.actualNet,'-400.00');
  assert.equal(f.service.verifyAll().ok,true);
});

test('refund cash is retained separately from commercial-credit and noncash cancellation changes to frozen baseline documents', async t => {
  const f=await comparisonFixture(t), customer=customerScenario(f,'COMPARE-C'), supplier=supplierScenario(f,'COMPARE-S');
  const cancelled=cashflowDocument(f,{number:'COMPARE-NONCASH-CANCEL',net:'30',taxRate:'0',dueDate:'2026-10-04'});
  const baseline='2026-10-02', returnedCustomer=customer.returned('1'), returnedSupplier=supplierReturn(f,supplier.receiptA,'1','2026-10-03','COMPARE-SUPPLIER-RETURN');
  const out=f.command('refund.post',refundInput(customer.sale,returnedCustomer,'5','2026-10-04','COMPARE-CUSTOMER-REFUND'));
  const incoming=f.command('refund.post',refundInput(supplier.a,returnedSupplier,'2','2026-10-04','COMPARE-SUPPLIER-REFUND'));
  f.command('document.reverse',{id:cancelled.id,date:'2026-10-03',reason:'Synthetic cancellation without cash'});
  const params={asOf:baseline,actualAsOf:'2026-10-04',horizonEnd:'2026-10-06'}, report=read(f,params); assertComparisonHash(report);
  assert.deepEqual(subset(report.totals,['openingBalance','actualInflow','actualOutflow','actualNet','actualClosingBalance']), {openingBalance:'20012.00',actualInflow:'2.00',actualOutflow:'5.00',actualNet:'-3.00',actualClosingBalance:'20009.00'});
  assert.equal(report.events.length,2); assert.equal(event(report,out.id).sourceType,'refund'); assert.equal(event(report,incoming.id).sourceType,'refund');
  assert.equal(event(report,out.id).category,'known-unplanned-document'); assert.equal(event(report,incoming.id).category,'known-unplanned-document');
  const cancelledRow=report.documents.find(row=>row.documentId===cancelled.id); assert.equal(cancelledRow.statusChanged,true); assert.equal(cancelledRow.nonCashChanged,true); assert.equal(cancelledRow.actual.status,'reversed'); assert.deepEqual(cancelledRow.eventIds,[]);
  assert.equal(report.documents.find(row=>row.documentId===customer.sale.id).commercialCreditChange,'12.00');
  assert.equal(report.documents.find(row=>row.documentId===supplier.a.id).commercialCreditChange,'6.00');
  const preserved=stableComparison(report); f.command('refund.reverse',{id:incoming.id,date:'2026-10-05',reason:'Synthetic future supplier refund inverse'});
  f.command('refund.reverse',{id:out.id,date:'2026-10-05',reason:'Synthetic future customer refund inverse'});
  assert.deepEqual(stableComparison(read(f,params)),preserved,'Future reversals do not rewrite either historical cut');
  const observed=read(f,{...params,actualAsOf:'2026-10-05'}); assert.equal(observed.events.length,4); assert.equal(observed.totals.actualNet,'0.00'); assert.equal(observed.totals.actualClosingBalance,'20012.00');
});

test('empty observation windows remain unobserved in future buckets and full-horizon cash is not prematurely compared with partial observations', async t => {
  const f=await comparisonFixture(t), sale=cashflowDocument(f,{number:'COMPARE-PARTIAL-WINDOW'}), purchase=cashflowDocument(f,{kind:'purchase',number:'COMPARE-PARTIAL-BUY',net:'500',dueDate:'2026-10-04'});
  cashflowPayment(f,sale,{amount:'400',number:'COMPARE-EARLY-IN'}); cashflowPayment(f,purchase,{amount:'250',number:'COMPARE-EARLY-OUT'});
  const partial=read(f,{...compareParams,actualAsOf:'2026-10-02'}); assertComparisonHash(partial);
  assert.deepEqual(subset(partial.totals,['plannedToDateNet','plannedHorizonNet','actualNet','plannedToDateClosingBalance','actualClosingBalance','closingDifference']), {plannedToDateNet:'0.00',plannedHorizonNet:'600.00',actualNet:'150.00',plannedToDateClosingBalance:'20000.00',actualClosingBalance:'20150.00',closingDifference:'150.00'});
  const empty=read(f,{...compareParams,actualAsOf:'2026-10-01'}); assert.equal(empty.events.length,0); assert.equal(empty.totals.actualNet,'0.00'); assert.equal(empty.totals.actualClosingBalance,'20000.00'); assert.equal(empty.totals.plannedToDateNet,'0.00');
  for(const bucket of empty.buckets){assert.equal(bucket.observed,false);assert.equal(bucket.actualNet,null);assert.equal(bucket.actualClosingBalance,null);assert.deepEqual(bucket.eventIds,[]);}
  const noSources=f.service.read(f.admin,'demo-company-2','cash-comparison',compareParams); assert.equal(noSources.documents.length,0);assert.equal(noSources.events.length,0);assert.equal(noSources.totals.actualClosingBalance,'0.00');
});

test('comparison exact aggregate money exceeds int64 and validates dates, scope and fresh membership without writing sources', async t => {
  const f=await comparisonFixture(t), inputs=[1,2].map(index=>cashflowDocument(f,{number:`COMPARE-LARGE-${index}`,net:'922337203685477.5807',quantity:'100',taxRate:'0'}));
  for(const [index,document]of inputs.entries())cashflowPayment(f,document,{amount:document.total,number:`COMPARE-LARGE-IN-${index}`});
  const before=cashflowCounts(f.service), fingerprint=financialFingerprint(f.service), report=read(f);assertComparisonHash(report);
  assert.equal(report.totals.actualInflow,'184467440737095516.14');assert.equal(report.totals.actualClosingBalance,'184467440737115516.14');assert.equal(report.totals.closingDifference,'0.00');
  for(const params of [{...compareParams,asOf:'9999-12-31',actualAsOf:'9999-12-31',horizonEnd:'9999-12-31'}, {...compareParams,actualAsOf:'2026-09-30'}, {...compareParams,horizonEnd:'2026-10-01'}, {...compareParams,horizonEnd:'2027-10-04'}, {asOf:compareParams.asOf,actualAsOf:compareParams.actualAsOf}, {...compareParams,extra:'ignored'}]) {
    assert.throws(()=>read(f,params),error=>{assert.equal(error.code,'VALIDATION');assert.equal(error.status,400);return true;});
  }
  assert.throws(()=>f.service.read(f.viewer,'other-company','cash-comparison',compareParams),error=>{assert.equal(error.code,'FORBIDDEN');return true;});
  assert.deepEqual(cashflowCounts(f.service),before);assert.equal(financialFingerprint(f.service),fingerprint,'Reads and rejected scopes do not write financial or control sources');
  const membership=f.service.db.prepare('SELECT * FROM memberships WHERE user_id=? AND company_id=?').get(f.viewer.id,COMPANY);
  assert.ok(membership);f.service.accessCommand(f.admin,'membership.set',{id:f.viewer.id,expectedRevision:f.viewer.revision,companyId:COMPANY,granted:false,reason:'Synthetic comparison fresh membership'},'compare-fresh-membership');
  const afterMembership=cashflowCounts(f.service),membershipFingerprint=financialFingerprint(f.service);
  assert.deepEqual(afterMembership,{...before,audit:before.audit+1,outbox:before.outbox+1,idempotency:before.idempotency+1});
  const fresh=f.service.getUser(f.viewer.id);assert.throws(()=>f.service.read(fresh,COMPANY,'cash-comparison',compareParams),error=>{assert.equal(error.code,'FORBIDDEN');return true;});
  assert.deepEqual(cashflowCounts(f.service),afterMembership);assert.equal(financialFingerprint(f.service),membershipFingerprint,'A fresh denied read has no effects after the authorized membership event');
  assert.notEqual(membershipFingerprint,fingerprint,'The one authorized membership source is counted separately from report reads');assert.equal(f.service.verifyAll().ok,true);
});
