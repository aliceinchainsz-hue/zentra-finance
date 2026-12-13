import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { cashflowFixture, cashflowDocument, cashflowPayment, COMPANY, canonicalJson } from './cashflow-helpers.mjs';
import { validateCashflowOutcome } from '../public/cashflow-ui.mjs';

export { cashflowFixture as priorityFixture, cashflowDocument, cashflowPayment, COMPANY, canonicalJson };
export const clone = value => JSON.parse(JSON.stringify(value));
export const priorityDefaults = { sort:'due-first', dueState:'all', partyId:'all', minimumRemaining:'0.00', horizonScope:'plan' };
export const snapshotHash = value => createHash('sha256').update(canonicalJson(value)).digest('hex');
export function allTablesFingerprint(service) {
  const contents = Object.fromEntries(service.db.prepare("SELECT name FROM sqlite_schema WHERE type='table' ORDER BY name").all().map(({name}) => {
    const statement=service.db.prepare(`SELECT * FROM "${name.replaceAll('"','""')}" ORDER BY rowid`);statement.setReadBigInts(true);return[name,statement.all()];
  }));
  return createHash('sha256').update(JSON.stringify(contents,(_,value)=>typeof value==='bigint'?{integer:value.toString()}:value)).digest('hex');
}
export function priorityWitness(f,asOf,user=f.admin) {
  const read=(resource,params={})=>f.service.read(user,COMPANY,resource,params),params={asOf};
  return { companyId:COMPANY,asOf,cashAsOf:asOf,documents:read('documents',params),payments:read('payments',params),
    'stock-movements':read('stock-movements',params),refunds:read('refunds',params),parties:read('parties'),'cash-accounts':read('cash-accounts',params) };
}
export async function verifiedPriorityList(f,{asOf='2026-10-01',referenceDate='2026-10-10'}={},user=f.admin) {
  const value=f.service.read(user,COMPANY,'settlement-list',{asOf,referenceDate});
  return validateCashflowOutcome(`/api/companies/${COMPANY}/settlement-list?`+new URLSearchParams({asOf,referenceDate}),value,{expectedCashflowSources:priorityWitness(f,asOf,user)});
}
export function priorityCohort(f) {
  const party=f.command('party.create',{code:'PRIORITY-SECOND',name:'Sentetik "İkinci" 😀',kind:'customer'}),definitions=[
    ['A','150','2026-10-08','demo-customer'],['B','150','2026-10-08','demo-customer'],['C','100','2026-10-08','demo-customer'],
    ['D','1000','2026-10-09',party.id],['E','500','2026-10-10',party.id],['F','900','2026-10-11',party.id],['G','75','2026-10-12',party.id],
  ];
  const documents=Object.fromEntries(definitions.map(([letter,net,dueDate,partyId])=>[letter,cashflowDocument(f,{number:`PRIORITY-${letter}`,net,taxRate:'0',dueDate,partyId})]));
  return { party,documents,tied:[documents.A.id,documents.B.id].sort() };
}
export function assertPriorityContext(result,list,horizonEnd) {
  assert.deepEqual(Object.keys(result).sort(),['companyId','asOf','referenceDate','horizonEnd','currency','sourceSnapshotId','filters','eligibleCount','eligibleRemaining','planCount','planRemaining','outsideCount','outsideRemaining','visibleCount','visibleRemaining','rows'].sort());
  assert.equal(result.companyId,list.companyId);assert.equal(result.asOf,list.asOf);assert.equal(result.referenceDate,list.referenceDate);assert.equal(result.horizonEnd,horizonEnd);assert.equal(result.currency,'TRY');assert.equal(result.sourceSnapshotId,list.snapshotId);
  for(const[index,row]of result.rows.entries()) {assert.equal(row.position,index+1);assert.deepEqual(Object.keys(row).sort(),['position','documentId','number','partyId','partyName','date','dueDate','outstanding','dueStatus','overdueDays','withinHorizon'].sort());}
}
export function deeplyFreeze(value) { if(value!==null&&typeof value==='object'){for(const child of Object.values(value))deeplyFreeze(child);Object.freeze(value);}return value; }
