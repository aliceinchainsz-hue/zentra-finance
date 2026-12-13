import { createHash, scryptSync, timingSafeEqual } from 'node:crypto';
import { validateLocalUsername, validateLocalPassword, createLocalCredential } from './local-credentials.mjs';

export const ACCESS_ACTIONS=Object.freeze(['user.create','user.update','membership.set','user.password.reset','user.sessions.revoke','account.password.change','account.sessions.revoke']);
const SECRET_ACTIONS=new Set(['user.create','user.password.reset','account.password.change']);
const SELF_ACTIONS=new Set(['account.password.change','account.sessions.revoke']);
const ROLES=['admin','accountant','viewer'];
const LIMIT=9223372036854775807n;
const FIELDS={
  'user.create':['username','name','role','password','companyIds','reason'],
  'user.update':['id','name','role','active','expectedRevision','reason'],
  'membership.set':['id','companyId','granted','expectedRevision','reason'],
  'user.password.reset':['id','password','expectedRevision','reason'],
  'user.sessions.revoke':['id','expectedRevision','reason'],
  'account.password.change':['currentPassword','password','expectedRevision'],
  'account.sessions.revoke':['expectedRevision'],
};
const sha=value=>createHash('sha256').update(value).digest('hex');
const hex=value=>typeof value==='string'&&/^[0-9a-f]{64}$/u.test(value);
const iso=value=>typeof value==='string'&&/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/u.test(value)&&Number.isFinite(Date.parse(value))&&new Date(value).toISOString()===value;
const same=(a,b,canonical)=>canonical(a)===canonical(b);
const withoutSecrets=input=>Object.fromEntries(Object.entries(input).filter(([key])=>key!=='password'&&key!=='currentPassword'));
const reasonFor=(action,input)=>action==='account.password.change'?'Yerel parola değişikliği':action==='account.sessions.revoke'?'Kendi yerel oturumlarını kapatma':input.reason;
const safeKeys=['id','tenantId','username','name','role','active','companyIds','revision'];
const ownKeys=(object,keys)=>object&&typeof object==='object'&&!Array.isArray(object)&&Object.keys(object).length===keys.length&&keys.every(key=>Object.hasOwn(object,key));

