import {mkdtemp} from './support/fixture-paths.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import {rm} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { randomUUID } from 'node:crypto';
import { createApp } from './support/fixture-server.mjs';
import { renderReportCsv } from '../src/core/csv.mjs';
import { parseCsvBytes, csvObjects, sha256Bytes } from './csv-helpers.mjs';

const COMPANY = 'demo-company';
const COMMON = ['Kayıt Türü','CSV Profili','Metin Koruması','Tutar Profili','Rapor','Şirket Kimliği','Şirket Adı','Para Birimi','Finans Tarihi Kesiti','Tarih Kapsamı','Üretim Zamanı','Kural Sürümü','Rapor Anlık Görüntüsü'];
const TRIAL = ['Hesap Kodu','Hesap Adı','İşlem Tarihi','Kaynak Türü','Kaynak Kimliği','Fiş Kimliği','Fiş Numarası','Ters Kayıt Kaynak Fişi','Açıklama','Özet Borç','Özet Alacak','Özet Bakiye','Hareket Borç','Hareket Alacak','Genel Borç','Genel Alacak','Mizan Farkı'];
const LEDGER = ['Cari Kimliği','Cari Adı','Kasa/Banka Kimliği','Kasa/Banka Adı','Hesap Kodu','İşlem Tarihi','Kaynak Türü','Kaynak Kimliği','Fiş Kimliği','Fiş Numarası','Ters Kayıt Kaynak Fişi','Açıklama','Hareket Borç','Hareket Alacak','Hareket Sonrası Bakiye','Son Bakiye'];
const scope = { companyId: COMPANY, companyName: 'Türkçe Şirket 🙂', currency: 'TRY', asOf: null, generatedAt: '2026-10-03T00:00:00.000Z', ruleVersion: 'TRY-LINE-HALF-UP-v1', scope: 'All posted financial dates', snapshotId: 'a'.repeat(64) };
const movement = (overrides = {}) => ({ date: '2026-10-01', accountCode: '120', sourceType: 'sale', sourceId: 'document-csv-sale', journalId: 'journal-csv-sale', journalNumber: 'J-CSV-1', description: 'Ürün "özel"; Türkçe 🙂', debit: '1200.00', credit: '0.00', balance: '1200.00', reversalOf: null, ...overrides });
const ledgerFixture = (resource = 'party-ledger') => ({ ...scope, ...(resource === 'party-ledger' ? { partyId: 'party-csv', name: 'CSV Cari' } : { cashAccountId: 'cash-csv', name: 'CSV Banka' }), rows: [movement(), movement({ date:'2026-10-03', sourceType:'receipt', sourceId:'payment-csv', journalId:'journal-csv-receipt', journalNumber:'J-CSV-2', description:'Kısmi tahsilat', debit:'0.00', credit:'400.00', balance:'800.00' })], balance: '800.00' });
const trialFixture = () => ({ ...scope, rows: [
  { accountCode:'120', accountName:'Alıcılar', debit:'1200.00', credit:'0.00', balance:'1200.00', sources:[movement()] },
  { accountCode:'600', accountName:'Yurt İçi Satışlar', debit:'0.00', credit:'1000.00', balance:'-1000.00', sources:[movement({ debit:'0.00', credit:'1000.00' })] },
  { accountCode:'391', accountName:'Hesaplanan Vergi', debit:'0.00', credit:'200.00', balance:'-200.00', sources:[movement({ debit:'0.00', credit:'200.00' })] },
], totalDebit:'1200.00', totalCredit:'1200.00', difference:'0.00' });

