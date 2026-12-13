// Document drafts and attempt ownership stay in this page's memory only.
const snapshot = form => JSON.stringify([...form.querySelectorAll('input,select')]
  .filter(control => control.name).map(control => [control.name, control.value]));
const sameContext = (left, right) => ['sessionGeneration','userId','companyId','asOf','epoch']
  .every(name => left[name] === right[name]);

export function createDocumentDraftGuard({ confirmDiscard, onBusy } = {}) {
  let draft = null, attempt = null;
  const dirty = () => Boolean(draft?.form.isConnected && snapshot(draft.form) !== draft.initial);
  function bind(form, context) {
    draft = form ? { form, context: { ...context }, initial: snapshot(form) } : null;
  }
  function allowLeave() {
    if (attempt) { onBusy?.(); return false; }
    if (!dirty()) return true;
    if (!confirmDiscard?.()) return false;
    draft = null;
    return true;
  }
  function begin(form, context) {
    if (attempt || draft?.form !== form || !form.isConnected || !sameContext(draft.context, context)) {
      onBusy?.(); return null;
    }
    const owned = { form, draft, context: { ...context }, submitted: snapshot(form),
      controls: [...form.querySelectorAll('input,select,button')].map(control => [control, control.disabled]) };
    // Claim synchronously before digest/network work; only this attempt releases it.
    attempt = owned;
    for (const [control] of owned.controls) control.disabled = true;
    return owned;
  }
  function owns(owned, form, context) {
    return attempt === owned && draft === owned?.draft && form === owned?.form && form.isConnected
      && sameContext(owned.context, context) && snapshot(form) === owned.submitted;
  }
  function finish(owned, { saved = false } = {}) {
    if (!owned || attempt !== owned) return false;
    attempt = null;
    if (draft === owned.draft && owned.form.isConnected) {
      for (const [control, disabled] of owned.controls) control.disabled = disabled;
      if (saved) draft = null;
    }
    return true;
  }
  function reset() { draft = null; attempt = null; }
  return { bind, allowLeave, begin, owns, finish, reset, dirty,
    shouldBlockUnload: () => Boolean(attempt) || dirty() };
}
