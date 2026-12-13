import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createContext, runInContext } from 'node:vm';
import { cashflowDates, validateCashflowPair } from '../public/cashflow-ui.mjs';

const appSource=readFileSync(new URL('../public/app.mjs',import.meta.url),'utf8');
function productionSection(start,end) {
  const first=appSource.indexOf(start),last=appSource.indexOf(end,first);
  assert.ok(first>=0&&last>first,'The production request functions must be present.');
  return appSource.slice(first,last);
}
// Execute the actual application functions with controlled asynchronous HTTP
// outcomes. No DOM, copied loader implementation, synthetic clock or database.
const productionFunctions=[
  productionSection('const sessionContext =','function sessionBoundary('),
  productionSection('const viewContext =','const scopeLabel ='),
  productionSection('function cancelCashflowReads()','function clearCashflow('),
  productionSection('const sameCashflowSelection=','function showSettlement('),
].join('\n');
function deferred() {
  let resolve,reject;
  const promise=new Promise((yes,no)=>{resolve=yes;reject=no;});
  return {promise,resolve,reject};
}
function harness({asOf='2026-12-31'}={}) {
  const state={companyId:'demo-company',asOf,epoch:1,sessionGeneration:1,session:{user:{id:'admin-user'}}},
    context={companyId:state.companyId,asOf,epoch:state.epoch,sessionGeneration:state.sessionGeneration,userId:'admin-user'},
    cashflowState={referenceDate:'2026-12-31',horizonEnd:'2027-03-31',dates:null,list:null,flow:null,selectionEpoch:3,requests:new Set()},
    data={'cash-accounts':[{id:'synthetic-bank',balance:'1.00'}],documents:[]},
    calls=[],events=[],priority=[],validations=[],started=Array.from({length:3},deferred);
  let active=0,maximumActive=0;
  const sandbox=createContext({
    state,cashflowState,AbortController,URL,URLSearchParams,location:{origin:'http://localhost'},
    cashflowDates,today:()=> '2026-12-31',
    validateCashflowPair(list,flow){events.push('validate');validations.push([list,flow]);return validateCashflowPair(list,flow);},
    setPrioritySource(...args){events.push('publish');priority.push(args);},
    api(path,options){
      const resource=new URL(path,'http://localhost').pathname.split('/').at(-1),response=deferred(),call={path,options,resource,response};
      calls.push(call);events.push('start:'+resource);active++;maximumActive=Math.max(maximumActive,active);started[calls.length-1].resolve(call);
      // A late response can survive abort at the server. Production cashflowRead
      // must reject it using the actual signal and captured selection boundary.
      return response.promise.finally(()=>{active--;events.push('finish:'+resource);});
    },
  });
  runInContext(productionFunctions,sandbox,{filename:'public/app.mjs cashflow request functions'});
  const load=runInContext('loadCashflowView',sandbox),cancel=runInContext('cancelCashflowReads',sandbox),
    row={documentId:'synthetic-document',number:'SYN-1',kind:'sale',partyId:'synthetic-party',partyName:'Synthetic party',journalId:'synthetic-journal'},
    scope={companyId:context.companyId,asOf:'2026-12-31',referenceDate:'2026-12-31',sourceSnapshot:{journalIds:['synthetic-journal']}},
    list={...scope,rows:[row]},flow={...scope,scheduledRows:[{...row}],unscheduledCredits:[]};
  return {state,context,cashflowState,data,calls,events,priority,validations,started,list,flow,load:()=>load(context,data),cancel,maximumActive:()=>maximumActive};
}
function unpublished(h) {
  assert.equal(h.cashflowState.list,null);assert.equal(h.cashflowState.flow,null);assert.equal(h.cashflowState.dates,null);
  assert.equal(h.priority.length,0);assert.equal(h.cashflowState.requests.size,0);
}

test('actual cashflow loader starts the second report only after the first completes and publishes the validated pair',async()=>{
  const h=harness(),loading=h.load();
  assert.deepEqual(h.calls.map(call=>call.resource),['settlement-list']);assert.equal(h.maximumActive(),1);
  assert.equal(h.cashflowState.list,null);assert.equal(h.validations.length,0);
  h.calls[0].response.resolve(h.list);const second=await h.started[1].promise;
  assert.equal(second.resource,'cash-flow');assert.equal(h.maximumActive(),1);assert.equal(h.cashflowState.list,null);
  assert.strictEqual(second.options.expectedCashflowSources,h.calls[0].options.expectedCashflowSources);
  assert.strictEqual(second.options.expectedCashflowSources['cash-accounts'],h.data['cash-accounts']);
  assert.equal(new URL(second.path,'http://localhost').searchParams.get('horizonEnd'),'2027-03-31');
  second.response.resolve(h.flow);assert.equal(await loading,true);
  assert.deepEqual(h.events,['start:settlement-list','finish:settlement-list','start:cash-flow','finish:cash-flow','validate','publish']);
  assert.strictEqual(h.cashflowState.list,h.list);assert.strictEqual(h.cashflowState.flow,h.flow);
  assert.equal(h.validations.length,1);assert.equal(h.priority.length,1);assert.equal(h.cashflowState.requests.size,0);
});