/** Local access source and replay. These methods never create financial entries. */
export function accessMethods({id,text,fail,now,canonical}) {
  function revision(value,label='expectedRevision') {
    if(typeof value!=='string'||!/^(0|[1-9][0-9]*)$/u.test(value)||BigInt(value)>LIMIT)fail('VALIDATION',`${label}: a decimal revision string is required.`);
    return BigInt(value);
  }
  function password(value,label='password') {
    return validateLocalPassword(value,fail,label);
  }
  function username(value) {
    return validateLocalUsername(value,fail);
  }
  function digest(row) { return sha(canonical({passwordSalt:row.password_salt,passwordHash:row.password_hash})); }
  function matches(row,value) {
    if(!row||typeof value!=='string'||!value.isWellFormed()||value.length>256||!/^[0-9a-f]{32}$/u.test(row.password_salt)||!/^[0-9a-f]{128}$/u.test(row.password_hash))return false;
    return timingSafeEqual(scryptSync(value,row.password_salt,64),Buffer.from(row.password_hash,'hex'));
  }
  function inputValid(action,input,{secret=true}={}) {
    if(!input||typeof input!=='object'||Array.isArray(input)||Object.getPrototypeOf(input)!==Object.prototype)fail('VALIDATION','The command body must be a JSON object.');
    const fields=FIELDS[action].filter(key=>secret||!['password','currentPassword'].includes(key));
    if(!ownKeys(input,fields))fail('VALIDATION','Unknown or missing access command fields.');
    if(action==='user.create') {
      username(input.username);if(text(input.name,'name',120)!==input.name)fail('VALIDATION','User names must not have surrounding whitespace.');
      if(!ROLES.includes(input.role))fail('VALIDATION','Invalid user role.');
      if(!Array.isArray(input.companyIds)||input.companyIds.length>1000||input.companyIds.some(c=>typeof c!=='string'||!c||c.length>100)||new Set(input.companyIds).size!==input.companyIds.length)fail('VALIDATION','Unique company identifiers are required.');
    } else {
      revision(input.expectedRevision);
      if(!SELF_ACTIONS.has(action)&&text(input.id,'id',100)!==input.id)fail('VALIDATION','User identifiers must not have surrounding whitespace.');
    }
    if(action==='user.update') {
      if(text(input.name,'name',120)!==input.name)fail('VALIDATION','User names must not have surrounding whitespace.');if(!ROLES.includes(input.role)||typeof input.active!=='boolean')fail('VALIDATION','Invalid role or active state.');
    }
    if(action==='membership.set') {
      if(text(input.companyId,'companyId',100)!==input.companyId)fail('VALIDATION','Company identifiers must not have surrounding whitespace.');if(typeof input.granted!=='boolean')fail('VALIDATION','A boolean granted state is required.');
    }
    if(!SELF_ACTIONS.has(action)&&text(input.reason,'reason',200)!==input.reason)fail('VALIDATION','Reasons must not have surrounding whitespace.');
    if(secret&&SECRET_ACTIONS.has(action))password(input.password);
    if(secret&&action==='account.password.change') {
      if(typeof input.currentPassword!=='string'||!input.currentPassword.isWellFormed()||input.currentPassword.length>256)fail('VALIDATION','A current password proof is required.');
    }
    return input;
  }
  function safeValid(user,tenantId,companies) {
    if(!ownKeys(user,safeKeys)||typeof user.id!=='string'||!user.id||user.tenantId!==tenantId||typeof user.username!=='string'||!user.username||user.username.length>200||typeof user.name!=='string'||!user.name.trim()||!user.name.isWellFormed()||!ROLES.includes(user.role)||typeof user.active!=='boolean'||!Array.isArray(user.companyIds)||new Set(user.companyIds).size!==user.companyIds.length||user.companyIds.some(c=>companies.get(c)?.tenant_id!==tenantId)||!same(user.companyIds,[...user.companyIds].sort(),canonical))return false;
    try {revision(user.revision,'revision');return true;}catch{return false;}
  }
  function commandMatches(action,input,event) {
    try {inputValid(action,input,{secret:false});}catch{return false;}
    const before=event.before,after=event.after;
    if(reasonFor(action,input)!==event.reason)return false;
    if(action==='user.create')return after.username===input.username&&after.name===input.name.trim()&&after.role===input.role&&after.active===true&&same(after.companyIds,[...input.companyIds].sort(),canonical);
    if(input.expectedRevision!==event.previousRevision||(!SELF_ACTIONS.has(action)&&input.id!==event.targetUserId))return false;
    if(action==='user.update')return after.name===input.name.trim()&&after.role===input.role&&after.active===input.active;
    if(action==='membership.set')return event.companyId===input.companyId&&after.companyIds.includes(input.companyId)===input.granted&&before.companyIds.includes(input.companyId)!==input.granted;
    return true;
  }
  return {
    _accessEnabled() {return Number(this._get('PRAGMA user_version').user_version)>=5;},
    _safeAccessUser(row) {
      const security=this._accessEnabled()?this._get('SELECT auth_version FROM access_security WHERE user_id=?',row.id):null;
      return {id:row.id,tenantId:row.tenant_id,username:row.username,name:row.name,role:row.role,active:row.active===1n,companyIds:this._all('SELECT company_id FROM memberships WHERE user_id=? ORDER BY company_id',row.id).map(r=>r.company_id),revision:(security?.auth_version??0n).toString()};
    },
    _safeAccessEvent(row) {
      return {id:row.id,tenantId:row.tenant_id,actorId:row.actor_id,action:row.action,targetUserId:row.target_user_id,companyId:row.company_id,reason:row.reason,previousRevision:row.previous_revision.toString(),nextRevision:row.next_revision.toString(),before:row.before_state===null?null:JSON.parse(row.before_state),after:JSON.parse(row.after_state),occurredAt:row.occurred_at};
    },
    _captureAccessBaselines() {
      if(!this._accessEnabled())return;
      const anchor=this._get('SELECT COALESCE(MAX(id),0) AS anchor FROM audit').anchor;
      for(const tenant of this._all('SELECT id FROM tenants ORDER BY id')) {
        if(this._get('SELECT tenant_id FROM access_baselines WHERE tenant_id=?',tenant.id))continue;
        const users=this._all('SELECT * FROM users WHERE tenant_id=? ORDER BY id',tenant.id).map(row=>{
          const credentialDigest=digest(row);
          this._run('INSERT INTO access_security(user_id,auth_version,credential_digest) VALUES(?,0,?)',row.id,credentialDigest);
          return {...this._safeAccessUser(row),credentialDigest};
        });
        const companyIds=this._all('SELECT id FROM companies WHERE tenant_id=? ORDER BY id',tenant.id).map(company=>company.id);
        this._run('INSERT INTO access_baselines(tenant_id,audit_anchor_id,snapshot,created_at) VALUES(?,?,?,?)',tenant.id,anchor,this._storeProof(tenant.id,null,canonical({tenantId:tenant.id,companyIds,users})),now());
      }
    },
    accessRead(user) {
      return this._readTransaction(()=>{
        const actor=this._authorize(user,undefined,['admin']);
        return {tenantId:actor.tenantId,actorId:actor.id,users:this._all('SELECT * FROM users WHERE tenant_id=? ORDER BY username,id',actor.tenantId).map(row=>this._safeAccessUser(row)),companies:this._all('SELECT id,name,currency FROM companies WHERE tenant_id=? ORDER BY name,id',actor.tenantId),events:this._all('SELECT * FROM access_events WHERE tenant_id=? ORDER BY rowid DESC LIMIT 500',actor.tenantId).map(row=>this._safeAccessEvent(row))};
      });
    },
    accountRead(user) {
      return this._readTransaction(()=>{const actor=this._authorize(user);return {user:this._safeAccessUser(this._get('SELECT * FROM users WHERE id=?',actor.id))};});
    },
    accessCommand(user,action,input,key) {
      if(!ACCESS_ACTIONS.includes(action))fail('NOT_FOUND','Unknown access command.',404);
      if(typeof key!=='string'||!/^[\x21-\x7e]{1,128}$/u.test(key))fail('IDEMPOTENCY_REQUIRED','A 1-128 character Idempotency-Key is required.');
      inputValid(action,input);
      const publicInput=withoutSecrets(input),payloadHash=sha(canonical(publicInput)),secret=SECRET_ACTIONS.has(action);
      return this._transaction(()=>{
        const actor=this._authorize(user,undefined,SELF_ACTIONS.has(action)?undefined:['admin']);
        // Enforce the normal local mode under the existing writer lock, before
        // replaying any receipt created by an older managed-user source.
        if(this.singleUser&&!SELF_ACTIONS.has(action)&&!(action==='membership.set'&&input.id===actor.id))
          fail('SINGLE_USER_ACCESS','Tek kullanıcı çalışmasında yalnız kendi parola, oturum ve şirket üyeliği işlemleriniz açıktır.',409);
        const prior=secret?this._get('SELECT * FROM access_receipts WHERE tenant_id=? AND user_id=? AND action=? AND key=?',actor.tenantId,actor.id,action,key):this._get("SELECT * FROM idempotency WHERE tenant_id=? AND company_id='tenant' AND user_id=? AND action=? AND key=?",actor.tenantId,actor.id,action,key);
        if(prior) {
          if(prior.payload_hash!==payloadHash)fail('IDEMPOTENCY_CONFLICT','The same key was used with different command data.',409);
          const receipt=JSON.parse(prior.response);
          if(secret) {
            const target=this._get('SELECT * FROM users WHERE id=? AND tenant_id=?',prior.target_user_id,actor.tenantId),security=target&&this._get('SELECT auth_version FROM access_security WHERE user_id=?',target.id);
            if(!target||security?.auth_version.toString()!==receipt.event.nextRevision)fail('STALE_SECRET_RECEIPT','The target changed after this secret receipt.',409);
            if(!matches(target,input.password))fail('IDEMPOTENCY_CONFLICT','The same key was used with a different new password.',409);
          }
          return receipt;
        }
        const targetId=action==='user.create'?id('user'):SELF_ACTIONS.has(action)?actor.id:input.id;
        const row=action==='user.create'?null:this._get('SELECT * FROM users WHERE id=? AND tenant_id=?',targetId,actor.tenantId);
        if(action!=='user.create'&&!row)fail('NOT_FOUND','User not found in this tenant.',404);
        const before=row?this._safeAccessUser(row):null;
        if(before&&revision(input.expectedRevision)!==BigInt(before.revision))fail('STALE_USER','The user changed; read its current revision.',409);
        if(before&&BigInt(before.revision)===LIMIT)fail('REVISION_LIMIT','The user revision limit was reached.',409);
        const companyId=action==='membership.set'?input.companyId:null;
        for(const c of action==='user.create'?input.companyIds:companyId?[companyId]:[])if(!this._get('SELECT id FROM companies WHERE id=? AND tenant_id=?',c,actor.tenantId))fail('FORBIDDEN','Company access scope is invalid.',403);
        if(action==='user.create') {
          const {salt,hash}=createLocalCredential(input.password,fail);
          this._run('INSERT INTO users(id,tenant_id,username,name,role,password_salt,password_hash) VALUES(?,?,?,?,?,?,?)',targetId,actor.tenantId,input.username,text(input.name,'name',120),input.role,salt,hash);
          for(const c of [...input.companyIds].sort())this._run('INSERT INTO memberships(user_id,company_id) VALUES(?,?)',targetId,c);
        } else if(action==='user.update') {
          const name=text(input.name,'name',120);
          if(before.name===name&&before.role===input.role&&before.active===input.active)fail('NO_CHANGE','No user state changed.',409);
          if(before.active&&before.role==='admin'&&(!input.active||input.role!=='admin')&&this._get("SELECT COUNT(*) AS count FROM users WHERE tenant_id=? AND role='admin' AND active=1",actor.tenantId).count<=1n)fail('LAST_ADMIN','At least one active tenant administrator must remain.',409);
          this._run('UPDATE users SET name=?,role=?,active=? WHERE id=?',name,input.role,input.active?1:0,targetId);
        } else if(action==='membership.set') {
          if(before.companyIds.includes(companyId)===input.granted)fail('NO_CHANGE','The membership already has this state.',409);
          if(input.granted)this._run('INSERT INTO memberships(user_id,company_id) VALUES(?,?)',targetId,companyId);
          else this._run('DELETE FROM memberships WHERE user_id=? AND company_id=?',targetId,companyId);
        } else if(action==='user.password.reset'||action==='account.password.change') {
          if(action==='user.password.reset'&&targetId===actor.id)fail('SELF_PASSWORD_RESET','Use your own account password change.',409);
          if(action==='account.password.change'&&!matches(row,input.currentPassword))fail('CURRENT_PASSWORD_INVALID','The current password proof is invalid.',403);
          if(matches(row,input.password))fail('NO_CHANGE','The new password matches the current password.',409);
          const {salt,hash}=createLocalCredential(input.password,fail);
          this._run('UPDATE users SET password_salt=?,password_hash=? WHERE id=?',salt,hash,targetId);
        }
        const changed=this._get('SELECT * FROM users WHERE id=?',targetId),credentialDigest=digest(changed),next=before?BigInt(before.revision)+1n:0n;
        if(before)this._run('UPDATE access_security SET auth_version=?,credential_digest=? WHERE user_id=?',next,credentialDigest,targetId);
        else this._run('INSERT INTO access_security(user_id,auth_version,credential_digest) VALUES(?,?,?)',targetId,next,credentialDigest);
        const after=this._safeAccessUser(changed),eventId=id('access'),occurredAt=now(),reason=text(reasonFor(action,input),'reason',200);
        this._run('INSERT INTO access_events(id,tenant_id,actor_id,target_user_id,company_id,action,reason,previous_revision,next_revision,before_state,after_state,credential_digest,occurred_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)',eventId,actor.tenantId,actor.id,targetId,companyId,action,reason,before?BigInt(before.revision):-1n,next,before?this._storeProof(actor.tenantId,null,canonical(before)):null,this._storeProof(actor.tenantId,null,canonical(after)),credentialDigest,occurredAt);
        const event=this._safeAccessEvent(this._get('SELECT * FROM access_events WHERE id=?',eventId)),result={tenantId:actor.tenantId,action,event};
        this._audit(actor,null,action,'access-event',eventId,event);this._outbox(actor,'tenant',action,eventId,event);
        if(secret)this._run('INSERT INTO access_receipts(tenant_id,user_id,action,key,target_user_id,payload_hash,public_input,response,created_at) VALUES(?,?,?,?,?,?,?,?,?)',actor.tenantId,actor.id,action,key,targetId,payloadHash,this._storeProof(actor.tenantId,null,canonical(publicInput)),this._storeProof(actor.tenantId,null,JSON.stringify(result)),now());
        else this._run("INSERT INTO idempotency(tenant_id,company_id,user_id,action,key,payload_hash,response,created_at) VALUES(?,'tenant',?,?,?,?,?,?)",actor.tenantId,actor.id,action,key,payloadHash,this._storeProof(actor.tenantId,null,JSON.stringify(result)),now());
        return result;
      });
    },
    _verifyAccess({schemaVersion=5}={}) {
      try {return this._verifyAccessSource({schemaVersion});}
      catch {return {ok:false,sourceVersion:schemaVersion,errors:['Malformed local access source; verification refused.']};}
    },
    _verifyAccessSource({schemaVersion=5}={}) {
      const errors=[],users=this._all('SELECT * FROM users ORDER BY id'),tenants=this._all('SELECT id FROM tenants ORDER BY id'),companies=new Map(this._all('SELECT * FROM companies').map(c=>[c.id,c])),actualUsers=new Map(users.map(u=>[u.id,u]));
      const audit=this._sourceReadAuditRows(),maxAudit=audit.at(-1)?.id??0n;
      for(const row of users)if(!/^[0-9a-f]{32}$/u.test(row.password_salt)||!/^[0-9a-f]{128}$/u.test(row.password_hash)||!ROLES.includes(row.role)||![0n,1n].includes(row.active)||typeof row.username!=='string'||!row.username||typeof row.name!=='string'||!row.name.trim()||!row.name.isWellFormed())errors.push(`Invalid local identity credential or state ${row.id}`);
      for(const membership of this._all('SELECT * FROM memberships'))if(!actualUsers.has(membership.user_id)||actualUsers.get(membership.user_id).tenant_id!==companies.get(membership.company_id)?.tenant_id)errors.push(`Invalid membership scope ${membership.user_id}/${membership.company_id}`);
      for(const a of audit)if(actualUsers.get(a.actor_id)?.tenant_id!==a.tenant_id||(a.company_id!==null&&companies.get(a.company_id)?.tenant_id!==a.tenant_id))errors.push(`Invalid audit identity scope ${a.id}`);
      const chain=this._verifyAudit();errors.push(...chain.errors);
      if(schemaVersion<5)return {ok:errors.length===0,sourceVersion:schemaVersion,userCount:users.length,tenantCount:tenants.length,eventCount:0,errors};
      const baselines=this._all('SELECT * FROM access_baselines ORDER BY tenant_id'),events=this._all('SELECT * FROM access_events'),security=this._all('SELECT * FROM access_security'),state=new Map(),digests=new Map(),anchors=new Map(),knownCompanies=new Map(),eventMap=new Map(events.map(e=>[e.id,e])),matchedEvents=new Set();
      for(const baseline of baselines) {
        if(!tenants.some(t=>t.id===baseline.tenant_id)||anchors.has(baseline.tenant_id)||baseline.audit_anchor_id<0n||baseline.audit_anchor_id>maxAudit||!iso(baseline.created_at)){errors.push(`Invalid access baseline anchor ${baseline.tenant_id}`);continue;}
        anchors.set(baseline.tenant_id,baseline.audit_anchor_id);
        let snapshot;try {snapshot=JSON.parse(baseline.snapshot);}catch{errors.push(`Invalid access baseline JSON ${baseline.tenant_id}`);continue;}
        if(!ownKeys(snapshot,['tenantId','companyIds','users'])||snapshot.tenantId!==baseline.tenant_id||!Array.isArray(snapshot.companyIds)||new Set(snapshot.companyIds).size!==snapshot.companyIds.length||snapshot.companyIds.some(c=>companies.get(c)?.tenant_id!==baseline.tenant_id)||!same(snapshot.companyIds,[...snapshot.companyIds].sort(),canonical)||!Array.isArray(snapshot.users)||!same(snapshot.users.map(u=>u.id),snapshot.users.map(u=>u.id).sort(),canonical)){errors.push(`Invalid access baseline topology ${baseline.tenant_id}`);continue;}
        knownCompanies.set(baseline.tenant_id,new Set(snapshot.companyIds));
        for(const entry of snapshot.users) {
          const {credentialDigest,...safe}=entry??{};
          if(!ownKeys(entry,[...safeKeys,'credentialDigest'])||!safeValid(safe,baseline.tenant_id,companies)||safe.companyIds.some(c=>!knownCompanies.get(baseline.tenant_id).has(c))||safe.revision!=='0'||!hex(credentialDigest)||state.has(safe.id)){errors.push(`Invalid access baseline user ${entry?.id}`);continue;}
          state.set(safe.id,safe);digests.set(safe.id,credentialDigest);
        }
      }
      for(const tenant of tenants)if(!anchors.has(tenant.id))errors.push(`Missing access baseline ${tenant.id}`);
      const accessAudit=new Map();
      for(const a of audit) {
        const event=eventMap.get(a.entity_id),isAccess=ACCESS_ACTIONS.includes(a.action)||a.entity_type==='access-event';
        if(isAccess) {
          if(!event||a.entity_type!=='access-event'||a.action!==event.action||a.company_id!==null||a.tenant_id!==event.tenant_id||a.actor_id!==event.actor_id){errors.push(`Access source audit mismatch ${a.id}`);continue;}
          if(accessAudit.has(event.id)){errors.push(`Duplicate access source audit ${event.id}`);continue;}accessAudit.set(event.id,a);
        }
        const anchor=anchors.get(a.tenant_id);if(anchor===undefined||a.id<=anchor){if(isAccess)errors.push(`Access event predates baseline ${a.entity_id}`);continue;}
        if(a.action==='company.create') {
          const actor=state.get(a.actor_id),company=companies.get(a.entity_id),expected=company?{id:company.id,name:company.name,currency:company.currency}:null;
          let payload;try{payload=JSON.parse(a.payload);}catch{}
          if(!actor||actor.tenantId!==a.tenant_id||!actor.active||actor.role!=='admin'||!company||company.tenant_id!==a.tenant_id||a.company_id!==company.id||a.entity_type!=='company'||!same(payload??null,expected,canonical)||knownCompanies.get(a.tenant_id)?.has(company.id)||actor.companyIds.includes(company.id)){errors.push(`Company creation access replay mismatch ${a.id}`);continue;}
          const out=this._all("SELECT * FROM outbox WHERE entity_id=? AND event_type='company.created'",company.id),cache=this._all("SELECT * FROM idempotency WHERE action='company.create' AND user_id=? AND tenant_id=?",actor.id,actor.tenantId).filter(r=>{try{return JSON.parse(r.response).id===company.id;}catch{return false;}});
          if(out.length!==1||out[0].tenant_id!==actor.tenantId||out[0].company_id!==company.id||!same(JSON.parse(out[0].payload),expected,canonical)||cache.length!==1||cache[0].company_id!=='tenant'||!same(JSON.parse(cache[0].response),expected,canonical))errors.push(`Company creation access evidence mismatch ${company.id}`);
          knownCompanies.get(a.tenant_id)?.add(company.id);state.set(actor.id,{...actor,companyIds:[...actor.companyIds,company.id].sort()});continue;
        }
        if(!isAccess||!event||accessAudit.get(event.id)!==a)continue;
        const actor=state.get(event.actor_id),current=state.get(event.target_user_id);let source;try{source=this._safeAccessEvent(event);}catch{errors.push(`Invalid access event JSON ${event.id}`);continue;}
        let payload;try{payload=JSON.parse(a.payload);}catch{}
        const self=SELF_ACTIONS.has(event.action),created=event.action==='user.create',before=source.before,after=source.after;
        if(!actor||actor.tenantId!==event.tenant_id||!actor.active||(!self&&actor.role!=='admin')||(self&&event.target_user_id!==actor.id)||!iso(event.occurred_at)||!iso(a.occurred_at)||a.occurred_at<event.occurred_at||typeof event.reason!=='string'||!event.reason.trim()||!hex(event.credential_digest)||!safeValid(after,event.tenant_id,companies)||after.companyIds.some(c=>!knownCompanies.get(event.tenant_id)?.has(c))||(event.company_id!==null&&!knownCompanies.get(event.tenant_id)?.has(event.company_id))||after.id!==event.target_user_id||!same(payload??null,source,canonical)){errors.push(`Access event authority or source mismatch ${event.id}`);continue;}
        if(created) {
          if(current||before!==null||event.previous_revision!==-1n||event.next_revision!==0n||after.revision!=='0'||!after.active||event.company_id!==null){errors.push(`Invalid user creation access event ${event.id}`);continue;}
          try {username(after.username);}catch{errors.push(`Invalid created local username ${event.id}`);continue;}
        } else {
          if(!current||!same(before,current,canonical)||event.previous_revision!==BigInt(current.revision)||event.next_revision!==event.previous_revision+1n||after.revision!==event.next_revision.toString()||after.id!==current.id||after.tenantId!==current.tenantId||after.username!==current.username){errors.push(`Access revision replay mismatch ${event.id}`);continue;}
          const immutable={...current,revision:after.revision};
          if(event.action==='user.update') {
            if(event.company_id!==null||!same(after.companyIds,current.companyIds,canonical)||same(after,immutable,canonical)||event.credential_digest!==digests.get(current.id)||(current.active&&current.role==='admin'&&(!after.active||after.role!=='admin')&&[...state.values()].filter(u=>u.tenantId===event.tenant_id&&u.active&&u.role==='admin').length<=1)){errors.push(`Invalid user update access event ${event.id}`);continue;}
          } else if(event.action==='membership.set') {
            const targetCompany=companies.get(event.company_id),delta=[...new Set([...current.companyIds,...after.companyIds])].filter(c=>current.companyIds.includes(c)!==after.companyIds.includes(c));
            if(targetCompany?.tenant_id!==event.tenant_id||delta.length!==1||delta[0]!==event.company_id||!same({...after,companyIds:current.companyIds},immutable,canonical)||event.credential_digest!==digests.get(current.id)){errors.push(`Invalid membership access event ${event.id}`);continue;}
          } else {
            if(event.company_id!==null||!same(after,immutable,canonical)||(SECRET_ACTIONS.has(event.action)?event.credential_digest===digests.get(current.id):event.credential_digest!==digests.get(current.id))||(event.action==='user.password.reset'&&event.actor_id===current.id)||(self&&event.reason!==reasonFor(event.action,{}))){errors.push(`Invalid account security access event ${event.id}`);continue;}
          }
        }
        const out=this._all('SELECT * FROM outbox WHERE entity_id=?',event.id);
        if(out.length!==1||out[0].tenant_id!==event.tenant_id||out[0].company_id!=='tenant'||out[0].event_type!==event.action||!iso(out[0].created_at)||out[0].created_at<event.occurred_at||!same(JSON.parse(out[0].payload),source,canonical))errors.push(`Access outbox mismatch ${event.id}`);
        state.set(after.id,after);digests.set(after.id,event.credential_digest);matchedEvents.add(event.id);
      }
      for(const event of events)if(!matchedEvents.has(event.id))errors.push(`Unreplayed access event ${event.id}`);
      // An extra access outbox row must also have an exact source; validating
      // only event -> outbox would miss an orphan appended under a new ID.
      for(const out of this._all('SELECT * FROM outbox').filter(row=>ACCESS_ACTIONS.includes(row.event_type))) {
        const source=eventMap.get(out.entity_id);
        if(!source||out.event_type!==source.action||out.tenant_id!==source.tenant_id||out.company_id!=='tenant')errors.push(`Orphan or mismatched access outbox ${out.id}`);
      }
      for(const tenant of tenants)if(!same([...(knownCompanies.get(tenant.id)??[])].sort(),[...companies.values()].filter(c=>c.tenant_id===tenant.id).map(c=>c.id).sort(),canonical))errors.push(`Current company access source mismatch ${tenant.id}`);
      if(security.length!==users.length||state.size!==users.length)errors.push('Access user/security/source cardinality mismatch');
      const securityMap=new Map(security.map(s=>[s.user_id,s]));
      for(const row of users) {
        const expected=state.get(row.id),s=securityMap.get(row.id);
        if(!expected||!s||!same(this._safeAccessUser(row),expected,canonical)||s.auth_version.toString()!==expected.revision||s.credential_digest!==digests.get(row.id)||digest(row)!==s.credential_digest)errors.push(`Current access source mismatch ${row.id}`);
      }
      for(const s of security)if(!actualUsers.has(s.user_id))errors.push(`Orphan access security ${s.user_id}`);
      const receiptCounts=new Map(),receipts=this._all('SELECT * FROM access_receipts'),generic=this._all('SELECT * FROM idempotency').filter(r=>ACCESS_ACTIONS.includes(r.action));
      for(const receipt of [...receipts.map(r=>({...r,secret:true})),...generic.map(r=>({...r,secret:false}))]) {
        let result;try {result=JSON.parse(receipt.response);}catch{errors.push('Invalid access receipt JSON');continue;}
        const event=eventMap.get(result?.event?.id);if(!event){errors.push('Access receipt source missing');continue;}
        receiptCounts.set(event.id,(receiptCounts.get(event.id)??0)+1);
        let source;try{source=this._safeAccessEvent(event);}catch{errors.push(`Invalid access receipt event ${event.id}`);continue;}
        if(!ownKeys(result,['tenantId','action','event'])||result.tenantId!==event.tenant_id||result.action!==event.action||receipt.tenant_id!==event.tenant_id||receipt.user_id!==event.actor_id||receipt.action!==event.action||receipt.secret!==SECRET_ACTIONS.has(event.action)||(!receipt.secret&&receipt.company_id!=='tenant')||(receipt.secret&&receipt.target_user_id!==event.target_user_id)||!same(result.event,source,canonical)||!hex(receipt.payload_hash)||typeof receipt.key!=='string'||!/^[\x21-\x7e]{1,128}$/u.test(receipt.key)||!iso(receipt.created_at)||receipt.created_at<event.occurred_at){errors.push(`Access receipt correlation mismatch ${event.id}`);continue;}
        if(receipt.secret) {
          let input;try{input=JSON.parse(receipt.public_input);}catch{errors.push(`Invalid private access receipt input ${event.id}`);continue;}
          if(sha(canonical(input))!==receipt.payload_hash||!commandMatches(event.action,input,source))errors.push(`Private access receipt input mismatch ${event.id}`);
        } else {
          // Surrounding whitespace is refused before writing, so every public
          // input has one exact, reconstructible source commitment.
          const input=event.action==='user.update'?{id:event.target_user_id,name:source.after.name,role:source.after.role,active:source.after.active,expectedRevision:source.previousRevision,reason:event.reason}:event.action==='membership.set'?{id:event.target_user_id,companyId:event.company_id,granted:source.after.companyIds.includes(event.company_id),expectedRevision:source.previousRevision,reason:event.reason}:event.action==='user.sessions.revoke'?{id:event.target_user_id,expectedRevision:source.previousRevision,reason:event.reason}:{expectedRevision:source.previousRevision};
          if(sha(canonical(input))!==receipt.payload_hash||!commandMatches(event.action,input,source))errors.push(`Public access receipt commitment mismatch ${event.id}`);
        }
      }
      for(const event of events)if(receiptCounts.get(event.id)!==1)errors.push(`Access receipt cardinality mismatch ${event.id}`);
      return {ok:errors.length===0,sourceVersion:schemaVersion,userCount:users.length,tenantCount:tenants.length,eventCount:events.length,errors};
    },
  };
}
