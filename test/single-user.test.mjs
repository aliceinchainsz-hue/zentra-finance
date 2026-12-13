import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {rm} from 'node:fs/promises';
import {randomBytes,randomUUID} from 'node:crypto';
import {FinanceService} from '../src/core/service.mjs';
import {createApp,startLocal} from '../src/server.mjs';
import {allTablesFingerprint} from '../scripts/scale-acceptance.mjs';
import {mkdtemp} from './support/fixture-paths.mjs';
import {prepareSingleUserProfile} from './support/single-user-profile.mjs';
import {validateAccessOutcome,renderAccessPage,accessUserBody} from '../public/access-ui.mjs';

const secret=()=>randomBytes(24).toString('hex');
const conflict=error=>error.code==='SINGLE_USER_PROFILE_CONFLICT'&&error.status===409;
const denied=error=>error.code==='SINGLE_USER_ACCESS'&&error.status===409;
const newUser=()=>({username:'other-'+randomBytes(6).toString('hex'),name:'Başka Sentetik Hesap',role:'viewer',password:secret(),companyIds:[],reason:'Sentetik tek kullanıcı sınırı'});
const update=(user,extra={})=>({id:user.id,name:user.name,role:user.role,active:user.active,expectedRevision:user.revision,reason:'Sentetik profil değişikliği',...extra});

async function profile(t) {
  const directory=await mkdtemp(join(tmpdir(),'zentra-single-user-')),dbPath=join(directory,'finance.sqlite');
  const closeables=[];
  t.after(async()=>{for(const close of closeables.toReversed())await close();await rm(directory,{recursive:true,force:true});});
  return {directory,dbPath,closeables,...prepareSingleUserProfile(dbPath)};
}
async function listen(server,port=0){await new Promise((done,reject)=>{server.once('error',reject);server.listen(port,'127.0.0.1',done);});return server.address().port;}
async function closeServer(server){if(server.listening)await new Promise((done,reject)=>server.close(error=>error?reject(error):done()));}
async function unusedPort(){const server=http.createServer();try{return await listen(server);}finally{await closeServer(server);}}
async function live(t,f){const app=createApp({dbPath:f.dbPath,singleUser:true});f.closeables.push(()=>app.close());const port=await listen(app.server);return {...app,origin:'http://127.0.0.1:'+port};}
async function request(app,path,{method='GET',body,cookie,csrf,key}={}){
  const response=await fetch(app.origin+path,{method,headers:{...(body?{'Content-Type':'application/json',Origin:app.origin}:{}),...(cookie?{Cookie:cookie}:{}),...(csrf?{'X-CSRF-Token':csrf}:{}),...(key?{'Idempotency-Key':key}:{})},...(body?{body:JSON.stringify(body)}:{}),signal:AbortSignal.timeout(10000)});
  return {status:response.status,value:await response.json(),cookie:response.headers.get('set-cookie')?.split(';')[0]};
}
async function login(app,f,password=f.input.password){return request(app,'/api/login',{method:'POST',body:{username:f.input.username,password}});}

test('normal startup fixes single-user mode and preserves a prepared sole account without generating financial records',async t=>{
  const f=await profile(t),initial=new FinanceService(f.dbPath),before=allTablesFingerprint(initial);initial.close();
  for(let restart=0;restart<2;restart++){
    const port=await unusedPort(),started=await startLocal({dbPath:f.dbPath,port,output:()=>{},errorOutput:()=>{},singleUser:false});
    try {
      assert.equal(started.ok,true);assert.equal(started.app.service.singleUser,true);
      assert.deepEqual(allTablesFingerprint(started.app.service),before);
      assert.equal(started.app.service._get('SELECT count(*) AS n FROM users WHERE active=1').n,1n);
      for(const table of ['companies','documents','payments','journals'])assert.equal(started.app.service._get('SELECT count(*) AS n FROM '+table).n,0n);
      const app={...started.app,origin:'http://127.0.0.1:'+port},session=await login(app,f);
      assert.equal(session.status,200);assert.equal(session.value.userMode,'single-user');
      assert.equal(validateAccessOutcome('/api/login',session.value,{method:'POST',body:{username:f.input.username}}),session.value);
      assert.deepEqual(allTablesFingerprint(started.app.service),before);
    } finally {if(started.app)await started.app.close();}
  }
});