function rendered(resource, report, options) {
  const result = renderReportCsv(resource, report, options);
  assert.ok(Array.isArray(result.chunks) && result.chunks.every(Buffer.isBuffer));
  const bytes = Buffer.concat(result.chunks);
  assert.equal(result.byteLength, bytes.length);
  assert.equal(result.sha256, sha256Bytes(bytes));
  const records = parseCsvBytes(bytes);
  assert.equal(result.recordCount, records.length - 1, 'record count includes KAPSAM and excludes the header');
  assert.deepEqual(records[0], [...COMMON, ...(resource === 'trial-balance' ? TRIAL : LEDGER)]);
  const rows = csvObjects(records);
  assert.equal(rows[0]['Kayıt Türü'], 'KAPSAM');
  assert.equal(rows[0]['CSV Profili'], 'FA-CSV-1');
  assert.equal(rows[0]['Metin Koruması'], 'TAB_PREFIX_FOR_RISKY_TEXT');
  assert.equal(rows[0]['Tutar Profili'], 'DECIMAL_COMMA_LARGE_AMOUNT_TEXT_TAB');
  assert.equal(rows[0]['Rapor'], resource);
  assert.equal(rows[0]['Rapor Anlık Görüntüsü'], report.snapshotId);
  return { ...result, bytes, records, rows };
}
const exportError = (code, status) => error => error.code === code && error.status === status;
const stripGeneration = records => records.map((row, index) => index === 0 ? row : row.map((cell, column) => column === 10 ? '<generatedAt>' : cell));

async function fixture(t) {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'finance-csv-'));
  const app = createApp({ dbPath: path.join(directory, 'finance.sqlite'), seed: true });
  t.after(async () => {
    try { await app.close(); }
    finally { assert.equal(path.dirname(path.resolve(directory)), path.resolve(os.tmpdir())); assert.ok(path.basename(directory).startsWith('finance-csv-')); await rm(directory, { recursive:true, force:true }); }
  });
  await new Promise((resolve, reject) => { app.server.once('error', reject); app.server.listen(0, '127.0.0.1', resolve); });
  const origin = `http://127.0.0.1:${app.server.address().port}`;
  const admin = app.service.authenticate('admin@demo.local', 'Demo-2026!');
  async function request(url, { session, method = 'GET', body, rawBody, key = randomUUID() } = {}) {
    const headers = { ...(session ? { Cookie:session.cookie } : {}) };
    if (method !== 'GET') Object.assign(headers, { Origin:origin, 'Content-Type':'application/json', 'X-CSRF-Token':session?.csrfToken ?? '', 'Idempotency-Key':key });
    const response = await fetch(origin + url, { method, headers, body:rawBody ?? (body === undefined ? undefined : JSON.stringify(body)), redirect:'manual' });
    const bytes = Buffer.from(await response.arrayBuffer());
    const data = (response.headers.get('content-type') ?? '').includes('application/json') ? JSON.parse(bytes.toString('utf8')) : undefined;
    return { status:response.status, headers:response.headers, bytes, data };
  }
  async function login(username = 'admin@demo.local') {
    const result = await request('/api/login', { method:'POST', body:{ username, password:'Demo-2026!' } });
    assert.equal(result.status, 200);
    return { cookie:result.headers.get('set-cookie').split(';')[0], csrfToken:result.data.csrfToken };
  }
  const read = (resource, params = {}) => app.service.read(admin, COMPANY, resource, params);
  return { ...app, origin, admin, request, login, read };
}
function acceptance(service, admin) {
  const post = (action, input) => service.command(admin, COMPANY, action, input, randomUUID());
  const party = post('party.create', { code:'CSV-CUSTOMER', name:'=CSV "müşteri"; İstanbul 🙂', kind:'customer' });
  const sale = post('document.post', { kind:'sale', number:'CSV-SALE-001', partyId:party.id, date:'2026-10-01', dueDate:'2026-10-31', lines:[{ description:'Türkçe "satış"; 🙂', quantity:'1', unitPrice:'1000', taxRate:'20' }] });
  const purchase = post('document.post', { kind:'purchase', number:'CSV-BUY-001', partyId:'demo-supplier', date:'2026-10-01', dueDate:'2026-10-31', lines:[{ description:'Alış', quantity:'1', unitPrice:'500', taxRate:'20' }] });
  const receipt = post('payment.post', { documentId:sale.id, cashAccountId:'demo-bank', date:'2026-10-03', amount:'400', number:'CSV-RECEIPT-001' });
  const payment = post('payment.post', { documentId:purchase.id, cashAccountId:'demo-bank', date:'2026-10-03', amount:'250', number:'CSV-PAY-001' });
  return { party, sale, purchase, receipt, payment };
}
function exportUrl(resource, report, params = {}, companyId = COMPANY) {
  const query = new URLSearchParams({ ...params, snapshot:report.snapshotId });
  if (report.asOf) query.set('asOf', report.asOf);
  return `/api/companies/${companyId}/${resource}/export.csv?${query}`;
}
function httpCsv(result, resource, report, dimensionId = '') {
  assert.equal(result.status, 200, JSON.stringify(result.data));
  assert.match(result.headers.get('content-type'), /^text\/csv\s*;\s*charset=utf-8$/i);
  assert.equal(result.headers.get('x-csv-profile'), 'FA-CSV-1');
  assert.equal(result.headers.get('x-csv-bytes'), String(result.bytes.length));
  assert.equal(result.headers.get('content-length'), String(result.bytes.length));
  assert.equal(result.headers.get('x-csv-sha256'), sha256Bytes(result.bytes));
  assert.equal(result.headers.get('x-csv-company'), report.companyId);
  assert.equal(result.headers.get('x-csv-report'), resource);
  assert.equal(result.headers.get('x-csv-as-of'), report.asOf ?? 'all');
  assert.equal(result.headers.get('x-csv-dimension'), dimensionId);
  assert.equal(result.headers.get('x-csv-snapshot'), report.snapshotId);
  const expectedFilename = `${resource}_${report.companyId.replace(/[^A-Za-z0-9_-]/g,'_').slice(0,100)||'company'}_${report.asOf ?? 'all'}.csv`;
  assert.equal(result.headers.get('content-disposition'), `attachment; filename="${expectedFilename}"`);
  const records = parseCsvBytes(result.bytes);
  assert.deepEqual(records[0], [...COMMON, ...(resource === 'trial-balance' ? TRIAL : LEDGER)]);
  const rows = csvObjects(records);
  assert.equal(rows[0]['Rapor Anlık Görüntüsü'], report.snapshotId);
  assert.equal(rows[0]['Finans Tarihi Kesiti'], report.asOf ?? 'all');
  return { records, rows };
}
function jsonError(result, status, code) {
  assert.equal(result.status, status);
  assert.equal(result.data?.error?.code, code);
  assert.match(result.headers.get('content-type'), /^application\/json/);
  assert.equal(result.headers.get('content-disposition'), null);
  assert.equal(result.headers.get('x-csv-sha256'), null);
  assert.notDeepEqual([...result.bytes.subarray(0,3)], [0xef,0xbb,0xbf]);
}

