import test from 'node:test';
import assert from 'node:assert/strict';
import { CASH_COMPARISON_TRANSPORT,decodeCashComparisonGraph,CASH_COMPARISON_GRAPH_MAX_BYTES } from '../public/cash-comparison-graph.mjs';
import { validateCashComparisonOutcome } from '../public/cash-comparison-ui.mjs';
import { comparisonHttpFixture,actualComparisonHttpSetup,comparisonPath,compareParams,nativeComparisonWitness,financialFingerprint,assertComparisonHash,errorEnvelope,COMPANY } from './cash-comparison-helpers.mjs';

const path=comparisonPath(COMPANY,{...compareParams,transport:CASH_COMPARISON_TRANSPORT});
test('real HTTP graph is explicit, byte bounded and source complete for all authorized read roles while legacy v1 remains unchanged',async t=>{
  const f=await comparisonHttpFixture(t),admin=await f.login(),accountant=await f.login('accountant@demo.local'),viewer=await f.login('viewer@demo.local');await actualComparisonHttpSetup(f,admin,'GRAPH-HTTP');
  const witness=nativeComparisonWitness(f),before=financialFingerprint(f.service),legacy=await f.request(comparisonPath(),{session:admin});assert.equal(legacy.status,200);assertComparisonHash(legacy.data);
  for(const session of [admin,accountant,viewer]){
    const response=await f.request(path,{session});assert.equal(response.status,200,JSON.stringify(response.data));assert.ok(Buffer.byteLength(JSON.stringify(response.data))<=CASH_COMPARISON_GRAPH_MAX_BYTES);
    const view=decodeCashComparisonGraph(response.data);assert.deepEqual(view.totals,legacy.data.totals);assert.equal(view.events.length,legacy.data.events.length);assert.equal(view.actual.sourceSnapshot.ledger.rows.length,legacy.data.actual.sourceSnapshot.ledger.rows.length);
    await validateCashComparisonOutcome(path,response.data,{method:'GET',expectedActor:f.service.getUser(session.user.id),expectedComparisonSources:witness});
  }
  assert.equal(financialFingerprint(f.service),before);assert.equal(f.service.verifyAll().ok,true);
});

test('real graph route rejects unknown or duplicate transport and parameters, unsafe verbs, suffixes and fresh unauthorized sessions',async t=>{
  const f=await comparisonHttpFixture(t),admin=await f.login(),viewer=await f.login('viewer@demo.local'),outsider=await f.login('outsider@demo.local');await actualComparisonHttpSetup(f,admin,'GRAPH-HTTP-DENIAL');const before=financialFingerprint(f.service);
  for(const target of [path+'&transport='+CASH_COMPARISON_TRANSPORT,path+'&unknown=1',path.replace('source-graph-v2','source-graph-v1'),path.replace('source-graph-v2',''),path+'&asOf=2026-10-01'])errorEnvelope(await f.request(target,{session:viewer}),400,'VALIDATION');
  errorEnvelope(await f.request(path,{session:viewer,method:'POST',body:{}}),405,'METHOD_NOT_ALLOWED');errorEnvelope(await f.request(path.replace('/cash-comparison?','/cash-comparison/source?'),{session:viewer}),404,'NOT_FOUND');
  errorEnvelope(await f.request(path,{session:outsider}),403,'COMPANY_FORBIDDEN');errorEnvelope(await f.request(path),401,'AUTH_REQUIRED');assert.equal(financialFingerprint(f.service),before);
});
