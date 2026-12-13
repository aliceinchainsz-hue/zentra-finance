import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { stockHttpFixture, reconciliationCounts } from './reconciliation-helpers.mjs';
import { heldBodyRequest } from './access-helpers.mjs';

const C='/api/companies/demo-company';
function error(result,code,status=409){assert.equal(result.status,status,JSON.stringify(result.data));assert.equal(result.data.error.code,code);assert.equal(typeof result.data.error.message,'string');}
async function preview(f,session,kind='cash',targetId='demo-bank',asOf='2026-10-03'){
  const result=await f.request(`${C}/reconciliation-preview?${new URLSearchParams({kind,targetId,asOf})}`,{session});assert.equal(result.status,200,JSON.stringify(result.data));return result.data;
}
const body=p=>({kind:p.kind,targetId:p.targetId,asOf:p.asOf,declaredBalance:p.balance,expectedSnapshot:p.sourceDigest,reason:'Synthetic actual HTTP reconciliation'});
async function create(f,session,p,key=randomUUID()){
  const result=await f.request(`${C}/reconciliations`,{session,method:'POST',key,body:body(p)});assert.equal(result.status,201,JSON.stringify(result.data));return result.data;
}

test('actual HTTP reconciles signed supplier debt with original sources, while role, company, Origin, CSRF and strict URL scope reject without source changes',async t=>{
  const f=await stockHttpFixture(t),admin=await f.login(),viewer=await f.login('viewer@demo.local'),outsider=await f.login('outsider@demo.local');
  const sourceNumber='RECON-HTTP-BUY\t"İade" 😀\r\nPreserved source';
  const buy=await f.request(`${C}/documents`,{session:admin,method:'POST',body:{kind:'purchase',number:sourceNumber,partyId:'demo-supplier',date:'2026-10-01',dueDate:'2026-10-31',lines:[{description:'Synthetic supplier\tstatement\r\nPreserved description',quantity:'1',unitPrice:'500',taxRate:'20'}]}});
  assert.equal(buy.status,201);const paid=await f.request(`${C}/payments`,{session:admin,method:'POST',body:{documentId:buy.data.id,cashAccountId:'demo-bank',date:'2026-10-02',amount:'250',number:'RECON-HTTP-PAID'}});assert.equal(paid.status,201);
  const p=await preview(f,viewer,'party','demo-supplier');assert.equal(p.balance,'-350.00');assert.deepEqual(p.rows.map(row=>row.sourceId).sort(),[buy.data.id,paid.data.id].sort());
  assert.ok(p.rows.find(row=>row.sourceId===buy.data.id).description.endsWith(sourceNumber),'HTTP and stored source snapshot preserve legal TAB/CRLF/quotes/Unicode exactly');
  const humanReason='Synthetic\tHTTP "beyan" 😀\r\nPreserved manual reason';
  const created=await f.request(`${C}/reconciliations`,{session:admin,method:'POST',body:{...body(p),reason:humanReason}});assert.equal(created.status,201,JSON.stringify(created.data));
  const record=created.data,counts=reconciliationCounts(f.service);assert.equal(record.reason,humanReason);
  async function rejected(url,opts,code,status){error(await f.request(url,opts),code,status);assert.deepEqual(reconciliationCounts(f.service),counts);}
  await rejected(`${C}/reconciliations`,{session:viewer,method:'POST',body:body(p)},'FORBIDDEN',403);
  for(const action of ['confirm','void'])await rejected(`${C}/reconciliations/${record.id}/${action}`,{session:viewer,method:'POST',body:{reason:'Synthetic role rejected',expectedSnapshot:record.sourceDigest}},'FORBIDDEN',403);
  await rejected(`${C}/reconciliations/${record.id}`,{session:outsider},'COMPANY_FORBIDDEN',403);
  await rejected('/api/companies/demo-company-2/reconciliations/'+record.id,{session:admin},'NOT_FOUND',404);
  await rejected('/api/companies/demo-company-2/reconciliation-preview?kind=party&targetId=demo-supplier&asOf=2026-10-03',{session:admin},'NOT_FOUND',404);
  await rejected(`${C}/reconciliations/${record.id}/confirm`,{session:admin,method:'POST',body:{reason:'Synthetic wrong csrf',expectedSnapshot:record.sourceDigest},csrf:'invalid'},'CSRF_REJECTED',403);
  await rejected(`${C}/reconciliations/${record.id}/confirm`,{session:admin,method:'POST',body:{reason:'Synthetic wrong origin',expectedSnapshot:record.sourceDigest},origin:'http://invalid.test'},'ORIGIN_REJECTED',403);
  for(const query of ['kind=party&kind=cash&targetId=demo-supplier&asOf=2026-10-03','kind=party&targetId=demo-supplier&asOf=2026-10-03&unexpected=1'])
    await rejected(`${C}/reconciliation-preview?${query}`,{session:admin},'VALIDATION',400);
  for(const url of [`${C}/reconciliations?x=1`,`${C}/reconciliations/${record.id}?asOf=2026-10-03`])await rejected(url,{session:admin},'VALIDATION',400);
  for(const [url,input] of [
    [`${C}/reconciliations?asOf=1900-01-01`,body(p)],
    [`${C}/reconciliations/${record.id}/confirm?targetId=other`,{reason:'Synthetic query scope',expectedSnapshot:record.sourceDigest}],
    [`${C}/reconciliations/${record.id}/void?x=1&x=2`,{reason:'Synthetic duplicate query'}],
  ])await rejected(url,{session:admin,method:'POST',body:input},'VALIDATION',400);
  for(const action of ['confirm','void'])await rejected(`${C}/reconciliations/${record.id}/${action}`,{session:admin,method:'POST',body:{id:'wrong-id',reason:'Synthetic mismatched URL',expectedSnapshot:record.sourceDigest}},'INVALID_PATH',400);
  const confirmed=await f.request(`${C}/reconciliations/${record.id}/confirm`,{session:admin,method:'POST',body:{reason:'Synthetic HTTP proof',expectedSnapshot:record.sourceDigest}});
  assert.equal(confirmed.status,201,JSON.stringify(confirmed.data));assert.equal(confirmed.data.reconciliation.status,'confirmed');
  const detail=await f.request(`${C}/reconciliations/${record.id}`,{session:viewer});assert.equal(detail.status,200);assert.equal(detail.data.freshness.isCurrent,true);assert.deepEqual(detail.data.sourceSnapshot,p.sourceSnapshot);
  assert.equal(f.service.verifyAll().ok,true);
});

