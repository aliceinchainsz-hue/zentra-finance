import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, writeFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { parseCsvBytes, csvObjects, sha256Bytes } from './csv-helpers.mjs';

const rawMoney = value => value.replace(/^\t/,'').replace(',','.');
const stableRecords = records => records.map((row,index)=>index===0?row:row.map((cell,column)=>column===10?'<generatedAt>':cell));

// Every download is triggered by the actual visible export control. Mutations
// for the one risky-name empty account use the UI; service reads are only oracles.
export async function runCsvUiChecks({page,read,ui,nav,fill,until,close,mark,progress,artifacts}) {
  const companyId = await ui('company-select').inputValue();
  const downloadDirectory = await mkdtemp(path.join(os.tmpdir(),'finance-csv-download-'));
  const runId = randomUUID();
  const outputDirectory = path.join(artifacts,'csv-downloads',runId);
  await mkdir(outputDirectory,{recursive:true});
  const regressions=[];
  const files=[];
  const nativeEvents=[];
  const unexpectedDownloads=[];
  let expectedDownload=false;
  const observeDownload = download => {
    nativeEvents.push({filename:download.suggestedFilename(),expected:expectedDownload});
    if(!expectedDownload)unexpectedDownloads.push(download.suggestedFilename());
  };
  page.on('download',observeDownload);
  let financialBefore;
  async function reportTab(type,dimensionId) {
    await ui(`report-${type}`).click();
    await until(()=>ui('csv-download').isEnabled(),`${type} CSV report is ready`);
    if(type!=='trial') {
      const response=page.waitForResponse(value=>{
        const url=new URL(value.url());
        return url.pathname.endsWith(type==='party'?'/party-ledger':'/cash-ledger') && url.searchParams.get(type==='party'?'partyId':'cashAccountId')===dimensionId && value.status()===200;
      });
      await page.locator('#reportId').selectOption(dimensionId);
      await page.locator('[data-form="report-filter"] [type="submit"]').click();
      await response;
      await until(()=>ui('csv-download').isEnabled(),`${type} selected report is ready`);
    }
  }
  async function dateScope(asOf) {
    if(asOf) {
      await ui('scope-as-of').fill(asOf);
      await ui('scope-apply').click();
      await until(async()=> (await ui('effective-scope').innerText()).includes(asOf),`CSV date scope ${asOf}`);
    } else {
      await ui('scope-reset').click();
      await until(async()=> (await ui('effective-scope').innerText()).includes('Tüm kesinleşmiş tarihler'),'CSV all-date scope');
    }
    await until(()=>ui('csv-download').isEnabled(),'CSV scoped report is ready');
  }
  async function download(resource,report,label,button='csv-download') {
    assert.equal(await ui(button).isEnabled(),true);
    expectedDownload=true;
    const event=page.waitForEvent('download',{timeout:10000});
    let file;
    try { await ui(button).click(); file=await event; }
    finally { expectedDownload=false; }
    const suggested=file.suggestedFilename();
    const expectedFilename=`${resource}_${companyId}_${report.asOf??'all'}.csv`;
    assert.equal(suggested,expectedFilename);
    const target=path.join(downloadDirectory,`${files.length}-${label}.csv`);
    await file.saveAs(target);
    assert.equal(await file.failure(),null,'native browser download completed');
    const bytes=await readFile(target);
    const records=parseCsvBytes(bytes);
    const rows=csvObjects(records);
    const metadata=rows[0];
    assert.equal(metadata['Kayıt Türü'],'KAPSAM');
    assert.equal(metadata['CSV Profili'],'FA-CSV-1');
    assert.equal(metadata['Metin Koruması'],'TAB_PREFIX_FOR_RISKY_TEXT');
    assert.equal(metadata['Tutar Profili'],'DECIMAL_COMMA_LARGE_AMOUNT_TEXT_TAB');
    assert.equal(metadata['Rapor'],resource);
    assert.equal(metadata['Şirket Kimliği'],companyId);
    assert.equal(metadata['Finans Tarihi Kesiti'],report.asOf??'all');
    assert.equal(metadata['Rapor Anlık Görüntüsü'],report.snapshotId);
    assert.equal(metadata['Para Birimi'],'TRY');
    assert.equal(metadata['Kural Sürümü'],report.ruleVersion);
    assert.match(metadata['Üretim Zamanı'],/^\d{4}-\d{2}-\d{2}T.*Z$/);
    if(resource==='trial-balance') {
      assert.equal(rawMoney(metadata['Genel Borç']),report.totalDebit);
      assert.equal(rawMoney(metadata['Genel Alacak']),report.totalCredit);
      assert.equal(rawMoney(metadata['Mizan Farkı']),report.difference);
      const actual=rows.filter(row=>row['Kayıt Türü']==='KAYNAK HAREKETİ').map(row=>`${row['Hesap Kodu']}:${row['Kaynak Kimliği']}:${row['Fiş Kimliği']}:${rawMoney(row['Hareket Borç'])}:${rawMoney(row['Hareket Alacak'])}`);
      const expected=report.rows.flatMap(account=>account.sources.map(row=>`${account.accountCode}:${row.sourceId}:${row.journalId}:${row.debit}:${row.credit}`));
      assert.deepEqual(actual,expected,'native file retains every displayed financial source and its journal');
      assert.equal(rows.filter(row=>row['Kayıt Türü']==='HESAP ÖZETİ').length,report.rows.length);
    } else {
      assert.equal(rawMoney(metadata['Son Bakiye']),report.balance);
      assert.equal(metadata[resource==='party-ledger'?'Cari Kimliği':'Kasa/Banka Kimliği'],resource==='party-ledger'?report.partyId:report.cashAccountId);
      assert.deepEqual(rows.slice(1).map(row=>`${row['Kaynak Kimliği']}:${row['Fiş Kimliği']}:${rawMoney(row['Hareket Borç'])}:${rawMoney(row['Hareket Alacak'])}:${rawMoney(row['Hareket Sonrası Bakiye'])}`),report.rows.map(row=>`${row.sourceId}:${row.journalId}:${row.debit}:${row.credit}:${row.balance}`));
    }
    await until(()=>ui('csv-download').isEnabled(),'completed CSV control is ready again');
    assert.equal(await ui('csv-error').isVisible(),false);
    const artifactName=`${files.length}-${label}.csv`;
    await writeFile(path.join(outputDirectory,artifactName),bytes,{flag:'wx'});
    const evidence={label,resource,asOf:report.asOf,dimensionId:report.partyId??report.cashAccountId??'',snapshotId:report.snapshotId,filename:suggested,byteLength:bytes.length,sha256:sha256Bytes(bytes),recordCount:rows.length,artifact:`csv-downloads/${runId}/${artifactName}`};
    files.push(evidence);
    return {records,rows,evidence};
  }
  async function invalidReply(mode) {
    const pattern='**/api/companies/*/trial-balance/export.csv?*';
    let intercepted=false;
    let originalStatus;
    const handler=async route=> {
      const response=await route.fetch();
      originalStatus=response.status(); assert.equal(originalStatus,200);
      const original=await response.body();
      const headers=response.headers();
      let body=original;
      if(mode==='header')headers['content-type']='application/json; charset=utf-8';
      else {
        const text=original.toString('utf8');assert.ok(text.includes('"KAPSAM"'));
        body=Buffer.from(text.replace('"KAPSAM"','"BOGUS!"'),'utf8');
        headers['x-csv-sha256']=sha256Bytes(body);
        headers['x-csv-bytes']=String(body.length);
        headers['content-length']=String(body.length);
      }
      intercepted=true;
      await route.fulfill({status:200,headers,body});
    };
    const initialCount=nativeEvents.length;
    await page.route(pattern,handler);
    try {
      await ui('csv-download').click();
      await until(async()=>intercepted && (await ui('csv-error').innerText()).includes('CSV_INVALID_RESPONSE'),`visible corrupted CSV ${mode} rejection`);
      assert.equal(nativeEvents.length,initialCount,'invalid 200 response does not trigger a file download');
      assert.equal(await ui('csv-retry').isEnabled(),true);
      assert.equal(await ui('csv-controls').getAttribute('aria-busy'),'false');
    } finally { await page.unroute(pattern,handler); }
    return {mode,originalStatus,injectedStatus:200,downloadCount:0,visibleCode:'CSV_INVALID_RESPONSE'};
  }
  async function pendingGuard(label,action) {
    const pattern='**/api/companies/*/trial-balance/export.csv?*';
    let release;
    const gate=new Promise(resolve=>{release=resolve;});
    let intercepted=false;
    let released=false;
    let originalStatus;
    let routeCompletion;
    const failedRequests=[];
    const failureObserver=request=> {
      if(request.url().includes('/trial-balance/export.csv?'))failedRequests.push({url:request.url(),error:request.failure()?.errorText});
    };
    page.on('requestfailed',failureObserver);
    const handler=route=> {
      routeCompletion=(async()=> {
        const response=await route.fetch();originalStatus=response.status();assert.equal(originalStatus,200);
        intercepted=true;await gate;
        try { await route.fulfill({response}); }
        catch(error) { assert.match(error.message,/cancel|abort|closed|handled|Target|Route/i,'only a cancelled owned route may fail after view invalidation'); }
        released=true;
      })();
      return routeCompletion;
    };
    const initialCount=nativeEvents.length;
    await page.route(pattern,handler);
    try {
      await ui('csv-download').click();
      await until(()=>intercepted,`${label}: actual authorized CSV response is held`);
      assert.equal(await ui('csv-controls').getAttribute('aria-busy'),'true');
      assert.equal(await ui('csv-download').isEnabled(),false);
      assert.equal(await ui('csv-cancel').isVisible(),true);
      await action();
      release();await routeCompletion;
      await page.waitForTimeout(80);
      assert.equal(released,true);
      assert.equal(nativeEvents.length,initialCount,`${label}: previous-context bytes cannot create a stale native file`);
      return {boundary:label,originalStatus,releasedAfterInvalidation:true,downloadCount:0,requestFailures:failedRequests};
    } finally { release();await routeCompletion?.catch(()=>{});await page.unroute(pattern,handler);page.off('requestfailed',failureObserver); }
  }
  try {
    await close();
    progress('ui-csv-real-native-downloads');
    await nav('parties');
    await fill(ui('party-form'),{code:'CSV-UI-RISK',name:'=CSV "İstanbul"; 🙂',kind:'customer'});
    await ui('party-submit').click();
    await until(async()=> (await ui('parties-table').innerText()).includes('CSV-UI-RISK'),'risky-name account created through the UI');
    const riskParty=read('parties').find(row=>row.code==='CSV-UI-RISK');assert.ok(riskParty);
    const mainParty=read('parties').find(row=>row.name==='UI Ana Müşteri');assert.ok(mainParty);
    financialBefore={overview:read('overview'),journals:read('journals'),audit:read('audit')};
    await nav('reports');
    let firstTrial;
    for(const [type,resource,dimension] of [['trial','trial-balance',{}],['party','party-ledger',{partyId:mainParty.id}],['cash','cash-ledger',{cashAccountId:'demo-bank'}]]) {
      await reportTab(type,Object.values(dimension)[0]);
      for(const asOf of [null,'2026-10-04','1900-01-01']) {
        await dateScope(asOf);
        const report=read(resource,{...dimension,...(asOf?{asOf}:{})});
        const result=await download(resource,report,`${type}-${asOf??'all'}`);
        if(asOf==='1900-01-01')assert.equal(result.rows.filter(row=>['HAREKET','KAYNAK HAREKETİ'].includes(row['Kayıt Türü'])).length,0);
        if(type==='trial' && asOf===null)firstTrial=result;
      }
    }
    await dateScope(null);await reportTab('trial');
    const repeated=await download('trial-balance',read('trial-balance'),'trial-repeated-all');
    assert.deepEqual(stableRecords(repeated.records),stableRecords(firstTrial.records),'repeat real downloads differ only in generatedAt');
    await reportTab('party',riskParty.id);
    const risk=await download('party-ledger',read('party-ledger',{partyId:riskParty.id}),'party-risk-empty');
    assert.equal(risk.rows.length,1);assert.equal(risk.rows[0]['Cari Adı'],'\t'+riskParty.name);
    const overview=read('overview');assert.equal(overview.cashBalance,'20110.00');assert.equal(overview.receivables,'70.00');assert.equal(overview.netSales,'150.00');
    assert.deepEqual(read('journals'),financialBefore.journals);assert.deepEqual(read('audit'),financialBefore.audit,'read-only CSV downloads append no financial audit events');
    regressions.push({scenario:'real-native-csv-current-historical-empty',files,riskyAccountCreatedThroughUi:true,riskyMetadataGuard:'TAB',journalAndAuditUnchanged:true,finalCash:'20110.00',finalReceivables:'70.00',finalNetSales:'150.00'});
    mark('Actual native CSV downloads preserve three reports across current, historical and empty scopes, with exact source/journal references and guarded Unicode metadata');

    progress('ui-csv-corrupt-200-rejection');
    await reportTab('trial');
    const invalid=[await invalidReply('header'),await invalidReply('coherent-corrupt-body')];
    await download('trial-balance',read('trial-balance'),'trial-after-invalid-retry','csv-retry');
    regressions.push({scenario:'corrupted-csv-visible-rejection-and-retry',invalidReplies:invalid,realRetryDownloaded:true});
    mark('Malformed CSV headers and coherently hashed invalid CSV bodies show a retryable error and create no file; a real unchanged retry downloads successfully');

    progress('ui-csv-cancel-and-context-boundaries');
    const guards=[];
    guards.push(await pendingGuard('explicit-cancel',async()=>{await ui('csv-cancel').click();await until(async()=> (await ui('csv-status').innerText()).includes('iptal edildi'),'visible CSV cancellation');}));
    guards.push(await pendingGuard('date-change',async()=>{await ui('scope-as-of').fill('1900-01-01');await ui('scope-apply').click();await until(async()=> (await ui('effective-scope').innerText()).includes('1900-01-01'),'new date view replaces CSV context');}));
    await dateScope(null);
    guards.push(await pendingGuard('company-change',async()=>{await ui('company-select').selectOption('demo-company-2');await until(()=>ui('csv-download').isEnabled(),'other company report is ready');assert.equal(await ui('company-select').inputValue(),'demo-company-2');}));
    await ui('company-select').selectOption(companyId);await until(()=>ui('csv-download').isEnabled(),'original company report is ready');
    guards.push(await pendingGuard('logout',async()=>{await page.locator('[data-action="logout"]').filter({visible:true}).first().click();await ui('login-form').waitFor({state:'visible'});assert.equal(await ui('csv-controls').count(),0);}));
    await until(()=>ui('login-submit').isEnabled(),'logout resolves before fresh login');
    await ui('login-username').fill('viewer@demo.local');await ui('login-password').fill('Demo-2026!');await ui('login-submit').click();await ui('overview').waitFor({state:'visible'});
    await nav('reports');await reportTab('trial');
    await download('trial-balance',read('trial-balance'),'trial-viewer-read-role');
    await nav('parties');assert.equal(await ui('party-form').count(),0,'viewer export permission does not grant mutations');
    await page.locator('[data-action="logout"]').filter({visible:true}).first().click();await ui('login-form').waitFor({state:'visible'});await until(()=>ui('login-submit').isEnabled(),'viewer logout resolves');
    await ui('login-username').fill('admin@demo.local');await ui('login-password').fill('Demo-2026!');await ui('login-submit').click();await ui('overview').waitFor({state:'visible'});
    assert.deepEqual(unexpectedDownloads,[]);
    regressions.push({scenario:'pending-csv-context-invalidation',guards,unexpectedDownloads:[],viewerNativeDownload:true,viewerMutationControlsAbsent:true,freshLoginUsable:true,ownedDownloadTempRemovedAfterRun:true});
    mark('Explicit cancellation, date/company changes and logout prevent stale CSV files; viewer export remains read-only and fresh login stays usable');
    return regressions;
  } finally {
    page.off('download',observeDownload);
    assert.equal(path.dirname(path.resolve(downloadDirectory)),path.resolve(os.tmpdir()));
    assert.ok(path.basename(downloadDirectory).startsWith('finance-csv-download-'));
    await rm(downloadDirectory,{recursive:true,force:true});
  }
}
