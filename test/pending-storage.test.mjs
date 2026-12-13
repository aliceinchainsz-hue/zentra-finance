import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import vm from 'node:vm';
import {webcrypto,createHash} from 'node:crypto';
import {createPendingStorage,PENDING_STORAGE_KEY,PENDING_STORAGE_BLOCKED_MESSAGE} from '../public/pending-storage.mjs';

const source=readFileSync(new URL('../public/app.mjs',import.meta.url),'utf8');
const identity=(scope,hash)=>scope.endsWith(':'+hash)?scope:scope+':'+hash;
const body={documentId:'synthetic-source',cashAccountId:'synthetic-bank',date:'2026-10-05',amount:'40.00',number:'STORAGE-RECEIPT'};
const hash=value=>createHash('sha256').update(JSON.stringify(value)).digest('hex');
const scope='admin-user:demo-company:payment',path='/api/companies/demo-company/payments';
const historical={hash:hash(body),key:'original-financial-retry-key'};
const storageRecord=(targetScope=scope,record=historical)=>JSON.stringify([[identity(targetScope,record.hash),record]]);
const blocked=error=>{assert.equal(error.code,'PENDING_STORAGE_UNAVAILABLE');assert.equal(error.message,PENDING_STORAGE_BLOCKED_MESSAGE);assert.equal(error.operationSent,false);return true;};

function memoryStorage(initial=null){
  let value=initial;const calls=[];
  const storage={getItem(key){assert.equal(key,PENDING_STORAGE_KEY);calls.push({operation:'get'});return value;},setItem(key,next){assert.equal(key,PENDING_STORAGE_KEY);calls.push({operation:'set',value:next});value=next;}};
  return {storage,calls,get value(){return value;},set value(next){value=next;}};
}

// Execute the actual production command body with an observable transport. The
// fixture does not reimplement the command's write-before-POST ordering.
function client(store,{initialMap=new Map(),transport}={}){
  const state={pending:initialMap,session:{user:{id:'admin-user'}},companyId:'demo-company',sessionGeneration:1,epoch:1},calls=[];
  const pendingStorage=createPendingStorage({pending:state.pending,identity,getStorage:()=>store.storage});
  let generated=0;
  const context=()=>({userId:state.session.user.id,companyId:state.companyId,sessionGeneration:state.sessionGeneration,epoch:state.epoch});
  const sameSession=value=>value.userId===state.session.user.id&&value.sessionGeneration===state.sessionGeneration;
  const sameView=value=>sameSession(value)&&value.companyId===state.companyId&&value.epoch===state.epoch;
  const accessState={secretPending:new Map()};
  const sandbox={state,pendingStorage,pendingIdentity:identity,crypto:{subtle:webcrypto.subtle,randomUUID:()=>`generated-retry-${++generated}`},TextEncoder,structuredClone,
    viewContext:context,sameSession,sameView,cancelledSession:()=>Object.assign(new Error('Cancelled'),{code:'CANCELLED_SESSION'}),accessState,
    api:async(target,options)=>{calls.push({path:target,...options});return transport?transport(target,options):{id:'committed-source',journalId:'committed-journal'};}};
  vm.createContext(sandbox);
  const commandStart=source.indexOf('async function command('),secretStart=source.indexOf('async function secretCommand('),secretEnd=source.indexOf('\nlet toastTimer;',secretStart);
  assert(commandStart>=0&&secretStart>commandStart&&secretEnd>secretStart);
  vm.runInContext(source.slice(commandStart,secretStart)+'\n'+source.slice(secretStart,secretEnd)+'\nglobalThis.runCommand=command;globalThis.runSecretCommand=secretCommand;',sandbox);
  return {state,pendingStorage,calls,accessState,get generated(){return generated;},command:(input=body,targetScope=scope)=>sandbox.runCommand(targetScope,path,input),
    secret:input=>sandbox.runSecretCommand('account:password','/api/account/password',input,context(),{id:'admin-user'})};
}