test('cutoff-specific cash accounts complete before either financial report and all three requests stay sequential',async()=>{
  const h=harness({asOf:null}),loading=h.load(),cashAccounts=[{id:'synthetic-cutoff-bank',balance:'2.00'}];
  assert.deepEqual(h.calls.map(call=>call.resource),['cash-accounts']);
  assert.equal(new URL(h.calls[0].path,'http://localhost').searchParams.get('asOf'),'2026-12-31');
  h.calls[0].response.resolve(cashAccounts);const first=await h.started[1].promise;
  assert.equal(first.resource,'settlement-list');assert.strictEqual(first.options.expectedCashflowSources['cash-accounts'],cashAccounts);
  first.response.resolve(h.list);const second=await h.started[2].promise;assert.equal(second.resource,'cash-flow');
  second.response.resolve(h.flow);assert.equal(await loading,true);assert.equal(h.maximumActive(),1);
});

test('selection and session boundaries reject a late first response without starting another report',async t=>{
  for(const [label,change]of [
    ['selection',h=>h.cashflowState.selectionEpoch++],['company',h=>h.state.companyId='another-company'],
    ['date',h=>h.state.asOf='2026-12-30'],['view',h=>h.state.epoch++],['session',h=>h.state.sessionGeneration++],
  ])await t.test(label,async()=>{
    const h=harness(),loading=h.load(),rejected=assert.rejects(loading,error=>error.code==='CANCELLED_SESSION');
    change(h);h.calls[0].response.resolve(h.list);await rejected;
    assert.deepEqual(h.calls.map(call=>call.resource),['settlement-list']);assert.equal(h.validations.length,0);unpublished(h);
  });
});

test('selection changed after cashflowRead accepts the first response is checked again before the second request starts',async()=>{
  const h=harness(),loading=h.load();
  // The first response check reads companyId, then returns the accepted report.
  // Queue a real microtask in that gap before the awaiting loader resumes.
  Object.defineProperty(h.state,'companyId',{configurable:true,get(){queueMicrotask(()=>h.cashflowState.selectionEpoch++);return h.context.companyId;}});
  h.calls[0].response.resolve(h.list);assert.equal(await loading,false);
  assert.deepEqual(h.calls.map(call=>call.resource),['settlement-list']);assert.equal(h.validations.length,0);unpublished(h);
});

test('actual cancellation aborts the first request and rejects even its late successful response',async()=>{
  const h=harness(),loading=h.load(),rejected=assert.rejects(loading,error=>error.code==='CANCELLED_SESSION');
  h.cancel();assert.equal(h.calls[0].options.signal.aborted,true);h.calls[0].response.resolve(h.list);await rejected;
  assert.deepEqual(h.calls.map(call=>call.resource),['settlement-list']);assert.equal(h.validations.length,0);unpublished(h);
});

test('either request failure preserves the original error and never publishes a partial report pair',async t=>{
  for(const failSecond of [false,true])await t.test(failSecond?'second report':'first report',async()=>{
    const h=harness(),failure=Object.assign(new Error('Synthetic HTTP report failure'),{status:413,code:'CASHFLOW_SOURCE_TOO_LARGE'}),
      loading=h.load(),rejected=assert.rejects(loading,error=>error===failure);
    let target=h.calls[0];if(failSecond){target.response.resolve(h.list);target=await h.started[1].promise;}
    target.response.reject(failure);await rejected;assert.equal(h.calls.length,failSecond?2:1);
    assert.equal(h.validations.length,0);assert.equal(h.maximumActive(),1);unpublished(h);
  });
});

test('the final native pair validator rejects mismatched financial sources before state or priority publication',async()=>{
  const h=harness(),loading=h.load(),rejected=assert.rejects(loading,error=>error.code==='INVALID_RESPONSE');
  h.calls[0].response.resolve(h.list);const second=await h.started[1].promise;
  second.response.resolve({...h.flow,sourceSnapshot:{journalIds:['foreign-source']}});await rejected;
  assert.equal(h.calls.length,2);assert.equal(h.validations.length,1);assert.equal(h.maximumActive(),1);unpublished(h);
});