test('parallel real HTTP requests keep one source and receipt; historical retry after void never recreates an active reconciliation',async t=>{
  const f=await stockHttpFixture(t),session=await f.login(),p=await preview(f,session),input=body(p),key=randomUUID();
  const pair=await Promise.all([f.request(`${C}/reconciliations`,{session,method:'POST',body:input,key}),f.request(`${C}/reconciliations`,{session,method:'POST',body:input,key})]);
  pair.forEach(result=>assert.equal(result.status,201,JSON.stringify(result.data)));assert.deepEqual(pair[0].data,pair[1].data);
  const id=pair[0].data.id;assert.equal(f.service.db.prepare('SELECT COUNT(*) AS n FROM reconciliations').get().n,1);
  const counts=reconciliationCounts(f.service);error(await f.request(`${C}/reconciliations`,{session,method:'POST',body:{...input,declaredBalance:'19999.00'},key}),'IDEMPOTENCY_CONFLICT');assert.deepEqual(reconciliationCounts(f.service),counts);
  const confirmKey=randomUUID(),confirmInput={reason:'Synthetic repeated confirm',expectedSnapshot:p.sourceDigest};
  const confirmed=await f.request(`${C}/reconciliations/${id}/confirm`,{session,method:'POST',body:confirmInput,key:confirmKey});assert.equal(confirmed.status,201);
  const withdrawn=await f.request(`${C}/reconciliations/${id}/void`,{session,method:'POST',body:{reason:'Synthetic terminal withdrawal'}});assert.equal(withdrawn.status,201);assert.equal(withdrawn.data.reconciliation.status,'void');
  const after=reconciliationCounts(f.service),cached=await f.request(`${C}/reconciliations/${id}/confirm`,{session,method:'POST',body:confirmInput,key:confirmKey});assert.deepEqual(cached.data,confirmed.data);assert.equal(cached.status,201);assert.deepEqual(reconciliationCounts(f.service),after);
  const current=await f.request(`${C}/reconciliations/${id}`,{session});assert.equal(current.data.status,'void');
  const races=await Promise.all([f.request(`${C}/reconciliations`,{session,method:'POST',body:input}),f.request(`${C}/reconciliations`,{session,method:'POST',body:input})]);
  assert.equal(races.filter(result=>result.status===201).length,1);error(races.find(result=>result.status!==201),'ACTIVE_RECONCILIATION');
  assert.equal(f.service.db.prepare('SELECT COUNT(*) AS n FROM reconciliations').get().n,2);assert.equal(f.service.verifyAll().ok,true);
});