test('CSV exact columns separate account summaries, source movements and explicit empty metadata', () => {
  const trial = rendered('trial-balance', trialFixture());
  const summaries = trial.rows.filter(row => row['Kayıt Türü'] === 'HESAP ÖZETİ');
  const sources = trial.rows.filter(row => row['Kayıt Türü'] === 'KAYNAK HAREKETİ');
  assert.equal(summaries.length, 3); assert.equal(sources.length, 3);
  assert.equal(summaries[0]['Özet Borç'], '1200,00'); assert.equal(summaries[0]['Hareket Borç'], '');
  assert.equal(sources[0]['Hareket Borç'], '1200,00'); assert.equal(sources[0]['Özet Borç'], '');
  assert.equal(sources[0]['Kaynak Kimliği'], 'document-csv-sale'); assert.equal(sources[0]['Fiş Kimliği'], 'journal-csv-sale');
  assert.equal(trial.rows[0]['Genel Borç'], '1200,00'); assert.equal(trial.rows[0]['Genel Alacak'], '1200,00'); assert.equal(trial.rows[0]['Mizan Farkı'], '0,00');
  for (const resource of ['party-ledger','cash-ledger']) {
    const report = ledgerFixture(resource);
    const result = rendered(resource, report);
    assert.equal(result.rows[0]['Son Bakiye'], '800,00');
    assert.equal(result.rows[1]['Açıklama'], 'Ürün "özel"; Türkçe 🙂');
    assert.equal(result.rows[2]['Hareket Sonrası Bakiye'], '800,00');
    assert.equal(result.rows[1]['Son Bakiye'], '', 'movement and report closing balance occupy separate cells');
    const empty = rendered(resource, { ...report, rows:[], balance:'0.00', asOf:'1900-01-01' });
    assert.equal(empty.rows.length, 1); assert.equal(empty.rows[0]['Son Bakiye'], '0,00');
    assert.equal(empty.rows[0]['Finans Tarihi Kesiti'], '1900-01-01');
  }
});

