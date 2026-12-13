import assert from 'node:assert/strict';
import { runMatrix } from './support/matrix-browser.mjs';

// Only the remaining local option branches and cash-kind read ownership;
// already accepted async party/report/global-date checks are not repeated here.
await runMatrix('read-filter-options',async h=>{
 const {company,command,read,page,ui,dialog,expect,nav,fill,loaded,login,hold,requests,mark,setStage,fingerprint}=h;
 const c=company('local filter options'),partyA=command(c,'party.create',{code:'A',name:'Synthetic option customer A',kind:'customer'}),partyB=command(c,'party.create',{code:'B',name:'Synthetic option customer B',kind:'customer'}),supplier=command(c,'party.create',{code:'S',name:'Synthetic option supplier',kind:'supplier'}),bank=command(c,'cash-account.create',{name:'Synthetic option bank A',kind:'bank'}),bankB=command(c,'cash-account.create',{name:'Synthetic option bank B',kind:'bank'}),product=command(c,'product.create',{code:'P',name:'Synthetic option product',unit:'adet'});
 const sources={};
 const invoice=(label,amount,dueDate,extra={})=>{const s=command(c,'document.post',{kind:extra.kind??'sale',partyId:extra.partyId??partyA.id,number:'OPTIONS-'+label,date:'2026-10-01',dueDate,lines:[{...(extra.product?{productId:product.id}:{}),description:'Synthetic option source',quantity:extra.quantity??'1',unitPrice:amount,taxRate:'0'}]});sources[label]=read(c,'document',{id:s.id});return sources[label];};
 invoice('A','80','2026-10-14');invoice('B','160','2026-10-15',{partyId:partyB.id});invoice('C','30','2026-10-09');invoice('D','60','2026-10-10');invoice('O','40','2027-02-01');
 const settled=invoice('E','10','2026-10-15');command(c,'payment.post',{documentId:settled.id,cashAccountId:bank.id,date:'2026-10-02',amount:'10',number:'OPTIONS-E-PAID'});
 const reversed=invoice('R','10','2026-10-15');command(c,'document.reverse',{id:reversed.id,date:'2026-10-02',reason:'Synthetic option inverse'});
 const buy=invoice('SUPPLY','10','2026-10-15',{kind:'purchase',partyId:supplier.id,product:true,quantity:'2'});command(c,'stock.receipt.post',{documentId:buy.id,date:'2026-10-02',number:'OPTIONS-SUPPLY',lines:[{documentLineId:buy.lines[0].id,quantity:'2'}]});
 const credit=invoice('K','50','2026-10-15',{product:true,quantity:'2'});command(c,'payment.post',{documentId:credit.id,cashAccountId:bank.id,date:'2026-10-02',amount:'100',number:'OPTIONS-K-PAID'});const delivery=command(c,'stock.delivery.post',{documentId:credit.id,date:'2026-10-03',number:'OPTIONS-K-DELIVERY',lines:[{documentLineId:credit.lines[0].id,quantity:'1'}]});command(c,'stock.return.post',{deliveryId:delivery.id,date:'2026-10-04',number:'OPTIONS-K-RETURN',reason:'Synthetic option credit',lines:[{deliveryLineId:delivery.lines[0].id,quantity:'1'}]});
 await login();await nav('cashflow');const initial=fingerprint(),count=requests.length;
 const financialPosts=()=>requests.filter(r=>r.method==='POST'&&r.path.startsWith('/api/companies/')).length;assert.equal(financialPosts(),0);
 const form=ui('collection-priority-filter');
 const labels=ids=>Object.keys(sources).filter(k=>ids.includes(sources[k].id)).sort();
 const settlementIds=()=>page.locator('[data-testid^="settlement-row-"]').evaluateAll(es=>es.map(e=>e.getAttribute('data-testid').slice('settlement-row-'.length)));
 const priorityIds=()=>page.locator('[data-testid^="priority-row-"]').evaluateAll(es=>es.map(e=>e.dataset.documentId));
 const list=read(c,'settlement-list',{asOf:await ui('cashflow-as-of').inputValue(),referenceDate:await ui('cashflow-reference-date').inputValue()});
 for(const status of ['all','open','overdue','due','future','credit','settled','reversed']){
  setStage('settlement-filter/status-'+status);await ui('settlement-kind').selectOption('all');await ui('settlement-party').selectOption('all');await ui('settlement-status').selectOption(status);
  const expected=list.rows.filter(r=>status==='all'||(['overdue','due','future'].includes(status)?r.dueStatus:r.settlementStatus)===status).map(r=>r.documentId);
  assert.deepEqual(labels(await settlementIds()),labels(expected));assert.equal(requests.length,count);assert.equal(fingerprint(),initial);mark('settlement-filter/status-'+status,{expectedSourceLabels:labels(expected),noHttp:true,noWrites:true});
 }
 for(const [kind,party,expected]of [['sale',partyB,['B']],['purchase',supplier,['SUPPLY']]]){
  setStage('settlement-filter/kind-party-'+kind);await ui('settlement-status').selectOption('all');await ui('settlement-kind').selectOption(kind);await ui('settlement-party').selectOption(party.id);assert.deepEqual(labels(await settlementIds()),expected);assert.equal(requests.length,count);mark('settlement-filter/kind-party-'+kind,{noHttp:true,noWrites:true});
 }
 const options=[
  [{sort:'due-first'},['C','D','A','B']], [{sort:'amount-first'},['B','A','D','C']],
  ...[['all',['C','D','A','B']],['overdue',['C']],['due',['D']],['future',['A','B']]].map(([dueState,ids])=>[{dueState},ids]),
  ...[['plan',['C','D','A','B']],['outside',['O']],['all',['C','D','A','B','O']]].map(([horizonScope,ids])=>[{horizonScope},ids]),
  [{partyId:partyB.id},['B']], [{minimumRemaining:'80.00'},['A','B']], [{minimumRemaining:'80.01'},['B']]
 ];
 for(const [i,[values,expected]]of options.entries()){
  setStage('collection-priority-filter/option-'+i);await ui('priority-reset').click();await fill(form,values);await ui('priority-apply').click();const actual=await priorityIds();assert.deepEqual(actual,expected.map(k=>sources[k].id));assert.equal(requests.length,count);assert.equal(fingerprint(),initial);mark('collection-priority-filter/option-'+i,{fields:Object.keys(values),expectedSourceLabels:expected,noHttp:true,noWrites:true});
 }
 // The prior matrix tested party previews; cash previews have their own kind
 // selection/reset path and must not replace a newer party selection.
 for(const fault of [false,true]){
  setStage('reconciliation-filter/cash-old-'+(fault?'error':'success'));await nav('reconciliations');await ui('reconciliation-kind').selectOption('cash');await loaded();await fill(ui('reconciliation-filter'),{targetId:bankB.id,asOf:'2026-10-05'});
  const held=await hold(u=>u.pathname.endsWith('/reconciliation-preview')&&u.searchParams.get('kind')==='cash'&&u.searchParams.get('targetId')===bankB.id&&u.searchParams.get('asOf')==='2026-10-05',{fault});await ui('reconciliation-preview-submit').click();await held.ready();await nav('reconciliations');await ui('reconciliation-kind').selectOption('party');await loaded();await fill(ui('reconciliation-filter'),{targetId:partyA.id,asOf:'2026-10-06'});await ui('reconciliation-preview-submit').click();await loaded();const html=await ui('main-content').innerHTML();held.release();await held.settled();await page.evaluate(()=>new Promise(done=>setTimeout(done,80)));assert.equal(await ui('main-content').innerHTML(),html);await expect(ui('reconciliation-kind')).toHaveValue('party');await expect(ui('reconciliation-target')).toHaveValue(partyA.id);assert.equal(await dialog.isVisible(),false);assert.equal(fingerprint(),initial);await held.dispose();mark('reconciliation-filter/cash-old-'+(fault?'error':'success'),{noWrites:true});
 }
 setStage('reconciliation-filter/cash-current-recovery');await nav('reconciliations');await ui('reconciliation-kind').selectOption('cash');await loaded();await fill(ui('reconciliation-filter'),{targetId:bank.id,asOf:'2026-10-05'});const held=await hold(u=>u.pathname.endsWith('/reconciliation-preview')&&u.searchParams.get('kind')==='cash'&&u.searchParams.get('targetId')===bank.id&&u.searchParams.get('asOf')==='2026-10-05',{fault:true});await ui('reconciliation-preview-submit').click();await held.ready();held.release();await held.settled();await held.dispose();await ui('retry-load').waitFor();await ui('retry-load').click();await loaded();await expect(ui('reconciliation-kind')).toHaveValue('cash');await expect(ui('reconciliation-target')).toHaveValue(bank.id);assert.equal(fingerprint(),initial);mark('reconciliation-filter/cash-current-read-recovery',{noWrites:true});
 assert.equal(financialPosts(),0);h.result.financialMutationPosts=0;h.result.completePersistedFinancialRowsUnchanged=true;
});
