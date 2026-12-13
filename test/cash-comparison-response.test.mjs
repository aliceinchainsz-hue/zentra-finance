import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { validateCashComparisonOutcome,parseCashComparisonResponse,readCashComparisonCandidate } from '../public/cash-comparison-ui.mjs';
import { canonicalJson } from './cashflow-helpers.mjs';
import { comparisonFixture,comparisonSources,comparisonPath,compareParams,clone,nativeComparisonWitness,rehashComparison,
  cashflowDocument,cashflowPayment,financialFingerprint } from './cash-comparison-helpers.mjs';

function nestedHash(report){const{snapshotId,generatedAt,...body}=report;report.snapshotId=createHash('sha256').update(canonicalJson(body)).digest('hex');}
const context=(f,params=compareParams)=>({method:'GET',expectedActor:f.service.getUser('admin-user'),expectedComparisonSources:nativeComparisonWitness(f,params)});
async function accepts(path,value,opts){assert.deepEqual(await validateCashComparisonOutcome(path,clone(value),opts),value);assert.deepEqual(await parseCashComparisonResponse(new Response(JSON.stringify(value),{status:200,headers:{'Content-Type':'application/json; charset=utf-8'}}),{path,...opts}),value);}
async function rejects(path,value,opts){await assert.rejects(validateCashComparisonOutcome(path,value,opts),error=>{assert.equal(error.code,'INVALID_RESPONSE');return true;});}
function replaceOpening(ledger){
  const rows=ledger.rows.filter(row=>row.sourceType==='opening');assert.equal(rows.length,2);
  rows.find(row=>row.cashAccountId==='demo-bank').debit='30000.00';rows.find(row=>row.cashAccountId===null).credit='30000.00';
  let balance=0n;for(const row of ledger.rows){balance+=BigInt(row.debit.replace('.',''))-BigInt(row.credit.replace('.',''));const absolute=balance<0n?-balance:balance;row.balance=(balance<0n?'-':'')+absolute/100n+'.'+String(absolute%100n).padStart(2,'0');}
}
const plus=value=>{const n=BigInt(value.replace('.',''))+1000000n;return n/100n+'.'+String(n%100n).padStart(2,'0');};

test('comparison response validation accepts full native source witnesses and rejects a cash-balanced omission of two neutral transfers from outer and nested graphs',async t=>{
  const f=await comparisonFixture(t),sources=comparisonSources(f,'RESPONSE'),returnTransfer=f.command('transfer.post',{fromCashAccountId:'demo-cash',toCashAccountId:'demo-bank',amount:'20',date:'2026-10-02',reference:'COMPARE-NEUTRAL-ROUNDTRIP'});
  const report=f.read('cash-comparison',compareParams),path=comparisonPath(),opts=context(f);assert.equal(report.totals.neutralEventCount,2);await accepts(path,report,opts);
  const fingerprint=financialFingerprint(f.service),removed=new Set([sources.transfer.journalId,returnTransfer.journalId]),omitted=clone(report);
  omitted.actual.sourceSnapshot.ledger.rows=omitted.actual.sourceSnapshot.ledger.rows.filter(row=>!removed.has(row.journalId));
  omitted.events=omitted.events.filter(row=>!removed.has(row.journalId));omitted.totals.neutralEventCount=0;
  for(const bucket of omitted.buckets)bucket.eventIds=bucket.eventIds.filter(id=>!removed.has(id));
  nestedHash(omitted.actual);rehashComparison(omitted);
  const cashTotals=value=>{const sums=new Map(opts.expectedComparisonSources.actual['cash-accounts'].map(account=>[account.id,0n]));for(const row of value.actual.sourceSnapshot.ledger.rows)if(row.cashAccountId!==null){assert.ok(sums.has(row.cashAccountId));sums.set(row.cashAccountId,sums.get(row.cashAccountId)+BigInt(row.debit.replace('.',''))-BigInt(row.credit.replace('.','')));}return[...sums].sort();};
  assert.deepEqual(cashTotals(omitted),cashTotals(report),'Omitted round-trip journals leave independent per-account totals unchanged');
  for(const field of ['actualInflow','actualOutflow','actualNet','actualClosingBalance','closingDifference'])assert.equal(omitted.totals[field],report.totals[field]);
  assert.notEqual(omitted.snapshotId,report.snapshotId);assert.equal(omitted.actual.sourceSnapshot.ledger.balance,'0.00');await rejects(path,omitted,opts);
  for(const missing of ['journals','transfers','trial-balance']){const sources=clone(opts.expectedComparisonSources);delete sources.actual[missing];await rejects(path,clone(report),{...opts,expectedComparisonSources:sources});}
  await rejects(path,clone(report),{...opts,expectedActor:{...opts.expectedActor,companyIds:[]}});await rejects(path,clone(report),{...opts,expectedActor:{...opts.expectedActor,active:false}});
  await rejects(path,clone(report),{...opts,expectedComparisonSources:{...opts.expectedComparisonSources,baseline:{...opts.expectedComparisonSources.baseline,asOf:'2026-10-02'}}});
  const bounded=new Response(JSON.stringify(report),{status:200,headers:{'Content-Type':'application/json','Content-Length':'16777217'}});
  await assert.rejects(readCashComparisonCandidate(bounded,{path,...opts}),error=>{assert.equal(error.code,'INVALID_RESPONSE');return true;});
  assert.equal(financialFingerprint(f.service),fingerprint,'All malformed read candidates have no source effects');
});

