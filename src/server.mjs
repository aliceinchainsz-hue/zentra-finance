import { exportInteropBundle, previewInteropImport, applyInteropImport } from './core/interop.mjs';
import { capacityStatus } from './core/capacity-status.mjs';
import http from 'node:http';
import { readFileSync, mkdirSync, appendFileSync, existsSync, statSync } from 'node:fs';
import { resolve, dirname, extname, sep } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { randomUUID } from 'node:crypto';
import { FinanceService } from './core/service.mjs';
import { renderReportCsv } from './core/csv.mjs';
import { renderStockCsv } from './core/stock-csv.mjs';
import { renderAgingCsv, renderVatCsv } from './core/report-csv.mjs';
import { Sessions } from './auth.mjs';

const projectRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const publicRoot = resolve(projectRoot, 'public');
const productVersion = JSON.parse(readFileSync(resolve(projectRoot, 'package.json'), 'utf8')).version;
const maxBodyBytes = 256 * 1024;
const csvMaxBytes = 16 * 1024 * 1024;
const csvMaxSourceRows = 100_000;
const mimeTypes = { '.html': 'text/html; charset=utf-8', '.css': 'text/css; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.mjs': 'text/javascript; charset=utf-8', '.svg': 'image/svg+xml', '.png': 'image/png' };
const publicUser = user => ({ id: user.id, username: user.username, name: user.name, role: user.role, tenantId: user.tenantId, companyIds: user.companyIds, active: user.active, revision: user.revision });
const expiredSessionCookie = 'finance_session=; HttpOnly; SameSite=Strict; Path=/; Max-Age=0';
const fail = (status, code, message) => { throw Object.assign(new Error(message), { status, code }); };

function json(res, status, value, headers = {}) {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', ...headers });
  res.end(JSON.stringify(value));
}

async function body(req,limit=maxBodyBytes) {
  if (!String(req.headers['content-type'] || '').startsWith('application/json')) fail(415, 'CONTENT_TYPE', 'JSON içerik türü gereklidir.');
  const chunks = []; let bytes = 0;
  for await (const chunk of req) { bytes += chunk.length; if (bytes > limit) fail(413, 'BODY_TOO_LARGE', limit===maxBodyBytes?'İstek en fazla 256 KB olabilir.':'PDF kanıtı isteği en fazla 12 MiB olabilir.'); chunks.push(chunk); }
  let data;
  try { data = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks))); } catch { fail(400, 'INVALID_JSON', 'Geçerli UTF-8 JSON gövdesi gereklidir.'); }
  if (!data || typeof data !== 'object' || Array.isArray(data)) fail(400, 'INVALID_JSON', 'JSON nesnesi gereklidir.');
  return data;
}

function exportQuery(url, resource) {
  const dimension = resource === 'party-ledger' ? 'partyId' : resource === 'cash-ledger' ? 'cashAccountId' : resource === 'stock-ledger' ? 'productId' : null;
  const allowed = new Set(['snapshot', 'asOf', ...(dimension ? [dimension] : [])]);
  for (const name of url.searchParams.keys()) {
    if (!allowed.has(name) || url.searchParams.getAll(name).length !== 1) fail(400, 'CSV_QUERY', 'CSV rapor parametreleri geçersiz veya tekrarlı.');
  }
  const snapshot = url.searchParams.get('snapshot');
  if (!snapshot || !/^[a-f0-9]{64}$/.test(snapshot)) fail(400, 'CSV_SNAPSHOT_REQUIRED', 'Önce raporu yükleyin; geçerli rapor anlık görüntüsü gereklidir.');
  if (dimension && !url.searchParams.get(dimension)) fail(400, 'CSV_DIMENSION_REQUIRED', 'Cari veya kasa/banka seçimi gereklidir.');
  const params = Object.fromEntries([...url.searchParams].filter(([name]) => name !== 'snapshot'));
  return { params, snapshot };
}

