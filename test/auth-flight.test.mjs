import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createContext, runInContext } from 'node:vm';
const source=readFileSync(new URL('../public/app.mjs',import.meta.url),'utf8');
const types=['access-create','access-update','access-membership','access-password-reset','access-sessions','account-password','account-sessions'];
const dialogTypes=['access-update','access-membership','access-password-reset','access-sessions'];
// Exercise the actual submit controller with successful-control FormData rules;
// no account, credential, server response or persistent storage is simulated.
function harness(type){
 const own=type.startsWith('account-'),context={epoch:1},calls=[],effects=[],attributes=new Map();
 const actor={id:'synthetic-actor',tenantId:'synthetic-tenant',revision:'0',role:'admin'},target={id:own?actor.id:'synthetic-target',tenantId:actor.tenantId,revision:'0'};
 const state={session:{user:actor},page:own?'account':'access'},accessState={target,account:target,dialogEpoch:1};
 const values={
  'access-create':{username:'synthetic@test.local',name:'Original synthetic',role:'viewer',password:'TEST-ONLY-NO-CREDENTIAL',reason:'Original reason'},
  'access-update':{name:'Original synthetic',role:'viewer',active:'true',reason:'Original reason'},
  'access-membership':{companyId:'synthetic-company',granted:'true',reason:'Original reason'},
  'access-password-reset':{password:'TEST-ONLY-NO-CREDENTIAL',reason:'Original reason'},
  'access-sessions':{reason:'Original reason'},
  'account-password':{currentPassword:'TEST-ONLY-OLD',password:'TEST-ONLY-NEW'},'account-sessions':{}
 }[type];
 const controls=Object.entries(values).map(([name,value])=>({name,value,disabled:false,isConnected:true}));
 if(type==='access-create')controls.push(...['synthetic-company-a','synthetic-company-b','synthetic-company-c'].map((value,index)=>({name:'companyIds',value,checked:index<2,disabled:false,isConnected:true})));
 const preDisabled={name:'unsubmitted',value:'MUST-NOT-SUBMIT',disabled:true,isConnected:true};controls.push(preDisabled);
 const submit={disabled:false,isConnected:true,innerHTML:'Save'},error={textContent:'',isConnected:true,scrollIntoView(){}};
 const form={dataset:{form:type,id:target.id,revision:target.revision},isConnected:true,getAttribute:k=>attributes.get(k),setAttribute:(k,v)=>attributes.set(k,v),removeAttribute:k=>attributes.delete(k)};
 class SubmittedData{constructor(){this.values=controls.filter(c=>!c.disabled&&c.name&&c.checked!==false).map(c=>[c.name,c.value]);}*[Symbol.iterator](){yield* this.values;}getAll(name){return this.values.filter(([n])=>n===name).map(([,v])=>v);}}
 const command=(...args)=>new Promise((resolve,reject)=>calls.push({args,resolve,reject}));
 const vm=createContext({state,accessState,reconciliationState:{},orderState:{},cashflowState:{},FormData:SubmittedData,
  viewContext:()=>({...context}),sameView:c=>c.epoch===context.epoch,sameBoundary:()=>true,sameSession:()=>true,admin:()=>true,
  $:selector=>selector==='[type="submit"]'?submit:error,$$ :()=>controls,command,secretCommand:command,
  closeDetailDialog:()=>effects.push('close'),navigate:async page=>{effects.push('navigate:'+page);return true;},toast:()=>effects.push('toast'),showAccessEvent:()=>effects.push('event'),
  sessionBoundary:()=>effects.push('retire-session'),renderLogin:()=>effects.push('login')});
 runInContext(source.slice(source.indexOf('async function submitForm('),source.indexOf('async function logout('))+'\nglobalThis.submitForm=submitForm;',vm);
 const receipt={event:{id:'synthetic-event',targetUserId:target.id,nextRevision:'1'}};
 return{type,own,context,calls,effects,controls,submit,error,form,accessState,preDisabled,receipt,submitForm:()=>vm.submitForm(form)};
}
for(const type of types){
 test(type+' locks actual controls and rejects duplicate submission',async()=>{
  const h=harness(type),run=h.submitForm();assert.equal(h.calls.length,1);assert.equal(h.submit.disabled,true);assert.equal(h.form.getAttribute('aria-busy'),'true');assert.ok(h.controls.every(c=>c.disabled));await h.submitForm();assert.equal(h.calls.length,1);assert.equal('unsubmitted' in h.calls[0].args[2],false);
  h.calls[0].resolve(h.receipt);await run;assert.equal(h.preDisabled.disabled,true);
 });
 test(type+' failed attempt restores original state and explicit retry preserves exact body and scope',async()=>{
  const h=harness(type),run=h.submitForm(),first=h.calls[0].args;h.calls[0].reject(Object.assign(new Error('Synthetic lost response'),{code:'AMBIGUOUS_RESPONSE'}));await run;
  assert.ok(h.controls.filter(c=>c!==h.preDisabled).every(c=>!c.disabled));assert.equal(h.preDisabled.disabled,true);assert.equal(h.submit.disabled,false);assert.equal(h.form.getAttribute('aria-busy'),undefined);assert.match(h.error.textContent,/AMBIGUOUS_RESPONSE/);
  const retry=h.submitForm();assert.equal(h.calls.length,2);assert.equal(JSON.stringify(h.calls[1].args.slice(0,3)),JSON.stringify(first.slice(0,3)));h.calls[1].resolve(h.receipt);await retry;
 });
 for(const failed of [false,true])test(type+' ignores old page '+(failed?'failure':'success')+' while honoring own-session revocation',async()=>{
  const h=harness(type),run=h.submitForm();h.context.epoch++;h.form.isConnected=false;h.error.isConnected=false;
  if(failed)h.calls[0].reject(new Error('Synthetic old-view failure'));else h.calls[0].resolve(h.receipt);await run;
  assert.equal(h.error.textContent,'');assert.deepEqual(h.effects,!failed&&h.own?['retire-session','login']:[]);
 });
}
for(const type of dialogTypes)for(const failed of [false,true])test(type+' reopened dialog ignores old '+(failed?'failure':'success'),async()=>{
 const h=harness(type),run=h.submitForm();h.accessState.dialogEpoch++;h.form.isConnected=false;h.error.isConnected=false;
 if(failed)h.calls[0].reject(new Error('Synthetic old-dialog failure'));else h.calls[0].resolve(h.receipt);await run;assert.deepEqual(h.effects,[]);assert.equal(h.error.textContent,'');
});
test('access-create captures all checked memberships before fields become disabled',async()=>{
 const h=harness('access-create'),run=h.submitForm();assert.equal(JSON.stringify(h.calls[0].args[2].companyIds),JSON.stringify(['synthetic-company-a','synthetic-company-b']));h.calls[0].resolve(h.receipt);await run;
});
test('access-create retries preserve repeated checked membership selections',async()=>{
 const h=harness('access-create'),run=h.submitForm();h.calls[0].reject(new Error('Synthetic dropped response'));await run;const retry=h.submitForm();assert.equal(JSON.stringify(h.calls[1].args[2].companyIds),JSON.stringify(['synthetic-company-a','synthetic-company-b']));h.calls[1].resolve(h.receipt);await retry;
});
