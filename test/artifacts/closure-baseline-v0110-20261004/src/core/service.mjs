import { DatabaseSync } from 'node:sqlite';
import { randomUUID, randomBytes, scryptSync, timingSafeEqual, createHash } from 'node:crypto';
import { dirname, resolve } from 'node:path';
import { mkdirSync } from 'node:fs';
import { migrate, verifySchema, SCHEMA_VERSION } from './schema.mjs';
import { money, formatFixed, addBounded, calculateLines } from './money.mjs';
import { inventoryMethods, COST_RULE_VERSION } from './inventory.mjs';
import { refundMethods } from './refunds.mjs';
import { orderMethods } from './orders.mjs';
import { accessMethods } from './access.mjs';
import { reconciliationMethods } from './reconciliation.mjs';
import { cashflowMethods } from './cashflow.mjs';
import { cashComparisonMethods } from './cash-comparison.mjs';
import { PROOF_COLUMNS, encodeProof, readProof, proofReference, proofOwner, verifyProofStorage, measureProofQueryBudget } from './proof-storage.mjs';

export const RULE_VERSION = 'TRY-LINE-HALF-UP-v1';
const CHART = [['100','Kasa'],['102','Banka'],['120','Ticari alacaklar'],['153','Stoklar'],['159','Teslim bekleyen stok alışları'],['191','Alış vergisi'],['320','Ticari borçlar'],['391','Satış vergisi'],['500','Açılış sermayesi'],['600','Satışlar'],['621','Satılan stok maliyeti'],['689','Stok iade değerleme farkları'],['740','Giderler']];
const ZERO_HASH = '0'.repeat(64);
const now = () => new Date().toISOString();
const id = prefix => `${prefix}-${randomUUID()}`;
const sha = value => createHash('sha256').update(value).digest('hex');
// Only individual persisted amounts are int64-bounded. BigInt report sums have no
// fixed-width overflow; cumulative turnover must never prevent a later reversal.
const addExact = (...values) => values.reduce((sum,value) => sum+value,0n);