test('CSV preserves quoted Unicode/newlines and guards risky text without altering exact monetary signs', () => {
  const risks = ['=2+2','+CMD','-10+7','@SUM(1;2)',' \u200b=1','＝1','\ttext','line\ntext','line\r\ntext'];
  for (const text of risks) {
    const report = ledgerFixture(); report.name = text; report.rows[0].description = text;
    const result = rendered('party-ledger', report);
    assert.equal(result.rows[0]['Cari Adı'], '\t' + text, `guarded dimension text ${JSON.stringify(text)}`);
    assert.equal(result.rows[1]['Açıklama'], '\t' + text, `guarded description ${JSON.stringify(text)}`);
  }
  const report = ledgerFixture(); report.rows[0].debit = '184467440737095516.14'; report.rows[0].credit = '0.00'; report.rows[0].balance = '-184467440737095516.14'; report.balance = '-184467440737095516.14';
  const large = rendered('party-ledger', report);
  assert.equal(large.rows[1]['Hareket Borç'], '\t184467440737095516,14');
  assert.equal(large.rows[1]['Hareket Sonrası Bakiye'], '\t-184467440737095516,14');
  assert.equal(large.rows[0]['Son Bakiye'], '\t-184467440737095516,14');
  assert.ok(large.bytes.includes(Buffer.from('184467440737095516,14')));
  assert.equal(rendered('party-ledger', { ...ledgerFixture(), balance:'-10.00' }).rows[0]['Son Bakiye'], '-10,00');
});

test('CSV cell, byte and record budgets reject loss or truncation and a 4000-row fixture stays exact', () => {
  for (const value of ['NUL\0suffix','\ud800','\udfff','control\u0001suffix']) {
    assert.throws(() => renderReportCsv('party-ledger', { ...ledgerFixture(), name:value }), exportError('CSV_INVALID_INPUT',400));
  }
  for (const amount of ['01.00','1e3','0.1',1,Infinity]) assert.throws(() => renderReportCsv('party-ledger', { ...ledgerFixture(), balance:amount }), exportError('CSV_INVALID_INPUT',400));
  assert.throws(() => renderReportCsv('party-ledger', { ...ledgerFixture(), name:'x'.repeat(32768) }), exportError('CSV_INVALID_INPUT',400));
  assert.equal(rendered('party-ledger', { ...ledgerFixture(), name:'x'.repeat(32767) }).rows[0]['Cari Adı'].length,32767);
  assert.throws(() => renderReportCsv('party-ledger', { ...ledgerFixture(), name:'='+'x'.repeat(32766) }), exportError('CSV_INVALID_INPUT',400), 'the protective TAB counts toward the cell limit');
  assert.throws(() => renderReportCsv('party-ledger', { ...ledgerFixture(), name:('x\n').repeat(254) }), exportError('CSV_INVALID_INPUT',400));
  const report = ledgerFixture();
  report.rows = Array.from({length:4000}, (_, index) => movement({ sourceId:`wire-${index}`, journalId:`wire-journal-${index}`, debit:'1.00', credit:'0.00', balance:`${index+1}.00`, description:'Türkçe "satır"; 🙂' })); report.balance = '4000.00';
  const result = rendered('party-ledger', report);
  assert.equal(result.rows.length, 4001); assert.equal(result.rows.at(-1)['Kaynak Kimliği'], 'wire-3999'); assert.equal(result.rows.at(-1)['Hareket Sonrası Bakiye'], '4000,00');
  assert.throws(() => renderReportCsv('party-ledger', report, { maxBytes:result.byteLength-1 }), exportError('CSV_EXPORT_TOO_LARGE',413));
  assert.equal(rendered('party-ledger',report,{maxBytes:result.byteLength}).byteLength,result.byteLength);
  assert.equal(rendered('party-ledger',ledgerFixture(),{maxRecords:3}).recordCount,3);
  assert.throws(() => renderReportCsv('party-ledger', ledgerFixture(), {maxRecords:2}), exportError('CSV_EXPORT_TOO_LARGE',413));
});

