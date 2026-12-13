import test from 'node:test';
import assert from 'node:assert/strict';
import { createFormLeaveGuard } from '../public/form-leave-guard.mjs';

function harness() {
  const decisions = [], prompts = [];
  const guard = createFormLeaveGuard({ confirmDiscard: () => { prompts.push(true); return decisions.shift() ?? false; } });
  const create = () => {
    const controls = [{ name: 'amount', value: '100.00', disabled: false }, { name: 'number', value: '', disabled: false }];
    return { isConnected: true, controls, busy: false, querySelectorAll: () => controls,
      reset() { controls[0].value = '100.00'; controls[1].value = ''; },
      getAttribute(name) { return name === 'aria-busy' && this.busy ? 'true' : null; } };
  };
  const form = create(); guard.bind(form);
  return { guard, form, create, decisions, prompts };
}
test('unchanged defaults and fully reverted edits navigate without a discard prompt', () => {
  const h = harness(); assert.equal(h.guard.allowLeave(), true);
  h.form.controls[0].value = '60'; assert.equal(h.guard.dirty(), true);
  h.form.controls[0].value = '100.00'; h.form.controls[0].disabled = true;
  assert.equal(h.guard.dirty(), false); assert.equal(h.guard.allowLeave(), true); assert.equal(h.prompts.length, 0);
});
test('cancel keeps exact raw inputs; explicit discard admits only the intended departure', () => {
  const h = harness(); h.form.controls[1].value = '  Synthetic Türkçe\n'; const before = JSON.stringify(h.form.controls);
  assert.equal(h.guard.allowLeave(), false); assert.equal(JSON.stringify(h.form.controls), before);
  h.decisions.push(true); assert.equal(h.guard.allowLeave(), true); assert.equal(h.guard.allowLeave(), true); assert.equal(h.prompts.length, 2);
  const next = h.create(); h.guard.bind(next); assert.equal(h.guard.dirty(), false);
});
test('in-flight navigation stays available without cancelling or forgetting ambiguous settled inputs', () => {
  const h = harness(); h.form.controls[0].value = '60'; h.form.busy = true;
  assert.equal(h.guard.allowLeave(), true); assert.equal(h.guard.dirty(), true); assert.equal(h.prompts.length, 0);
  h.form.busy = false; assert.equal(h.guard.allowLeave(), false); assert.equal(h.form.controls[0].value, '60');
});
test('a late saved form cannot clear a newly bound dirty form; owned save needs no discard', () => {
  const h = harness(), old = h.form, current = h.create(); old.isConnected = false; h.guard.bind(current); current.controls[1].value = 'new draft';
  assert.equal(h.guard.saved(old), false); assert.equal(h.guard.allowLeave(), false); assert.equal(current.controls[1].value, 'new draft');
  assert.equal(h.guard.saved(current), true); assert.equal(h.guard.allowLeave(), true); assert.equal(h.prompts.length, 1);
});
test('session reset releases old form state before the next session can bind', () => {
  const h = harness(); h.form.controls[1].value = 'previous user'; h.guard.reset();
  assert.equal(h.guard.dirty(), false); assert.equal(h.guard.allowLeave(), true); assert.equal(h.prompts.length, 0);
  h.guard.bind(h.create()); assert.equal(h.guard.dirty(), false);
});
test('two dirty forms share one discard decision and cancel preserves both raw drafts', () => {
  const h = harness(), second = h.create(); h.guard.bind([h.form, second]);
  h.form.controls[0].value = '60'; second.controls[1].value = '  independent draft  ';
  assert.equal(h.guard.allowLeave(), false); assert.equal(h.prompts.length, 1);
  assert.equal(h.form.controls[0].value, '60'); assert.equal(second.controls[1].value, '  independent draft  ');
  h.decisions.push(true); assert.equal(h.guard.allowLeave(), true); assert.equal(h.guard.allowLeave(), true); assert.equal(h.prompts.length, 2);
});
test('only an in-flight draft allows navigation; another unsaved form still asks for a decision', () => {
  const h = harness(), second = h.create(); h.guard.bind([h.form, second]); h.form.controls[0].value = '60'; h.form.busy = true;
  assert.equal(h.guard.allowLeave(), true); second.controls[1].value = 'other draft';
  assert.equal(h.guard.allowLeave(), false); assert.equal(h.form.busy, true); assert.equal(second.controls[1].value, 'other draft');
});
test('owned success resets only its form, preserves the other draft and tracks new edits', () => {
  const h = harness(), second = h.create(); h.guard.bind([h.form, second]);
  h.form.controls[0].value = '60'; second.controls[1].value = 'kept'; assert.equal(h.guard.saved(h.form), true);
  assert.equal(h.form.controls[0].value, '100.00'); assert.equal(second.controls[1].value, 'kept');
  assert.equal(h.guard.allowLeave(), false); second.controls[1].value = ''; assert.equal(h.guard.dirty(), false);
  h.form.controls[1].value = 'new after save'; assert.equal(h.guard.dirty(), true);
});
test('rebinding a view rejects an old form owner even if an old DOM node remains connected', () => {
  const h = harness(), old = h.form, current = h.create(); assert.equal(h.guard.owns(old), true);
  h.guard.bind(current); assert.equal(h.guard.owns(old), false); assert.equal(h.guard.owns(current), true);
  current.isConnected = false; assert.equal(h.guard.owns(current), false);
});

test('opening a financial modal preserves the existing page baseline and both raw drafts',()=>{
  const h=harness(),modal=h.create();h.form.controls[1].value='page draft';h.guard.bind([h.form,modal],{preserveExisting:true});assert.equal(h.guard.dirty(),true);modal.controls[1].value='modal draft';assert.equal(h.guard.allowLeave(modal),false);assert.equal(h.guard.owns(h.form),true);assert.equal(modal.controls[1].value,'modal draft');
  h.decisions.push(true);assert.equal(h.guard.allowLeave([modal]),true);assert.equal(h.guard.owns(modal),false);assert.equal(h.guard.owns(h.form),true);assert.equal(h.guard.allowLeave(),false);assert.equal(h.form.controls[1].value,'page draft');
});
test('closing an in-flight modal unbinds only that owner and keeps another dirty form',()=>{
  const h=harness(),modal=h.create();h.guard.bind([h.form,modal]);h.form.controls[1].value='page draft';modal.controls[1].value='submitted';modal.busy=true;assert.equal(h.guard.allowLeave(modal),true);h.guard.unbind([modal]);assert.equal(h.guard.owns(modal),false);assert.equal(h.guard.saved(modal),false);assert.equal(h.guard.allowLeave(),false);assert.equal(h.form.controls[1].value,'page draft');
});