export class DomainError extends Error {
  constructor(status, code, message) { super(message); this.name='DomainError'; this.status=status; this.code=code; }
}
function fail(code,message,status=400) { throw new DomainError(status,code,message); }
function text(value,label,max=200) {
  if (typeof value!=='string' || !value.isWellFormed() || !value.trim() || value.length>max || /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/u.test(value)) fail('VALIDATION',`${label}: geçerli bir metin gerekli.`);
  return value.trim();
}
function oneOf(value,allowed,label) { if(!allowed.includes(value)) fail('VALIDATION',`${label}: geçersiz değer.`); return value; }
function date(value,label='date') {
  if(typeof value!=='string'||!/^\d{4}-\d{2}-\d{2}$/u.test(value)||Number(value.slice(0,4))<1900||Number(value.slice(0,4))>9999) fail('VALIDATION',`${label}: YYYY-MM-DD tarihi gerekli.`);
  const parsed = new Date(`${value}T00:00:00.000Z`);
  if(!Number.isFinite(parsed.getTime())||parsed.toISOString().slice(0,10)!==value) fail('VALIDATION',`${label}: geçersiz tarih.`);
  return value;
}
function canonical(value) {
  if(value===null||typeof value==='string'||typeof value==='boolean') return JSON.stringify(value);
  if(typeof value==='number'&&Number.isFinite(value)) return JSON.stringify(value);
  if(Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
  if(value&&typeof value==='object'&&Object.getPrototypeOf(value)===Object.prototype) return `{${Object.keys(value).sort().map(k=>`${JSON.stringify(k)}:${canonical(value[k])}`).join(',')}}`;
  fail('VALIDATION','Komut yalnızca JSON değerleri içermeli.');
}
function normalizeError(error) {
  if(error instanceof DomainError) return error;
  if(error?.code==='VALIDATION'||error?.status===400) return new DomainError(400,error.code??'VALIDATION',error.message);
  if(error?.code&&Number.isInteger(error.status)&&error.status>=400&&error.status<500) return new DomainError(error.status,error.code,error.message);
  if(/UNIQUE constraint failed/u.test(error?.message??'')) return new DomainError(409,'DUPLICATE','Aynı numara veya kod zaten kayıtlı.');
  if(/PERIOD_CLOSED/u.test(error?.message??'')) return new DomainError(409,'PERIOD_CLOSED','Dönem kapalı veya tanımlı değil.');
  const orderCode=['ORDER_CLOSED','ORDER_KIND','ORDER_QUANTITY_EXCEEDED','INSUFFICIENT_AVAILABLE_STOCK','ORDER_DATE_ORDER','ORDER_FULFILLMENT_NOT_LATEST'].find(code=>error?.message===code);
  if(orderCode)return new DomainError(409,orderCode,'Order source, quantity or date constraint refused this operation.');
  if(/integer overflow/u.test(error?.message??'')) return new DomainError(400,'AMOUNT_OVERFLOW','Tutar desteklenen kesin aralığı aşıyor.');
  return error;
}

export class FinanceService {
  constructor(dbPath) {
    if(dbPath!==':memory:') mkdirSync(dirname(resolve(dbPath)),{recursive:true});
    this.dbPath=dbPath;
    this.db=new DatabaseSync(dbPath);
    try { migrate(this.db,{validateLegacy:sourceVersion=>{
      const failures=[...this._verifyAccess({schemaVersion:sourceVersion??1}).errors,...this._verifyReconciliationGlobal({schemaVersion:sourceVersion??1}).errors,...this._all('SELECT id FROM companies').flatMap(c=>this._verifyCompany(c.id,{schemaVersion:sourceVersion??1}).errors)];
      if(failures.length)fail('INTEGRITY_FAILED','Legacy financial integrity failed; migration was refused.',409);
    }}); } catch(error) { this.db.close(); throw error; }
  }
  close() { this.db.close(); }
  _statement(sql) { const s=this.db.prepare(sql); s.setReadBigInts(true); return s; }
  _decodeStatementRow(statement,row,columns=statement.columns()) {
    if(!row)return row;
    let decoded=row;
    for(const column of columns)if(column.database==='main'&&(PROOF_COLUMNS[column.table]??[]).includes(column.column)&&proofReference(row[column.name])) {
      const ownerRow={};
      for(const ownerColumn of columns)if(ownerColumn.database==='main'&&ownerColumn.table===column.table)ownerRow[ownerColumn.column]=row[ownerColumn.name];
      if(decoded===row)decoded={...row};
      decoded[column.name]=readProof(this.db,row[column.name],proofOwner(this.db,column.table,ownerRow));
    }
    return decoded;
  }
  _get(sql,...args) { const statement=this._statement(sql),columns=statement.columns(),row=statement.get(...args);if(row)measureProofQueryBudget(this.db,columns,[row]);return this._decodeStatementRow(statement,row,columns); }
  _all(sql,...args) { const statement=this._statement(sql),columns=statement.columns(),rows=statement.all(...args);measureProofQueryBudget(this.db,columns,rows);return rows.map(row=>this._decodeStatementRow(statement,row,columns)); }
  _run(sql,...args) { return this._statement(sql).run(...args); }
  _storeProof(tenantId,companyId,value) {
    const stored=encodeProof(this.db,value,{tenantId,companyId:companyId==='tenant'?null:companyId});
    if(stored!==value)this._proofStorageWritten=true;
    return stored;
  }
  _verifyProofStorage() {return verifyProofStorage(this.db);}
  _transaction(fn) {
    this.db.exec('BEGIN IMMEDIATE');
    this._proofStorageWritten=false;
    try { const result=fn();if(this._proofStorageWritten){const proof=this._verifyProofStorage();if(!proof.ok)fail(proof.code??'INTEGRITY_FAILED',proof.errors.join('; '),proof.status??409);} this.db.exec('COMMIT'); return result; }
    catch(error) { this.db.exec('ROLLBACK'); throw normalizeError(error); }
    finally {this._proofStorageWritten=false;}
  }
  _publicUser(row) {
    if(!row||row.active!==1n) return null;
    const security=this._accessEnabled()?this._get('SELECT auth_version FROM access_security WHERE user_id=?',row.id):null;
    return {id:row.id,username:row.username,name:row.name,role:row.role,tenantId:row.tenant_id,
      authVersion:(security?.auth_version??0n).toString(),active:true,revision:(security?.auth_version??0n).toString(),
      companyIds:this._all('SELECT m.company_id FROM memberships m JOIN companies c ON c.id=m.company_id WHERE m.user_id=? AND c.tenant_id=? ORDER BY m.company_id',row.id,row.tenant_id).map(m=>m.company_id)};
  }
  getUser(userId) { return this._publicUser(this._get('SELECT * FROM users WHERE id=?',userId)); }
  authenticate(username,password) {
    if(typeof username!=='string'||typeof password!=='string'||!username.isWellFormed()||!password.isWellFormed()||username.length>200||password.length>256) return null;
    const row=this._get('SELECT * FROM users WHERE username=?',username.trim().toLowerCase());
    // Unknown accounts pay the same scrypt cost as known accounts.
    const validCredential=Boolean(row&&/^[0-9a-f]{32}$/u.test(row.password_salt)&&/^[0-9a-f]{128}$/u.test(row.password_hash));
    const salt=validCredential?row.password_salt:'00000000000000000000000000000000';
    const candidate=scryptSync(password,salt,64);
    const expected=validCredential?Buffer.from(row.password_hash,'hex'):Buffer.alloc(64);
    if(!timingSafeEqual(candidate,expected)||!validCredential) return null;
    return this._publicUser(row);
  }
  _authorize(user,companyId,roles) {
    if(!user?.id) fail('UNAUTHENTICATED','Oturum gerekli.',401);
    const fresh=this.getUser(user.id);
    if(!fresh||user.tenantId!==fresh.tenantId||(user.authVersion??'0')!==fresh.authVersion) fail('UNAUTHENTICATED','Oturum geçersiz.',401);
    if(roles&&!roles.includes(fresh.role)) fail('FORBIDDEN','Bu işlem için rol yetkisi yok.',403);
    if(companyId!==undefined) {
      const c=this._get('SELECT * FROM companies WHERE id=? AND tenant_id=?',companyId,fresh.tenantId);
      if(!c||!fresh.companyIds.includes(companyId)) fail('FORBIDDEN','Şirket erişimi yok.',403);
    }
    return fresh;
  }
  companies(user) {
    this.db.exec('BEGIN');
    try {
      const u=this._authorize(user);
      return this._all('SELECT c.id,c.name,c.currency FROM companies c JOIN memberships m ON m.company_id=c.id WHERE m.user_id=? AND c.tenant_id=? ORDER BY c.name',u.id,u.tenantId);
    } finally { this.db.exec('COMMIT'); }
  }
  _audit(user,companyId,action,entityType,entityId,payload) {
    const previous=this._get('SELECT hash FROM audit ORDER BY id DESC LIMIT 1')?.hash??ZERO_HASH;
    const event={tenantId:user.tenantId,companyId:companyId??null,actorId:user.id,action,entityType,entityId,occurredAt:now(),payload:canonical(payload),prevHash:previous};
    const hash=sha(canonical(event));
    this._run('INSERT INTO audit(tenant_id,company_id,actor_id,action,entity_type,entity_id,occurred_at,payload,prev_hash,hash) VALUES(?,?,?,?,?,?,?,?,?,?)',event.tenantId,event.companyId,event.actorId,event.action,event.entityType,event.entityId,event.occurredAt,this._storeProof(event.tenantId,event.companyId,event.payload),previous,hash);
  }
  _outbox(user,companyId,eventType,entityId,payload) {
    this._run('INSERT INTO outbox(id,tenant_id,company_id,event_type,entity_id,payload,created_at) VALUES(?,?,?,?,?,?,?)',id('evt'),user.tenantId,companyId,eventType,entityId,this._storeProof(user.tenantId,companyId,canonical(payload)),now());
  }
  _idempotent(user,companyId,action,input,key,fn) {
    if(typeof key!=='string'||!/^[\x21-\x7e]{1,128}$/u.test(key)) fail('IDEMPOTENCY_REQUIRED','1–128 karakter Idempotency-Key gerekli.');
    if(!input||typeof input!=='object'||Array.isArray(input)) fail('VALIDATION','Komut gövdesi JSON nesnesi olmalı.');
    const payloadHash=sha(canonical(input));
    return this._transaction(()=>{
      this._authorize(user,companyId==='tenant'?undefined:companyId,['period.close','period.review-close','company.create'].includes(action)?['admin']:['admin','accountant']);
      const prior=this._get('SELECT * FROM idempotency WHERE tenant_id=? AND company_id=? AND user_id=? AND action=? AND key=?',user.tenantId,companyId,user.id,action,key);
      if(prior) {
        if(prior.payload_hash!==payloadHash) fail('IDEMPOTENCY_CONFLICT','Aynı anahtar farklı komut verisiyle kullanılmış.',409);
        return JSON.parse(prior.response);
      }
      const result=fn();
      this._run('INSERT INTO idempotency(tenant_id,company_id,user_id,action,key,payload_hash,response,created_at) VALUES(?,?,?,?,?,?,?,?)',user.tenantId,companyId,user.id,action,key,payloadHash,this._storeProof(user.tenantId,companyId,JSON.stringify(result)),now());
      return result;
    });
  }
  _installCompany(companyId,tenantId,name,createdAt) {
    this._run('INSERT INTO companies(id,tenant_id,name,currency,created_at) VALUES(?,?,?,\'TRY\',?)',companyId,tenantId,name,createdAt);
    for(const [code,accountName] of CHART) this._run('INSERT INTO accounts(company_id,code,name) VALUES(?,?,?)',companyId,code,accountName);
    const year=new Date().getUTCFullYear();
    this._run('INSERT INTO periods(id,company_id,start_date,end_date,status) VALUES(?,?,?,?,\'open\')',`${companyId}-${year}`,companyId,`${year}-01-01`,`${year}-12-31`);
  }
  createCompany(user,input,key) {
    const u=this._authorize(user,undefined,['admin']);
    return this._idempotent(u,'tenant','company.create',input,key,()=>{
      const name=text(input.name,'name',120),companyId=id('company');
      this._installCompany(companyId,u.tenantId,name,now());
      this._run('INSERT INTO memberships(user_id,company_id) VALUES(?,?)',u.id,companyId);
      const result={id:companyId,name,currency:'TRY'};
      this._audit(u,companyId,'company.create','company',companyId,result);
      this._outbox(u,companyId,'company.created',companyId,result);
      this._captureReconciliationBaselines(companyId);
      return result;
    });
  }
  seedDemo() {
    if(this._get('SELECT id FROM tenants LIMIT 1')) return;
    this._transaction(()=>{
      this._run('INSERT INTO tenants(id,name) VALUES(?,?)','demo-tenant','Sentetik Demo');
      this._run('INSERT INTO tenants(id,name) VALUES(?,?)','other-tenant','Ayrı sentetik tenant');
      for(const [userId,username,name,role,tenantId] of [
        ['admin-user','admin@demo.local','Demo Yönetici','admin','demo-tenant'],
        ['accountant-user','accountant@demo.local','Demo Muhasebeci','accountant','demo-tenant'],
        ['viewer-user','viewer@demo.local','Demo İzleyici','viewer','demo-tenant'],
        ['outsider-user','outsider@demo.local','Ayrı Tenant','admin','other-tenant']]) {
        const salt=randomBytes(16).toString('hex'),hash=scryptSync('Demo-2026!',salt,64).toString('hex');
        this._run('INSERT INTO users(id,tenant_id,username,name,role,password_salt,password_hash) VALUES(?,?,?,?,?,?,?)',userId,tenantId,username,name,role,salt,hash);
      }
      for(const [c,t,n] of [['demo-company','demo-tenant','Demo Finans A.Ş.'],['demo-company-2','demo-tenant','İkinci Demo Şirket'],['other-company','other-tenant','Ayrı Tenant Şirketi']]) this._installCompany(c,t,n,now());
      for(const [u,c] of [['admin-user','demo-company'],['admin-user','demo-company-2'],['accountant-user','demo-company'],['viewer-user','demo-company'],['outsider-user','other-company']]) this._run('INSERT INTO memberships(user_id,company_id) VALUES(?,?)',u,c);
      for(const [partyId,code,name,kind] of [['demo-customer','C001','Sentetik Müşteri','customer'],['demo-supplier','S001','Sentetik Tedarikçi','supplier']]) this._run('INSERT INTO parties(id,company_id,code,name,kind,created_at) VALUES(?,?,?,?,?,?)',partyId,'demo-company',code,name,kind,now());
      this._run('INSERT INTO cash_accounts(id,company_id,name,kind,created_at) VALUES(?,?,?,?,?)','demo-bank','demo-company','Sentetik TRY Banka','bank',now());
      this._run('INSERT INTO cash_accounts(id,company_id,name,kind,created_at) VALUES(?,?,?,?,?)','demo-cash','demo-company','Sentetik TRY Kasa','cash',now());
      const admin=this.getUser('admin-user');
      const year=new Date().getUTCFullYear();
      this._postJournal(admin,'demo-company',{journalId:'demo-opening-journal',date:`${year}-01-01`,description:'Sentetik banka açılışı',sourceType:'opening',sourceId:'demo-bank',lines:[{accountCode:'102',cashAccountId:'demo-bank',debit:2000000n,credit:0n},{accountCode:'500',debit:0n,credit:2000000n}]});
      this._audit(admin,'demo-company','demo.seed','opening','demo-bank',{amount:'20000.00',synthetic:true});
      this._outbox(admin,'demo-company','demo.seeded','demo-bank',{synthetic:true,openingJournalId:'demo-opening-journal'});
      this._captureAccessBaselines();
      this._captureReconciliationBaselines();
    });
  }
  _openPeriod(companyId,financialDate) {
    const p=this._get('SELECT * FROM periods WHERE company_id=? AND ? BETWEEN start_date AND end_date',companyId,financialDate);
    if(!p||p.status!=='open') fail('PERIOD_CLOSED','Dönem kapalı veya tanımlı değil.',409);
    return p;
  }
  _party(companyId,partyId) { const p=this._get('SELECT * FROM parties WHERE company_id=? AND id=?',companyId,partyId); if(!p) fail('NOT_FOUND','Cari bulunamadı.',404); return p; }
  _cash(companyId,cashId) { const c=this._get('SELECT * FROM cash_accounts WHERE company_id=? AND id=?',companyId,cashId); if(!c) fail('NOT_FOUND','Kasa/banka hesabı bulunamadı.',404); return c; }
  _document(companyId,docId) { const d=this._get('SELECT d.*,p.name AS party_name FROM documents d JOIN parties p ON p.id=d.party_id WHERE d.company_id=? AND d.id=?',companyId,docId); if(!d) fail('NOT_FOUND','Belge bulunamadı.',404); return d; }
  _payment(companyId,paymentId) { const p=this._get('SELECT * FROM payments WHERE company_id=? AND id=?',companyId,paymentId); if(!p) fail('NOT_FOUND','Tahsilat/ödeme bulunamadı.',404); return p; }
  _paid(companyId,docId,asOf) {
    let total=0n;
    // Historical settlement includes payments until their reversal financial date.
    const payments=this._all('SELECT amount,date,reversal_date,status FROM payments WHERE company_id=? AND document_id=?',companyId,docId);
    for(const p of payments) if((!asOf||p.date<=asOf)&&((asOf&&p.reversal_date&&p.reversal_date>asOf)||p.status==='posted')) total=addBounded(total,p.amount);
    return total;
  }
  _outstanding(doc,asOf,{legacy=false,schemaVersion=legacy?1:SCHEMA_VERSION}={}) {
    if(asOf&&doc.date>asOf) return 0n;
    if(doc.status==='reversed'&&(!asOf||doc.reversal_date<=asOf)) return 0n;
    return addExact(doc.total,-this._paid(doc.company_id,doc.id,asOf),schemaVersion<2?0n:-this._commercialCredit(doc.company_id,doc.id,asOf),schemaVersion<3?0n:this._refundAmount(doc.company_id,doc.id,asOf));
  }
  _postJournal(user,companyId,{journalId=id('journal'),date:financialDate,description,sourceType,sourceId,reversalOf=null,lines}) {
    this._openPeriod(companyId,financialDate);
    let debit=0n,credit=0n;
    const filtered=lines.filter(l=>l.debit!==0n||l.credit!==0n);
    for(const l of filtered) { if(l.debit<0n||l.credit<0n||(l.debit>0n&&l.credit>0n)) fail('UNBALANCED_JOURNAL','Geçersiz fiş satırı.'); debit=addBounded(debit,l.debit); credit=addBounded(credit,l.credit); }
    if(filtered.length<2||debit!==credit||debit<=0n) fail('UNBALANCED_JOURNAL','Fiş borç ve alacağı eşit olmalı.');
    const number=`J-${randomUUID().slice(0,12).toUpperCase()}`;
    this._run('INSERT INTO journals(id,company_id,number,date,description,source_type,source_id,reversal_of,status,rule_version,created_at,created_by) VALUES(?,?,?,?,?,?,?,?,\'building\',?,?,?)',journalId,companyId,number,financialDate,description,sourceType,sourceId,reversalOf,RULE_VERSION,now(),user.id);
    filtered.forEach((l,index)=>this._run('INSERT INTO journal_lines(id,journal_id,company_id,line_no,account_code,debit,credit,party_id,cash_account_id,description) VALUES(?,?,?,?,?,?,?,?,?,?)',id('jline'),journalId,companyId,BigInt(index+1),l.accountCode,l.debit,l.credit,l.partyId??null,l.cashAccountId??null,l.description??description));
    this._run('UPDATE journals SET status=\'posted\' WHERE id=?',journalId);
    return journalId;
  }
  command(user,companyId,action,input,key) {
    const adminOnly=action==='period.close'||action==='period.review-close';
    const u=this._authorize(user,companyId,adminOnly?['admin']:['admin','accountant']);
    if(['reconciliation.create','reconciliation.confirm','reconciliation.void','period.review-close'].includes(action))input=this._normalizeReconciliationInput(action,input);
    const actions={
      'party.create':()=>this._createParty(u,companyId,input),
      'cash-account.create':()=>this._createCash(u,companyId,input),
      'document.post':()=>this._postDocument(u,companyId,input),
      'payment.post':()=>this._postPayment(u,companyId,input),
      'document.reverse':()=>this._reverseDocument(u,companyId,input),
      'payment.reverse':()=>this._reversePayment(u,companyId,input),
      'transfer.post':()=>this._postTransfer(u,companyId,input),
      'product.create':()=>this._createProduct(u,companyId,input),
      'stock.receipt.post':()=>this._postStock(u,companyId,input,'receipt'),
      'stock.delivery.post':()=>this._postStock(u,companyId,input,'delivery'),
      'stock.return.post':()=>this._postStockReturn(u,companyId,input),
      'stock.supplier-return.post':()=>this._postSupplierReturn(u,companyId,input),
      'stock.reverse':()=>this._reverseStock(u,companyId,input),
      'refund.post':()=>this._postRefund(u,companyId,input),
      'refund.reverse':()=>this._reverseRefund(u,companyId,input),
      'order.create':()=>this._createOrder(u,companyId,input),
      'order.reserve':()=>this._reserveOrder(u,companyId,input),
      'order.release':()=>this._reserveOrder(u,companyId,input,true),
      'order.fulfill':()=>this._fulfillOrder(u,companyId,input),
      'order.cancel':()=>this._cancelOrder(u,companyId,input),
      'order.fulfillment.reverse':()=>this._reverseOrderFulfillment(u,companyId,input),
      'reconciliation.create':()=>this._createReconciliation(u,companyId,input),
      'reconciliation.confirm':()=>this._changeReconciliation(u,companyId,input,'confirm'),
      'reconciliation.void':()=>this._changeReconciliation(u,companyId,input,'void'),
      'period.review-close':()=>this._closeReviewedPeriod(u,companyId,input),
      'period.close':()=>this._closePeriod(u,companyId,input),
    };
    if(!Object.hasOwn(actions,action)) fail('NOT_FOUND','Komut bulunamadı.',404);
    return this._idempotent(u,companyId,action,input,key,actions[action]);
  }
  _createParty(u,c,input) {
    const p={id:id('party'),code:text(input.code,'code',40),name:text(input.name,'name',160),kind:oneOf(input.kind,['customer','supplier','both'],'kind')};
    this._run('INSERT INTO parties(id,company_id,code,name,kind,created_at) VALUES(?,?,?,?,?,?)',p.id,c,p.code,p.name,p.kind,now());
    this._audit(u,c,'party.create','party',p.id,p); this._outbox(u,c,'party.created',p.id,p); return p;
  }
  _createCash(u,c,input) {
    const a={id:id('cash'),name:text(input.name,'name',160),kind:oneOf(input.kind,['cash','bank'],'kind'),currency:'TRY',balance:'0.00'};
    this._run('INSERT INTO cash_accounts(id,company_id,name,kind,currency,created_at) VALUES(?,?,?,?,?,?)',a.id,c,a.name,a.kind,a.currency,now());
    this._audit(u,c,'cash-account.create','cash-account',a.id,a); this._outbox(u,c,'cash-account.created',a.id,a); return a;
  }
  _postDocument(u,c,input) {
    const kind=oneOf(input.kind,['sale','purchase'],'kind'),number=text(input.number,'number',80),party=this._party(c,text(input.partyId,'partyId',100));
    if((kind==='sale'&&party.kind==='supplier')||(kind==='purchase'&&party.kind==='customer')) fail('PARTY_KIND','Cari türü belge yönüyle uyumlu değil.');
    const financialDate=date(input.date),dueDate=date(input.dueDate,'dueDate');
    if(dueDate<financialDate) fail('DATE_ORDER','Vade belge tarihinden önce olamaz.');
    this._openPeriod(c,financialDate);
    const calculation=calculateLines(input.lines),docId=id('doc'),journalId=id('journal');
    let stockNet=0n,serviceNet=0n;
    calculation.lines.forEach((l,index)=>{
      const productId=input.lines[index].productId;
      l.productId=productId===undefined||productId===null?null:this._product(c,text(productId,'productId',100)).id;
      if(l.productId)stockNet=addBounded(stockNet,l.net);else serviceNet=addBounded(serviceNet,l.net);
    });
    this._run('INSERT INTO documents(id,company_id,number,kind,party_id,date,due_date,net,tax,total,journal_id,rule_version,created_at,created_by) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?)',docId,c,number,kind,party.id,financialDate,dueDate,calculation.net,calculation.tax,calculation.total,journalId,RULE_VERSION,now(),u.id);
    calculation.lines.forEach((l,index)=>this._run('INSERT INTO document_lines(id,document_id,line_no,description,quantity,unit_price,tax_rate,net,tax,total,product_id) VALUES(?,?,?,?,?,?,?,?,?,?,?)',id('dline'),docId,BigInt(index+1),l.description,l.quantity,l.unitPrice,l.taxRate,l.net,l.tax,l.total,l.productId));
    const lines=kind==='sale'?[
      {accountCode:'120',partyId:party.id,debit:calculation.total,credit:0n},
      {accountCode:'600',debit:0n,credit:calculation.net},
      {accountCode:'391',debit:0n,credit:calculation.tax},
    ]:[
      {accountCode:'740',debit:serviceNet,credit:0n},
      {accountCode:'159',debit:stockNet,credit:0n},
      {accountCode:'191',debit:calculation.tax,credit:0n},
      {accountCode:'320',partyId:party.id,debit:0n,credit:calculation.total},
    ];
    this._postJournal(u,c,{journalId,date:financialDate,description:`${kind==='sale'?'Satış':'Alış'} ${number}`,sourceType:'document',sourceId:docId,lines});
    const result={...this._mapDocument(this._document(c,docId)),lines:this._documentLines(c,docId)};
    this._audit(u,c,'document.post','document',docId,result); this._outbox(u,c,'document.posted',docId,result); return result;
  }
  _postPayment(u,c,input) {
    const doc=this._document(c,text(input.documentId,'documentId',100)),cash=this._cash(c,text(input.cashAccountId,'cashAccountId',100));
    // The writer and fresh authorization precede this callback. Genuine cached
    // receipts are returned by _idempotent before rechecking a later snapshot.
    if(Object.hasOwn(input,'expectedSnapshot'))this._checkPaymentSnapshot(c,doc.id,input.expectedSnapshot);
    if(doc.status!=='posted') fail('SOURCE_REVERSED','Ters kayıtlı belgeye ödeme kaydedilemez.',409);
    const financialDate=date(input.date),amount=money(input.amount,{positive:true,label:'amount'}),number=text(input.number,'number',80);
    if(financialDate<doc.date) fail('DATE_ORDER','Tahsilat/ödeme belge tarihinden önce olamaz.');
    this._stockFinancialDate(c,doc,financialDate);
    this._cashRefundDate(c,cash.id,financialDate);
    // Backdated replacement cannot create a historical over-settlement before an existing reversal.
    const latestReversal=this._get('SELECT MAX(reversal_date) AS latest FROM payments WHERE company_id=? AND document_id=?',c,doc.id)?.latest;
    if(latestReversal&&financialDate<latestReversal) fail('DATE_ORDER','Yeni ödeme önceki ödeme ters kaydından önce olamaz.');
    this._openPeriod(c,financialDate);
    if(amount>this._outstanding(doc)) fail('OVERPAYMENT','Tutar açık belge bakiyesini aşıyor.',409);
    const paymentId=id('payment'),journalId=id('journal'),kind=doc.kind==='sale'?'receipt':'payment',cashCode=cash.kind==='bank'?'102':'100';
    this._run('INSERT INTO payments(id,company_id,number,kind,document_id,cash_account_id,date,amount,journal_id,created_at,created_by) VALUES(?,?,?,?,?,?,?,?,?,?,?)',paymentId,c,number,kind,doc.id,cash.id,financialDate,amount,journalId,now(),u.id);
    const lines=kind==='receipt'?[
      {accountCode:cashCode,cashAccountId:cash.id,debit:amount,credit:0n},
      {accountCode:'120',partyId:doc.party_id,debit:0n,credit:amount},
    ]:[
      {accountCode:'320',partyId:doc.party_id,debit:amount,credit:0n},
      {accountCode:cashCode,cashAccountId:cash.id,debit:0n,credit:amount},
    ];
    this._postJournal(u,c,{journalId,date:financialDate,description:`${kind==='receipt'?'Tahsilat':'Ödeme'} ${number}`,sourceType:'payment',sourceId:paymentId,lines});
    const result=this._mapPayment(this._payment(c,paymentId));
    this._audit(u,c,'payment.post','payment',paymentId,result); this._outbox(u,c,'payment.posted',paymentId,result); return result;
  }
  _reverseJournal(u,c,originalJournalId,financialDate,reason,sourceType,sourceId) {
    const original=this._get('SELECT * FROM journals WHERE company_id=? AND id=? AND status=\'posted\'',c,originalJournalId);
    if(!original) fail('NOT_FOUND','Kaynak fiş bulunamadı.',404);
    if(financialDate<original.date) fail('DATE_ORDER','Ters kayıt kaynak tarihinden önce olamaz.');
    const lines=this._all('SELECT * FROM journal_lines WHERE journal_id=? ORDER BY line_no',original.id).map(l=>({accountCode:l.account_code,partyId:l.party_id,cashAccountId:l.cash_account_id,debit:l.credit,credit:l.debit}));
    return this._postJournal(u,c,{date:financialDate,description:`Ters kayıt: ${reason}`,sourceType,sourceId,reversalOf:original.id,lines});
  }
  _reversePayment(u,c,input) {
    const p=this._payment(c,text(input.id,'id',100));
    if(p.status!=='posted') fail('ALREADY_REVERSED','Ödeme zaten ters kayıtlı.',409);
    const financialDate=date(input.date),reason=text(input.reason,'reason',240);
    const doc=this._document(c,p.document_id);
    if(doc.status==='reversed') fail('SOURCE_REVERSED','Belge ters kayıtlı.',409);
    this._requireNoRefunds(c,doc.id);
    this._stockFinancialDate(c,doc,financialDate);
    this._cashRefundDate(c,p.cash_account_id,financialDate);
    const journalId=this._reverseJournal(u,c,p.journal_id,financialDate,reason,'payment-reversal',p.id);
    this._run('UPDATE payments SET status=\'reversed\',reversal_journal_id=?,reversal_date=?,reversal_reason=? WHERE id=?',journalId,financialDate,reason,p.id);
    const result=this._mapPayment(this._payment(c,p.id));
    this._audit(u,c,'payment.reverse','payment',p.id,result); this._outbox(u,c,'payment.reversed',p.id,result); return result;
  }
  _reverseDocument(u,c,input) {
    const doc=this._document(c,text(input.id,'id',100));
    this._requireOrderSourceAccess(c,doc.id,'document');
    if(doc.status!=='posted') fail('ALREADY_REVERSED','Belge zaten ters kayıtlı.',409);
    this._requireNoRefunds(c,doc.id);
    if(this._all('SELECT id FROM payments WHERE company_id=? AND document_id=? AND status=\'posted\'',c,doc.id).length) fail('ACTIVE_PAYMENTS','Önce bağlı tahsilat/ödemeleri ters kaydedin.',409);
    const financialDate=date(input.date),reason=text(input.reason,'reason',240);
    const refundDate=this._latestRefundDate(c,{documentId:doc.id});
    if(refundDate&&financialDate<refundDate)fail('REFUND_DATE_ORDER','Invoice reversal must follow the cash refund history.',409);
    if(this._get("SELECT id FROM stock_movements WHERE company_id=? AND document_id=? AND kind<>'reversal' AND status='posted' LIMIT 1",c,doc.id))fail('STOCK_DEPENDENCY','Reverse all active stock movements before the invoice.',409);
    const stockDate=this._get('SELECT MAX(date) AS latest FROM stock_movements WHERE company_id=? AND document_id=?',c,doc.id)?.latest;
    if(stockDate&&financialDate<stockDate)fail('STOCK_DATE_ORDER','Invoice reversal must follow every related stock event.',409);
    const latest=this._get('SELECT MAX(reversal_date) AS latest FROM payments WHERE company_id=? AND document_id=?',c,doc.id)?.latest;
    if(latest&&financialDate<latest) fail('DATE_ORDER','Belge ters kaydı bağlı ödeme ters kaydından önce olamaz.');
    const journalId=this._reverseJournal(u,c,doc.journal_id,financialDate,reason,'document-reversal',doc.id);
    this._run('UPDATE documents SET status=\'reversed\',reversal_journal_id=?,reversal_date=?,reversal_reason=? WHERE id=?',journalId,financialDate,reason,doc.id);
    const result=this._mapDocument(this._document(c,doc.id));
    this._audit(u,c,'document.reverse','document',doc.id,result); this._outbox(u,c,'document.reversed',doc.id,result); return result;
  }
  _postTransfer(u,c,input) {
    const from=this._cash(c,text(input.fromCashAccountId,'fromCashAccountId',100)),to=this._cash(c,text(input.toCashAccountId,'toCashAccountId',100));
    if(from.id===to.id) fail('SAME_ACCOUNT','Transfer hesapları farklı olmalı.');
    const financialDate=date(input.date),amount=money(input.amount,{positive:true,label:'amount'}),reference=text(input.reference,'reference',160),transferId=id('transfer');
    this._cashRefundDate(c,from.id,financialDate);this._cashRefundDate(c,to.id,financialDate);
    const journalId=this._postJournal(u,c,{date:financialDate,description:`Transfer ${reference}`,sourceType:'transfer',sourceId:transferId,lines:[
      {accountCode:to.kind==='bank'?'102':'100',cashAccountId:to.id,debit:amount,credit:0n},
      {accountCode:from.kind==='bank'?'102':'100',cashAccountId:from.id,debit:0n,credit:amount},
    ]});
    this._run('INSERT INTO transfers(id,company_id,from_cash_account_id,to_cash_account_id,date,amount,reference,journal_id,created_at,created_by) VALUES(?,?,?,?,?,?,?,?,?,?)',transferId,c,from.id,to.id,financialDate,amount,reference,journalId,now(),u.id);
    const result={id:transferId,fromCashAccountId:from.id,toCashAccountId:to.id,date:financialDate,amount:formatFixed(amount),reference,status:'posted',journalId};
    this._audit(u,c,'transfer.post','transfer',transferId,result); this._outbox(u,c,'transfer.posted',transferId,result); return result;
  }
  _closePeriod(u,c,input) {
    if(SCHEMA_VERSION>=6)fail('REVIEW_REQUIRED','New closes require an explicit current period review.',409);
    const periodId=text(input.id,'id',100),p=this._get('SELECT * FROM periods WHERE company_id=? AND id=?',c,periodId);
    if(!p) fail('NOT_FOUND','Dönem bulunamadı.',404);
    if(p.status==='closed') fail('PERIOD_CLOSED','Dönem zaten kapalı.',409);
    const integrity=this._verifyCompany(c);
    if(!integrity.ok) fail('INTEGRITY_FAILED','Dönem kapatılamadı: kayıt bütünlüğü hatası.',409);
    this._run('UPDATE periods SET status=\'closed\',closed_at=?,closed_by=? WHERE id=?',now(),u.id,p.id);
    const result={id:p.id,start:p.start_date,end:p.end_date,status:'closed'};
    this._audit(u,c,'period.close','period',p.id,result); this._outbox(u,c,'period.closed',p.id,result); return result;
  }
  _mapDocument(d,asOf) {
    const reversalVisible=d.status==='reversed'&&(!asOf||d.reversal_date<=asOf);
    const status=reversalVisible?'reversed':'posted';
    const outstanding=this._outstanding(d,asOf);
    return {id:d.id,number:d.number,kind:d.kind,partyId:d.party_id,partyName:d.party_name,date:d.date,dueDate:d.due_date,
      net:formatFixed(d.net),tax:formatFixed(d.tax),total:formatFixed(d.total),outstanding:formatFixed(outstanding),customerCredit:formatFixed(d.kind==='sale'&&outstanding<0n?-outstanding:0n),supplierCredit:formatFixed(d.kind==='purchase'&&outstanding<0n?-outstanding:0n),refundedAmount:formatFixed(this._refundAmount(d.company_id,d.id,asOf)),refundableAmount:formatFixed(outstanding<0n?-outstanding:0n),commercialReturnCredit:formatFixed(this._commercialCredit(d.company_id,d.id,asOf)),status,currentStatus:d.status,
      journalId:d.journal_id,reversalJournalId:reversalVisible?d.reversal_journal_id:null,reversalDate:reversalVisible?d.reversal_date:null,reversalReason:reversalVisible?d.reversal_reason:null,ruleVersion:d.rule_version,currency:'TRY'};
  }
  _mapPayment(p,asOf) {
    const reversalVisible=p.status==='reversed'&&(!asOf||p.reversal_date<=asOf);
    return {id:p.id,number:p.number,kind:p.kind,documentId:p.document_id,cashAccountId:p.cash_account_id,date:p.date,amount:formatFixed(p.amount),status:reversalVisible?'reversed':'posted',currentStatus:p.status,journalId:p.journal_id,reversalJournalId:reversalVisible?p.reversal_journal_id:null,reversalDate:reversalVisible?p.reversal_date:null,reversalReason:reversalVisible?p.reversal_reason:null,currency:'TRY'};
  }
  _mapJournal(j) { return {id:j.id,number:j.number,date:j.date,description:j.description,sourceType:j.source_type,sourceId:j.source_id,reversalOf:j.reversal_of,status:j.status,ruleVersion:j.rule_version,createdAt:j.created_at}; }
  _financialScope(source,asOf) {
    if(asOf&&source.date>asOf) fail('OUTSIDE_DATE_SCOPE','Kayıt seçilen finans tarihinin sonrasında.',404);
  }
  _journal(c,journalId,asOf) {
    const j=this._get('SELECT * FROM journals WHERE company_id=? AND id=? AND status=\'posted\'',c,journalId); if(!j) fail('NOT_FOUND','Fiş bulunamadı.',404);
    this._financialScope(j,asOf);
    const lines=this._all('SELECT l.*,a.name AS account_name FROM journal_lines l JOIN accounts a ON a.company_id=l.company_id AND a.code=l.account_code WHERE l.company_id=? AND l.journal_id=? ORDER BY l.line_no',c,j.id).map(l=>({id:l.id,lineNo:Number(l.line_no),accountCode:l.account_code,accountName:l.account_name,debit:formatFixed(l.debit),credit:formatFixed(l.credit),partyId:l.party_id,cashAccountId:l.cash_account_id,description:l.description}));
    return {...this._mapJournal(j),lines,...this._scope(c,asOf)};
  }
  _scope(c,asOf) {
    const company=this._get('SELECT name FROM companies WHERE id=?',c);
    return {companyId:c,companyName:company?.name??'',currency:'TRY',asOf:asOf??null,generatedAt:now(),ruleVersion:RULE_VERSION,scope:asOf?`Financial dates through ${asOf}`:'All posted financial dates'};
  }
  _reportSnapshot(report) {
    const {generatedAt,snapshotId,...stable}=report;
    return {...report,snapshotId:sha(canonical(stable))};
  }
  _lineScope(c,asOf,dimension,dimensionId) {
    if(dimension!==undefined&&!['party_id','cash_account_id'].includes(dimension)) fail('VALIDATION','Geçersiz defter boyutu.');
    const clauses=["l.company_id=?","j.status='posted'"],params=[c];
    if(asOf) { clauses.push('j.date<=?');params.push(asOf); }
    if(dimension) { clauses.push(`l.${dimension}=?`);params.push(dimensionId); }
    return {where:clauses.join(' AND '),params};
  }
  _sourceBudget(c,asOf,dimension,dimensionId,maxSourceRows) {
    if(maxSourceRows===undefined) return;
    if(!Number.isSafeInteger(maxSourceRows)||maxSourceRows<0||maxSourceRows>100000) fail('VALIDATION','Geçersiz rapor kaynak satırı sınırı.');
    const scope=this._lineScope(c,asOf,dimension,dimensionId);
    const count=this._get(`SELECT COUNT(*) AS count FROM journal_lines l JOIN journals j ON j.id=l.journal_id WHERE ${scope.where}`,...scope.params).count;
    if(count>BigInt(maxSourceRows)) fail('CSV_EXPORT_TOO_LARGE','Rapor CSV kaynak satırı sınırını aşıyor; daha dar tarih kapsamı seçin.',413);
  }
  _postedLines(c,asOf,dimension,dimensionId) {
    const scope=this._lineScope(c,asOf,dimension,dimensionId);
    return this._all(`SELECT l.*,j.date,j.source_type,j.source_id,j.description AS journal_description,j.reversal_of,j.number AS journal_number,a.name AS account_name FROM journal_lines l JOIN journals j ON j.id=l.journal_id JOIN accounts a ON a.company_id=l.company_id AND a.code=l.account_code WHERE ${scope.where} ORDER BY j.date,j.created_at,j.id,l.line_no`,...scope.params);
  }
  _trialBalance(c,asOf) {
    const rows=new Map(CHART.map(([code,name])=>[code,{accountCode:code,accountName:name,debit:0n,credit:0n,sources:[]}]));
    for(const l of this._postedLines(c,asOf)) { const r=rows.get(l.account_code); r.debit=addExact(r.debit,l.debit); r.credit=addExact(r.credit,l.credit); r.sources.push({date:l.date,sourceType:l.source_type,sourceId:l.source_id,journalId:l.journal_id,journalNumber:l.journal_number,description:l.description,debit:formatFixed(l.debit),credit:formatFixed(l.credit),reversalOf:l.reversal_of}); }
    let totalDebit=0n,totalCredit=0n;
    const mapped=[...rows.values()].map(r=>{totalDebit=addExact(totalDebit,r.debit);totalCredit=addExact(totalCredit,r.credit); return {...r,debit:formatFixed(r.debit),credit:formatFixed(r.credit),balance:formatFixed(addExact(r.debit,-r.credit))};});
    return this._reportSnapshot({...this._scope(c,asOf),rows:mapped,totalDebit:formatFixed(totalDebit),totalCredit:formatFixed(totalCredit),difference:formatFixed(addExact(totalDebit,-totalCredit))});
  }
  _ledger(c,dimension,dimensionId,asOf) {
    const entity=dimension==='party_id'?this._party(c,dimensionId):this._cash(c,dimensionId);
    let balance=0n;
    const rows=this._postedLines(c,asOf,dimension,dimensionId).map(l=>{balance=addExact(balance,l.debit,-l.credit); return {date:l.date,sourceType:l.source_type,sourceId:l.source_id,journalId:l.journal_id,journalNumber:l.journal_number,description:l.description,accountCode:l.account_code,debit:formatFixed(l.debit),credit:formatFixed(l.credit),balance:formatFixed(balance),reversalOf:l.reversal_of};});
    return this._reportSnapshot({...this._scope(c,asOf),[dimension==='party_id'?'partyId':'cashAccountId']:entity.id,name:entity.name,rows,balance:formatFixed(balance)});
  }
  _overview(c,asOf) {
    const sourceDocs=this._all('SELECT d.*,p.name AS party_name FROM documents d JOIN parties p ON p.id=d.party_id WHERE d.company_id=? ORDER BY d.date,d.number',c);
    let receivables=0n,grossReceivables=0n,customerCredits=0n,payables=0n,grossPayables=0n,supplierCredits=0n,cashBalance=0n,netSales=0n,expenses=0n,inventoryValue=0n,costOfGoodsSold=0n,purchaseClearing=0n,valuationVariance=0n;
    const sources=[],cashSources=[],salesSources=[],expenseSources=[];
    for(const d of sourceDocs) {
      const outstanding=this._outstanding(d,asOf);
      if(d.kind==='sale'){receivables=addExact(receivables,outstanding);if(outstanding>0n)grossReceivables=addExact(grossReceivables,outstanding);if(outstanding<0n)customerCredits=addExact(customerCredits,-outstanding);} else {payables=addExact(payables,outstanding);if(outstanding>0n)grossPayables=addExact(grossPayables,outstanding);if(outstanding<0n)supplierCredits=addExact(supplierCredits,-outstanding);}
      if(outstanding!==0n) sources.push({sourceType:'document',sourceId:d.id,journalId:d.journal_id,number:d.number,kind:d.kind,partyId:d.party_id,date:d.date,outstanding:formatFixed(outstanding)});
    }
    for(const l of this._postedLines(c,asOf)) {
      const source={date:l.date,sourceType:l.source_type,sourceId:l.source_id,journalId:l.journal_id,description:l.description,debit:formatFixed(l.debit),credit:formatFixed(l.credit),reversalOf:l.reversal_of};
      if(l.account_code==='100'||l.account_code==='102') {cashBalance=addExact(cashBalance,l.debit,-l.credit);cashSources.push({...source,cashAccountId:l.cash_account_id});}
      if(l.account_code==='600') {netSales=addExact(netSales,l.credit,-l.debit);salesSources.push(source);}
      if(l.account_code==='740') {expenses=addExact(expenses,l.debit,-l.credit);expenseSources.push(source);}
      if(l.account_code==='153')inventoryValue=addExact(inventoryValue,l.debit,-l.credit);
      if(l.account_code==='159')purchaseClearing=addExact(purchaseClearing,l.debit,-l.credit);
      if(l.account_code==='621')costOfGoodsSold=addExact(costOfGoodsSold,l.debit,-l.credit);
      if(l.account_code==='689')valuationVariance=addExact(valuationVariance,l.debit,-l.credit);
    }
    const trial=this._trialBalance(c,asOf);
    const allocation=this._supplierReturnTotals(c,asOf);
    return {...this._scope(c,asOf),receivables:formatFixed(receivables),netReceivables:formatFixed(receivables),grossReceivables:formatFixed(grossReceivables),customerCredits:formatFixed(customerCredits),payables:formatFixed(payables),netPayables:formatFixed(payables),grossPayables:formatFixed(grossPayables),supplierCredits:formatFixed(supplierCredits),cashBalance:formatFixed(cashBalance),netSales:formatFixed(netSales),expenses:formatFixed(expenses),inventoryValue:formatFixed(inventoryValue),purchaseClearing:formatFixed(purchaseClearing),pendingReceiptValue:formatFixed(purchaseClearing-allocation.residual),returnAllocationResidual:formatFixed(allocation.residual),valuationVariance:formatFixed(valuationVariance),costOfGoodsSold:formatFixed(costOfGoodsSold),costRuleVersion:COST_RULE_VERSION,valuationScope:'Purchase clearing includes pending receipt value and return allocation residual; invoiced revenue and delivered inventory cost remain separate.',trialBalanceDifference:trial.difference,sources,metricSources:{receivables:sources.filter(s=>s.kind==='sale'),payables:sources.filter(s=>s.kind==='purchase'),cashBalance:cashSources,netSales:salesSources,expenses:expenseSources},documentCount:sourceDocs.filter(d=>!asOf||d.date<=asOf).length};
  }
  read(user,companyId,resource,params={},options={}) {
    const c=companyId,asOf=['settlement-list','settlement-preview','cash-flow','cash-comparison'].includes(resource)?undefined:params.asOf===undefined?undefined:date(params.asOf,'asOf');
    this.db.exec('BEGIN');
    try {
      const u=this._authorize(user,c);
      switch(resource) {
        case 'settlement-list':return this._settlementList(c,params);
        case 'settlement-preview':return this._settlementPreview(c,params);
        case 'cash-flow':return this._cashflowReport(c,params);
        case 'cash-comparison':return this._cashComparison(c,params);
        case 'reconciliation-preview':return this._reconciliationPreview(c,params);
        case 'reconciliations':return this._reconciliationSize(this._all('SELECT * FROM reconciliations WHERE company_id=? ORDER BY created_at DESC,id',c).map(row=>this._reconciliationDTO(c,row,{detail:false})));
        case 'reconciliation':return this._reconciliationDTO(c,this._reconciliation(c,text(params.id,'id',100)));
        case 'period-readiness':return this._periodReadiness(c,text(params.id,'id',100));
        case 'overview':return this._overview(c,asOf);
        case 'parties':return this._all('SELECT id,code,name,kind FROM parties WHERE company_id=? ORDER BY code',c);
        case 'products':return this._all('SELECT id,code,name,unit FROM products WHERE company_id=? ORDER BY code,id',c);
        case 'orders':return this._all('SELECT o.*,p.name AS party_name FROM orders o JOIN parties p ON p.company_id=o.company_id AND p.id=o.party_id WHERE o.company_id=? ORDER BY o.date DESC,o.created_at DESC,o.id',c).filter(o=>!asOf||o.date<=asOf).map(o=>this._mapOrder(o,asOf));
        case 'order':{const o=this._order(c,text(params.id,'id',100));this._financialScope(o,asOf);return this._mapOrder(o,asOf,{detail:true});}
        case 'order-event':{const e=this._orderEvent(c,text(params.id,'id',100));this._financialScope(e,asOf);return this._mapOrderEvent(e,asOf,{detail:true});}
        case 'order-availability':return this._orderAvailability(c,asOf);
        case 'stock-movements':return this._all("SELECT * FROM stock_movements WHERE company_id=? AND status<>'building' ORDER BY date DESC,seq DESC",c).filter(s=>!asOf||s.date<=asOf).map(s=>this._mapStockMovement(s,asOf));
        case 'stock-movement': {
          const s=this._stockMovement(c,text(params.id,'id',100));this._financialScope(s,asOf);return this._mapStockMovement(s,asOf,{detail:true});
        }
        case 'refunds':return this._all('SELECT id,date FROM refunds WHERE company_id=? ORDER BY date DESC,seq DESC',c).filter(r=>!asOf||r.date<=asOf).map(r=>this._mapRefund(this._refund(c,r.id),asOf));
        case 'refund': {const r=this._refund(c,text(params.id,'id',100));this._financialScope(r,asOf);return this._mapRefund(r,asOf,{detail:true});}
        case 'stock-ledger': {
          const productId=text(params.productId,'productId',100);this._product(c,productId);this._stockBudget(c,asOf,productId,options.maxSourceRows);return this._stockLedger(c,productId,asOf);
        }
        case 'inventory-overview':this._stockBudget(c,asOf,undefined,options.maxSourceRows);return this._inventoryOverview(c,asOf);
        case 'cash-accounts':return this._all('SELECT * FROM cash_accounts WHERE company_id=? ORDER BY name',c).map(a=>({id:a.id,name:a.name,kind:a.kind,currency:a.currency,balance:this._ledger(c,'cash_account_id',a.id,asOf).balance}));
        case 'documents':return this._all('SELECT d.*,p.name AS party_name FROM documents d JOIN parties p ON p.id=d.party_id WHERE d.company_id=? ORDER BY d.date DESC,d.created_at DESC',c).filter(d=>!asOf||d.date<=asOf).map(d=>this._mapDocument(d,asOf));
        case 'document': {
          const d=this._document(c,text(params.id,'id',100));
          this._financialScope(d,asOf);
          const document=this._mapDocument(d,asOf);
          const lines=this._documentLines(c,d.id,asOf);
          return {...document,lines,journal:this._journal(c,d.journal_id,asOf),reversalJournal:document.reversalJournalId?this._journal(c,document.reversalJournalId,asOf):null,payments:this._all('SELECT * FROM payments WHERE company_id=? AND document_id=? ORDER BY date,created_at',c,d.id).filter(p=>!asOf||p.date<=asOf).map(p=>this._mapPayment(p,asOf)),refunds:this._all('SELECT id,date FROM refunds WHERE company_id=? AND document_id=? ORDER BY date,seq',c,d.id).filter(r=>!asOf||r.date<=asOf).map(r=>this._mapRefund(this._refund(c,r.id),asOf)),...this._scope(c,asOf)};
        }
        case 'payments':return this._all('SELECT * FROM payments WHERE company_id=? ORDER BY date DESC,created_at DESC',c).filter(p=>!asOf||p.date<=asOf).map(p=>this._mapPayment(p,asOf));
        case 'payment': {
          const p=this._payment(c,text(params.id,'id',100));
          this._financialScope(p,asOf);
          const payment=this._mapPayment(p,asOf);
          return {...payment,journal:this._journal(c,p.journal_id,asOf),reversalJournal:payment.reversalJournalId?this._journal(c,payment.reversalJournalId,asOf):null,...this._scope(c,asOf)};
        }
        case 'transfers':return this._all('SELECT * FROM transfers WHERE company_id=? ORDER BY date DESC,created_at DESC',c).filter(t=>!asOf||t.date<=asOf).map(t=>({id:t.id,date:t.date,fromCashAccountId:t.from_cash_account_id,toCashAccountId:t.to_cash_account_id,amount:formatFixed(t.amount),reference:t.reference,journalId:t.journal_id,status:'posted'}));
        case 'transfer': {
          const t=this._get('SELECT * FROM transfers WHERE company_id=? AND id=?',c,text(params.id,'id',100));
          if(!t)fail('NOT_FOUND','Transfer bulunamadı.',404);
          this._financialScope(t,asOf);
          return {id:t.id,date:t.date,fromCashAccountId:t.from_cash_account_id,toCashAccountId:t.to_cash_account_id,amount:formatFixed(t.amount),reference:t.reference,journalId:t.journal_id,status:'posted',journal:this._journal(c,t.journal_id,asOf),...this._scope(c,asOf)};
        }
        case 'journals':return this._all('SELECT * FROM journals WHERE company_id=? AND status=\'posted\' ORDER BY date DESC,created_at DESC',c).filter(j=>!asOf||j.date<=asOf).map(j=>this._mapJournal(j));
        case 'journal':return this._journal(c,text(params.id,'id',100),asOf);
        case 'trial-balance':this._sourceBudget(c,asOf,undefined,undefined,options.maxSourceRows);return this._trialBalance(c,asOf);
        case 'party-ledger': {
          const partyId=text(params.partyId,'partyId',100);this._party(c,partyId);
          this._sourceBudget(c,asOf,'party_id',partyId,options.maxSourceRows);
          return this._ledger(c,'party_id',partyId,asOf);
        }
        case 'cash-ledger': {
          const cashAccountId=text(params.cashAccountId,'cashAccountId',100);this._cash(c,cashAccountId);
          this._sourceBudget(c,asOf,'cash_account_id',cashAccountId,options.maxSourceRows);
          return this._ledger(c,'cash_account_id',cashAccountId,asOf);
        }
        case 'audit':return this._all('SELECT * FROM audit WHERE tenant_id=? AND company_id=? ORDER BY id DESC LIMIT 500',u.tenantId,c).map(a=>({id:a.id.toString(),tenantId:a.tenant_id,companyId:a.company_id,actorId:a.actor_id,action:a.action,entityType:a.entity_type,entityId:a.entity_id,occurredAt:a.occurred_at,payload:JSON.parse(a.payload),prevHash:a.prev_hash,hash:a.hash}));
        case 'integrity':return {...this._verifyCompany(c),...this._scope(c)};
        case 'periods':return this._all('SELECT * FROM periods WHERE company_id=? ORDER BY start_date',c).map(p=>({id:p.id,start:p.start_date,end:p.end_date,status:p.status,closedAt:p.closed_at,closedBy:p.closed_by}));
        default:fail('NOT_FOUND','Kaynak bulunamadı.',404);
      }
    } catch(error) { throw normalizeError(error); }
    finally { this.db.exec('COMMIT'); }
  }
  _verifyAudit(rows) {
    let previous=ZERO_HASH,count=0;
    const errors=[];
    for(const a of rows??this._all('SELECT * FROM audit ORDER BY id')) {
      const event={tenantId:a.tenant_id,companyId:a.company_id,actorId:a.actor_id,action:a.action,entityType:a.entity_type,entityId:a.entity_id,occurredAt:a.occurred_at,payload:a.payload,prevHash:a.prev_hash};
      if(a.prev_hash!==previous||sha(canonical(event))!==a.hash) errors.push(`Audit hash mismatch at ${a.id}`);
      previous=a.hash;count++;
    }
    return {ok:errors.length===0,count,lastHash:previous,errors};
  }
  _sourceCommandAudit(c,action,entityType,entityId,expected,sourceContext) {
    const key=JSON.stringify([c,action,entityId]);
    const events=sourceContext?.commandAudits.get(key)??(sourceContext?[]:this._all('SELECT tenant_id,company_id,entity_type,payload FROM audit WHERE company_id=? AND action=? AND entity_id=?',c,action,entityId));
    if(events.length!==1||events[0].entity_type!==entityType)return false;
    let payload;try{payload=JSON.parse(events[0].payload);}catch{return false;}
    return Boolean(payload&&typeof payload==='object'&&!Array.isArray(payload)&&Object.entries(expected).every(([key,value])=>payload[key]===value));
  }
  _sourceReversalValid(c,source,kind,{legacy=false,schemaVersion=legacy?1:SCHEMA_VERSION}={}) {
    if(source.status==='posted') return source.reversal_journal_id===null&&source.reversal_date===null&&source.reversal_reason===null;
    const reversal=this._get('SELECT * FROM journals WHERE company_id=? AND id=?',c,source.reversal_journal_id);
    if(!reversal||reversal.status!=='posted'||reversal.reversal_of!==source.journal_id||reversal.source_type!==`${kind}-reversal`||reversal.source_id!==source.id||reversal.date!==source.reversal_date||reversal.date<source.date||typeof source.reversal_reason!=='string'||!source.reversal_reason.trim()) return false;
    if(kind==='document') {
      const payments=this._all('SELECT * FROM payments WHERE company_id=? AND document_id=?',c,source.id);
      if(payments.some(p=>p.status==='posted'||p.reversal_date>source.reversal_date))return false;
      if(!legacy&&this._all('SELECT * FROM stock_movements WHERE company_id=? AND document_id=?',c,source.id).some(s=>(s.kind!=='reversal'&&s.status==='posted')||s.date>source.reversal_date))return false;
      if(schemaVersion>=3&&this._refundsAtJournal(c,source.id,source.reversal_journal_id).length)return false;
    }
    if(kind==='payment'&&schemaVersion>=3&&this._refundsAtJournal(c,source.document_id,source.reversal_journal_id).length)return false;
    return true;
  }
  _verifyCompany(c,{legacy=false,schemaVersion=legacy?1:SCHEMA_VERSION,skipReconciliation=false}={}) {
    legacy=schemaVersion===1;
    const schema=verifySchema(this.db,{version:schemaVersion});
    if(!schema.ok) return {ok:false,schemaVerified:false,auditHashVerified:false,errors:['Schema catalog validation failed; financial checks were not performed.']};
    const proofStorage=this._verifyProofStorage();
    if(!proofStorage.ok)return {ok:false,schemaVerified:true,auditHashVerified:false,proofStorage,errors:proofStorage.errors};
    // This context belongs to this verification invocation only. Loading the
    // bounded original audit rows once avoids one company-wide SQL scan for
    // every document/payment. Keep every duplicate regardless of entity type;
    // a conflicting second origin must still fail the exact-one-source check.
    const auditRows=this._all('SELECT * FROM audit ORDER BY id'),commandAudits=new Map();
    for(const row of auditRows)if(row.company_id===c){const key=JSON.stringify([c,row.action,row.entity_id]),events=commandAudits.get(key)??[];events.push(row);commandAudits.set(key,events);}
    const sourceContext={commandAudits};
    const errors=[];
    const journals=this._all('SELECT * FROM journals WHERE company_id=? ORDER BY id',c);
    // Preserve the old two line-query scopes. Journal balance/reversal checks
    // used company+ID, while document/payment/transfer checks used the globally
    // unique journal ID alone and therefore also saw corrupted foreign-company
    // rows. Both full views come from one bounded pass; no rows/fields vanish.
    const companyJournalLines=new Map(),allJournalLines=new Map();
    const lineRows=this._all('SELECT l.* FROM journal_lines l LEFT JOIN journals j ON j.id=l.journal_id WHERE l.company_id=? OR j.company_id=? ORDER BY l.rowid',c,c);
    for(const line of lineRows){const all=allJournalLines.get(line.journal_id)??[];all.push(line);allJournalLines.set(line.journal_id,all);if(line.company_id===c){const scoped=companyJournalLines.get(line.journal_id)??[];scoped.push(line);companyJournalLines.set(line.journal_id,scoped);}}
    for(const j of journals) {
      const lines=companyJournalLines.get(j.id)??[];
      let debit=0n,credit=0n;
      try { for(const l of lines){debit=addBounded(debit,l.debit);credit=addBounded(credit,l.credit);} }catch{errors.push(`Journal amount overflow ${j.id}`);}
      if(j.status!=='posted'||lines.length<2||debit!==credit||debit<=0n)errors.push(`Invalid journal ${j.id}`);
      if(j.reversal_of) {
        const original=this._get('SELECT * FROM journals WHERE company_id=? AND id=?',c,j.reversal_of);
        const oldLines=[...(companyJournalLines.get(j.reversal_of)??[])].sort((a,b)=>Number(a.line_no-b.line_no));
        const newLines=[...lines].sort((a,b)=>Number(a.line_no-b.line_no));
        if(!original||j.date<original.date||oldLines.length!==newLines.length||oldLines.some((l,i)=>l.account_code!==newLines[i]?.account_code||l.party_id!==newLines[i]?.party_id||l.cash_account_id!==newLines[i]?.cash_account_id||l.debit!==newLines[i]?.credit||l.credit!==newLines[i]?.debit)) errors.push(`Invalid reversal ${j.id}`);
      }
      let source;
      if(j.source_type==='document'||j.source_type==='document-reversal') source=this._get('SELECT * FROM documents WHERE company_id=? AND id=?',c,j.source_id);
      else if(j.source_type==='payment'||j.source_type==='payment-reversal') source=this._get('SELECT * FROM payments WHERE company_id=? AND id=?',c,j.source_id);
      else if(j.source_type==='transfer') source=this._get('SELECT * FROM transfers WHERE company_id=? AND id=?',c,j.source_id);
      else if(j.source_type==='opening') source=this._get('SELECT * FROM cash_accounts WHERE company_id=? AND id=?',c,j.source_id);
      else if(!legacy&&j.source_type==='stock-movement')source=this._get('SELECT * FROM stock_movements WHERE company_id=? AND id=?',c,j.source_id);
      else if(schemaVersion>=3&&['refund','refund-reversal'].includes(j.source_type))source=this._get('SELECT * FROM refunds WHERE company_id=? AND id=?',c,j.source_id);
      else errors.push(`Unknown source type ${j.id}`);
      if(!source)errors.push(`Missing source ${j.id}`);
      if(source&&j.source_type!=='opening'&&((j.source_type.endsWith('-reversal')?source.reversal_journal_id:source.journal_id)!==j.id))errors.push(`Source journal mismatch ${j.id}`);
    }
    const docs=this._all('SELECT * FROM documents WHERE company_id=?',c);
    for(const d of docs) {
      if(!this._sourceReversalValid(c,d,'document',{legacy,schemaVersion}))errors.push(`Document reversal metadata mismatch ${d.id}`);
      // Due-date reports must use the immutable posting evidence, rather than
      // trusting a coherently rewritten projection or a valid hash chain alone.
      const auditedDocument={id:d.id,number:d.number,kind:d.kind,partyId:d.party_id,date:d.date,dueDate:d.due_date,net:formatFixed(d.net),tax:formatFixed(d.tax),total:formatFixed(d.total),journalId:d.journal_id};
      if(!this._sourceCommandAudit(c,'document.post','document',d.id,auditedDocument,sourceContext))errors.push(`Document post command audit mismatch ${d.id}`);
      try {if(date(d.due_date,'dueDate')<date(d.date))errors.push(`Document due date precedes its financial date ${d.id}`);}catch{errors.push(`Document financial or due date is malformed ${d.id}`);}
      const party=this._get('SELECT kind FROM parties WHERE company_id=? AND id=?',c,d.party_id);
      if(!party||(d.kind==='sale'&&party.kind==='supplier')||(d.kind==='purchase'&&party.kind==='customer'))errors.push(`Document party direction mismatch ${d.id}`);
      try {
        const calculated=calculateLines(this._all('SELECT description,quantity,unit_price AS unitPrice,tax_rate AS taxRate FROM document_lines WHERE document_id=? ORDER BY line_no',d.id));
        if(calculated.net!==d.net||calculated.tax!==d.tax||calculated.total!==d.total) errors.push(`Document line mismatch ${d.id}`);
        const stored=this._all('SELECT net,tax,total FROM document_lines WHERE document_id=? ORDER BY line_no',d.id);
        if(stored.some((l,i)=>l.net!==calculated.lines[i].net||l.tax!==calculated.lines[i].tax||l.total!==calculated.lines[i].total))errors.push(`Stored line mismatch ${d.id}`);
        if(this._paid(c,d.id)>d.total)errors.push(`Document over-settled ${d.id}`);
        if(d.status==='reversed'&&(!d.reversal_journal_id||this._paid(c,d.id)!==0n))errors.push(`Reversed document settlement ${d.id}`);
        const j=this._get('SELECT * FROM journals WHERE company_id=? AND id=?',c,d.journal_id);
        if(!j||j.date!==d.date||j.source_type!=='document'||j.source_id!==d.id)errors.push(`Document source mismatch ${d.id}`);
        const lines=allJournalLines.get(d.journal_id)??[];
        let stockNet=0n;if(!legacy)for(const line of this._all('SELECT net,product_id FROM document_lines WHERE document_id=?',d.id))if(line.product_id)stockNet=addExact(stockNet,line.net);
        const expected=d.kind==='sale'? [['120',d.total,0n,d.party_id],['600',0n,d.net,null],['391',0n,d.tax,null]]:[['740',d.net-stockNet,0n,null],['159',stockNet,0n,null],['191',d.tax,0n,null],['320',0n,d.total,d.party_id]];
        if(expected.filter(e=>e[1]||e[2]).length!==lines.length||expected.filter(e=>e[1]||e[2]).some(([code,debit,credit,party])=>!lines.some(l=>l.account_code===code&&l.debit===debit&&l.credit===credit&&l.party_id===party&&!l.cash_account_id)))errors.push(`Document ledger mismatch ${d.id}`);
      }catch{errors.push(`Document calculation failure ${d.id}`);}
    }
    for(const p of this._all('SELECT * FROM payments WHERE company_id=?',c)) {
      if(!this._sourceReversalValid(c,p,'payment',{legacy,schemaVersion}))errors.push(`Payment reversal metadata mismatch ${p.id}`);
      // Zero-journal stock events rely on this immutable global command order.
      // Missing or mismatched payment evidence must fail every registered
      // version's source validation before that timeline is used.
      const auditedPayment={id:p.id,number:p.number,kind:p.kind,documentId:p.document_id,cashAccountId:p.cash_account_id,date:p.date,amount:formatFixed(p.amount),journalId:p.journal_id};
      if(!this._sourceCommandAudit(c,'payment.post','payment',p.id,{...auditedPayment,status:'posted',reversalJournalId:null,reversalDate:null,reversalReason:null},sourceContext))errors.push(`Payment post command audit mismatch ${p.id}`);
      if(p.status==='reversed'&&!this._sourceCommandAudit(c,'payment.reverse','payment',p.id,{...auditedPayment,status:'reversed',reversalJournalId:p.reversal_journal_id,reversalDate:p.reversal_date,reversalReason:p.reversal_reason},sourceContext))errors.push(`Payment reversal command audit mismatch ${p.id}`);
      const d=this._get('SELECT * FROM documents WHERE company_id=? AND id=?',c,p.document_id),cash=this._get('SELECT * FROM cash_accounts WHERE company_id=? AND id=?',c,p.cash_account_id),j=this._get('SELECT * FROM journals WHERE company_id=? AND id=?',c,p.journal_id);
      if(!d||!cash||!j||p.date<d.date||j.date!==p.date||p.kind!==(d.kind==='sale'?'receipt':'payment')||j.source_type!=='payment'||j.source_id!==p.id)errors.push(`Payment source mismatch ${p.id}`);
      if(p.status==='reversed'&&(!p.reversal_journal_id||p.reversal_date<p.date))errors.push(`Payment reversal mismatch ${p.id}`);
      if(d&&cash) {
        const lines=allJournalLines.get(p.journal_id)??[],cashCode=cash.kind==='bank'?'102':'100',receipt=p.kind==='receipt';
        if(lines.length!==2||!lines.some(l=>l.account_code===cashCode&&l.cash_account_id===cash.id&&l.debit===(receipt?p.amount:0n)&&l.credit===(receipt?0n:p.amount))||!lines.some(l=>l.account_code===(receipt?'120':'320')&&l.party_id===d.party_id&&l.debit===(receipt?0n:p.amount)&&l.credit===(receipt?p.amount:0n))) errors.push(`Payment ledger mismatch ${p.id}`);
      }
    }
    for(const t of this._all('SELECT * FROM transfers WHERE company_id=?',c)) {
      const lines=allJournalLines.get(t.journal_id)??[],j=this._get('SELECT * FROM journals WHERE company_id=? AND id=?',c,t.journal_id);
      if(!j||j.date!==t.date||j.source_type!=='transfer'||j.source_id!==t.id||lines.length!==2||!lines.some(l=>l.cash_account_id===t.from_cash_account_id&&l.credit===t.amount&&l.debit===0n)||!lines.some(l=>l.cash_account_id===t.to_cash_account_id&&l.debit===t.amount&&l.credit===0n))errors.push(`Transfer ledger mismatch ${t.id}`);
    }
    // Reconcile source balances to the same immutable ledger, in bounded BigInt arithmetic.
    try {
      let expectedAR=0n,expectedAP=0n,actualAR=0n,actualAP=0n;
      for(const d of docs){if(d.kind==='sale')expectedAR=addExact(expectedAR,this._outstanding(d,undefined,{schemaVersion}));else expectedAP=addExact(expectedAP,this._outstanding(d,undefined,{schemaVersion}));}
      for(const l of this._postedLines(c)){if(l.account_code==='120')actualAR=addExact(actualAR,l.debit,-l.credit);if(l.account_code==='320')actualAP=addExact(actualAP,l.credit,-l.debit);}
      if(expectedAR!==actualAR||expectedAP!==actualAP)errors.push('Subledger and general ledger do not reconcile');
      this._trialBalance(c);
    }catch{errors.push('Report aggregation exceeds supported exact range');}
    const audit=this._verifyAudit(auditRows);
    if(!legacy)errors.push(...this._verifyStock(c,{schemaVersion}));
    if(schemaVersion>=3)errors.push(...this._verifyRefunds(c));
    if(schemaVersion>=4)errors.push(...this._verifyOrders(c));
    if(!skipReconciliation)errors.push(...this._verifyReconciliations(c,{schemaVersion}));
    if(!audit.ok)errors.push('Audit hash chain validation failed');
    return {ok:errors.length===0,schemaVerified:true,journalCount:journals.length,documentCount:docs.length,auditHashVerified:audit.ok,errors};
  }
  verifyAll() {
    const schema=verifySchema(this.db);
    if(!schema.ok) return {ok:false,schemaVersion:schema.schemaVersion,schema,sqliteIntegrity:[],foreignKeyViolations:null,audit:{ok:false,checked:false},companies:[],errors:schema.errors};
    const sqlite=this._all('PRAGMA integrity_check').map(r=>r.integrity_check),foreignKeys=this._all('PRAGMA foreign_key_check');
    const proofStorage=this._verifyProofStorage();
    if(!proofStorage.ok)return {ok:false,schemaVersion:schema.schemaVersion,schema,sqliteIntegrity:sqlite,foreignKeyViolations:foreignKeys.length,proofStorage,audit:{ok:false,checked:false},companies:[],errors:proofStorage.errors};
    const audit=this._verifyAudit(),access=this._verifyAccess({schemaVersion:schema.schemaVersion}),reconciliation=this._verifyReconciliationGlobal({schemaVersion:schema.schemaVersion}),companies=this._all('SELECT id FROM companies').map(c=>({companyId:c.id,...this._verifyCompany(c.id)}));
    const errors=[...sqlite.filter(v=>v!=='ok'),...foreignKeys.map(()=> 'Foreign key violation'),...audit.errors,...access.errors,...reconciliation.errors,...companies.flatMap(c=>c.errors.map(e=>`${c.companyId}: ${e}`))];
    return {ok:errors.length===0,schemaVersion:schema.schemaVersion,schema,sqliteIntegrity:sqlite,foreignKeyViolations:foreignKeys.length,audit:{ok:audit.ok,count:audit.count,lastHash:audit.lastHash},access,reconciliation,proofStorage,companies,errors};
  }
}
Object.assign(FinanceService.prototype,inventoryMethods({id,text,date,fail,now}));
Object.assign(FinanceService.prototype,refundMethods({id,text,date,fail,now}));
Object.assign(FinanceService.prototype,orderMethods({id,text,date,fail,now}));
Object.assign(FinanceService.prototype,accessMethods({id,text,fail,now,canonical}));
Object.assign(FinanceService.prototype,reconciliationMethods({id,text,date,fail,now,canonical}));
Object.assign(FinanceService.prototype,cashflowMethods({text,date,fail,now,canonical}));
Object.assign(FinanceService.prototype,cashComparisonMethods({date,fail,now,canonical}));
