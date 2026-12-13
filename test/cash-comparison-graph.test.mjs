import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { CASH_COMPARISON_TRANSPORT,CASH_COMPARISON_SNAPSHOT_SCHEME,CASH_COMPARISON_GRAPH_MAX_BYTES,
  encodeCashComparisonGraph,decodeCashComparisonGraph,cashComparisonGraphStable,cashComparisonGraphCanonical } from '../public/cash-comparison-graph.mjs';
import { validateCashComparisonOutcome,parseCashComparisonResponse,readCashComparisonCandidate } from '../public/cash-comparison-ui.mjs';
import { comparisonFixture,comparisonSources,comparisonPath,compareParams,clone,nativeComparisonWitness,assertComparisonHash,financialFingerprint } from './cash-comparison-helpers.mjs';

const graphParams=params=>({...params,transport:CASH_COMPARISON_TRANSPORT});
const graphPath=(params=compareParams)=>comparisonPath('demo-company',graphParams(params));
const rehash=wire=>{wire.snapshotId=createHash('sha256').update(cashComparisonGraphCanonical(cashComparisonGraphStable(wire))).digest('hex');return wire;};
const nestedHash=report=>{const {snapshotId,generatedAt,...stable}=report;report.snapshotId=createHash('sha256').update(cashComparisonGraphCanonical(stable)).digest('hex');};
const stableView=value=>{const {snapshotId,generatedAt,...body}=value;const {generatedAt:planTime,...plan}=value.plan;const {generatedAt:actualTime,...actual}=value.actual;return {...body,plan,actual};};
const invalid=error=>{assert.equal(error.code,'INVALID_RESPONSE');return true;};
async function setup(t){const f=await comparisonFixture(t);const sources=comparisonSources(f,'GRAPH');return {f,sources,wire:f.read('cash-comparison',graphParams(compareParams))};}
const context=(f,params=compareParams)=>({method:'GET',expectedActor:f.service.getUser('admin-user'),expectedComparisonSources:nativeComparisonWitness(f,params)});

test('explicit graph preserves every v1 field, source ordering, nested hash and independent native witness while sharing original source objects',async t=>{
  const {f,wire}=await setup(t),v1=f.read('cash-comparison',compareParams),before=financialFingerprint(f.service);assertComparisonHash(v1);
  const originalSize=f.service._cashflowSize,candidates=[];f.service._cashflowSize=function(value){candidates.push({keys:Object.keys(value),graph:value.transportVersion===CASH_COMPARISON_TRANSPORT});return originalSize.call(this,value);};
  try{f.read('cash-comparison',graphParams(compareParams));}finally{f.service._cashflowSize=originalSize;}
  const compound=candidates.filter(candidate=>candidate.keys.includes('plan')&&candidate.keys.includes('actual'));assert.equal(compound.length,1);assert.equal(compound[0].graph,true,'Only the real compact compound wire is sized; no expanded v1 compound cap is bypassed');
  assert.equal(wire.transportVersion,CASH_COMPARISON_TRANSPORT);assert.equal(wire.snapshotScheme,CASH_COMPARISON_SNAPSHOT_SCHEME);
  assert.equal(wire.snapshotId,rehash(clone(wire)).snapshotId);assert.notEqual(wire.snapshotId,v1.snapshotId);
  const view=decodeCashComparisonGraph(wire);assert.deepEqual(stableView(view),stableView(v1));
  for(const document of view.documents)assert.equal(document.actual,view.actual.rows.find(row=>row.documentId===document.documentId));
  for(const event of view.events)for(const row of event.cashRows)assert.equal(row,view.actual.sourceSnapshot.ledger.rows.find(item=>item.id===row.id));
  assert.ok(Buffer.byteLength(JSON.stringify(wire))<Buffer.byteLength(JSON.stringify(v1)),'This real fixture removes repeated source records');
  const opts=context(f);assert.deepEqual(stableView(await validateCashComparisonOutcome(graphPath(),wire,opts)),stableView(v1));
  const parsed=await parseCashComparisonResponse(new Response(JSON.stringify(wire),{headers:{'Content-Type':'application/json'}}),{path:graphPath(),...opts});assert.deepEqual(stableView(parsed),stableView(v1));
  assert.equal(financialFingerprint(f.service),before);assert.equal(f.service.verifyAll().ok,true);
});

