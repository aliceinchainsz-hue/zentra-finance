import test from 'node:test';
import assert from 'node:assert/strict';
import { normalizeCollectionPriorityFilters,deriveCollectionPriorities } from '../public/collection-priority.mjs';
import { validateCashflowOutcome } from '../public/cashflow-ui.mjs';
import { deriveCollectionPriorityView } from '../public/collection-priority-ui.mjs';
import { priorityFixture,priorityCohort,verifiedPriorityList,priorityWitness,priorityDefaults,cashflowDocument,cashflowPayment,
  allTablesFingerprint,snapshotHash,assertPriorityContext,deeplyFreeze,clone,canonicalJson,COMPANY } from './collection-priority-helpers.mjs';
import { customerScenario } from './returns-helpers.mjs';

const horizonEnd='2026-10-11', ids=value=>value.rows.map(row=>row.documentId);
const errorCode=code=>error=>{assert.equal(error.code,code);return true;};
const derive=(list,filters={})=>deriveCollectionPriorities(list,{horizonEnd,filters});

test('verified native invoices produce fixed due-first and amount-first priorities with deterministic ties, explicit outside totals and no input or database writes',async t=>{
  const f=await priorityFixture(t),cohort=priorityCohort(f),list=await verifiedPriorityList(f),inputHash=snapshotHash(list),database=allTablesFingerprint(f.service);
  deeplyFreeze(list);const result=derive(list);assertPriorityContext(result,list,horizonEnd);assert.deepEqual(result.filters,priorityDefaults);
  assert.deepEqual(ids(result),[...cohort.tied,cohort.documents.C.id,cohort.documents.D.id,cohort.documents.E.id,cohort.documents.F.id]);
  assert.deepEqual([result.eligibleCount,result.eligibleRemaining,result.planCount,result.planRemaining,result.outsideCount,result.outsideRemaining,result.visibleCount,result.visibleRemaining],[7,'2875.00',6,'2800.00',1,'75.00',6,'2800.00']);
  assert.deepEqual(result.rows.map(row=>[row.outstanding,row.dueStatus,row.overdueDays,row.withinHorizon]),[['150.00','overdue',2,true],['150.00','overdue',2,true],['100.00','overdue',2,true],['1000.00','overdue',1,true],['500.00','due',0,true],['900.00','future',0,true]]);
  const amountFirst=derive(list,{sort:'amount-first'});assert.deepEqual(ids(amountFirst),[cohort.documents.D.id,cohort.documents.F.id,cohort.documents.E.id,...cohort.tied,cohort.documents.C.id]);
  const reversed=clone(list);reversed.rows.reverse();assert.deepEqual(derive(reversed),result,'The source display order does not determine priority order');
  result.rows[0].partyName='Output mutation cannot reach the validated source';assert.equal(snapshotHash(list),inputHash);assert.equal(allTablesFingerprint(f.service),database);
});

test('local due, party, minimum and horizon filters use inclusive exact amounts while global eligible/plan/outside totals remain explicit',async t=>{
  const f=await priorityFixture(t),cohort=priorityCohort(f),list=await verifiedPriorityList(f),inputHash=snapshotHash(list),database=allTablesFingerprint(f.service);
  for(const[filters,expectedIds,total]of [
    [{minimumRemaining:'150'},[...cohort.tied,cohort.documents.D.id,cohort.documents.E.id,cohort.documents.F.id],'2700.00'],
    [{minimumRemaining:'150',dueState:'overdue'},[...cohort.tied,cohort.documents.D.id],'1300.00'],
    [{dueState:'overdue'},[...cohort.tied,cohort.documents.C.id,cohort.documents.D.id],'1400.00'],
    [{dueState:'due'},[cohort.documents.E.id],'500.00'],[{dueState:'future'},[cohort.documents.F.id],'900.00'],
    [{partyId:cohort.party.id},[cohort.documents.D.id,cohort.documents.E.id,cohort.documents.F.id],'2400.00'],
    [{horizonScope:'outside'},[cohort.documents.G.id],'75.00'],[{horizonScope:'all',dueState:'future'},[cohort.documents.F.id,cohort.documents.G.id],'975.00'],
    [{partyId:'synthetic-absent-party'},[],'0.00'],[{minimumRemaining:'1000.01'},[],'0.00'],
  ]) {const value=derive(list,filters);assert.deepEqual(ids(value),expectedIds);assert.equal(value.visibleCount,expectedIds.length);assert.equal(value.visibleRemaining,total);assert.deepEqual([value.eligibleCount,value.eligibleRemaining,value.planCount,value.planRemaining,value.outsideCount,value.outsideRemaining],[7,'2875.00',6,'2800.00',1,'75.00']);}
  const all=derive(list,{horizonScope:'all'});assert.equal(all.visibleRemaining,'2875.00');assert.equal(all.rows.at(-1).withinHorizon,false);
  assert.deepEqual(derive(list,{minimumRemaining:'  000150.0  '}).filters,{...priorityDefaults,minimumRemaining:'150.00'});assert.deepEqual(derive(list),derive(list,priorityDefaults));
  assert.equal(snapshotHash(list),inputHash);assert.equal(allTablesFingerprint(f.service),database);
});

