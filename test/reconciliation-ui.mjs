import assert from 'node:assert/strict';
import { randomUUID, createHash } from 'node:crypto';

export const reconciliationExpectedHttp=[{
  method:'POST',path:/^\/api\/companies\/demo-company\/periods\/[^/]+\/review-close$/,
  status:409,code:'PERIOD_REVIEW_STALE',label:'Visible stale reviewed-close rejection after a real additional invoice',
}];

// Every write, including the concurrent stale-close setup, originates in actual
// visible controls. Core reads and immutable SQL counts serve only as oracles.
export async function runReconciliationRegressions({page,origin,service,artifacts,mark,progress}){
  const reconciliationRegressions=[],companyId='demo-company',runId=randomUUID();
  const canonical=value=>value===null||typeof value!=='object'?JSON.stringify(value):Array.isArray(value)?'['+value.map(canonical).join(',')+']':'{'+Object.keys(value).sort().map(key=>JSON.stringify(key)+':'+canonical(value[key])).join(',')+'}';
  const ui=name=>page.locator(`[data-testid="${name}"], #${name}`).first(),dialog=page.locator('#detail-dialog');
  const actor=()=>service.getUser('admin-user'),read=(resource,params={})=>service.read(actor(),companyId,resource,params);
  const tableNames=['documents','document_lines','payments','refunds','transfers','journals','journal_lines'];
  const financialCounts=()=>Object.fromEntries(tableNames.map(table=>[table,service.db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get().n]));
  const sourceCounts=()=>Object.fromEntries(['reconciliations','reconciliation_events','period_close_reviews','audit','outbox','idempotency'].map(table=>[table,service.db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get().n]));
  const money=value=>String(value).replace('.',',').replace(/\B(?=(\d{3})+(?!\d))/g,'.');
  const displayCents=value=>BigInt(value.trim().replace(/\./g,'').replace(',','').replace(/[^\d-]/g,''));
  const requests=[],recordRequest=request=>{if(request.method()==='POST' && new URL(request.url()).pathname.startsWith('/api/companies/'))requests.push({path:new URL(request.url()).pathname,key:request.headers()['idempotency-key'],body:request.postDataJSON()});};
  page.on('request',recordRequest);
  async function until(predicate,label,timeout=10000){const deadline=Date.now()+timeout;while(Date.now()<deadline){if(await predicate())return;await new Promise(resolve=>setTimeout(resolve,30));}throw new Error(`Reconciliation UI timed out: ${label}`);}
  async function close(){if(await dialog.isVisible()){await ui('detail-close').click();await dialog.waitFor({state:'hidden'});}}
  async function nav(name){await close();await ui(`nav-${name}`).click();await page.locator('#content .loading').waitFor({state:'hidden'});await until(async()=>(await page.locator('#content').innerText()).length>50,`${name} loaded`);}
  async function fill(form,values){for(const[name,value]of Object.entries(values)){const field=form.locator(`[name="${name}"]`).first();if(await field.evaluate(e=>e.tagName==='SELECT'))await field.selectOption(value);else await field.fill(value);}}
  async function login(username){await ui('login-form').waitFor({state:'visible'});await until(async()=>await ui('login-submit').isEnabled()&&await ui('login-username').isEnabled()&&await ui('login-password').isEnabled(),'login editable');await ui('login-username').fill(username);await ui('login-password').fill('Demo-2026!');await ui('login-submit').click();await ui('overview').waitFor({state:'visible'});assert.equal(await ui('company-select').inputValue(),companyId);}
  async function logout(){await close();await page.locator('[data-action="logout"]').filter({visible:true}).first().click();await ui('login-form').waitFor({state:'visible'});await until(()=>ui('login-submit').isEnabled(),'logout settled');}
  async function invoice(kind,number,price,selectedPage=page,taxRate='20'){
    const locator=name=>selectedPage.locator(`[data-testid="${name}"], #${name}`).first();
    const modal=selectedPage.locator('#detail-dialog');if(await modal.isVisible())await locator('detail-close').click();
    await locator('nav-documents').click();await locator('document-form').waitFor({state:'visible'});
    await fill(locator('document-form'),{kind,number,partyId:kind==='sale'?'demo-customer':'demo-supplier',date:'2026-10-01',dueDate:'2026-10-31'});
    await fill(locator('document-form').locator('[data-line]').first(),{description:'Synthetic visible reconciliation source',quantity:'1',unitPrice:price,taxRate});
    await locator('document-submit').click();await modal.getByRole('heading',{name:number,exact:true}).waitFor({state:'visible'});
    const matches=read('documents').filter(item=>item.number===number);assert.equal(matches.length,1);const source=read('document',{id:matches[0].id});await locator('detail-close').click();return source;
  }
  async function payment(source,amount,number){await nav('payments');await ui('payment-tab-payments').click();await fill(ui('payment-form'),{documentId:source.id,cashAccountId:'demo-bank',date:'2026-10-02',amount,number});await ui('payment-submit').click();await dialog.getByRole('heading',{name:number,exact:true}).waitFor({state:'visible'});await close();const matches=read('payments').filter(item=>item.number===number);assert.equal(matches.length,1);return matches[0];}
  async function transfer(from,to,reference){
    await nav('cash');await fill(ui('transfer-form'),{fromCashAccountId:from,toCashAccountId:to,date:'2026-10-03',amount:'1',reference});await ui('transfer-submit').click();
    await until(()=>read('transfers').some(item=>item.reference===reference),'posted transfer source available for journal oracle');
    const matches=read('transfers').filter(item=>item.reference===reference);assert.equal(matches.length,1);
    const postedJournal=read('journal',{id:matches[0].journalId});assert.equal(postedJournal.sourceId,matches[0].id);assert.equal(postedJournal.sourceType,'transfer');
    // The actual submit path opens showJournal, unlike the list's showTransfer.
    // Persistence gives its identity; visible journal completion precedes close.
    await dialog.getByRole('heading',{name:postedJournal.number,exact:true}).waitFor({state:'visible'});assert.equal(await ui(`source-link-${matches[0].id}`).isVisible(),true);
    const rows=await ui('journal-lines').locator('tbody tr').evaluateAll(nodes=>nodes.map(node=>{const cells=[...node.querySelectorAll('td')];return[cells[0].querySelector('.mono').textContent,cells[2].textContent,cells[3].textContent];}));
    assert.equal(rows.reduce((sum,row)=>sum+displayCents(row[1]),0n),100n);assert.equal(rows.reduce((sum,row)=>sum+displayCents(row[2]),0n),100n);
    assert.deepEqual(rows.map(row=>[row[0].trim(),displayCents(row[1]).toString(),displayCents(row[2]).toString()]),postedJournal.lines.map(row=>[row.accountCode,BigInt(row.debit.replace('.','')).toString(),BigInt(row.credit.replace('.','')).toString()]));await close();
  }
  async function selectPreview(kind,targetId,asOf='2026-10-03'){
    await nav('reconciliations');await ui('reconciliation-filter').waitFor({state:'visible'});
    if(await ui('reconciliation-kind').inputValue()!==kind){await ui('reconciliation-kind').selectOption(kind);await until(async()=>await ui('reconciliation-kind').inputValue()===kind&&await ui('reconciliation-target').locator(`option[value="${targetId}"]`).count()===1,'kind change rebuilt target options');await page.locator('#content .loading').waitFor({state:'hidden'});}
    await fill(ui('reconciliation-filter'),{targetId,asOf});await ui('reconciliation-preview-submit').click();
    const preview=read('reconciliation-preview',{kind,targetId,asOf});
    await until(async()=>(await ui('reconciliation-ledger-balance').innerText())===`${money(preview.balance)} TRY`&&await ui('reconciliation-as-of').inputValue()===asOf&&await ui('reconciliation-target').inputValue()===targetId,'selected exact preview');
    return preview;
  }
  async function source(record){await nav('reconciliations');await ui(`reconciliation-detail-${record.id}`).click();await ui('reconciliation-detail').waitFor({state:'visible'});assert.equal(await ui('reconciliation-detail').getAttribute('data-id'),record.id);}
  async function create(kind,targetId,declaredBalance,asOf='2026-10-03',reason='Synthetic\tmanual "beyan" 😀'){
    const preview=await selectPreview(kind,targetId,asOf),before=financialCounts();await ui('reconciliation-create-form').waitFor({state:'visible'});
    await fill(ui('reconciliation-create-form'),{declaredBalance,reason});
    const expectedDifference=BigInt(preview.balance.replace('.',''))-BigInt(declaredBalance.replace('.',''));
    assert.equal(displayCents(await ui('reconciliation-difference').innerText()),expectedDifference);
    await ui('reconciliation-create-submit').click();await ui('reconciliation-detail').waitFor({state:'visible'});
    const id=await ui('reconciliation-detail').getAttribute('data-id'),record=read('reconciliation',{id});
    assert.equal(record.kind,kind);assert.equal(record.targetId,targetId);assert.equal(record.asOf,asOf);assert.equal(record.declaredBalance,declaredBalance);assert.equal(record.ledgerBalance,preview.balance);assert.equal(record.reason,reason,'legal internal TAB, quotes and Unicode survive the actual visible form and receipt');assert.deepEqual(record.sourceSnapshot,preview.sourceSnapshot);assert.deepEqual(financialCounts(),before);return record;
  }
  async function change(record,kind){await source(record);await ui(`reconciliation-${kind}`).click();await ui(`reconciliation-${kind}-form`).waitFor({state:'visible'});await fill(ui(`reconciliation-${kind}-form`),{reason:`Synthetic visible ${kind} review`});const before=financialCounts();await ui(`reconciliation-${kind}-submit`).click();await until(async()=>await ui('reconciliation-detail').isVisible()&&await ui('reconciliation-current-status').locator(kind==='confirm'?'.status-green':'.status-gray').count()===1,`actual ${kind} event displayed`);const current=read('reconciliation',{id:record.id});assert.equal(current.status,kind==='confirm'?'confirmed':'void');assert.deepEqual(financialCounts(),before);await close();return current;}
  async function journal(sourceRow,fromRecord){if(fromRecord)await source(fromRecord);await ui(`reconciliation-journal-${sourceRow.id}`).click();await ui('reconciliation-source-detail').waitFor({state:'visible'});const original=read('journal',{id:sourceRow.journalId,asOf:fromRecord?.asOf??'2026-10-03'});assert.ok((await ui('reconciliation-source-detail').innerText()).includes(original.number));assert.ok((await ui('reconciliation-source-detail').innerText()).includes(sourceRow.sourceId));const rows=await ui('journal-lines').locator('tbody tr').evaluateAll(nodes=>nodes.map(node=>{const cells=[...node.querySelectorAll('td')];return[cells[0].querySelector('.mono').textContent,cells[1].textContent,cells[2].textContent,cells[3].textContent];}));assert.ok(rows.length>=2);assert.equal(rows.reduce((n,row)=>n+displayCents(row[2]),0n),rows.reduce((n,row)=>n+displayCents(row[3]),0n));assert.deepEqual(rows.map(row=>[row[0].trim(),displayCents(row[2]).toString(),displayCents(row[3]).toString()]),original.lines.map(row=>[row.accountCode,BigInt(row.debit.replace('.','')).toString(),BigInt(row.credit.replace('.','')).toString()]));await close();}
  const step=(label,data)=>{reconciliationRegressions.push({label,...data});mark(label);};
  let sale,buy,incoming,outgoing,supplier,customer,cash,period,closed;
  try{
    progress('reconciliation-ui-real-sources');await login('admin@demo.local');
    sale=await invoice('sale','RECON-UI-SALE','1000');buy=await invoice('purchase','RECON-UI-BUY','500');
    incoming=await payment(sale,'400','RECON-UI-IN');outgoing=await payment(buy,'250','RECON-UI-OUT');
    for(const[kind,targetId,balance,ids]of [['party','demo-customer','800.00',[sale.id,incoming.id]],['party','demo-supplier','-350.00',[buy.id,outgoing.id]],['cash','demo-bank','20150.00',['demo-bank',incoming.id,outgoing.id]]]){
      const preview=await selectPreview(kind,targetId);assert.equal(preview.balance,balance);assert.deepEqual(preview.rows.map(row=>row.sourceId).sort(),ids.sort());assert.equal(await ui('reconciliation-ledger-balance').innerText(),`${money(balance)} TRY`);await journal(preview.rows.find(row=>row.sourceType!=='opening')??preview.rows[0]);
    }
    step('Visible signed customer, supplier and bank previews resolve exact original balanced journal sources',{customer:'800.00',supplier:'-350.00',bank:'20150.00',sourceIds:[sale.id,buy.id,incoming.id,outgoing.id]});

    progress('reconciliation-ui-discrepancy-and-void');
    const discrepancy=await create('party','demo-supplier','-349.99');assert.equal(discrepancy.difference,'-0.01');assert.equal(await ui('reconciliation-confirm').count(),0);assert.ok((await ui('reconciliation-detail').innerText()).includes('-0.01 TRY'));
    await close();await change(discrepancy,'void');assert.equal(read('reconciliation',{id:discrepancy.id}).declaredBalance,'-349.99');
    supplier=await create('party','demo-supplier','-350.00');await close();supplier=await change(supplier,'confirm');
    customer=await create('party','demo-customer','800.00');await close();
    step('A mismatched signed statement cannot confirm; its void source persists and a corrected statement confirms without financial entries',{difference:'-0.01',voidId:discrepancy.id,supplierId:supplier.id,customerId:customer.id});

    progress('reconciliation-ui-ambiguous-exact-retry');
    // A valid digest does not establish that each posted row has a positive
    // financial leg. Keep the real source identities and hash the forged body
    // coherently so rejection proves semantic validation, not a hash mismatch.
    await nav('reconciliations');assert.equal(await ui('reconciliation-kind').inputValue(),'party');
    const invalidPreviewBefore={financial:financialCounts(),sources:sourceCounts(),posts:requests.length};let zeroRowProof=null;
    const previewPattern=/\/api\/companies\/demo-company\/reconciliation-preview\?/;
    const zeroRow=async route=>{
      const url=new URL(route.request().url());if(zeroRowProof||url.searchParams.get('kind')!=='cash'||url.searchParams.get('targetId')!=='demo-bank'||url.searchParams.get('asOf')!=='2026-10-03')return route.continue();
      const original=await route.fetch();assert.equal(original.status(),200);const body=await original.json(),last=body.rows.at(-1);assert.ok(last);
      const extra={...last,id:last.id+'-zero-body-control',lineNo:Math.max(...body.rows.filter(row=>row.journalId===last.journalId).map(row=>row.lineNo))+1,debit:'0.00',credit:'0.00',balance:body.balance};
      body.sourceSnapshot={...body.sourceSnapshot,rows:[...body.sourceSnapshot.rows,extra]};body.rows=body.sourceSnapshot.rows;body.sourceDigest=createHash('sha256').update(canonical(body.sourceSnapshot)).digest('hex');
      zeroRowProof={originalStatus:200,injectedStatus:200,zeroRowId:extra.id,keptJournalId:extra.journalId,coherentDigest:body.sourceDigest};
      const headers={...original.headers()};delete headers['content-length'];await route.fulfill({status:200,headers,body:JSON.stringify(body)});
    };
    await page.route(previewPattern,zeroRow);
    try{await ui('reconciliation-kind').selectOption('cash');await ui('retry-load').waitFor({state:'visible'});assert.ok(zeroRowProof);assert.equal(await ui('reconciliation-create-form').count(),0);assert.equal(await ui('reconciliation-preview').count(),0);assert.deepEqual(financialCounts(),invalidPreviewBefore.financial);assert.deepEqual(sourceCounts(),invalidPreviewBefore.sources);assert.equal(requests.length,invalidPreviewBefore.posts);await ui('retry-load').click();await ui('reconciliation-preview').waitFor({state:'visible'});assert.equal(await ui('reconciliation-ledger-balance').innerText(),'20.150,00 TRY');assert.equal(await ui('reconciliation-create-form').isVisible(),true);}
    finally{await page.unroute(previewPattern,zeroRow);}
    await selectPreview('cash','demo-cash');const form=ui('reconciliation-create-form'),reason=`Synthetic ambiguous statement ${runId}`;await fill(form,{declaredBalance:'0.00',reason});
    const beforeFinancial=financialCounts(),before=sourceCounts(),captured=[];let intercepted=false;
    const pattern=`${origin}/api/companies/${companyId}/reconciliations`;
    const corrupt=async route=>{if(route.request().method()!=='POST'||intercepted)return route.continue();intercepted=true;captured.push({key:route.request().headers()['idempotency-key'],body:route.request().postDataJSON()});const response=await route.fetch();assert.equal(response.status(),201);const headers={...response.headers()};delete headers['content-length'];await route.fulfill({status:201,headers,body:'{"incomplete":'});};
    await page.route(pattern,corrupt);
    try{await ui('reconciliation-create-submit').click();await until(async()=>(await form.locator('.form-error').innerText()).includes('AMBIGUOUS_RESPONSE'),'visible ambiguous create');assert.equal(await ui('reconciliation-create-submit').isEnabled(),true);const actual=read('reconciliations').filter(record=>record.reason===reason);assert.equal(actual.length,1);assert.equal(sourceCounts().reconciliations,before.reconciliations+1);assert.equal(sourceCounts().audit,before.audit+1);assert.equal(sourceCounts().outbox,before.outbox+1);assert.equal(sourceCounts().idempotency,before.idempotency+1);assert.deepEqual(financialCounts(),beforeFinancial);
      const retryCount=requests.filter(item=>item.path===`/api/companies/${companyId}/reconciliations`&&item.body.reason===reason).length;assert.equal(retryCount,1);await ui('reconciliation-create-submit').click();await ui('reconciliation-detail').waitFor({state:'visible'});cash=read('reconciliation',{id:await ui('reconciliation-detail').getAttribute('data-id')});
      const sent=requests.filter(item=>item.path===`/api/companies/${companyId}/reconciliations`&&item.body.reason===reason);assert.equal(sent.length,2);assert.equal(sent[0].key,captured[0].key);assert.equal(sent[1].key,captured[0].key);assert.deepEqual(sent[0].body,sent[1].body);assert.equal(cash.id,actual[0].id);assert.equal(sourceCounts().audit,before.audit+1);assert.equal(sourceCounts().outbox,before.outbox+1);assert.equal(sourceCounts().idempotency,before.idempotency+1);assert.deepEqual(financialCounts(),beforeFinancial);
    }finally{await page.unroute(pattern,corrupt);}
    await close();cash=await change(cash,'confirm');const originalSnapshot=cash.sourceSnapshot;
    await transfer('demo-bank','demo-cash','RECON-UI-ZERO-A');await transfer('demo-cash','demo-bank','RECON-UI-ZERO-B');
    await source(cash);assert.equal(await ui('reconciliation-stale').count(),1);assert.equal(await ui('reconciliation-confirm').count(),0);const stale=read('reconciliation',{id:cash.id});assert.equal(stale.ledgerBalance,'0.00');assert.equal(stale.freshness.isCurrent,false);assert.deepEqual(stale.sourceSnapshot,originalSnapshot);await close();
    cash=await change(cash,'void');assert.deepEqual(cash.events.map(event=>event.kind),['confirm','void']);
    const invalidDetailBefore={financial:financialCounts(),sources:sourceCounts(),posts:requests.length};let anchorProof=null;
    const anchorPattern=`${origin}/api/companies/${companyId}/reconciliations/${cash.id}`;
    const backwardsAnchor=async route=>{
      if(anchorProof)return route.continue();const original=await route.fetch();assert.equal(original.status(),200);const body=await original.json();assert.equal(body.status,'void');assert.equal(body.events.length,2);
      assert.ok(BigInt(body.events[0].auditAnchorId)>BigInt(body.auditAnchorId));assert.ok(BigInt(body.events[1].auditAnchorId)>BigInt(body.events[0].auditAnchorId));
      anchorProof={originalStatus:200,injectedStatus:200,createAnchor:body.auditAnchorId,confirmAnchor:body.events[0].auditAnchorId,originalVoidAnchor:body.events[1].auditAnchorId,injectedVoidAnchor:body.events[0].auditAnchorId};
      body.events[1].auditAnchorId=body.events[0].auditAnchorId;const headers={...original.headers()};delete headers['content-length'];await route.fulfill({status:200,headers,body:JSON.stringify(body)});
    };
    await nav('reconciliations');await page.route(anchorPattern,backwardsAnchor);
    try{await ui(`reconciliation-detail-${cash.id}`).click();await until(async()=>anchorProof!==null&&await page.locator('#toast.error').isVisible(),'invalid event anchor rejected visibly');assert.equal(await dialog.isVisible(),false);assert.equal(await ui('reconciliation-confirm').count(),0);assert.equal(await ui('reconciliation-void').count(),0);assert.deepEqual(financialCounts(),invalidDetailBefore.financial);assert.deepEqual(sourceCounts(),invalidDetailBefore.sources);assert.equal(requests.length,invalidDetailBefore.posts);}
    finally{await page.unroute(anchorPattern,backwardsAnchor);}
    await source(cash);assert.equal(await ui('reconciliation-current-status').locator('.status-gray').count(),1);assert.equal(await ui('reconciliation-events').locator('tbody tr').count(),2);assert.deepEqual(read('reconciliation',{id:cash.id}).events,cash.events);await close();
    step('Coherent zero-leg and backwards event sources are rejected; committed malformed create safely retries once and zero-net additions stale the preserved statement',{zeroRowProof,anchorProof,reconciliationId:cash.id,retryKey:captured[0].key,createRequests:2,effects:1,preservedBalance:'0.00',currentDigest:stale.freshness.currentDigest});

    progress('reconciliation-ui-context-and-role-boundaries');
    let release,observed=false,outcome=null,originalRequest=null,requestFinished=false,requestFailure=null;const gate=new Promise(resolve=>release=resolve);
    const detailPattern=`${origin}/api/companies/${companyId}/reconciliations/${supplier.id}`;
    const onFinished=request=>{if(request===originalRequest)requestFinished=true;};
    const onFailed=request=>{if(request===originalRequest)requestFailure=request.failure()?.errorText??'Original held request failed';};
    const delayed=async route=>{try{originalRequest=route.request();const response=await route.fetch();assert.equal(response.status(),200);observed=true;await gate;await route.fulfill({response});outcome={delivered:true};}catch(error){outcome={delivered:false,error:String(error)};try{await route.abort('failed');}catch{}}};
    await nav('reconciliations');await page.route(detailPattern,delayed);
    page.on('requestfinished',onFinished);page.on('requestfailed',onFailed);
    try{const click=ui(`reconciliation-detail-${supplier.id}`).click();await until(()=>observed||outcome!==null,'held source fetched or failed');if(outcome?.error)throw new Error(outcome.error);await click;await ui('company-select').selectOption('demo-company-2');await ui('reconciliation-filter').waitFor({state:'visible'});release();await until(()=>outcome!==null,'held source fulfilled after boundary');assert.equal(outcome.delivered,true,`held source response was fulfilled after the company boundary: ${outcome.error??''}`);await until(()=>requestFinished||requestFailure!==null,'exact original held source request completed');assert.equal(requestFailure,null,'original held source must reach requestfinished rather than requestfailed');assert.equal(requestFinished,true);await page.evaluate(()=>new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve))));assert.equal(await dialog.isVisible(),false);assert.equal(await ui('company-select').inputValue(),'demo-company-2');assert.equal(await ui(`reconciliation-detail-${supplier.id}`).count(),0);}
    finally{release();page.off('requestfinished',onFinished);page.off('requestfailed',onFailed);await page.unroute(detailPattern,delayed);}
    await ui('company-select').selectOption(companyId);await ui('reconciliation-filter').waitFor({state:'visible'});await fill(ui('scope-form'),{asOf:'2026-10-01'});await ui('scope-apply').click();await ui('reconciliation-filter').waitFor({state:'visible'});assert.equal(await ui('reconciliation-create-form').count(),0);await ui('scope-reset').click();await ui('reconciliation-create-form').waitFor({state:'visible'});
    await logout();await login('viewer@demo.local');await nav('reconciliations');assert.equal(await ui('reconciliation-create-form').count(),0);await source(customer);assert.equal(await ui('reconciliation-confirm').count(),0);assert.equal(await ui('reconciliation-void').count(),0);await journal(customer.sourceSnapshot.rows[0],customer);
    await logout();await login('accountant@demo.local');customer=await change(customer,'confirm');await nav('audit');period=read('periods').find(item=>item.status==='open');await ui(`period-readiness-${period.id}`).click();await ui('period-readiness').waitFor({state:'visible'});assert.equal(await ui('period-close-submit').count(),0);await close();await logout();await login('admin@demo.local');
    step('Delayed sources cannot reopen another company; historical and viewer controls are read-only while an accountant can confirm but cannot close',{lateResponseDelivered:true,viewerFinancialWrites:0,accountantCustomerConfirmation:customer.confirmationEventId});

    progress('reconciliation-ui-period-end-requirements');
    await nav('audit');await ui(`period-readiness-${period.id}`).click();await ui('period-close-submit').waitFor({state:'attached'});assert.equal(await ui('period-close-submit').isEnabled(),false);
    const initial=read('period-readiness',{id:period.id});assert.equal(initial.ready,false);assert.deepEqual(initial.requirements.map(row=>[row.kind,row.targetId,row.ledgerBalance]),[['cash','demo-bank','20150.00'],['cash','demo-cash','0.00'],['party','demo-customer','800.00'],['party','demo-supplier','-350.00']]);
    const targetButton=dialog.locator('[data-action="reconciliation-target"][data-kind="cash"][data-target-id="demo-cash"]').first();assert.equal(await targetButton.getAttribute('data-as-of'),period.end);await targetButton.click();await ui('reconciliation-filter').waitFor({state:'visible'});assert.equal(await ui('reconciliation-as-of').inputValue(),period.end);assert.equal(await ui('reconciliation-target').inputValue(),'demo-cash');
    const endRecords=[];for(const[kind,target,balance]of [['cash','demo-bank','20150.00'],['cash','demo-cash','0.00'],['party','demo-customer','800.00'],['party','demo-supplier','-350.00']]){const record=await create(kind,target,balance,period.end);await close();endRecords.push(await change(record,'confirm'));}
    const readiness=read('period-readiness',{id:period.id});assert.equal(readiness.ready,true);assert.deepEqual(readiness.blockers,[]);assert.equal(readiness.requirements.find(row=>row.targetId==='demo-cash').sourceRowCount,2);assert.equal(readiness.information.openDocumentCount,2);assert.equal(readiness.trialBalanceDifference,'0.00');
    step('Period readiness requires exact end-date current confirmations, including a zero-net cash target; unpaid documents remain visible information',{periodId:period.id,periodEnd:period.end,required:readiness.requirements.map(row=>({kind:row.kind,targetId:row.targetId,balance:row.ledgerBalance})),zeroNetSourceRows:2,openDocuments:2});

    progress('reconciliation-ui-stale-close-and-closure');
    await nav('audit');await ui(`period-readiness-${period.id}`).click();await ui('period-close-submit').waitFor({state:'visible'});assert.equal(await ui('period-close-submit').isEnabled(),true);await fill(dialog.locator('[data-form="period-review-close"]'),{reason:'Synthetic actual reviewed period closing'});
    // A cookie-isolated auxiliary page performs the real intervening invoice.
    // It uses the same owned headless browser, never a second browser process.
    const auxiliary=await page.context().browser().newContext({viewport:{width:1440,height:1000}}),auxPage=await auxiliary.newPage();
    const auxiliaryDiagnostics={console:[],pageErrors:[],http:[],csp:[]};
    auxPage.on('console',message=>{if(['error','warning'].includes(message.type()))auxiliaryDiagnostics.console.push({type:message.type(),text:message.text()});});auxPage.on('pageerror',error=>auxiliaryDiagnostics.pageErrors.push(String(error)));
    auxPage.on('response',response=>{if(response.status()>=400)auxiliaryDiagnostics.http.push({status:response.status(),path:new URL(response.url()).pathname});});
    await auxPage.addInitScript(()=>{globalThis.__reconciliationAuxCsp=[];document.addEventListener('securitypolicyviolation',event=>globalThis.__reconciliationAuxCsp.push({directive:event.effectiveDirective,blocked:event.blockedURI}));});
    let extra;
    try{await auxPage.goto(origin,{waitUntil:'domcontentloaded'});const aux=name=>auxPage.locator(`[data-testid="${name}"], #${name}`).first();await aux('login-form').waitFor({state:'visible'});await aux('login-username').fill('accountant@demo.local');await aux('login-password').fill('Demo-2026!');await aux('login-submit').click();await aux('overview').waitFor({state:'visible'});extra=await invoice('sale','RECON-UI-LATE','1',auxPage,'0');assert.equal(service.db.prepare('SELECT created_by FROM documents WHERE id=?').get(extra.id).created_by,'accountant-user');auxiliaryDiagnostics.csp=await auxPage.evaluate(()=>globalThis.__reconciliationAuxCsp);assert.deepEqual(auxiliaryDiagnostics.pageErrors,[]);assert.deepEqual(auxiliaryDiagnostics.csp,[]);assert.deepEqual(auxiliaryDiagnostics.http,[{status:401,path:'/api/session'}]);const unexpectedConsole=auxiliaryDiagnostics.console.filter(item=>!(/401/.test(item.text)&&/resource/i.test(item.text)));assert.deepEqual(unexpectedConsole,[],'auxiliary business page has no unrelated browser warning');}
    finally{await auxiliary.close();}
    const beforeClose=financialCounts(),beforeReview=sourceCounts().period_close_reviews;await ui('period-close-submit').click();await until(async()=>(await dialog.locator('.form-error').innerText()).includes('PERIOD_REVIEW_STALE'),'visible stale readiness rejection');assert.equal(read('periods').find(item=>item.id===period.id).status,'open');assert.equal(sourceCounts().period_close_reviews,beforeReview);assert.deepEqual(financialCounts(),beforeClose);await close();
    const oldCustomer=endRecords.find(record=>record.targetId==='demo-customer');await change(oldCustomer,'void');const newCustomer=await create('party','demo-customer','801.00',period.end);await close();await change(newCustomer,'confirm');
    const fresh=read('period-readiness',{id:period.id});assert.equal(fresh.ready,true);assert.equal(fresh.requirements.find(row=>row.targetId==='demo-customer').ledgerBalance,'801.00');await nav('audit');await ui(`period-readiness-${period.id}`).click();await ui('period-close-submit').waitFor({state:'visible'});await fill(dialog.locator('[data-form="period-review-close"]'),{reason:'Synthetic refreshed actual closing review'});
    const closingPath=`/api/companies/${companyId}/periods/${period.id}/review-close`;
    const closingResponse=page.waitForResponse(response=>response.request().method()==='POST'&&new URL(response.url()).pathname===closingPath);
    await ui('period-close-submit').click();assert.equal((await closingResponse).status(),201);
    // The command commits before the app closes its modal and refreshes audit.
    // Require that actual success UI, rather than the old visible period button.
    await dialog.waitFor({state:'hidden'});
    const closedPeriodRow=page.locator('.period-row').filter({has:page.locator(`[data-testid="period-readiness-${period.id}"]`)});
    await closedPeriodRow.locator('.status-amber').waitFor({state:'visible'});assert.equal((await closedPeriodRow.locator('.status-amber').innerText()).trim(),'Kapalı');
    await page.locator('#content .loading').waitFor({state:'hidden'});await until(async()=>await page.locator('#toast:not(.error)').isVisible()&&(await page.locator('#toast').innerText())==='Dönem kapatıldı.','reviewed-close success toast after refreshed audit');assert.equal(read('periods').find(row=>row.id===period.id).status,'closed');
    closed=read('periods').find(item=>item.id===period.id);assert.deepEqual(financialCounts(),beforeClose);assert.equal(sourceCounts().period_close_reviews,beforeReview+1);assert.equal(read('overview').cashBalance,'20150.00');assert.equal(read('overview').receivables,'801.00');assert.equal(read('overview').payables,'350.00');
    await selectPreview('party','demo-customer',period.end);assert.equal(await ui('reconciliation-create-form').count(),0);assert.equal(await ui('reconciliation-period-closed').count(),1);await source(newCustomer);assert.equal(await ui('reconciliation-confirm').count(),0);assert.equal(await ui('reconciliation-void').count(),0);await close();assert.equal(service.verifyAll().ok,true);
    step('A real concurrent invoice rejects stale closing; refreshed source confirmations bind one immutable close and disable closed-period mutations',{extraInvoiceId:extra.id,periodId:period.id,closingReviews:1,customer:'801.00',bank:'20150.00',supplier:'-350.00',auxiliaryDiagnostics});
    return {reconciliationRegressions,captureScreenshots:async capture=>{
      const files=[];await selectPreview('party','demo-supplier',period.end);files.push(await capture('reconciliation-signed-supplier-period-end.png'));
      await source(newCustomer);files.push(await capture('reconciliation-confirmed-source.png'));await close();await nav('audit');await ui(`period-readiness-${period.id}`).click();await ui('period-close-submit').waitFor({state:'attached'});files.push(await capture('reconciliation-closed-period-review.png'));await close();return files;
    }};
  }finally{page.off('request',recordRequest);}
}