test('same payment identity keeps both complete cutoff versions and exact reversal evidence without changing default v1 snapshot semantics',async t=>{
  const {f,sources}=await setup(t);f.command('payment.reverse',{id:sources.receipt.id,date:'2026-10-03',reason:'Synthetic graph cutoff reversal'});
  const params={...compareParams,asOf:'2026-10-02'},wire=f.read('cash-comparison',graphParams(params)),view=decodeCashComparisonGraph(wire),v1=f.read('cash-comparison',params);
  assertComparisonHash(v1);assert.deepEqual(stableView(view),stableView(v1));
  const columns=wire.sourceGraph.payments.columns,idAt=columns.indexOf('id'),versions=wire.sourceGraph.payments.rows.filter(row=>row[idAt]===sources.receipt.id);assert.equal(versions.length,2);
  const baseline=view.plan.sourceSnapshot.payments.find(row=>row.id===sources.receipt.id),actual=view.actual.sourceSnapshot.payments.find(row=>row.id===sources.receipt.id);
  assert.equal(baseline.status,'posted');assert.equal(baseline.reversalJournalId,null);assert.equal(actual.status,'reversed');assert.equal(actual.reversalDate,'2026-10-03');assert.notEqual(actual,baseline);
  await validateCashComparisonOutcome(graphPath(params),wire,context(f,params));
});

test('empty and populated pools reject missing columns, row width, field additions, unknown schemes and non-scalar cells',async t=>{
  const {wire}=await setup(t);
  const mutations=[value=>value.sourceGraph.returns.columns.pop(),value=>value.sourceGraph.documents.columns.reverse(),value=>value.sourceGraph.ledgerRows.rows[0].pop(),
    value=>value.sourceGraph.documents.extra='unexpected',value=>value.sourceGraph.extra={columns:[],rows:[]},value=>value.sourceGraph.payments.rows[0][1]={hidden:'nested'},
    value=>value.plan.scheduledRows[0].unexpected='extra',value=>value.totals.actualNet={nested:'value'},value=>value.snapshotScheme='unknown-v3',value=>value.transportVersion='unknown'];
  for(const mutate of mutations){const value=clone(wire);mutate(value);assert.throws(()=>decodeCashComparisonGraph(value),invalid);}
});

test('unused, duplicate and noncanonical pool rows fail even when a complete reindex would preserve financial values',async t=>{
  const {wire}=await setup(t);
  const duplicate=clone(wire);duplicate.sourceGraph.ledgerRows.rows.push(clone(duplicate.sourceGraph.ledgerRows.rows[0]));assert.throws(()=>decodeCashComparisonGraph(duplicate),invalid);
  const unused=clone(wire),row=clone(unused.sourceGraph.documents.rows[0]);row[0]='unused-document';unused.sourceGraph.documents.rows.push(row);assert.throws(()=>decodeCashComparisonGraph(unused),invalid);
  const reordered=clone(wire),rows=reordered.sourceGraph.ledgerRows.rows;[rows[0],rows[1]]=[rows[1],rows[0]];
  const remap=refs=>refs.map(index=>index===0?1:index===1?0:index);
  for(const cut of [reordered.plan.sourceSnapshot,reordered.actual.sourceSnapshot])cut.ledger.rows=remap(cut.ledger.rows);
  for(const event of reordered.events)event.cashRows=remap(event.cashRows);assert.throws(()=>decodeCashComparisonGraph(reordered),invalid);
});

test('bounded typed references reject fractional, negative, null, overflowing, duplicate and cross-document or cross-event links',async t=>{
  const {wire}=await setup(t);
  for(const bad of [-1,0.5,null,Number.MAX_SAFE_INTEGER]){const value=clone(wire);value.actual.sourceSnapshot.documents[0]=bad;assert.throws(()=>decodeCashComparisonGraph(value),invalid);}
  const duplicate=clone(wire);duplicate.actual.sourceSnapshot.ledger.rows.push(duplicate.actual.sourceSnapshot.ledger.rows[0]);assert.throws(()=>decodeCashComparisonGraph(duplicate),invalid);
  const document=clone(wire);document.documents[0].actual=document.documents[1].actual;assert.throws(()=>decodeCashComparisonGraph(document),invalid);
  const event=clone(wire);event.events[1].cashRows=[event.events[0].cashRows[0]];assert.throws(()=>decodeCashComparisonGraph(event),invalid);
  const overflow=clone(wire);overflow.actual.rows=Array(100001).fill(0);assert.throws(()=>decodeCashComparisonGraph(overflow),invalid);
});

