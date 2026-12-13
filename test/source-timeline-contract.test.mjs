import test from 'node:test';
import assert from 'node:assert/strict';
import {FinanceService} from './support/fixture-service.mjs';
import {containsSourceSnapshotReference} from '../src/core/source-snapshot-contract.mjs';

test('default source timeline preserves original control DTO while financial verification skips unrelated recipe expansion',()=>{
 const service=new FinanceService(':memory:');try{
  service.seedDemo();const admin=service.getUser('admin-user'),company='demo-company',period=service.read(admin,company,'periods')[0],asOf=period.end;
  service.command(admin,company,'document.post',{kind:'sale',number:'TIMELINE-SOURCE',partyId:'demo-customer',date:period.start,dueDate:period.start,lines:[{description:'Synthetic timeline source',quantity:'1',unitPrice:'10.01',taxRate:'0'}]},'timeline-sale');
  const preview=service.read(admin,company,'reconciliation-preview',{kind:'party',targetId:'demo-customer',asOf});
  const receipt=service.command(admin,company,'reconciliation.create',{kind:'party',targetId:'demo-customer',asOf,declaredBalance:'10.01',expectedSnapshot:preview.sourceDigest,reason:'Synthetic timeline contract'},'timeline-recon');
  const full=service._sourceTimeline(company).find(row=>row.entity_id===receipt.id);assert.deepEqual(full.payload,receipt);assert.equal(containsSourceSnapshotReference(full.payload),false);
  const saved=service._materializeSourceValue;let calls=0;service._materializeSourceValue=function(...args){calls++;return saved.apply(this,args);};
  const raw=service._sourceTimeline(company,{materializeControls:false});assert.equal(calls,0);assert(containsSourceSnapshotReference(raw.find(row=>row.entity_id===receipt.id).payload));
  const document=raw.find(row=>row.action==='document.post');assert.equal(document.payload.total,'10.01');assert.equal(containsSourceSnapshotReference(document.payload),false);
  assert.deepEqual(service._verifyRefunds(company),[]);assert.deepEqual(service._verifyStock(company,{schemaVersion:8}),[]);assert.deepEqual(service._verifyOrders(company),[]);assert.equal(calls,0,'Financial source verifiers do not inflate unrelated control proof bodies');
  service._materializeSourceValue=saved;assert.equal(service.verifyAll().ok,true);
 }finally{service.close();}
});