test('coherent opening, source dimension, window and future-zero response substitutions fail before rendering, while exact large monetary observations remain intact',async t=>{
  const f=await comparisonFixture(t);comparisonSources(f,'RESPONSE-TWO');const report=f.read('cash-comparison',compareParams),path=comparisonPath(),opts=context(f);await accepts(path,report,opts);
  const opening=clone(report);replaceOpening(opening.plan.sourceSnapshot.ledger);replaceOpening(opening.actual.sourceSnapshot.ledger);
  opening.plan.openingBalance=plus(opening.plan.openingBalance);opening.plan.closingBalance=plus(opening.plan.closingBalance);for(const row of opening.plan.buckets)row.cumulativeBalance=plus(row.cumulativeBalance);
  for(const field of ['openingBalance','plannedToDateClosingBalance','plannedHorizonClosingBalance','actualClosingBalance'])opening.totals[field]=plus(opening.totals[field]);
  for(const row of opening.buckets){row.plannedClosingBalance=plus(row.plannedClosingBalance);if(row.actualClosingBalance!==null)row.actualClosingBalance=plus(row.actualClosingBalance);}
  nestedHash(opening.plan);nestedHash(opening.actual);rehashComparison(opening);await rejects(path,opening,opts);
  const wrongKind=clone(report),payment=wrongKind.actual.sourceSnapshot.payments.find(row=>row.kind==='receipt');
  const cashLeg=wrongKind.actual.sourceSnapshot.ledger.rows.find(row=>row.journalId===payment.journalId&&row.cashAccountId!==null);assert.equal(cashLeg.cashAccountId,'demo-bank');cashLeg.accountCode='100';
  const event=wrongKind.events.find(row=>row.journalId===payment.journalId);event.cashRows.find(row=>row.cashAccountId==='demo-bank').accountCode='100';nestedHash(wrongKind.actual);rehashComparison(wrongKind);await rejects(path,wrongKind,opts);
  const future=clone(report),bucket=future.buckets.find(row=>!row.observed);assert.ok(bucket);for(const field of ['actualInflow','actualOutflow','actualNet','variance','actualClosingBalance','closingDifference'])bucket[field]='0.00';rehashComparison(future);await rejects(path,future,opts);
  const wrongWindow=rehashComparison({...clone(report),windowStart:'2026-10-03'});await rejects(path,wrongWindow,opts);
  const wrongDate=clone(report);wrongDate.events[0].date='2026-10-05';rehashComparison(wrongDate);await rejects(path,wrongDate,opts);
  const wrongTotals=clone(report);wrongTotals.totals.actualNet='301.00';wrongTotals.totals.actualClosingBalance='20301.00';wrongTotals.totals.closingDifference='-299.00';rehashComparison(wrongTotals);await rejects(path,wrongTotals,opts);
  for(const invalidPath of [path+'&asOf=2026-10-01',path+'&unknown=1',path.replace('/cash-comparison?','/cash-comparison/source?')])await rejects(invalidPath,clone(report),opts);
  const timed=clone(report);timed.generatedAt='2026-10-04T01:02:03.000Z';timed.plan.generatedAt='2026-10-04T01:02:04.000Z';timed.actual.generatedAt='2026-10-04T01:02:05.000Z';await accepts(path,timed,opts);
  const large=await comparisonFixture(t);for(const index of [1,2]){const document=cashflowDocument(large,{number:`COMPARE-CLIENT-LARGE-${index}`,net:'922337203685477.5807',quantity:'100',taxRate:'0'});cashflowPayment(large,document,{amount:document.total,number:`COMPARE-CLIENT-LARGE-IN-${index}`});}
  const exact=large.read('cash-comparison',compareParams);assert.equal(exact.totals.actualInflow,'184467440737095516.14');assert.equal(exact.totals.actualClosingBalance,'184467440737115516.14');await accepts(path,exact,context(large));
});