test('HTTP CSV downloads reconcile current, historical and empty snapshots with digests and unchanged financial/audit data', async t => {
  const f = await fixture(t); const refs = acceptance(f.service, f.admin); const session = await f.login();
  const before = f.service.verifyAll();
  assert.equal(f.read('overview').cashBalance, '20150.00');
  for (const resource of ['trial-balance','party-ledger','cash-ledger']) {
    const dimension = resource === 'party-ledger' ? { partyId:refs.party.id } : resource === 'cash-ledger' ? { cashAccountId:'demo-bank' } : {};
    for (const asOf of [undefined,'2026-10-02','1900-01-01']) {
      const report = f.read(resource, { ...dimension, ...(asOf ? {asOf} : {}) });
      assert.match(report.snapshotId, /^[a-f0-9]{64}$/);
      const result = await f.request(exportUrl(resource, report, dimension), {session});
      const parsed = httpCsv(result, resource, report, Object.values(dimension)[0] ?? '');
      if (resource === 'trial-balance') {
        assert.equal(parsed.rows[0]['Genel Borç'], report.totalDebit.replace('.',','));
        assert.equal(parsed.rows[0]['Genel Alacak'], report.totalCredit.replace('.',','));
        assert.equal(parsed.rows[0]['Mizan Farkı'], '0,00');
        const expected = report.rows.flatMap(account => account.sources.map(source => `${account.accountCode}:${source.sourceId}:${source.journalId}:${source.debit}:${source.credit}`));
        const actual = parsed.rows.filter(row => row['Kayıt Türü'] === 'KAYNAK HAREKETİ').map(row => `${row['Hesap Kodu']}:${row['Kaynak Kimliği']}:${row['Fiş Kimliği']}:${row['Hareket Borç'].replace(',','.')}:${row['Hareket Alacak'].replace(',','.')}`);
        assert.deepEqual(actual, expected);
      } else {
        assert.equal(parsed.rows[0]['Son Bakiye'], report.balance.replace('.',','));
        assert.deepEqual(parsed.rows.slice(1).map(row => row['Kaynak Kimliği']), report.rows.map(row => row.sourceId));
      }
      if (asOf === '1900-01-01') assert.equal(parsed.rows.filter(row => ['HAREKET','KAYNAK HAREKETİ'].includes(row['Kayıt Türü'])).length, 0);
      const repeated = httpCsv(await f.request(exportUrl(resource, report, dimension), {session}), resource, report, Object.values(dimension)[0] ?? '');
      assert.deepEqual(stripGeneration(repeated.records), stripGeneration(parsed.records), 'same snapshot repeats exactly apart from generatedAt');
    }
  }
  const currentParty = f.read('party-ledger', {partyId:refs.party.id});
  const partyCsv = httpCsv(await f.request(exportUrl('party-ledger', currentParty, {partyId:refs.party.id}), {session}), 'party-ledger', currentParty, refs.party.id);
  assert.equal(partyCsv.rows[0]['Cari Adı'], '\t' + refs.party.name);
  const after = f.service.verifyAll(); assert.equal(after.ok, true); assert.deepEqual(after.audit, before.audit); assert.deepEqual(after.companies, before.companies);
});

test('HTTP CSV permits read roles and denies unauthenticated, foreign scope and invalid/duplicate queries without CSV bytes', async t => {
  const f = await fixture(t); const report = f.read('trial-balance'); const validUrl = exportUrl('trial-balance', report);
  jsonError(await f.request(validUrl),401,'AUTH_REQUIRED');
  for (const username of ['admin@demo.local','accountant@demo.local','viewer@demo.local']) httpCsv(await f.request(validUrl,{session:await f.login(username)}),'trial-balance',report);
  const viewer = await f.login('viewer@demo.local'); const outsider = await f.login('outsider@demo.local');
  jsonError(await f.request(validUrl,{session:outsider}),403,'FORBIDDEN');
  jsonError(await f.request(validUrl.replace('/demo-company/','/demo-company-2/'),{session:viewer}),403,'FORBIDDEN');
  const admin = await f.login(); const foreign = f.service.command(f.admin,'demo-company-2','party.create',{code:'FOREIGN-CSV',name:'Other-company only',kind:'customer'},randomUUID());
  jsonError(await f.request(`/api/companies/${COMPANY}/party-ledger/export.csv?partyId=${foreign.id}&snapshot=${report.snapshotId}`,{session:admin}),404,'NOT_FOUND');
  const badQueries = ['',`snapshot=${report.snapshotId}&snapshot=${report.snapshotId}`,`snapshot=${report.snapshotId}&unexpected=1`,`snapshot=short`,`snapshot=${report.snapshotId}&asOf=1899-12-31`,`snapshot=${report.snapshotId}&partyId=demo-customer`];
  for (const query of badQueries) {
    const result = await f.request(`/api/companies/${COMPANY}/trial-balance/export.csv?${query}`,{session:admin});
    assert.equal(result.status,400); assert.ok(result.data?.error?.code); assert.equal(result.headers.get('content-disposition'),null); assert.equal(result.headers.get('x-csv-sha256'),null);
  }
});