test('real command blocks quota, security, storage-access and silent-write failures before any POST',async t=>{
  for(const mode of ['quota','security-read','security-accessor','silent-no-write'])await t.test(mode,async()=>{
    const store=memoryStorage(),originalGet=store.storage.getItem.bind(store.storage);
    if(mode==='quota')store.storage.setItem=()=>{throw new DOMException('Quota reached','QuotaExceededError');};
    if(mode==='security-read')store.storage.getItem=()=>{throw new DOMException('Storage forbidden','SecurityError');};
    if(mode==='silent-no-write')store.storage.setItem=()=>{};
    let c;
    if(mode==='security-accessor'){
      const pending=new Map(),controller=createPendingStorage({pending,identity,getStorage:()=>{throw new DOMException('Getter forbidden','SecurityError');}});
      assert.throws(()=>controller.prepare(identity(scope,hash(body)),hash(body),()=>historical.key),blocked);assert.equal(pending.size,0);return;
    }
    c=client(store);await assert.rejects(c.command(),blocked);assert.deepEqual(c.calls,[]);assert.equal(c.state.pending.size,0);
    assert.equal(store.value,null,'Failed command does not claim a durable pending receipt');assert.equal(typeof originalGet,'function');
  });
});

test('a different readback blocks the real POST and retains every previous in-memory key',async()=>{
  const priorScope='viewer-user:another-company:document',prior={hash:'1'.repeat(64),key:'prior-other-user-key'};
  const initial=new Map([[identity(priorScope,prior.hash),prior]]),store=memoryStorage(storageRecord());
  const originalGet=store.storage.getItem.bind(store.storage),originalSet=store.storage.setItem.bind(store.storage);let afterWrite=false;
  store.storage.getItem=key=>afterWrite?'[]':originalGet(key);store.storage.setItem=(key,value)=>{originalSet(key,value);afterWrite=true;};
  const c=client(store,{initialMap:initial});await assert.rejects(c.command(),blocked);assert.equal(c.calls.length,0);assert.deepEqual(c.state.pending.get(identity(priorScope,prior.hash)),prior);assert.deepEqual(c.state.pending.get(identity(scope,historical.hash)),historical);
  afterWrite=false;store.storage.getItem=originalGet;store.storage.setItem=originalSet;await c.command();assert.equal(c.calls[0].key,historical.key);assert.equal(c.generated,0);assert.deepEqual(c.state.pending.get(identity(priorScope,prior.hash)),prior);
});

test('write followed by a failed readback is recovered using its already stored original candidate key',async()=>{
  const store=memoryStorage(),originalGet=store.storage.getItem.bind(store.storage),originalSet=store.storage.setItem.bind(store.storage);let failOnce=false;
  store.storage.setItem=(key,value)=>{originalSet(key,value);failOnce=true;};store.storage.getItem=key=>{if(failOnce){failOnce=false;throw new DOMException('Read temporarily denied','SecurityError');}return originalGet(key);};
  const c=client(store);await assert.rejects(c.command(),blocked);assert.equal(c.calls.length,0);assert.equal(c.state.pending.size,0,'Only the unverified new entry is absent from memory');const saved=JSON.parse(store.value)[0][1].key;
  store.storage.setItem=originalSet;await c.command();assert.equal(c.calls[0].key,saved);assert.equal(c.generated,1,'Recovered candidate must not acquire a replacement key');
});

test('boot read failure never resets or overwrites a stored existing retry; recovery merges unknown valid scopes',async()=>{
  const unknownScope='unrelated-user:unrelated-company:transfer',unknown={hash:'2'.repeat(64),key:'unknown-retained-key'},store=memoryStorage(JSON.stringify([...JSON.parse(storageRecord()),[identity(unknownScope,unknown.hash),unknown]]));
  const originalGet=store.storage.getItem.bind(store.storage);store.storage.getItem=()=>{throw new DOMException('Denied at boot','SecurityError');};
  const c=client(store);assert.throws(()=>c.pendingStorage.load(),blocked);assert(c.pendingStorage.blocked);const original=store.value;
  await assert.rejects(c.command(),blocked);assert.equal(store.value,original);assert.equal(store.calls.filter(call=>call.operation==='set').length,0);assert.equal(c.generated,0);assert.equal(c.calls.length,0);
  store.storage.getItem=originalGet;await c.command();assert.equal(c.calls[0].key,historical.key);assert.equal(c.generated,0);assert.deepEqual(c.state.pending.get(identity(unknownScope,unknown.hash)),unknown);assert(JSON.parse(store.value).some(([name])=>name===identity(unknownScope,unknown.hash)));
});