test('multiple active startup refuses without selecting, resetting or disabling an account and releases only its port',async t=>{
  const f=await profile(t),managed=new FinanceService(f.dbPath),actor=managed.authenticate(f.input.username,f.input.password);
  managed.accessCommand(actor,'user.create',newUser(),randomUUID());const before=allTablesFingerprint(managed);managed.close();
  const port=await unusedPort(),messages=[],started=await startLocal({dbPath:f.dbPath,port,output:x=>messages.push(x),errorOutput:x=>messages.push(x)});
  assert.deepEqual(started,{ok:false,exitCode:78,code:'SINGLE_USER_PROFILE_CONFLICT'});assert.equal(messages.length,1);
  const probe=http.createServer();try{assert.equal(await listen(probe,port),port);}finally{await closeServer(probe);}
  const after=new FinanceService(f.dbPath);try{assert.deepEqual(allTablesFingerprint(after),before);assert.ok(after.authenticate(f.input.username,f.input.password));assert.ok(after.verifyAll().ok);}finally{after.close();}
});

test('single-user access denies creation, role changes and another inactive account before historical receipt replay',async t=>{
  const f=await profile(t),managed=new FinanceService(f.dbPath),actor=managed.authenticate(f.input.username,f.input.password),body=newUser(),key=randomUUID();
  const created=managed.accessCommand(actor,'user.create',body,key).event.after;
  managed.accessCommand(actor,'user.update',update(created,{active:false}),randomUUID());managed.close();
  const service=new FinanceService(f.dbPath,{singleUser:true});f.closeables.push(()=>service.close());const owner=service.authenticate(f.input.username,f.input.password),before=allTablesFingerprint(service);
  for(const [action,input,token]of [
    ['user.create',body,key],['user.create',newUser(),randomUUID()],
    ['user.update',update({...created,active:false,revision:'1'},{active:true}),randomUUID()],
    ['user.update',update(owner,{role:'viewer'}),randomUUID()],
    ['user.password.reset',{id:created.id,password:secret(),expectedRevision:'1',reason:'Sentetik ret'},randomUUID()],
    ['user.sessions.revoke',{id:created.id,expectedRevision:'1',reason:'Sentetik ret'},randomUUID()],
    ['membership.set',{id:created.id,companyId:'not-a-company',granted:true,expectedRevision:'1',reason:'Sentetik ret'},randomUUID()]
  ]){assert.throws(()=>service.accessCommand(owner,action,input,token),denied);assert.deepEqual(allTablesFingerprint(service),before);}
  assert.ok(service.verifyAll().ok);
});

test('self company access, password proof and session epoch remain enforceable in single-user HTTP',async t=>{
  const f=await profile(t),app=await live(t,f),session=await login(app,f);assert.equal(session.status,200);
  const auth={cookie:session.cookie,csrf:session.value.csrfToken},blocked=await request(app,'/api/access/users',{...auth,method:'POST',body:newUser(),key:randomUUID()});
  assert.equal(blocked.status,409);assert.equal(blocked.value.error.code,'SINGLE_USER_ACCESS');
  const noCsrf=await request(app,'/api/companies',{cookie:session.cookie,method:'POST',body:{name:'Sentetik Şirket'},key:randomUUID()});assert.equal(noCsrf.status,403);assert.equal(noCsrf.value.error.code,'CSRF_REJECTED');
  const company=await request(app,'/api/companies',{...auth,method:'POST',body:{name:'Sentetik Şirket'},key:randomUUID()});assert.equal(company.status,201);
  const actor=app.service.getUser(f.userId),key=randomUUID(),input={id:actor.id,companyId:company.value.id,granted:false,expectedRevision:actor.revision,reason:'Sentetik kendi üyeliği'};
  const removed=await request(app,'/api/access/users/'+actor.id+'/membership',{...auth,method:'POST',body:input,key});assert.equal(removed.status,201);
  assert.equal((await request(app,'/api/session',{cookie:session.cookie})).status,401);
  const fresh=app.service.authenticate(f.input.username,f.input.password);assert.deepEqual(fresh.companyIds,[]);
  app.service.accessCommand(fresh,'membership.set',{...input,granted:true,expectedRevision:fresh.revision},randomUUID());
  const current=await login(app,f),nextPassword=secret(),before=allTablesFingerprint(app.service);
  const bad=await request(app,'/api/account/password',{method:'POST',cookie:current.cookie,csrf:current.value.csrfToken,key:randomUUID(),body:{currentPassword:secret(),password:nextPassword,expectedRevision:current.value.user.revision}});
  assert.equal(bad.status,403);assert.equal(bad.value.error.code,'CURRENT_PASSWORD_INVALID');assert.deepEqual(allTablesFingerprint(app.service),before);
  const changed=await request(app,'/api/account/password',{method:'POST',cookie:current.cookie,csrf:current.value.csrfToken,key:randomUUID(),body:{currentPassword:f.input.password,password:nextPassword,expectedRevision:current.value.user.revision}});assert.equal(changed.status,201);
  assert.equal((await request(app,'/api/session',{cookie:current.cookie})).status,401);
  assert.equal((await login(app,f)).status,401);const next=await login(app,f,nextPassword);assert.equal(next.status,200);
  const closed=await request(app,'/api/account/sessions',{method:'POST',cookie:next.cookie,csrf:next.value.csrfToken,key:randomUUID(),body:{expectedRevision:next.value.user.revision}});assert.equal(closed.status,201);
  assert.equal((await request(app,'/api/session',{cookie:next.cookie})).status,401);assert.ok(app.service.verifyAll().ok);
});