test('HTTP CSV rejects a changed displayed snapshot, enforces pre-header limits and stops a backpressured owned transport on client abort', async t => {
  const f = await fixture(t); const session = await f.login(); const prior = f.read('trial-balance');
  acceptance(f.service,f.admin);
  jsonError(await f.request(exportUrl('trial-balance',prior),{session}),409,'REPORT_CHANGED');
  const fresh = f.read('trial-balance'); assert.notEqual(fresh.snapshotId,prior.snapshotId); httpCsv(await f.request(exportUrl('trial-balance',fresh),{session}),'trial-balance',fresh);
  let materialized = false; const actualPostedLines = f.service._postedLines;
  f.service._postedLines = function(...args) { materialized = true; return actualPostedLines.apply(this,args); };
  try { assert.throws(() => f.service.read(f.admin,COMPANY,'trial-balance',{}, {maxSourceRows:0}),exportError('CSV_EXPORT_TOO_LARGE',413)); assert.equal(materialized,false,'source count budget rejects inside authorization snapshot before materializing rows'); }
  finally { f.service._postedLines = actualPostedLines; }

  // Isolated wire fixture, not proof of 4000 persisted financial transactions.
  // Every intercepted read first invokes the actual authorized scoped service read.
  const actualRead = f.service.read.bind(f.service); let authorizedExportReads = 0; let oversized = false;
  f.service.read = (user, companyId, resource, params, options) => {
    const actual = actualRead(user,companyId,resource,params,options);
    if (companyId !== COMPANY || resource !== 'cash-ledger' || params.cashAccountId !== 'demo-bank') return actual;
    if (options?.maxSourceRows === 100000) ++authorizedExportReads;
    const rows = Array.from({length:4000},(_,index) => movement({ accountCode:'102',sourceId:`wire-${index}`,journalId:`wire-journal-${index}`,debit:'1.00',credit:'0.00',balance:`${index+1}.00`,description:oversized?'x'.repeat(5000):'Transport fixture '.repeat(12) }));
    return f.service._reportSnapshot({...actual,rows,balance:'4000.00'});
  };
  const wire = f.service.read(f.admin,COMPANY,'cash-ledger',{cashAccountId:'demo-bank'});
  const counters = { writes:0, backpressure:0, drain:0, heldDrain:0, close:0, finish:0 };
  let closed;
  const responseClosed = new Promise(resolve => { closed = resolve; });
  let holdDrain;
  const drainHeld = new Promise(resolve => { holdDrain = resolve; });
  let transport, clientRequest, clientResponse;
  const listener = (request,response) => {
    if (!request.url.includes('/cash-ledger/export.csv')) return;
    transport = response;
    const write = response.write;
    response.write = function(...args) { ++counters.writes; const result = write.apply(this,args); if (!result) ++counters.backpressure; return result; };
    const emit = response.emit;
    // Hold an actual Node drain notification; never fabricate write(false).
    // A paused client alone may still allow the complete file into OS buffers
    // before headers arrive. This barrier pins the writer's pending wait.
    response.emit = function(event,...args) {
      if (event === 'drain') { ++counters.heldDrain; holdDrain(); return false; }
      return emit.call(this,event,...args);
    };
    response.on('drain',()=>++counters.drain); response.on('finish',()=>++counters.finish); response.on('close',()=>{++counters.close;closed();});
  };
  f.server.prependListener('request',listener);
  const bounded = async (promise,message) => {
    let timer;
    try { return await Promise.race([promise,new Promise((_,reject)=>{timer=setTimeout(()=>reject(new Error(message)),5000);})]); }
    finally { clearTimeout(timer); }
  };
  try {
    await bounded(new Promise((resolve,reject) => {
      clientRequest = http.get(f.origin + exportUrl('cash-ledger',wire,{cashAccountId:'demo-bank'}),{headers:{Cookie:session.cookie}},response => {
        clientResponse = response;
        try { assert.equal(response.statusCode,200); response.pause(); resolve(); }
        catch(error) { reject(error); }
      });
      clientRequest.on('error',error=>{if(error.code!=='ECONNRESET')reject(error);});
    }),'Owned CSV response headers did not arrive');
    await bounded(drainHeld,'Actual Node backpressure did not reach the controlled drain boundary');
    const stoppedWrites = counters.writes;
    assert.equal(transport.writableFinished,false,'writer is still awaiting the held drain before client abort');
    clientResponse.destroy(); clientRequest.destroy();
    await bounded(responseClosed,'Owned CSV response did not close after client abort');
    assert.ok(counters.writes>0); assert.ok(counters.backpressure>0,'actual Node response encountered backpressure'); assert.ok(counters.close>0); assert.equal(counters.finish,0,'aborted transport does not complete the file'); assert.equal(authorizedExportReads,1,'one actual authorized report read per export');
    assert.ok(counters.heldDrain>0); assert.equal(counters.drain,0);
    assert.equal(transport.listenerCount('drain'),1,'close removes the writer wait listener, leaving only the fixture observer');
    assert.equal(counters.writes,stoppedWrites,'writer stops at the controlled wait when the owned client closes');
    console.info('CSV_ABORT_TRANSPORT '+JSON.stringify({...counters,writerDrainWaitRemoved:true,controlledNativeDrain:true}));
    oversized=true; const tooLarge=f.service.read(f.admin,COMPANY,'cash-ledger',{cashAccountId:'demo-bank'});
    jsonError(await f.request(exportUrl('cash-ledger',tooLarge,{cashAccountId:'demo-bank'}),{session}),413,'CSV_EXPORT_TOO_LARGE');
  } finally { clientResponse?.destroy(); clientRequest?.destroy(); f.server.removeListener('request',listener); f.service.read=actualRead; }
  assert.equal(f.service.verifyAll().ok,true);
});