async function writeCsv(req, res, csv, headers, safeLog) {
  let recorded = false;
  const record = code => { if (recorded) return; recorded = true; safeLog(code); };
  res.once('finish', () => record());
  res.once('close', () => { if (!res.writableFinished) record('CSV_CANCELLED'); });
  res.setTimeout(30_000, () => res.destroy());
  if (req.aborted || res.destroyed) { record('CSV_CANCELLED'); return; }
  res.writeHead(200, headers);
  try {
    for (const chunk of csv.chunks) {
      if (req.aborted || res.destroyed) { record('CSV_CANCELLED'); return; }
      if (res.write(chunk)) continue;
      await new Promise((resolveDrain, rejectDrain) => {
        const cleanup = () => { res.off('drain', drained); res.off('close', closed); res.off('error', failed); };
        const drained = () => { cleanup(); resolveDrain(); };
        const closed = () => { cleanup(); rejectDrain(Object.assign(new Error('CSV download closed'), { code: 'CSV_CANCELLED' })); };
        const failed = error => { cleanup(); rejectDrain(error); };
        res.once('drain', drained); res.once('close', closed); res.once('error', failed);
        if (res.destroyed) closed();
      });
    }
    res.end();
  } catch (error) {
    record(error.code === 'CSV_CANCELLED' ? 'CSV_CANCELLED' : 'CSV_STREAM_ERROR');
    res.destroy();
  }
}