test('corrupt boot data and conflicting receipt identities block writes without clearing unknown pending bytes',async t=>{
  for(const raw of ['{broken','null','"wrong shape"',JSON.stringify([[identity(scope,historical.hash),historical],[identity(scope,historical.hash),{...historical,key:'conflicting-original-key'}]])])await t.test(raw.slice(0,30),async()=>{
    const store=memoryStorage(raw),c=client(store);assert.throws(()=>c.pendingStorage.load(),blocked);await assert.rejects(c.command(),blocked);assert.equal(c.calls.length,0);assert.equal(c.generated,0);assert.equal(store.value,raw);assert.equal(store.calls.filter(call=>call.operation==='set').length,0);
    store.value=storageRecord();await c.command();assert.equal(c.calls[0].key,historical.key);assert.equal(c.generated,0);
  });
});

test('cleanup quota failure leaves a validated receipt successful and retries its original financial key',async()=>{
  const store=memoryStorage(),originalSet=store.storage.setItem.bind(store.storage);let cleanupBlocked=true;
  store.storage.setItem=(key,value)=>{if(cleanupBlocked&&JSON.parse(value).length===0)throw new DOMException('Quota at cleanup','QuotaExceededError');originalSet(key,value);};
  const committed=new Map();let effects=0;const c=client(store,{transport:async(_,options)=>{if(!committed.has(options.key))committed.set(options.key,{id:'effect-'+(++effects),journalId:'journal-'+effects});return committed.get(options.key);}});
  const first=await c.command();assert.equal(first.id,'effect-1');const retained=c.state.pending.get(identity(scope,hash(body)));assert(retained);assert.equal(JSON.parse(store.value)[0][1].key,retained.key);
  cleanupBlocked=false;const retry=await c.command();assert.deepEqual(retry,first);assert.equal(effects,1);assert.equal(c.generated,1);assert.equal(c.calls.length,2);assert.equal(c.calls[0].key,c.calls[1].key);assert.equal(c.state.pending.size,0);assert.equal(store.value,'[]');
});

test('cleanup deletion followed by failed readback restores the same key without changing the successful receipt',async()=>{
  const store=memoryStorage(),originalGet=store.storage.getItem.bind(store.storage),originalSet=store.storage.setItem.bind(store.storage);let failRead=false,inject=true;
  store.storage.setItem=(key,value)=>{originalSet(key,value);if(inject&&JSON.parse(value).length===0){failRead=true;inject=false;}};
  store.storage.getItem=key=>{if(failRead){failRead=false;throw new DOMException('Read denied after cleanup write','SecurityError');}return originalGet(key);};
  const c=client(store);const first=await c.command();assert.equal(first.id,'committed-source');const saved=JSON.parse(store.value)[0][1].key;assert.equal(c.state.pending.get(identity(scope,hash(body))).key,saved);
  const retry=await c.command();assert.deepEqual(retry,first);assert.equal(c.calls[0].key,saved);assert.equal(c.calls[1].key,saved);assert.equal(c.generated,1);
});

test('cleanup unavailable storage returns the committed receipt and keeps its key through later recovery',async()=>{
  const store=memoryStorage(),originalGet=store.storage.getItem.bind(store.storage);let deny=false;
  store.storage.getItem=key=>{if(deny)throw new DOMException('Storage denied','SecurityError');return originalGet(key);};
  const c=client(store,{transport:async()=>{deny=true;return {id:'already-committed'};}});
  const first=await c.command();assert.equal(first.id,'already-committed');const key=c.state.pending.get(identity(scope,hash(body))).key;assert.equal(JSON.parse(store.value)[0][1].key,key);
  await assert.rejects(c.command(),blocked);assert.equal(c.calls.length,1,'A new attempt while storage stays unavailable cannot send another POST');
  deny=false;await c.command();assert.equal(c.calls[1].key,key);assert.equal(c.generated,1);
});