test('a second legitimate writer changes profile cardinality and every current HTTP/financial receipt fails closed',async t=>{
  const f=await profile(t),app=await live(t,f),session=await login(app,f),actor=app.service.getUser(f.userId),company=app.service.createCompany(actor,{name:'Sentetik Yarış Şirketi'},randomUUID());
  const input={code:'FIRST',name:'Sentetik Cari',kind:'customer'},key=randomUUID();app.service.command(app.service.getUser(actor.id),company.id,'party.create',input,key);
  const writer=new FinanceService(f.dbPath);try{writer.accessCommand(writer.authenticate(f.input.username,f.input.password),'user.create',newUser(),randomUUID());}finally{writer.close();}
  const before=allTablesFingerprint(app.service);
  for(const path of ['/health','/api/session','/api/account','/api/companies']){
    const res=await request(app,path,{cookie:session.cookie});assert.equal(res.status,409);assert.equal(res.value.error.code,'SINGLE_USER_PROFILE_CONFLICT');
  }
  assert.equal((await login(app,f)).value.error.code,'SINGLE_USER_PROFILE_CONFLICT');
  assert.throws(()=>app.service.command(actor,company.id,'party.create',input,key),conflict);
  assert.deepEqual(allTablesFingerprint(app.service),before);assert.ok(app.service.verifyAll().ok);
});

test('profile check is fresh under the financial writer lock after an earlier authorized check',async t=>{
  const f=await profile(t),service=new FinanceService(f.dbPath,{singleUser:true}),writer=new FinanceService(f.dbPath);f.closeables.push(()=>{service.close();writer.close();});
  const actor=service.authenticate(f.input.username,f.input.password),company=service.createCompany(actor,{name:'Sentetik Transaction Şirketi'},randomUUID()),original=service._transaction.bind(service);let before,entered=false;
  service._transaction=fn=>{if(!entered){entered=true;writer.accessCommand(writer.authenticate(f.input.username,f.input.password),'user.create',newUser(),randomUUID());before=allTablesFingerprint(writer);}return original(fn);};
  assert.throws(()=>service.command(actor,company.id,'party.create',{code:'LATE',name:'Yazılmayan Cari',kind:'customer'},randomUUID()),conflict);
  assert.equal(entered,true);assert.deepEqual(allTablesFingerprint(service),before);assert.equal(service.db.isTransaction,false);
});

test('strict session DTO accepts only exact single-user metadata and UI retains self/company flows',()=>{
  const user={id:'user',tenantId:'tenant',username:'local',name:'Sentetik',role:'admin',active:true,companyIds:[],revision:'0'},csrfToken='A'.repeat(43),value={user,csrfToken,userMode:'single-user'};
  validateAccessOutcome('/api/session',value);
  for(const userMode of ['managed','',null,{},false])assert.throws(()=>validateAccessOutcome('/api/session',{...value,userMode}),error=>error.code==='INVALID_RESPONSE');
  assert.throws(()=>validateAccessOutcome('/api/session',{...value,extra:true}),error=>error.code==='INVALID_RESPONSE');
  const helpers={heading:(a,b)=>a+b,card:(a,b,c)=>a+b+c,table:(_a,rows)=>rows.join(''),field:()=>'',select:()=>'',formError:()=>'',icon:()=>'',option:()=>'',detailItem:()=>''};
  const roster={users:[user,{...user,id:'old',active:false}],companies:[],events:[]},html=renderAccessPage({roster,actor:user,singleUser:true},helpers);
  assert.ok(html.includes('first-company-form'));assert.ok(html.includes('single-user-mode'));assert.ok(!html.includes('access-create-form'));assert.ok(!html.includes('access-user-old'));
  const detail=accessUserBody(user,roster,user,helpers,{singleUser:true});assert.ok(detail.includes('access-membership'));assert.ok(detail.includes('access-own-account'));assert.ok(!detail.includes('data-testid="access-edit"'));assert.ok(!detail.includes('access-password-reset'));
  assert.ok(renderAccessPage({roster,actor:user},helpers).includes('access-create-form'));
});