// singleUser is trusted source configuration; no HTTP/environment mode switch.
export function createApp({ dbPath = resolve(projectRoot, 'data', 'finance.sqlite'), logPath, server: suppliedServer, singleUser = false } = {}) {
  if (dbPath !== ':memory:') mkdirSync(dirname(resolve(dbPath)), { recursive: true });
  const service = new FinanceService(dbPath,{singleUser});
  try {
    if (!service._get('SELECT id FROM users WHERE active=1 LIMIT 1')) {
      const error = new Error('Bu veri profilinde etkin kullanıcı hesabı bulunmuyor. Güvenli ilk yönetici kurulumu gerekiyor; otomatik demo hesabı oluşturulmadı.');
      error.code='FIRST_SETUP_REQUIRED';error.status=503;throw error;
    }
    service._assertSingleUserProfile();
  } catch (error) { try { service.close(); } catch {} throw error; }
  const sessions = new Sessions();
  const sessionReply=(user,csrfToken)=>({user:publicUser(user),csrfToken,...(service.singleUser?{userMode:'single-user'}:{})});
  const server = suppliedServer || http.createServer();
  server.on('request', async (req, res) => {
    const requestId = randomUUID(); const started = Date.now();
    res.setHeader('X-Request-Id', requestId);
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'same-origin');
    res.setHeader('X-Frame-Options', 'DENY');
    res.setHeader('Content-Security-Policy', "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; object-src 'none'; form-action 'self'");
    res.setHeader('Permissions-Policy', 'camera=(), microphone=(), geolocation=()');
    let user;
    const safeLog = errorCode => {
      if (!logPath) return;
      const event = { timestamp: new Date().toISOString(), requestId, method: req.method, path: String(req.url || '').split('?')[0].slice(0,200), status: res.statusCode, durationMs: Date.now()-started, userId: user?.id || null, errorCode: errorCode || null };
      try { appendFileSync(logPath, JSON.stringify(event)+'\n', { encoding: 'utf8', mode: 0o600 }); } catch { /* Never log bodies, credentials or cookies. */ }
    };
    try {
      const port = server.address()?.port;
      const host = String(req.headers.host || '');
      if (host !== `127.0.0.1:${port}` && host !== `localhost:${port}`) fail(403, 'HOST_REJECTED', 'Yerel sunucu adresi gereklidir.');
      const url = new URL(req.url, `http://${host}`);
      const path = url.pathname;
      const mutating = !['GET', 'HEAD'].includes(req.method);
      if (mutating && req.headers.origin !== `http://${host}`) fail(403, 'ORIGIN_REJECTED', 'İstek kaynağı doğrulanamadı.');
      if (req.method === 'GET' && path === '/health') { service._assertStorageReady();service._assertSingleUserProfile();json(res,200,{ status:'ok', product:'Zentra Finance', mode:'local', version:productVersion }); safeLog(); return; }
      if (req.method === 'POST' && path === '/api/login') {
        if (!sessions.rateLimit(req.socket.remoteAddress)) fail(429, 'LOGIN_RATE_LIMIT', 'Çok fazla giriş denemesi. Daha sonra tekrar deneyin.');
        const data = await body(req);
        if (typeof data.username !== 'string' || typeof data.password !== 'string' || data.username.length > 200 || data.password.length > 256) fail(400,'LOGIN_FIELDS','Kullanıcı adı ve parola gereklidir.');
        user = service.authenticate(data.username,data.password);
        if (!user) fail(401,'INVALID_CREDENTIALS','Kullanıcı adı veya parola hatalı.');
        sessions.remove(req);
        const result = sessions.create(user.id, user.authVersion);
        json(res,200,sessionReply(user,result.session.csrfToken),{'Set-Cookie':`finance_session=${result.token}; HttpOnly; SameSite=Strict; Path=/; Max-Age=14400`}); safeLog(); return;
      }
      if (path.startsWith('/api/')) {
        const session = sessions.get(req);
        if (!session) fail(401,'AUTH_REQUIRED','Oturum açmanız gerekiyor.');
        const currentUser = service.getUser(session.userId);
        if (!currentUser || currentUser.authVersion !== session.authVersion) { sessions.remove(req); fail(401,'AUTH_REQUIRED','Oturum geçersiz.'); }
        // Preserve the login-captured epoch through body awaiting and the core
        // transaction. A newly fetched epoch must never renew an old cookie.
        user = { ...currentUser, authVersion: session.authVersion };
        // Fresh profile enforcement also covers session/account and cached API replies.
        if(service.singleUser)service._authorize(user);
        if (mutating && !sessions.verifyCsrf(session,req.headers['x-csrf-token'])) fail(403,'CSRF_REJECTED','İstek güvenlik anahtarı geçersiz.');
        if (req.method === 'GET' && path === '/api/session') { json(res,200,sessionReply(user,session.csrfToken)); safeLog(); return; }
        if (req.method === 'POST' && path === '/api/logout') { sessions.remove(req); json(res,200,{ok:true},{'Set-Cookie':expiredSessionCookie}); safeLog(); return; }
        const csvMatch = path.match(/^\/api\/companies\/([^/]+)\/(trial-balance|party-ledger|cash-ledger|stock-ledger)\/export\.csv$/);
        if (csvMatch) {
          if (req.method !== 'GET') fail(405, 'METHOD_NOT_ALLOWED', 'CSV yalnız GET isteğiyle indirilebilir.');
          let companyId;
          try { companyId = decodeURIComponent(csvMatch[1]); } catch { fail(400, 'INVALID_PATH', 'Geçersiz şirket kimliği.'); }
          const resource = csvMatch[2];
          const { params, snapshot } = exportQuery(url, resource);
          // The report, authorization, company name and source-row budget share
          // one read transaction. The formatter performs no additional reads.
          const report = service.read(user, companyId, resource, params, { maxSourceRows: csvMaxSourceRows });
          if (report.snapshotId !== snapshot) fail(409, 'REPORT_CHANGED', 'Rapor değişti. Raporu yenileyip CSV indirmeyi tekrar deneyin.');
          const csv = resource === 'stock-ledger' ? renderStockCsv(report, { maxBytes: csvMaxBytes, maxRecords: csvMaxSourceRows }) : renderReportCsv(resource, report, { maxBytes: csvMaxBytes, maxRecords: csvMaxSourceRows });
          if (!/^[A-Za-z0-9][A-Za-z0-9_.-]{0,159}\.csv$/.test(csv.filename)) fail(500, 'CSV_FILENAME', 'CSV dosya adı doğrulanamadı.');
          await writeCsv(req, res, csv, {
            'Content-Type': 'text/csv; charset=utf-8', 'Cache-Control': 'no-store',
            'Content-Disposition': `attachment; filename="${csv.filename}"`,
            'Content-Length': String(csv.byteLength), 'X-CSV-Bytes': String(csv.byteLength),
            'X-CSV-SHA256': csv.sha256, 'X-CSV-Profile': csv.profile,
            'X-CSV-Report': resource, 'X-CSV-Company': report.companyId,
            'X-CSV-As-Of': report.asOf ?? 'all',
            'X-CSV-Dimension': report.partyId ?? report.cashAccountId ?? report.productId ?? '',
            'X-CSV-Snapshot': report.snapshotId,
          }, safeLog);
          return;
        }
        const reportCsvMatch = path.match(/^\/api\/companies\/([^/]+)\/(aging|vat-summary)\/export\.csv$/);
        if (reportCsvMatch) {
          if (req.method !== 'GET') fail(405, 'METHOD_NOT_ALLOWED', 'CSV yalnız GET isteğiyle indirilebilir.');
          let companyId;
          try { companyId = decodeURIComponent(reportCsvMatch[1]); } catch { fail(400, 'INVALID_PATH', 'Geçersiz şirket kimliği.'); }
          const resource = reportCsvMatch[2], allowed = resource === 'aging' ? ['snapshot','asOf','referenceDate'] : ['snapshot','from','asOf'];
          for (const name of url.searchParams.keys()) if (!allowed.includes(name) || url.searchParams.getAll(name).length !== 1) fail(400, 'CSV_QUERY', 'CSV rapor parametreleri geçersiz veya tekrarlı.');
          const snapshot = url.searchParams.get('snapshot');
          if (!snapshot || !/^[a-f0-9]{64}$/.test(snapshot)) fail(400, 'CSV_SNAPSHOT_REQUIRED', 'Önce raporu yükleyin; geçerli rapor anlık görüntüsü gereklidir.');
          const params = Object.fromEntries([...url.searchParams].filter(([name]) => name !== 'snapshot'));
          const report = service.read(user, companyId, resource, params);
          // Aging binds the settlement list shown on screen; the VAT CSV binds the VAT report itself.
          if ((resource === 'aging' ? report.settlementSnapshotId : report.snapshotId) !== snapshot) fail(409, 'REPORT_CHANGED', 'Rapor değişti. Raporu yenileyip CSV indirmeyi tekrar deneyin.');
          const csv = (resource === 'aging' ? renderAgingCsv : renderVatCsv)(report, { maxBytes: csvMaxBytes, maxRecords: csvMaxSourceRows });
          if (!/^[A-Za-z0-9][A-Za-z0-9_.-]{0,159}\.csv$/.test(csv.filename)) fail(500, 'CSV_FILENAME', 'CSV dosya adı doğrulanamadı.');
          await writeCsv(req, res, csv, {
            'Content-Type': 'text/csv; charset=utf-8', 'Cache-Control': 'no-store',
            'Content-Disposition': `attachment; filename="${csv.filename}"`,
            'Content-Length': String(csv.byteLength), 'X-CSV-Bytes': String(csv.byteLength),
            'X-CSV-SHA256': csv.sha256, 'X-CSV-Profile': csv.profile,
            'X-CSV-Report': resource, 'X-CSV-Company': report.companyId,
            'X-CSV-As-Of': report.asOf ?? 'all', 'X-CSV-Dimension': '',
            'X-CSV-Snapshot': report.snapshotId,
            ...(resource === 'aging' ? { 'X-CSV-Source-Snapshot': report.settlementSnapshotId } : {}),
          }, safeLog);
          return;
        }
        const key = req.headers['idempotency-key'];
        if (mutating && (typeof key !== 'string' || !/^[A-Za-z0-9:._-]{1,128}$/.test(key))) fail(400,'IDEMPOTENCY_REQUIRED','Geçerli Idempotency-Key gereklidir.');
        if (path === '/api/access' || path === '/api/account') {
          if (req.method !== 'GET') fail(405,'METHOD_NOT_ALLOWED','Bu yöntem desteklenmiyor.');
          json(res,200,path === '/api/access' ? service.accessRead(user) : service.accountRead(user)); safeLog(); return;
        }
        const accessMatch = path.match(/^\/api\/access\/users(?:\/([^/]+)(?:\/(membership|password|sessions))?)?$/);
        const accountMatch = path.match(/^\/api\/account\/(password|sessions)$/);
        if (accessMatch || accountMatch) {
          if (req.method !== 'POST') fail(405,'METHOD_NOT_ALLOWED','Bu yöntem desteklenmiyor.');
          const secretCommand = Boolean(accountMatch?.[1] === 'password' || (accessMatch && (!accessMatch[1] || accessMatch[2] === 'password')));
          if (secretCommand && !sessions.rateLimit(`password:${req.socket.remoteAddress}`)) fail(429,'PASSWORD_RATE_LIMIT','Çok fazla parola işlemi. Daha sonra tekrar deneyin.');
          const input = await body(req);
          let action, targetId;
          if (accountMatch) {
            action = accountMatch[1] === 'password' ? 'account.password.change' : 'account.sessions.revoke';
          } else {
            if (accessMatch[1]) {
              try { targetId = decodeURIComponent(accessMatch[1]); } catch { fail(400,'INVALID_PATH','Geçersiz kullanıcı kimliği.'); }
              if (Object.hasOwn(input,'id') && input.id !== targetId) fail(400,'INVALID_PATH','Gövde ve yol kullanıcı kimliği eşleşmelidir.');
            }
            action = !targetId ? 'user.create' : ({ membership:'membership.set', password:'user.password.reset', sessions:'user.sessions.revoke' }[accessMatch[2]] || 'user.update');
          }
          const result = service.accessCommand(user,action,{ ...input,...(targetId ? {id:targetId} : {}) },key);
          // Cached replies leave the epoch unchanged; only a change during this
          // request closes the current cookie after returning its safe receipt.
          const after = service.getUser(user.id);
          const changedSelf = !after || after.authVersion !== session.authVersion;
          if (changedSelf) sessions.remove(req);
          json(res,201,result,changedSelf ? {'Set-Cookie':expiredSessionCookie} : {}); safeLog(); return;
        }
        if (path === '/api/companies') {
          if (req.method === 'GET') json(res,200,service.companies(user));
          else if (req.method === 'POST') json(res,201,service.createCompany(user,await body(req),key));
          else fail(405,'METHOD_NOT_ALLOWED','Bu yöntem desteklenmiyor.');
          safeLog(); return;
        }
        const match = path.match(/^\/api\/companies\/([^/]+)\/([a-z-]+)(?:\/([^/]+))?(?:\/(reverse|close|reserve|release|fulfill|cancel|confirm|void|readiness|review-close))?$/);
        if (!match) fail(404,'NOT_FOUND','API yolu bulunamadı.');
        const [, encodedCompanyId, resource, encodedId, operation] = match;
        let companyId, id;
        try { companyId = decodeURIComponent(encodedCompanyId); id = encodedId ? decodeURIComponent(encodedId) : undefined; } catch { fail(400,'INVALID_PATH','Geçersiz kaynak kimliği.'); }
        if (!service.companies(user).some(c=>c.id===companyId)) fail(403,'COMPANY_FORBIDDEN','Şirket erişimi reddedildi.');
        const params = Object.fromEntries(url.searchParams);
        if(resource==='document-files') {
          if(req.method!=='GET')fail(405,'METHOD_NOT_ALLOWED','PDF yalnız GET ile indirilebilir.');
          if(!id||operation||[...url.searchParams].length)fail(400,'VALIDATION','PDF yolu geçersiz.');
          const file=service.read(user,companyId,'document-file',{id});
          const filename=encodeURIComponent(file.fileName).replace(/['()*]/g,ch=>'%'+ch.charCodeAt(0).toString(16).toUpperCase());
          res.writeHead(200,{'Content-Type':'application/pdf','Content-Length':file.content.length,'Content-Disposition':`attachment; filename="invoice.pdf"; filename*=UTF-8''${filename}`,'Cache-Control':'no-store','Content-Security-Policy':"sandbox; default-src 'none'",'X-Content-Type-Options':'nosniff','X-Content-SHA256':file.sha256});
          res.end(file.content);safeLog();return;
        }
        if(resource==='document-evidence') {
          if(operation||req.method==='POST'&&(id||[...url.searchParams].length)||req.method==='GET'&&!id)fail(400,'VALIDATION','Belge kanıtı yolu geçersiz.');
          if(req.method==='GET'&&[...url.searchParams.keys()].some(name=>name!=='asOf'||url.searchParams.getAll(name).length!==1))fail(400,'VALIDATION','Belge kanıtı parametreleri geçersiz.');
        }
        if (['settlement-list','cash-flow','settlement-preview','cash-comparison','aging'].includes(resource)) {
          if (id || operation) fail(404,'NOT_FOUND','Takip raporu yolu bulunamadı.');
          if (req.method !== 'GET') fail(405,'METHOD_NOT_ALLOWED','Takip raporları yalnız GET isteğiyle okunabilir.');
          const names = resource==='cash-comparison' ? ['asOf','actualAsOf','horizonEnd','transport'] : resource==='settlement-preview' ? ['documentId'] : resource==='cash-flow' ? ['asOf','referenceDate','horizonEnd'] : ['asOf','referenceDate'];
          const allowedParameters = new Set(names);
          for (const name of url.searchParams.keys()) if (!allowedParameters.has(name) || url.searchParams.getAll(name).length!==1) fail(400,'VALIDATION','Takip raporu parametreleri geçersiz veya tekrarlı.');
          json(res,200,service.read(user,companyId,resource,params)); safeLog(); return;
        }
        if (resource==='vat-summary') {
          if (id || operation) fail(404,'NOT_FOUND','KDV özeti yolu bulunamadı.');
          if (req.method!=='GET') fail(405,'METHOD_NOT_ALLOWED','KDV özeti yalnız GET isteğiyle okunabilir.');
          for (const name of url.searchParams.keys()) if (!['asOf','from'].includes(name) || url.searchParams.getAll(name).length!==1) fail(400,'VALIDATION','KDV özeti parametreleri geçersiz veya tekrarlı.');
          json(res,200,service.read(user,companyId,'vat-summary',params)); safeLog(); return;
        }
        if (resource==='capacity') {
          if (req.method!=='GET' || id || operation || [...url.searchParams].length) fail(400,'VALIDATION','Kapasite yolu yalnız parametresiz GET kabul eder.');
          json(res,200,capacityStatus(service,user,companyId)); safeLog(); return;
        }
        if (resource==='interop') {
          if (operation || [...url.searchParams].length) fail(400,'VALIDATION','Veri aktarımı yolu ek parametre kabul etmez.');
          if (id==='export' && req.method==='GET') { json(res,200,exportInteropBundle(service,user,companyId)); safeLog(); return; }
          if ((id==='preview' || id==='apply') && req.method==='POST') {
            const input = await body(req,4*1024*1024);
            if (id==='preview') { json(res,200,previewInteropImport(service,user,companyId,input.bundle,input.options??{})); safeLog(); return; }
            json(res,201,applyInteropImport(service,user,companyId,input.bundle,input.expectedPreviewDigest,input.options??{})); safeLog(); return;
          }
          fail(404,'NOT_FOUND','Veri aktarımı işlemi bulunamadı.');
        }
        if (req.method === 'GET') {
          if(['correction-preview','correction-requests'].includes(resource)) {
            const keys=resource==='correction-preview'?['journalId','asOf']:['asOf'];
            if(operation || resource==='correction-preview' && id || [...url.searchParams.keys()].some(name=>!keys.includes(name) || url.searchParams.getAll(name).length!==1))fail(400,'VALIDATION','İnceleme talebi yolu veya parametreleri geçersiz.');
            json(res,200,service.read(user,companyId,resource==='correction-requests' && id?'correction-request':resource,{...params,...(id?{id}:{})}));safeLog();return;
          }
          if (resource==='periods' && id && operation==='readiness') {
            if ([...url.searchParams].length) fail(400,'VALIDATION','Dönem hazırlığı ek parametre kabul etmez.');
            json(res,200,service.read(user,companyId,'period-readiness',{id})); safeLog(); return;
          }
          if (resource==='reconciliation-preview' || resource==='reconciliations') {
            if (operation || (resource==='reconciliation-preview' && id)) fail(404,'NOT_FOUND','Mutabakat yolu bulunamadı.');
            const keys=resource==='reconciliation-preview'?new Set(['kind','targetId','asOf']):new Set();
            for (const name of url.searchParams.keys()) if (!keys.has(name) || url.searchParams.getAll(name).length!==1) fail(400,'VALIDATION','Mutabakat parametreleri geçersiz veya tekrarlı.');
            const readResource=resource==='reconciliations'&&id?'reconciliation':resource;
            json(res,200,service.read(user,companyId,readResource,{...params,...(id?{id}:{})})); safeLog(); return;
          }
          if(resource==='period-activity') {
            if(id || operation || [...url.searchParams.keys()].some(name=>!['periodId','asOf'].includes(name) || url.searchParams.getAll(name).length!==1))fail(400,'VALIDATION','Operasyonel dönem raporu parametreleri geçersiz.');
          }
          const allowed = ['overview','parties','cash-accounts','documents','payments','transfers','journals','trial-balance','party-ledger','cash-ledger','audit','integrity','periods','period-activity','products','stock-movements','stock-ledger','inventory-overview','refunds','orders','order-events','order-availability','document-evidence'];
          if (!allowed.includes(resource) || operation) fail(404,'NOT_FOUND','Rapor bulunamadı.');
          if (id && !['documents','payments','transfers','journals','stock-movements','refunds','orders','order-events','document-evidence'].includes(resource)) fail(404,'NOT_FOUND','Kaynak bulunamadı.');
          if (resource==='order-events'&&!id) fail(404,'NOT_FOUND','Kaynak kimliği gerekli.');
          const readResource = id ? ({documents:'document',payments:'payment',transfers:'transfer',journals:'journal','stock-movements':'stock-movement',refunds:'refund',orders:'order','order-events':'order-event','document-evidence':'document-evidence'}[resource]) : resource;
          json(res,200,service.read(user,companyId,readResource,{...params,...(id?{id}: {})})); safeLog(); return;
        }
        if (req.method !== 'POST') fail(405,'METHOD_NOT_ALLOWED','Bu yöntem desteklenmiyor.');
        if(resource==='correction-requests' && (id || operation || [...url.searchParams].length))fail(400,'VALIDATION','İnceleme talebi oluşturma ek yol veya URL parametresi kabul etmez.');
        if(resource==='periods' && !id && !operation && [...url.searchParams].length)fail(400,'VALIDATION','Operasyonel dönem tanımı URL parametresi kabul etmez.');
        if ((resource==='reconciliations' || resource==='periods' && operation==='review-close') && [...url.searchParams].length) fail(400,'VALIDATION','Mutabakat ve kapanış komutları URL parametresi kabul etmez.');
        const input = await body(req,resource==='document-evidence'?12*1024*1024:maxBodyBytes);
        if (id && (resource==='reconciliations' || resource==='periods' && operation==='review-close') && Object.hasOwn(input,'id') && input.id!==id) fail(400,'INVALID_PATH','Gövde ve yol kimliği eşleşmelidir.');
        if (resource === 'backups' && !id && !operation) {
          fail(403,'OPERATOR_REQUIRED','Tam kurulum yedeği yerel işletim yetkisi gerektirir. Şirket oturumuyla erişilemez.');
        }
        let action;
        if (!id && !operation) action = {'correction-requests':'correction-request.create','periods':'period.create','parties':'party.create','cash-accounts':'cash-account.create','documents':'document.post','document-evidence':'document.evidence.add','payments':'payment.post','transfers':'transfer.post','products':'product.create','stock-receipts':'stock.receipt.post','stock-deliveries':'stock.delivery.post','stock-returns':'stock.return.post','supplier-returns':'stock.supplier-return.post','refunds':'refund.post','orders':'order.create'}[resource];
        if (id && operation === 'reverse') action = {'documents':'document.reverse','payments':'payment.reverse','stock-movements':'stock.reverse','refunds':'refund.reverse','order-events':'order.fulfillment.reverse'}[resource];
        if (id && resource==='orders' && ['reserve','release','fulfill','cancel'].includes(operation)) action = `order.${operation}`;
        if (id && operation === 'close' && resource === 'periods') action = 'period.close';
        if (resource==='reconciliations' && !id && !operation) action='reconciliation.create';
        if (resource==='reconciliations' && id && ['confirm','void'].includes(operation)) action=`reconciliation.${operation}`;
        if (resource==='periods' && id && operation==='review-close') action='period.review-close';
        if (!action) fail(404,'NOT_FOUND','İşlem bulunamadı.');
        json(res,201,service.command(user,companyId,action,{...input,...(id?{id}:{})},key)); safeLog(); return;
      }
      if (!['GET','HEAD'].includes(req.method)) fail(405,'METHOD_NOT_ALLOWED','Bu yöntem desteklenmiyor.');
      let decoded;
      try { decoded = decodeURIComponent(path); } catch { fail(400,'INVALID_PATH','Geçersiz dosya yolu.'); }
      const file = resolve(publicRoot, decoded==='/'?'index.html':decoded.replace(/^\/+/,''));
      if (!file.startsWith(publicRoot+sep) || !mimeTypes[extname(file)] || !existsSync(file) || !statSync(file).isFile()) fail(404,'NOT_FOUND','Sayfa bulunamadı.');
      res.writeHead(200,{'Content-Type':mimeTypes[extname(file)],'Cache-Control':'no-cache'});
      res.end(req.method==='HEAD'?undefined:readFileSync(file)); safeLog();
    } catch (error) {
      if (res.writableEnded) return;
      if (res.headersSent || res.destroyed) { if (!res.destroyed) res.destroy(); safeLog('RESPONSE_INTERRUPTED'); return; }
      const status = Number.isInteger(error.status) && error.status >=400 && error.status <=599 ? error.status : 500;
      const code = status===500?'INTERNAL_ERROR':(error.code || 'REQUEST_REJECTED');
      json(res,status,{error:{code,message:status===500?'İşlem tamamlanamadı. İşlem kimliği ile günlükleri inceleyin.':error.message,requestId}});
      safeLog(code);
    }
  });
  server.requestTimeout = 20_000;
  server.headersTimeout = 10_000;
  server.keepAliveTimeout = 2_000;
  return { server,service,close: async()=> { if(server.listening) await new Promise((done,reject)=>server.close(error=>error?reject(error):done())); service.close(); } };
}

export async function startLocal({ dbPath = resolve(process.env.FINANCE_DB || resolve(projectRoot,'data','finance.sqlite')), port = Number(process.env.FINANCE_PORT || 4326), output = console.log, errorOutput = console.error } = {}) {
  if (!Number.isInteger(port) || port<1024 || port>65535) {
    errorOutput('Zentra Finance: FINANCE_PORT 1024-65535 arasında bir tam sayı olmalıdır. Veri dosyası açılmadı.');
    return {ok:false,exitCode:64,code:'INVALID_PORT'};
  }
  const server=http.createServer();
  try {
    await new Promise((done,reject)=>{
      const failed=error=>{server.off('listening',ready);reject(error);};
      const ready=()=>{server.off('error',failed);done();};
      server.once('error',failed);server.once('listening',ready);server.listen(port,'127.0.0.1');
    });
  } catch(error) {
    if(error.code==='EADDRINUSE') {
      errorOutput(`Zentra Finance: ${port} portu kullanımda. Bu denemede veri dosyası açılmadı. Açık çalışmayı kontrol edin veya FINANCE_PORT ile başka bir yerel port seçin. Mevcut süreç kapatılmadı.`);
      return {ok:false,exitCode:73,code:'PORT_IN_USE'};
    }
    errorOutput(`Zentra Finance: yerel port açılamadı (${error.code || 'LISTEN_FAILED'}). Veri dosyası açılmadı.`);
    return {ok:false,exitCode:73,code:'LISTEN_FAILED'};
  }
  let app;
  try {
    mkdirSync(dirname(resolve(dbPath)),{recursive:true});
    const freshInstallation=!existsSync(dbPath);
    app=createApp({dbPath,logPath:resolve(dirname(resolve(dbPath)),'requests.log'),server,singleUser:true});
    output(`Zentra Finance - yerel çalışma: http://127.0.0.1:${port}`);
    output(`Veri profili: ${resolve(dbPath)}`);
    output('Tarayıcıda yukarıdaki adresi açın. Bu pencere sunucudur; kapatınca oturum sona erer.');
    return {ok:true,exitCode:0,app,dbPath:resolve(dbPath),port,portBoundBeforeDatabase:true,freshInstallation};
  } catch(error) {
    if(app) {try {await app.close();} catch {}}
    else if(server.listening)await new Promise(done=>server.close(done));
    if(error.code==='FIRST_SETUP_REQUIRED') {
      errorOutput('Zentra Finance: bu veri profilinde etkin kullanıcı yok. Güvenli ilk yönetici kurulumu gerekiyor. İlk yöneticiyi oluşturmak için: npm run setup -- --profile <yeni-klasör>; ardından FINANCE_DB=<yeni-klasör>/finance.sqlite ile npm start çalıştırın (Windows: set FINANCE_DB=<yeni-klasör>\\finance.sqlite). Yalnızca denemek için: npm run demo. Hesap veya parola sıfırlanmadı.');
      return {ok:false,exitCode:77,code:'FIRST_SETUP_REQUIRED',firstSetupRequired:true,firstSetupImplemented:false};
    }
    if(error.code==='SINGLE_USER_PROFILE_CONFLICT') {
      errorOutput('Zentra Finance: tek kullanıcı çalışması tam bir etkin yerel hesap gerektirir. Bu profil birden fazla etkin hesap içeriyor. Hesap, parola veya finans kaydı değiştirilmedi; profilin hesap düzeni ayrıca değerlendirilmelidir.');
      return {ok:false,exitCode:78,code:'SINGLE_USER_PROFILE_CONFLICT'};
    }
    errorOutput(`Zentra Finance başlatılamadı (${error.code || 'STARTUP_FAILED'}). Veri yolunu ve Node.js sürümünü kontrol edin. Mevcut veriye geri yüklemek için rehberdeki yeni hedef yöntemini kullanın.`);
    return {ok:false,exitCode:74,code:'STARTUP_FAILED'};
  }
}

export async function runLocalCli(options) {
  const started=await startLocal(options);
  if(!started.ok){process.exitCode=started.exitCode;return started;}
  for(const signal of ['SIGINT','SIGTERM'])process.once(signal,()=>started.app.close().then(()=>process.exit(0)).catch(()=>process.exit(1)));
  return started;
}

if(process.argv[1] && import.meta.url===pathToFileURL(resolve(process.argv[1])).href)await runLocalCli();
