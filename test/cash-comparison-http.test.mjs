import test from 'node:test';
import assert from 'node:assert/strict';
import { comparisonHttpFixture, actualComparisonHttpSetup, comparisonPath, compareParams, cashflowCounts,
  financialFingerprint, assertComparisonHash, errorEnvelope, COMPANY } from './cash-comparison-helpers.mjs';

test('actual comparison HTTP binds both dated snapshots and neutral transfer source identities for admin, accountant and viewer without writes', async t => {
  const f=await comparisonHttpFixture(t), admin=await f.login(), accountant=await f.login('accountant@demo.local'), viewer=await f.login('viewer@demo.local');
  const sources=await actualComparisonHttpSetup(f,admin), before=cashflowCounts(f.service), fingerprint=financialFingerprint(f.service);
  const path=comparisonPath(COMPANY,{...compareParams,actualAsOf:'2026-10-02',horizonEnd:'2026-10-04'});
  for(const session of [admin,accountant,viewer]) {
    const response=await f.request(path,{session});assert.equal(response.status,200,JSON.stringify(response.data));assertComparisonHash(response.data);
    const report=response.data;assert.equal(report.totals.plannedToDateNet,'0.00');assert.equal(report.totals.plannedHorizonNet,'600.00');assert.equal(report.totals.actualInflow,'400.00');assert.equal(report.totals.actualOutflow,'250.00');assert.equal(report.totals.actualNet,'150.00');assert.equal(report.totals.actualClosingBalance,'20150.00');assert.equal(report.totals.closingDifference,'150.00');assert.equal(report.totals.neutralEventCount,1);
    const neutral=report.events.find(row=>row.sourceId===sources.transfer.id);assert.ok(neutral);assert.equal(neutral.journalId,sources.transfer.journalId);assert.equal(neutral.cashRows.length,2);assert.equal(neutral.direction,'neutral');assert.equal(neutral.amount,'0.00');
    for(const [id,journalId]of [[sources.receipt.id,sources.receipt.journalId],[sources.payment.id,sources.payment.journalId],[sources.transfer.id,sources.transfer.journalId]]) {
      const journal=await f.request(`/api/companies/${COMPANY}/journals/${journalId}?asOf=2026-10-02`,{session});assert.equal(journal.status,200);assert.equal(journal.data.sourceId,id);
      assert.equal(journal.data.lines.reduce((n,row)=>n+BigInt(row.debit.replace('.','')),0n),journal.data.lines.reduce((n,row)=>n+BigInt(row.credit.replace('.','')),0n));
    }
    for(const bucket of report.buckets.filter(row=>!row.observed)){assert.equal(bucket.actualNet,null);assert.equal(bucket.actualClosingBalance,null);}
  }
  assert.deepEqual(cashflowCounts(f.service),before);assert.equal(financialFingerprint(f.service),fingerprint);assert.equal(f.service.verifyAll().ok,true);
});

test('comparison HTTP strictly rejects duplicate/unknown parameters, verbs and source suffixes; fresh session and membership boundaries cannot be bypassed', async t => {
  const f=await comparisonHttpFixture(t), admin=await f.login(), viewer=await f.login('viewer@demo.local'), outsider=await f.login('outsider@demo.local');
  await actualComparisonHttpSetup(f,admin,'NEGATIVE');const path=comparisonPath(), before=cashflowCounts(f.service), fingerprint=financialFingerprint(f.service);
  const bad=[path+'&asOf=2026-10-01',path+'&referenceDate=2026-10-02',path+'&unknown=1',comparisonPath(COMPANY,{asOf:'2026-10-01',actualAsOf:'2026-10-02'}),comparisonPath(COMPANY,{...compareParams,actualAsOf:'2026-09-30'}),comparisonPath(COMPANY,{...compareParams,horizonEnd:'2026-10-01'})];
  for(const url of bad)errorEnvelope(await f.request(url,{session:viewer}),400,'VALIDATION');
  errorEnvelope(await f.request(`/api/companies/${COMPANY}/cash-comparison/source?`+new URLSearchParams(compareParams),{session:viewer}),404,'NOT_FOUND');
  errorEnvelope(await f.request(path,{session:admin,method:'POST',body:{}}),405,'METHOD_NOT_ALLOWED');
  errorEnvelope(await f.request(path,{session:admin,method:'POST',body:{},csrf:'invalid'}),403,'CSRF_REJECTED');
  errorEnvelope(await f.request(path,{session:admin,method:'POST',body:{},origin:'https://foreign.example'}),403,'ORIGIN_REJECTED');
  errorEnvelope(await f.request(path,{session:outsider}),403,'COMPANY_FORBIDDEN');
  errorEnvelope(await f.request(comparisonPath('demo-company-2'),{session:viewer}),403,'COMPANY_FORBIDDEN');
  errorEnvelope(await f.request(path),401,'AUTH_REQUIRED');assert.deepEqual(cashflowCounts(f.service),before);assert.equal(financialFingerprint(f.service),fingerprint);
  const captured=f.service.getUser(viewer.user.id), user=f.service.accessRead(f.service.getUser('admin-user')).users.find(row=>row.id===viewer.user.id);
  const remove=await f.request(`/api/access/users/${user.id}/membership`,{session:admin,method:'POST',body:{companyId:COMPANY,granted:false,expectedRevision:user.revision,reason:'Synthetic comparison permission revoked'}});assert.equal(remove.status,201,JSON.stringify(remove.data));
  const revoked=cashflowCounts(f.service);errorEnvelope(await f.request(path,{session:viewer}),401,'AUTH_REQUIRED');
  assert.throws(()=>f.service.read(captured,COMPANY,'cash-comparison',compareParams),error=>{assert.equal(error.code,'UNAUTHENTICATED');assert.equal(error.status,401);return true;});
  const fresh=await f.login('viewer@demo.local');assert.deepEqual(fresh.user.companyIds,[]);errorEnvelope(await f.request(path,{session:fresh}),403,'COMPANY_FORBIDDEN');
  assert.deepEqual(cashflowCounts(f.service),revoked);assert.equal(f.service.verifyAll().ok,true);
});