test('cleanup recovery retains unknown valid pending keys added while the real command waits for its receipt',async()=>{
  const store=memoryStorage(),unknownScope='other-user:other-company:company',unknown={hash:'3'.repeat(64),key:'unseen-key'},originalGet=store.storage.getItem.bind(store.storage),originalSet=store.storage.setItem.bind(store.storage);let failAfterCleanup=false,inject=true;
  store.storage.getItem=key=>{if(failAfterCleanup){failAfterCleanup=false;throw new Error('Readback interrupted');}return originalGet(key);};
  store.storage.setItem=(key,value)=>{originalSet(key,value);if(inject&&JSON.parse(value).length===1&&JSON.parse(value)[0][0]===identity(unknownScope,unknown.hash)){inject=false;failAfterCleanup=true;}};
  const c=client(store,{transport:async()=>{store.value=JSON.stringify([...JSON.parse(store.value),[identity(unknownScope,unknown.hash),unknown]]);return {id:'committed-with-unknown-pending-scope'};}});
  await c.command();assert.deepEqual(c.state.pending.get(identity(unknownScope,unknown.hash)),unknown);assert(JSON.parse(store.value).some(([name,record])=>name===identity(unknownScope,unknown.hash)&&record.key===unknown.key));assert(c.state.pending.has(identity(scope,hash(body))),'Original committed command identity remains safe after interrupted cleanup');
});

test('ambiguous real commands reuse one key while hash, user and company changes retain separate existing scopes',async()=>{
  const store=memoryStorage(),c=client(store,{transport:async()=>{throw Object.assign(new Error('Uncertain response'),{code:'AMBIGUOUS_RESPONSE'});}});
  const attempt=async(input,targetScope)=>assert.rejects(c.command(input,targetScope),error=>error.code==='AMBIGUOUS_RESPONSE');
  await attempt(body,scope);await attempt(body,scope);await attempt({...body,amount:'41.00'},scope);
  c.state.session.user.id='other-user';await attempt(body,'other-user:demo-company:payment');
  c.state.session.user.id='admin-user';c.state.companyId='other-company';await attempt(body,'admin-user:other-company:payment');
  assert.equal(c.calls[0].key,c.calls[1].key);assert.equal(new Set(c.calls.map(call=>call.key)).size,4);assert.equal(c.generated,4);assert.equal(c.state.pending.size,4);
  assert.equal(JSON.parse(store.value).length,4);assert(store.calls.filter(call=>call.operation==='set').every(call=>!call.value.includes('STORAGE-RECEIPT')&&!call.value.includes('40.00')),'Pending storage contains identities/hashes/keys rather than financial form bodies');
});

test('successful normal cleanup removes only that exact command and preserves unrelated retry scopes',async()=>{
  const otherScope='other-user:company-b:document',other={hash:'4'.repeat(64),key:'other-existing-key'},store=memoryStorage(JSON.stringify([[identity(otherScope,other.hash),other]])),c=client(store);
  await c.command();assert.equal(c.state.pending.size,1);assert.deepEqual(c.state.pending.get(identity(otherScope,other.hash)),other);assert.deepEqual(JSON.parse(store.value),[[identity(otherScope,other.hash),other]]);
});

test('actual credential secretCommand remains memory-only and does not depend on unavailable pending storage',async()=>{
  const store=memoryStorage();store.storage.getItem=()=>{throw new DOMException('Denied','SecurityError');};store.storage.setItem=()=>{throw new Error('Credentials must not reach persistent storage');};
  const c=client(store),input={currentPassword:'synthetic-current-secret',newPassword:'synthetic-new-secret'};
  const receipt=await c.secret(input);assert.equal(receipt.id,'committed-source');assert.equal(c.calls.length,1);assert.equal(c.calls[0].body,input);assert.deepEqual(store.calls,[]);assert.equal(c.state.pending.size,0);assert.equal(c.accessState.secretPending.size,0);
});