test('graph native proof rejects a coherently rehashed omission of two neutral transfers despite unchanged cash dimensions and totals',async t=>{
  const {f,sources}=await setup(t),returned=f.command('transfer.post',{fromCashAccountId:'demo-cash',toCashAccountId:'demo-bank',amount:'20',date:'2026-10-02',reference:'GRAPH-NEUTRAL-ROUNDTRIP'});
  const wire=f.read('cash-comparison',graphParams(compareParams)),opts=context(f),view=decodeCashComparisonGraph(wire),removed=new Set([sources.transfer.journalId,returned.journalId]);assert.equal(view.totals.neutralEventCount,2);
  await validateCashComparisonOutcome(graphPath(),wire,opts);
  const omitted=decodeCashComparisonGraph(clone(wire));omitted.actual.sourceSnapshot.ledger.rows=omitted.actual.sourceSnapshot.ledger.rows.filter(row=>!removed.has(row.journalId));
  omitted.events=omitted.events.filter(row=>!removed.has(row.journalId));omitted.totals.neutralEventCount=0;for(const bucket of omitted.buckets)bucket.eventIds=bucket.eventIds.filter(id=>!removed.has(id));nestedHash(omitted.actual);
  const changed=rehash(encodeCashComparisonGraph(omitted));
  for(const key of ['actualInflow','actualOutflow','actualNet','actualClosingBalance','closingDifference'])assert.equal(changed.totals[key],wire.totals[key]);
  assert.doesNotThrow(()=>decodeCashComparisonGraph(changed),'A lossless graph codec alone does not assert financial witness acceptance');
  await assert.rejects(validateCashComparisonOutcome(graphPath(),changed,opts),invalid);
});

test('graph snapshot covers full values and pool metadata while timestamps remain excluded and fresh authority/scope validation remains strict',async t=>{
  const {f,wire}=await setup(t),opts=context(f),value=clone(wire);value.generatedAt='2026-10-04T01:02:03.000Z';value.plan.generatedAt='2026-10-04T01:02:04.000Z';value.actual.generatedAt='2026-10-04T01:02:05.000Z';
  assert.equal(rehash(clone(value)).snapshotId,wire.snapshotId);await validateCashComparisonOutcome(graphPath(),value,opts);
  const corrupt=clone(wire),column=corrupt.sourceGraph.settlementRows.columns.indexOf('partyName');corrupt.sourceGraph.settlementRows.rows[0][column]+=' changed';await assert.rejects(validateCashComparisonOutcome(graphPath(),corrupt,opts),invalid);
  for(const path of [graphPath()+'&transport='+CASH_COMPARISON_TRANSPORT,graphPath()+'&unknown=1',graphPath().replace('source-graph-v2','source-graph-v1'),comparisonPath()])await assert.rejects(validateCashComparisonOutcome(path,wire,opts),invalid);
  for(const actor of [{...opts.expectedActor,active:false},{...opts.expectedActor,companyIds:[]}])await assert.rejects(validateCashComparisonOutcome(graphPath(),wire,{...opts,expectedActor:actor}),invalid);
  const witnesses=clone(opts.expectedComparisonSources);witnesses.actual.asOf='2026-10-03';await assert.rejects(validateCashComparisonOutcome(graphPath(),wire,{...opts,expectedComparisonSources:witnesses}),invalid);
});

test('the actual compact wire retains an exact 16 MiB boundary and rejects 16 MiB plus one before hydration',async t=>{
  const {wire}=await setup(t),value=clone(wire);value.totals.actualInflow='';
  // Deliberately money-invalid but structurally scalar transport data isolates
  // the codec byte guard. It is not accepted as a genuine financial report.
  const fixed=Buffer.byteLength(JSON.stringify(value));value.totals.actualInflow='P'.repeat(CASH_COMPARISON_GRAPH_MAX_BYTES-fixed);
  assert.equal(Buffer.byteLength(JSON.stringify(value)),CASH_COMPARISON_GRAPH_MAX_BYTES);assert.doesNotThrow(()=>decodeCashComparisonGraph(value));
  value.totals.actualInflow+='P';assert.equal(Buffer.byteLength(JSON.stringify(value)),CASH_COMPARISON_GRAPH_MAX_BYTES+1);assert.throws(()=>decodeCashComparisonGraph(value),invalid);
});

test('candidate parser rejects structural corruption and oversized streamed or declared bodies before requesting native witnesses',async t=>{
  const {f,wire}=await setup(t),opts={path:graphPath(),...context(f)},value=clone(wire);value.actual.rows[0]=-1;
  await assert.rejects(readCashComparisonCandidate(new Response(JSON.stringify(value),{headers:{'Content-Type':'application/json'}}),opts),invalid);
  await assert.rejects(readCashComparisonCandidate(new Response(JSON.stringify(wire),{headers:{'Content-Type':'application/json','Content-Length':'16777217'}}),opts),invalid);
  let cancelled=false;const stream=new ReadableStream({pull(controller){controller.enqueue(new Uint8Array(CASH_COMPARISON_GRAPH_MAX_BYTES+1));},cancel(){cancelled=true;}});
  await assert.rejects(readCashComparisonCandidate(new Response(stream,{headers:{'Content-Type':'application/json'}}),opts),invalid);assert.equal(cancelled,true);
});
