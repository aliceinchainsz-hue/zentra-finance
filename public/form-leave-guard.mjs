// Unsaved inputs stay in this page's memory. A navigation decision never
// cancels a financial command; existing submit/view ownership remains authoritative.
const snapshot = form => JSON.stringify([...form.querySelectorAll('input,select,textarea')]
  .filter(control => control.name).map(control => [control.name, control.value]));

export function createFormLeaveGuard({ confirmDiscard } = {}) {
  let drafts = [];
  const changed = draft => draft.form.isConnected && snapshot(draft.form) !== draft.initial;
  const dirty = () => drafts.some(changed);
  const owns = form => form.isConnected && drafts.some(draft => draft.form === form);
  function bind(forms,{preserveExisting=false}={}) {
    const previous=drafts;
    drafts = [...new Set(Array.isArray(forms) ? forms : forms ? [forms] : [])]
      .map(form => preserveExisting && previous.find(draft => draft.form===form) || ({ form, initial: snapshot(form) }));
  }
  function allowLeave(forms) {
    const leaving=forms===undefined?drafts:drafts.filter(draft=>(Array.isArray(forms)?forms:[forms]).includes(draft.form));
    if (!leaving.some(draft => changed(draft) && draft.form.getAttribute('aria-busy') !== 'true')) return true;
    if (!confirmDiscard?.()) return false;
    drafts = drafts.filter(draft=>!leaving.includes(draft));
    return true;
  }
  function saved(form) {
    const draft = drafts.find(item => item.form === form);
    if (!draft || !form.isConnected) return false;
    // A different form on this page may still be dirty. Reset only the owned
    // successful form and retain its new baseline for subsequent edits.
    form.reset?.();
    draft.initial = snapshot(form);
    return true;
  }
  function unbind(forms) { drafts=drafts.filter(draft=>!(Array.isArray(forms)?forms:[forms]).includes(draft.form)); }
  function reset() { drafts = []; }
  return { bind, allowLeave, saved, reset, dirty, owns, unbind };
}