test('actual reviewed-close HTTP gate binds current period-end evidence, rejects arbitrary queries and stale readiness, and has no financial posting effect',async t=>{
  const f=await stockHttpFixture(t),admin=await f.login(),accountant=await f.login('accountant@demo.local');
  const periods=await f.request(`${C}/periods`,{session:admin}),period=periods.data.find(item=>item.status==='open'),url=`${C}/periods/${period.id}`;
  const first=await f.request(url+'/readiness',{session:admin});assert.equal(first.status,200);assert.equal(first.data.ready,false);assert.deepEqual(first.data.requirements.map(item=>[item.kind,item.targetId,item.ledgerBalance]),[['cash','demo-bank','20000.00']]);
  const before=reconciliationCounts(f.service);error(await f.request(url+'/close',{session:admin,method:'POST',body:{}}),'REVIEW_REQUIRED');
  for(const request of [
    {url:url+'/readiness?x=1',method:'GET'},
    {url:url+'/review-close?anything=1',method:'POST',body:{reason:'Synthetic invalid query',expectedSnapshot:first.data.snapshotId}},
  ])error(await f.request(request.url,{session:admin,...request}),'VALIDATION',400);
  error(await f.request(url+'/review-close',{session:admin,method:'POST',body:{id:'other',reason:'Synthetic wrong period',expectedSnapshot:first.data.snapshotId}}),'INVALID_PATH',400);
  error(await f.request(url+'/review-close',{session:accountant,method:'POST',body:{reason:'Synthetic accountant denied',expectedSnapshot:first.data.snapshotId}}),'FORBIDDEN',403);
  error(await f.request(url+'/review-close',{session:admin,method:'POST',body:{reason:'Synthetic incomplete period review',expectedSnapshot:first.data.snapshotId}}),'PERIOD_NOT_READY');assert.deepEqual(reconciliationCounts(f.service),before);
  const p=await preview(f,admin,'cash','demo-bank',period.end),record=await create(f,admin,p);
  const result=await f.request(`${C}/reconciliations/${record.id}/confirm`,{session:accountant,method:'POST',body:{reason:'Synthetic permitted accountant review',expectedSnapshot:record.sourceDigest}});assert.equal(result.status,201);
  const ready=await f.request(url+'/readiness',{session:admin});assert.equal(ready.data.ready,true);assert.deepEqual(ready.data.blockers,[]);
  error(await f.request(url+'/review-close',{session:admin,method:'POST',body:{reason:'Synthetic outdated readiness',expectedSnapshot:first.data.snapshotId}}),'PERIOD_REVIEW_STALE');
  const financialBefore=Object.fromEntries(['journals','journal_lines','payments','documents'].map(table=>[table,reconciliationCounts(f.service)[table]]));
  const key=randomUUID(),input={reason:'Synthetic completed HTTP closing review',expectedSnapshot:ready.data.snapshotId};
  const close=await f.request(url+'/review-close',{session:admin,method:'POST',body:input,key});assert.equal(close.status,201,JSON.stringify(close.data));assert.equal(close.data.status,'closed');assert.equal(close.data.review.readinessDigest,ready.data.snapshotId);
  assert.deepEqual((await f.request(url+'/review-close',{session:admin,method:'POST',body:input,key})).data,close.data);
  assert.deepEqual(Object.fromEntries(Object.keys(financialBefore).map(table=>[table,reconciliationCounts(f.service)[table]])),financialBefore);
  assert.equal(f.service.db.prepare('SELECT COUNT(*) AS n FROM period_close_reviews').get().n,1);assert.equal(f.service.verifyAll().ok,true);
});

test('held HTTP body loses captured session authority before source or cache mutation when its account epoch is revoked',async t=>{
  const f=await stockHttpFixture(t),session=await f.login('accountant@demo.local'),p=await preview(f,session),pending=heldBodyRequest(f,session,`${C}/reconciliations`,body(p));
  try{
    await pending.authenticated;const actor=f.service.getUser('admin-user'),target=f.service.accessRead(actor).users.find(user=>user.id==='accountant-user');
    f.service.accessCommand(actor,'user.sessions.revoke',{id:target.id,expectedRevision:target.revision,reason:'Synthetic held-body authority boundary'},randomUUID());
    const before=reconciliationCounts(f.service);pending.release();error(await pending.response,'UNAUTHENTICATED',401);assert.deepEqual(reconciliationCounts(f.service),before);
    error(await f.request(`${C}/reconciliations`,{session}),'AUTH_REQUIRED',401);
    const fresh=await f.login('accountant@demo.local'),created=await create(f,fresh,p);assert.equal(created.createdBy,target.id);assert.equal(f.service.verifyAll().ok,true);
  }finally{pending.cleanup();}
});
