export const PENDING_STORAGE_KEY = 'finance-pending-v1';
export const PENDING_STORAGE_BLOCKED_MESSAGE = 'İşlem anahtarı tarayıcıda saklanamadı. İşlem gönderilmedi; aynı formu koruyup tekrar deneyin.';

const validHash = value => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
const validKey = value => typeof value === 'string' && /^[A-Za-z0-9:._-]{1,128}$/.test(value);
const sameRecord = (left,right) => left.hash === right.hash && left.key === right.key;
const storageError = cause => Object.assign(new Error(PENDING_STORAGE_BLOCKED_MESSAGE,{cause}),{code:'PENDING_STORAGE_UNAVAILABLE',operationSent:false});

function recordValue(value) {
  if(!value || typeof value!=='object' || Array.isArray(value) || Object.keys(value).length!==2 || !validHash(value.hash) || !validKey(value.key))throw new Error('Invalid stored retry record');
  return {hash:value.hash,key:value.key};
}

// The existing key, hash and scope format stays unchanged. Unknown user/company
// scopes are retained; conflicting identities are never guessed or overwritten.
function decodePending(raw,identity) {
  if(raw!==null && typeof raw!=='string')throw new Error('Invalid pending storage response');
  const entries=raw===null?[]:JSON.parse(raw);
  if(!Array.isArray(entries))throw new Error('Invalid pending storage map');
  const result=new Map();
  for(const entry of entries) {
    if(!Array.isArray(entry) || entry.length!==2 || typeof entry[0]!=='string')throw new Error('Invalid pending storage entry');
    const record=recordValue(entry[1]),scope=identity(entry[0],record.hash),previous=result.get(scope);
    if(previous && !sameRecord(previous,record))throw new Error('Conflicting stored retry identities');
    result.set(scope,record);
  }
  return result;
}

export function createPendingStorage({pending,identity,getStorage}) {
  if(!(pending instanceof Map) || typeof identity!=='function' || typeof getStorage!=='function')throw new TypeError('Pending map, identity and storage accessor are required');
  let blocked=null;
  const unavailable=cause=>{blocked=storageError(cause);return blocked;};
  function load() {
    try {
      const stored=decodePending(getStorage().getItem(PENDING_STORAGE_KEY),identity),merged=new Map(pending);
      for(const [scope,record]of stored) {
        const previous=merged.get(scope);
        if(previous && !sameRecord(previous,record))throw new Error('Conflicting in-memory and stored retry identities');
        if(!previous)merged.set(scope,record);
      }
      // Build and validate first: an unreadable/corrupt store cannot reset keys.
      pending.clear();for(const [scope,record]of merged)pending.set(scope,record);
      blocked=null;return pending;
    }catch(cause){throw unavailable(cause);}
  }
  function persist(map) {
    try {
      const exact=JSON.stringify([...map]),storage=getStorage();
      storage.setItem(PENDING_STORAGE_KEY,exact);
      if(storage.getItem(PENDING_STORAGE_KEY)!==exact)throw new Error('Pending storage readback mismatch');
      blocked=null;
    }catch(cause){throw unavailable(cause);}
  }
  function prepare(scope,hash,keyFactory) {
    // Always reread before writing so recovered or newly existing valid scopes
    // are merged rather than cleared by a formerly failed boot/read.
    load();
    if(typeof scope!=='string' || !validHash(hash) || typeof keyFactory!=='function')throw unavailable(new Error('Invalid pending command identity'));
    const previous=pending.get(scope),record=previous?.hash===hash?previous:{hash,key:keyFactory()};
    recordValue(record);
    const next=new Map(pending);next.set(scope,record);
    // Memory receives a new entry only after exact durable readback. On failure
    // all prior keys remain, and a partially written candidate is reread later.
    persist(next);pending.set(scope,record);return record.key;
  }
  function complete(scope,key) {
    if(pending.get(scope)?.key!==key)return false;
    let original;
    try {
      load();
      if(pending.get(scope)?.key!==key)return false;
      original=new Map(pending);const next=new Map(pending);next.delete(scope);
      persist(next);pending.delete(scope);return true;
    }catch {
      // A validated successful receipt must stay successful. Retain its original
      // key in memory; if deletion wrote before failed readback, restore the
      // verified complete map best-effort. The next POST still requires prepare.
      if(original)try{load();persist(new Map(pending));}catch{}
      return false;
    }
  }
  return {load,prepare,complete,get blocked(){return blocked;}};
}
