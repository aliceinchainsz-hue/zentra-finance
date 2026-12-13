import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {createContext,runInContext} from 'node:vm';

const source=readFileSync(new URL('../public/app.mjs',import.meta.url),'utf8');
function harness(){
  const effects=[],listeners={},dialog={open:true,close(){this.open=false;effects.push('native-close');}},form={};
  dialog.addEventListener=(name,listener)=>listeners[name]=listener;
  const state={formLeave:{allowLeave:()=>true,unbind:forms=>{assert.deepEqual(forms,[form]);effects.push('unbind');}}};
  const cashflowState={dialogEpoch:0,preview:null,previewSources:null,documentId:null},orderState={dialogEpoch:0},accessState={dialogEpoch:0},reconciliationState={dialogEpoch:0};
  const vm=createContext({state,orderState,accessState,reconciliationState,cashflowState,$:()=>dialog,$$:()=>[form],invalidateDetailRead:()=>effects.push('read-boundary'),cancelCashflowReads:()=>effects.push('cancel-cashflow'),invalidateComparisonDialog(){},invalidatePriorityDialog(){}});
  runInContext(source.slice(source.indexOf('let handledDetailCloses='),source.indexOf('function financialUrl('))+'\nglobalThis.closeDetailDialog=closeDetailDialog;',vm);
  for(const name of ['keydown','cancel','close']){const line=source.split('\n').find(line=>line.startsWith("$('#detail-dialog').addEventListener('"+name+"',"));runInContext(line,vm);}
  return{effects,dialog,cashflowState,listeners,state,close:vm.closeDetailDialog};
}
test('programmatic close completes cleanup before new reads and consumes its later close event',()=>{
  const h=harness();assert.equal(h.close(),true);assert.deepEqual(h.effects,['read-boundary','unbind','cancel-cashflow','native-close']);const before=[...h.effects],generation=h.cashflowState.dialogEpoch;h.cashflowState.preview={fresh:true};h.listeners.close();assert.deepEqual(h.effects,before);assert.equal(h.cashflowState.dialogEpoch,generation);assert.deepEqual(h.cashflowState.preview,{fresh:true});
});
test('accepted native cancel completes one boundary; delayed close cannot clear a newer preview',()=>{
  const h=harness();h.listeners.cancel({preventDefault(){throw Error('accepted close prevented');}});const before=[...h.effects],generation=h.cashflowState.dialogEpoch;h.dialog.open=false;h.cashflowState.preview={fresh:true};h.listeners.close();assert.deepEqual(h.effects,before);assert.equal(h.cashflowState.dialogEpoch,generation);assert.deepEqual(h.cashflowState.preview,{fresh:true});
});
test('Escape decline consumes the keyboard default without retiring reads or form ownership',()=>{
  const h=harness();let decisions=0,prevented=0;h.state.formLeave.allowLeave=()=>{++decisions;return false;};
  for(let i=0;i<2;i++)h.listeners.keydown({key:'Escape',preventDefault(){++prevented;}});
  assert.equal(decisions,2);assert.equal(prevented,2);assert.equal(h.dialog.open,true);assert.deepEqual(h.effects,[]);assert.equal(h.cashflowState.dialogEpoch,0);
});
test('accepted Escape completes cleanup once before a newer preview and its queued close event',()=>{
  const h=harness();let prevented=0;h.listeners.keydown({key:'Escape',preventDefault(){++prevented;}});
  assert.equal(prevented,1);assert.equal(h.dialog.open,false);assert.deepEqual(h.effects,['read-boundary','unbind','cancel-cashflow','native-close']);
  const before=[...h.effects],generation=h.cashflowState.dialogEpoch;h.dialog.open=true;h.cashflowState.preview={fresh:true};h.listeners.close();assert.deepEqual(h.effects,before);assert.equal(h.cashflowState.dialogEpoch,generation);assert.deepEqual(h.cashflowState.preview,{fresh:true});
});
test('key repeat does not repeat confirmation; composing, nested handled and closed keyboard events stay with their owner',()=>{
  const h=harness();let decisions=0,prevented=0;h.state.formLeave.allowLeave=()=>{++decisions;return false;};const event={key:'Escape',preventDefault(){++prevented;}};
  h.listeners.keydown({...event,repeat:true});assert.equal(prevented,1);assert.equal(decisions,0);
  for(const extra of [{isComposing:true},{defaultPrevented:true},{key:'Enter'}])h.listeners.keydown({...event,...extra});
  h.dialog.open=false;h.listeners.keydown(event);assert.equal(prevented,1);assert.equal(decisions,0);assert.deepEqual(h.effects,[]);
});