test('cent differences above Number precision and aggregate amounts above int64 remain exact in sorting and inclusive minimum filters',async t=>{
  const f=await priorityFixture(t),higher=cashflowDocument(f,{number:'PRIORITY-LARGE-HIGH',net:'922337203685477.5807',quantity:'100',taxRate:'0',dueDate:'2026-10-08'}),lower=cashflowDocument(f,{number:'PRIORITY-LARGE-LOW',net:'922337203685477.5806',quantity:'100',taxRate:'0',dueDate:'2026-10-08'});
  const list=await verifiedPriorityList(f),database=allTablesFingerprint(f.service),inputHash=snapshotHash(list);
  assert.equal(higher.total,'92233720368547758.07');assert.equal(lower.total,'92233720368547758.06');
  for(const sort of ['due-first','amount-first']) {const result=derive(list,{sort});assert.deepEqual(ids(result),[higher.id,lower.id]);assert.equal(result.eligibleRemaining,'184467440737095516.13');assert.equal(result.visibleRemaining,'184467440737095516.13');}
  const boundary=derive(list,{minimumRemaining:'92233720368547758.07'});assert.deepEqual(ids(boundary),[higher.id]);assert.equal(boundary.visibleRemaining,'92233720368547758.07');
  assert.equal(derive(list,{minimumRemaining:'184467440737095516.13'}).visibleCount,0);assert.equal(snapshotHash(list),inputHash);assert.equal(allTablesFingerprint(f.service),database);
});

test('historical priority uses its financial cutoff and planning reference, masks future inverses and excludes purchases, settled sales, credit sales and noncash reversals',async t=>{
  const f=await priorityFixture(t),sale=cashflowDocument(f,{number:'PRIORITY-HISTORICAL',dueDate:'2026-10-08'}),receipt=cashflowPayment(f,sale,{amount:'400',number:'PRIORITY-HISTORICAL-IN'});
  cashflowDocument(f,{kind:'purchase',number:'PRIORITY-EXCLUDED-BUY',net:'500',taxRate:'0',dueDate:'2026-10-08'});
  const settled=cashflowDocument(f,{number:'PRIORITY-EXCLUDED-SETTLED',net:'10',taxRate:'0',dueDate:'2026-10-08'});cashflowPayment(f,settled,{amount:'10',number:'PRIORITY-SETTLED-IN'});
  const cancelled=cashflowDocument(f,{number:'PRIORITY-EXCLUDED-REVERSED',net:'30',taxRate:'0',dueDate:'2026-10-08'});f.command('document.reverse',{id:cancelled.id,date:'2026-10-02',reason:'Synthetic noncash priority exclusion'});
  const credit=customerScenario(f,'PRIORITY-CREDIT'),historical=await verifiedPriorityList(f,{asOf:'2026-10-02',referenceDate:'2026-10-08'}),before=derive(historical);
  assert.deepEqual(ids(before),[sale.id]);assert.equal(before.visibleRemaining,'800.00');assert.equal(before.rows[0].dueStatus,'due');assert.equal(before.rows[0].overdueDays,0);
  f.command('payment.reverse',{id:receipt.id,date:'2026-10-03',reason:'Synthetic later cash inverse'});credit.returned('1');
  const current=await verifiedPriorityList(f,{asOf:'2026-10-03',referenceDate:'2026-10-10'});assert.equal(current.rows.find(row=>row.documentId===credit.sale.id).settlementStatus,'credit');assert.deepEqual(ids(derive(current)),[sale.id]);assert.equal(derive(current).visibleRemaining,'1200.00');assert.equal(derive(current).rows[0].overdueDays,2);
  const laterHistorical=await verifiedPriorityList(f,{asOf:'2026-10-02',referenceDate:'2026-10-08'});assert.deepEqual(derive(laterHistorical),before);assert.equal(laterHistorical.rows.find(row=>row.documentId===sale.id).sourceRefs.find(ref=>ref.sourceId===receipt.id).reversalJournalId,null);
  f.command('document.reverse',{id:sale.id,date:'2026-10-04',reason:'Synthetic future invoice cancellation'});const final=await verifiedPriorityList(f,{asOf:'2026-10-04',referenceDate:'2026-10-10'}),database=allTablesFingerprint(f.service);assert.equal(derive(final).eligibleCount,0);assert.equal(derive(final).visibleRemaining,'0.00');assert.equal(allTablesFingerprint(f.service),database);
});