test('Source Unicode and invalid raw UTF-8 are rejected before persistence; paired emoji remain byte-exact', async t => {
  const f=await fixture(t); const session=await f.login();
  const counts=()=>Object.fromEntries(['companies','parties','documents','document_lines','journals','journal_lines','audit','outbox','idempotency'].map(table=>[table,f.service.db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get().n]));
  for(const invalid of ['bad\ud800tail','bad\udfff tail','NUL\0suffix']) {
    for(const target of ['party','company','description']) {
      const before=counts(); const key=randomUUID();
      const invoke=()=> target==='company'?f.service.createCompany(f.admin,{name:invalid},key):f.service.command(f.admin,COMPANY,target==='party'?'party.create':'document.post',target==='party'?{code:'UNICODE-BAD',name:invalid,kind:'customer'}:{kind:'sale',number:'UNICODE-BAD',partyId:'demo-customer',date:'2026-10-03',dueDate:'2026-10-31',lines:[{description:invalid,quantity:'1',unitPrice:'10',taxRate:'20'}]},key);
      assert.throws(invoke,error=>error.status===400); assert.deepEqual(counts(),before,`${target} rejects before financial/audit/idempotency effects`);
    }
  }
  const before=counts();
  const invalidBody=Buffer.concat([Buffer.from('{"code":"RAW-UTF8","name":"'),Buffer.from([0xff]),Buffer.from('","kind":"customer"}')]);
  jsonError(await f.request(`/api/companies/${COMPANY}/parties`,{session,method:'POST',rawBody:invalidBody}),400,'INVALID_JSON'); assert.deepEqual(counts(),before);
  const name='Türkçe İstanbul 🙂 𝄞'; const party=f.service.command(f.admin,COMPANY,'party.create',{code:'UNICODE-GOOD',name,kind:'customer'},randomUUID());
  assert.equal(party.name,name); assert.equal(f.read('parties').find(row=>row.id===party.id).name,name);
  const document=f.service.command(f.admin,COMPANY,'document.post',{kind:'sale',number:'UNICODE-GOOD',partyId:party.id,date:'2026-10-03',dueDate:'2026-10-31',lines:[{description:name,quantity:'1',unitPrice:'10',taxRate:'20'}]},randomUUID());
  assert.equal(f.read('document',{id:document.id}).lines[0].description,name); assert.equal(f.service.verifyAll().ok,true);
});