test('filter normalization and planning horizons reject malformed values without coercion, unsafe getters or silently ignored fields',async t=>{
  assert.deepEqual(normalizeCollectionPriorityFilters(),priorityDefaults);assert.deepEqual(normalizeCollectionPriorityFilters({}),priorityDefaults);assert.deepEqual(normalizeCollectionPriorityFilters({minimumRemaining:'  '}),priorityDefaults);
  assert.equal(normalizeCollectionPriorityFilters({minimumRemaining:'000.10'}).minimumRemaining,'0.10');assert.equal(normalizeCollectionPriorityFilters({minimumRemaining:'9'.repeat(256)}).minimumRemaining,'9'.repeat(256)+'.00');
  for(const input of [null,[],42,'all',{extra:true},{sort:'random'},{dueState:'none'},{horizonScope:'future'},{partyId:''},{partyId:'bad\tid'},
    ...['-0','-1','+1','1,20','1e2','1.234','.1','1.','1\n','9'.repeat(257)].map(minimumRemaining=>({minimumRemaining})),{minimumRemaining:1},{minimumRemaining:null},{minimumRemaining:undefined}])assert.throws(()=>normalizeCollectionPriorityFilters(input),errorCode('VALIDATION'));
  let getterCalls=0;const unsafe={};Object.defineProperty(unsafe,'minimumRemaining',{enumerable:true,get(){getterCalls++;return'0';}});assert.throws(()=>normalizeCollectionPriorityFilters(unsafe),errorCode('VALIDATION'));assert.equal(getterCalls,0);
  const f=await priorityFixture(t);cashflowDocument(f,{number:'PRIORITY-DATE-VALIDATION',taxRate:'0'});const list=await verifiedPriorityList(f),database=allTablesFingerprint(f.service);
  const flow=f.service.read(f.admin,COMPANY,'cash-flow',{asOf:list.asOf,referenceDate:list.referenceDate,horizonEnd}),sourceHash=snapshotHash(list),flowHash=snapshotHash(flow);
  const maximumFilter=deriveCollectionPriorityView(list,flow,{minimumRemaining:'9'.repeat(256)});
  assert.equal(maximumFilter.filters.minimumRemaining,'9'.repeat(256)+'.00');assert.equal(maximumFilter.visibleCount,0);assert.equal(maximumFilter.visibleRemaining,'0.00');
  assert.deepEqual([maximumFilter.eligibleCount,maximumFilter.eligibleRemaining,maximumFilter.planCount,maximumFilter.planRemaining],[1,'1000.00',1,'1000.00']);
  assert.throws(()=>deriveCollectionPriorityView(list,flow,{minimumRemaining:'9'.repeat(257)}),errorCode('VALIDATION'));
  assert.equal(snapshotHash(list),sourceHash);assert.equal(snapshotHash(flow),flowHash);
  for(const options of [undefined,null,[],{}, {horizonEnd:'2026-10-09'},{horizonEnd:'2027-10-12'},{horizonEnd:'2026-02-30'},{horizonEnd,extra:true}])assert.throws(()=>deriveCollectionPriorities(list,options),errorCode('VALIDATION'));
  assert.deepEqual(deriveCollectionPriorities(list,{horizonEnd,filters:undefined}),derive(list));
  const maximum=deriveCollectionPriorities(list,{horizonEnd:'2027-10-11'});assert.equal(maximum.horizonEnd,'2027-10-11');assert.equal(allTablesFingerprint(f.service),database);
});

test('malformed or unselected settlement rows fail closed instead of producing a partial or empty successful priority panel',async t=>{
  const f=await priorityFixture(t);priorityCohort(f);cashflowDocument(f,{kind:'purchase',number:'PRIORITY-HIDDEN-BUY',net:'25',taxRate:'0'});const list=await verifiedPriorityList(f),inputHash=snapshotHash(list),database=allTablesFingerprint(f.service);
  const mutations=[value=>{value.rows.find(row=>row.kind==='purchase').dueDate='2026-02-30';},value=>{value.rows[0].outstanding='-0.00';},value=>{value.rows[0].overdueDays++;},value=>{value.rows[0].sourceRefs=[];},value=>{value.rows[0].documentId=value.rows[1].documentId;},value=>{value.rows[0].partyName='bad\u0000label';},value=>{value.rows[0].reversalJournalId='future-inverse';value.rows[0].reversalDate='2026-10-04';},value=>{value.totals.receivables='2874.99';},value=>{value.sourceSnapshot.asOf='2026-10-02';},value=>{value.currency='USD';},value=>{value.ruleVersion='unknown';},value=>{value.rows.push(null);},value=>{value.unknown='ignored';}];
  for(const mutate of mutations){const malformed=clone(list);mutate(malformed);assert.throws(()=>derive(malformed,{partyId:'synthetic-absent-party'}),errorCode('INVALID_RESPONSE'));}
  let getterCalls=0;const unsafe=clone(list);Object.defineProperty(unsafe,'companyId',{enumerable:true,get(){getterCalls++;return COMPANY;}});assert.throws(()=>derive(unsafe),errorCode('INVALID_RESPONSE'));assert.equal(getterCalls,0);
  const empty=await verifiedPriorityList(f,{asOf:'1900-01-01',referenceDate:'1900-01-01'});assert.equal(deriveCollectionPriorities(empty,{horizonEnd:'1900-01-01'}).visibleCount,0);
  assert.equal(snapshotHash(list),inputHash);assert.equal(allTablesFingerprint(f.service),database);
});

test('a coherently rehashed payment omission is rejected by independent native validation before the local priority projection runs',async t=>{
  const f=await priorityFixture(t),sale=cashflowDocument(f,{number:'PRIORITY-NATIVE-OMISSION'}),receipt=cashflowPayment(f,sale,{amount:'400',number:'PRIORITY-NATIVE-IN'});
  const asOf='2026-10-03',referenceDate='2026-10-03',list=await verifiedPriorityList(f,{asOf,referenceDate}),witness=priorityWitness(f,asOf),database=allTablesFingerprint(f.service);
  const corrupted=clone(list);corrupted.sourceSnapshot.payments=corrupted.sourceSnapshot.payments.filter(source=>source.id!==receipt.id);
  const row=corrupted.rows.find(row=>row.documentId===sale.id);row.paidAmount='0.00';row.outstanding='1200.00';row.sourceRefs=row.sourceRefs.filter(source=>source.sourceId!==receipt.id);corrupted.totals.receivables='1200.00';
  const {snapshotId,generatedAt,...body}=corrupted;corrupted.snapshotId=snapshotHash(body);assert.notEqual(corrupted.snapshotId,snapshotId);assert.ok(corrupted.sourceSnapshot.ledger.rows.some(row=>row.sourceId===receipt.id));
  let projections=0;const validateAndProject=async candidate=>{const validated=await validateCashflowOutcome(`/api/companies/${COMPANY}/settlement-list?`+new URLSearchParams({asOf,referenceDate}),candidate,{expectedCashflowSources:witness});projections++;return derive(validated);};
  await assert.rejects(validateAndProject(corrupted),errorCode('INVALID_RESPONSE'));assert.equal(projections,0);
  const recovered=await validateAndProject(list);assert.equal(recovered.visibleRemaining,'800.00');assert.equal(projections,1);assert.equal(allTablesFingerprint(f.service),database);
});
