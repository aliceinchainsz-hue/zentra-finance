const esc=value=>String(value ?? '').replace(/[&<>"']/g,char=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[char]));
const object=value=>value!==null && typeof value==='object' && !Array.isArray(value);
const text=value=>typeof value==='string' && value.isWellFormed() && value.trim().length>0 && !/[\u0000-\u001f\u007f]/u.test(value);
const humanText=value=>typeof value==='string' && value.isWellFormed() && value.trim().length>0 && !/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/u.test(value);
const revision=value=>typeof value==='string' && /^(?:0|[1-9]\d*)$/.test(value) && BigInt(value)<=9223372036854775807n;
const keys=(value,names)=>object(value) && Object.keys(value).length===names.length && names.every(name=>Object.hasOwn(value,name));
const uniqueIds=value=>Array.isArray(value) && value.every(text) && new Set(value).size===value.length;
const roles=['admin','accountant','viewer'];
const equalIds=(left,right)=>left.length===right.length && left.every(id=>right.includes(id));
const roleName=role=>({admin:'Yönetici',accountant:'Muhasebeci',viewer:'İzleyici'}[role] || role);
const userKeys=['id','tenantId','username','name','role','active','companyIds','revision'];
export const safeAccessUser=value=>keys(value,userKeys) && ['id','tenantId','username'].every(name=>text(value[name])) && humanText(value.name)
  && roles.includes(value.role) && typeof value.active==='boolean' && uniqueIds(value.companyIds) && revision(value.revision);
const sameIdentity=(left,right)=>left.id===right.id && left.tenantId===right.tenantId && left.username===right.username;
const sameUser=(left,right,{revision:compareRevision=true,companies=true}={})=>safeAccessUser(left) && safeAccessUser(right) && sameIdentity(left,right)
  && left.name===right.name && left.role===right.role && left.active===right.active && (!compareRevision || left.revision===right.revision)
  && (!companies || equalIds(left.companyIds,right.companyIds));
// Company creation can add the creator's membership without changing its
// access epoch. All other changes invalidate that epoch.
const compatibleCurrent=(current,snapshot)=>sameUser(current,snapshot,{companies:false}) && snapshot.companyIds.every(id=>current.companyIds.includes(id));
const noSecrets=value=>!object(value) && !Array.isArray(value) || Object.entries(value).every(([name,entry])=>!/(?:password|salt|hash|digest|credential|commitment|public_input)/i.test(name) && noSecrets(entry));
const company=value=>keys(value,['id','name','currency']) && text(value.id) && humanText(value.name) && value.currency==='TRY';
const actions=['user.create','user.update','membership.set','user.password.reset','user.sessions.revoke','account.password.change','account.sessions.revoke'];
const iso=value=>typeof value==='string' && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(value) && Number.isFinite(Date.parse(value)) && new Date(value).toISOString()===value;
function eventValid(event,tenantId){
  if(!keys(event,['id','tenantId','actorId','action','targetUserId','companyId','reason','previousRevision','nextRevision','before','after','occurredAt'])
    || !['id','tenantId','actorId','targetUserId'].every(name=>text(event[name])) || !humanText(event.reason) || event.tenantId!==tenantId
    || !actions.includes(event.action) || !(event.companyId===null || text(event.companyId)) || !revision(event.nextRevision)
    || !iso(event.occurredAt) || !safeAccessUser(event.after) || event.after.id!==event.targetUserId || event.after.tenantId!==tenantId
    || event.after.revision!==event.nextRevision)return false;
  if(event.action==='user.create')return event.before===null && event.previousRevision==='-1' && event.nextRevision==='0' && event.companyId===null && event.after.active;
  if(!(revision(event.previousRevision) && BigInt(event.nextRevision)===BigInt(event.previousRevision)+1n
    && safeAccessUser(event.before) && event.before.revision===event.previousRevision && sameIdentity(event.before,event.after)
    && (event.action==='membership.set'?text(event.companyId):event.companyId===null)))return false;
  const before=event.before,after=event.after;
  if(event.action==='user.update')return equalIds(before.companyIds,after.companyIds) && (before.name!==after.name || before.role!==after.role || before.active!==after.active);
  if(event.action==='membership.set'){
    const was=before.companyIds.includes(event.companyId),is=after.companyIds.includes(event.companyId);
    const expected=was?before.companyIds.filter(id=>id!==event.companyId):[...before.companyIds,event.companyId];
    return was!==is && equalIds(after.companyIds,expected) && sameUser(before,after,{revision:false,companies:false});
  }
  if(!sameUser(before,after,{revision:false}))return false;
  if(event.action==='user.password.reset')return event.actorId!==event.targetUserId;
  if(event.action.startsWith('account.'))return event.actorId===event.targetUserId && before.active && event.reason===(event.action==='account.password.change'?'Yerel parola değişikliği':'Kendi yerel oturumlarını kapatma');
  return true;
}
export const accessPath=path=>/^\/api\/(?:access(?:\/|\?|$)|account(?:\/|\?|$)|session(?:\?|$)|login(?:\?|$))/.test(path);
export const accessErrorMessage=error=>({SINGLE_USER_ACCESS:'Tek kullanıcı çalışmasında başka hesap veya rol değişikliği yapılamaz.',SINGLE_USER_PROFILE_CONFLICT:'Profilin etkin hesap düzeni değişti. Hesaplar değiştirilmedi; tek kullanıcı düzeni ayrıca değerlendirilmelidir.',STALE_USER:'Kullanıcı başka bir işlemle değişti. Listeyi yenileyin ve güncel kaydı yeniden seçin.',STALE_SECRET_RECEIPT:'Kullanıcı bu parola işleminden sonra yeniden değişti. Güncel kullanıcı listesinden sonucu inceleyin; yeni bir işlem için kaydı yeniden seçin.',LAST_ADMIN:'Son aktif yöneticinin rolü düşürülemez veya hesabı pasifleştirilemez. Önce başka bir aktif yönetici oluşturun.',NO_CHANGE:'Seçilen bilgiler zaten bu durumda. Yeni bir erişim değişikliği kaydedilmedi.',SELF_PASSWORD_RESET:'Kendi parolanızı Hesabım ekranında mevcut parolanızla değiştirin.',CURRENT_PASSWORD_INVALID:'Mevcut yerel parola doğrulanamadı. Parolanızı kontrol edin.',IDEMPOTENCY_CONFLICT:'Bu işlem anahtarı farklı bilgilerle kullanılmış. Önce güncel kullanıcı listesinden sonucu inceleyin.',RATE_LIMITED:'Çok sayıda parola isteği yapıldı. Bir süre sonra yeniden deneyin.'}[error?.code] || error?.message);
function invalid(key,detail){
  const error=new Error(key?'Sunucu yanıtı doğrulanamadı. İşlem gerçekleşmiş olabilir. Aynı formu değiştirmeden tekrar gönderin veya güncel kullanıcı listesinden sonucu inceleyin.':'Sunucu yanıtı doğrulanamadı. Hesap bilgileri gösterilmedi; tekrar yükleyin.');
  error.code=key?'AMBIGUOUS_RESPONSE':'INVALID_RESPONSE';error.ambiguous=Boolean(key);error.detail=detail;return error;
}
const trimmed=value=>typeof value==='string'?value.trim():value;
function validateCommand(value,{path,body,expectedActor,expectedUser,currentUser,knownCompanies}){
  if(!keys(value,['tenantId','action','event']) || !safeAccessUser(expectedActor) || value.tenantId!==expectedActor.tenantId || value.action!==value.event?.action
    || !eventValid(value.event,value.tenantId) || value.event.actorId!==expectedActor.id || !object(body))return false;
  const event=value.event,after=event.after,before=event.before;
  const parts=new URL(path,'http://localhost').pathname.split('/');
  if(parts[0]!=='' || parts[1]!=='api')return false;
  if(parts[2]==='account'){
    if(parts.length!==4 || !['password','sessions'].includes(parts[3]))return false;
  }else if(parts[2]!=='access' || parts[3]!=='users' || ![4,5,6].includes(parts.length)
    || parts.length>4 && !text(parts[4]) || parts.length===6 && !['membership','password','sessions'].includes(parts[5]))return false;
  const account=parts[2]==='account',create=parts[2]==='access' && parts[3]==='users' && parts.length===4;
  const operation=account?parts[3]:parts[5];
  const action=create?'user.create':account?(operation==='password'?'account.password.change':operation==='sessions'?'account.sessions.revoke':null)
    :operation==='membership'?'membership.set':operation==='password'?'user.password.reset':operation==='sessions'?'user.sessions.revoke':parts.length===5?'user.update':null;
  if(value.action!==action || !account && expectedActor.role!=='admin' || !expectedActor.active)return false;
  const secret=['user.create','user.password.reset','account.password.change'].includes(action);
  const current=currentUser || expectedUser;
  if(secret && current){
    if(!safeAccessUser(current) || !sameIdentity(current,after) || BigInt(current.revision)>BigInt(event.nextRevision)
      || !create && BigInt(current.revision)<BigInt(event.previousRevision)
      || current.revision===event.nextRevision && !compatibleCurrent(current,after)
      || !create && current.revision===event.previousRevision && !sameUser(current,before))return false;
  }
  if(create){
    return event.reason===trimmed(body.reason) && after.username===trimmed(body.username) && after.name===trimmed(body.name)
      && after.role===body.role && after.active===true && uniqueIds(body.companyIds) && equalIds(after.companyIds,body.companyIds)
      && (!knownCompanies || after.companyIds.every(id=>knownCompanies.some(item=>item.id===id)));
  }
  const targetId=account?expectedActor.id:decodeURIComponent(parts[4] || '');
  if(event.targetUserId!==targetId || !account && body.id!==targetId || !revision(body.expectedRevision) || event.previousRevision!==body.expectedRevision
    || !safeAccessUser(expectedUser) || !sameIdentity(expectedUser,before) || before.tenantId!==expectedActor.tenantId)return false;
  // A cached receipt may precede the roster. Compare its complete original snapshot
  // when that revision is known, and never render its after snapshot as current state.
  if(expectedUser.revision===event.previousRevision && !sameUser(expectedUser,before))return false;
  if(BigInt(expectedUser.revision)<BigInt(event.previousRevision))return false;
  if(expectedUser.revision===event.nextRevision && !compatibleCurrent(expectedUser,after))return false;
  const reason=account?(operation==='password'?'Yerel parola değişikliği':'Kendi yerel oturumlarını kapatma'):trimmed(body.reason);
  if(event.reason!==reason)return false;
  if(action==='user.update')return after.name===trimmed(body.name) && after.role===body.role && after.active===body.active
    && equalIds(before.companyIds,after.companyIds) && (before.name!==after.name || before.role!==after.role || before.active!==after.active);
  if(action==='membership.set'){
    if(event.companyId!==body.companyId || typeof body.granted!=='boolean' || !sameUser(before,after,{revision:false,companies:false})
      || knownCompanies && !knownCompanies.some(item=>item.id===body.companyId))return false;
    const expected=body.granted?[...before.companyIds,body.companyId]:before.companyIds.filter(id=>id!==body.companyId);
    return before.companyIds.includes(body.companyId)!==body.granted && equalIds(after.companyIds,[...new Set(expected)]);
  }
  return sameUser(before,after,{revision:false}) && (action!=='user.password.reset' || event.targetUserId!==expectedActor.id);
}
export function validateAccessOutcome(path,value,context={}){
  const {method='GET',key,expectedActor}=context,url=new URL(path,'http://localhost');let valid=noSecrets(value);
  if(url.pathname==='/api/login' || url.pathname==='/api/session'){
    const modeValid=keys(value,['user','csrfToken']) || keys(value,['user','csrfToken','userMode']) && value.userMode==='single-user';
    valid=valid && modeValid && safeAccessUser(value.user) && value.user.active && typeof value.csrfToken==='string' && /^[A-Za-z0-9_-]{43}$/.test(value.csrfToken);
    if(valid && url.pathname==='/api/login')valid=method==='POST' && typeof context.body?.username==='string' && value.user.username===context.body.username.trim().toLowerCase();
    if(valid && url.pathname==='/api/session')valid=method==='GET' && (!expectedActor || sameUser(value.user,expectedActor,{companies:false}));
  }else if(method==='GET' && url.pathname==='/api/account'){
    valid=valid && keys(value,['user']) && safeAccessUser(value.user) && value.user.active && safeAccessUser(expectedActor)
      && sameUser(value.user,expectedActor,{companies:false});
  }else if(method==='GET' && url.pathname==='/api/access'){
    valid=valid && keys(value,['tenantId','actorId','users','companies','events']) && safeAccessUser(expectedActor) && expectedActor.role==='admin' && expectedActor.active
      && value.tenantId===expectedActor.tenantId && value.actorId===expectedActor.id && Array.isArray(value.users) && value.users.every(user=>safeAccessUser(user) && user.tenantId===value.tenantId)
      && new Set(value.users.map(user=>user.id)).size===value.users.length && new Set(value.users.map(user=>user.username)).size===value.users.length
      && Array.isArray(value.companies) && value.companies.every(company) && new Set(value.companies.map(item=>item.id)).size===value.companies.length
      && Array.isArray(value.events) && value.events.every(event=>eventValid(event,value.tenantId)) && new Set(value.events.map(event=>event.id)).size===value.events.length;
    if(valid)valid=value.users.every(user=>user.companyIds.every(id=>value.companies.some(item=>item.id===id)))
      && value.events.every(event=>value.users.some(user=>user.id===event.actorId) && value.users.some(user=>user.id===event.targetUserId)
        && (event.companyId===null || value.companies.some(item=>item.id===event.companyId)))
      && sameUser(value.users.find(user=>user.id===expectedActor.id),expectedActor,{companies:false});
  }else if(method==='POST')valid=valid && validateCommand(value,context);
  else valid=false;
  if(!valid)throw invalid(key,'Unexpected access outcome');return value;
}
export async function parseAccessResponse(response,context){
  let value;
  try{value=JSON.parse(await response.text());}catch{if(response.ok)throw invalid(context.key,'Invalid JSON response');}
  if(!response.ok){const error=new Error(value?.message || value?.error?.message || 'Hesap işlemi tamamlanamadı.');error.status=response.status;error.code=value?.code || value?.error?.code || 'HTTP_ERROR';throw error;}
  if(!response.headers.get('content-type')?.toLowerCase().includes('application/json'))throw invalid(context.key,'Unexpected content type');
  return validateAccessOutcome(context.path,value,context);
}
const actionsLabel={'user.create':'Kullanıcı açıldı','user.update':'Kullanıcı bilgileri değişti','membership.set':'Şirket üyeliği değişti','user.password.reset':'Parola sıfırlandı','user.sessions.revoke':'Oturumlar kapatıldı','account.password.change':'Kendi parolası değişti','account.sessions.revoke':'Kendi oturumları kapatıldı'};
const reasonField=helpers=>helpers.field('Değişiklik gerekçesi','reason','',{max:200,test:'access-reason'});
const passwordField=(label,name,test)=>`<div class="field"><label for="${esc(test)}">${esc(label)}</label><input id="${esc(test)}" type="password" name="${esc(name)}" ${name==='currentPassword'?'maxlength="256" autocomplete="current-password"':'minlength="10" maxlength="128" autocomplete="new-password"'} required data-testid="${esc(test)}"><div class="hint">${name==='currentPassword'?'Geçerli yerel parolanızı aynen girin.':'10–128 karakter. Parola başında veya sonunda boşluk varsa aynen kullanılır.'}</div></div>`;
const companyNames=(user,companies)=>user.companyIds.length?user.companyIds.map(id=>companies.find(company=>company.id===id)?.name || id).join(', '):'Şirket üyeliği yok';
const roleOptions=(user,helpers)=>roles.map(role=>helpers.option(role,roleName(role),user?.role || 'viewer')).join('');
const notice=()=>'<div class="access-note"><strong>Yerel hesaplar · açık şirket üyeliği</strong><p>Rol, kullanıcının yapabileceği işlemleri belirler. Finans kayıtlarına erişim için ayrıca şirket üyeliği gerekir. Her değişiklik oturumları kapatır; kullanıcı yeni yetkileriyle yeniden giriş yapar.</p></div>';
export function renderAccessPage({roster,actor,singleUser=false},helpers){
  const {heading,card,table,field,select,formError,icon}=helpers;
  const firstCompany=actor?.role==='admin' && roster.companies.length===0
    ?card('İlk şirketinizi oluşturun','Yerel yönetici hazır. Finans çalışması için şirketinizi açıkça oluşturun.',`<div class="card-body"><form data-form="company" data-testid="first-company-form">${field('Şirket adı','name','',{id:'first-company-name',max:120})}${formError()}<button class="btn btn-secondary" type="submit" data-testid="first-company-submit">${icon('plus')} Şirket oluştur</button></form></div>`):'';
  const visibleUsers=singleUser?roster.users.filter(user=>user.id===actor.id):roster.users;
  const rows=visibleUsers.map(user=>`<tr><td><button class="table-link" data-action="access-user" data-id="${esc(user.id)}" data-testid="access-user-${esc(user.id)}">${esc(user.name)}</button><div class="cell-secondary">${esc(user.username)}${user.id===actor.id?' · Siz':''}</div></td><td>${esc(roleName(user.role))}</td><td><span class="status ${user.active?'status-green':'status-gray'}">${user.active?'Aktif':'Pasif'}</span></td><td>${esc(companyNames(user,roster.companies))}</td><td class="num mono">${esc(user.revision)}</td></tr>`);
  const memberships=roster.companies.length?`<fieldset class="access-company-choices"><legend>İlk şirket üyelikleri</legend>${roster.companies.map(company=>`<label><input type="checkbox" name="companyIds" value="${esc(company.id)}" data-testid="access-create-company-${esc(company.id)}">${esc(company.name)}</label>`).join('')}<p class="hint">Boş bırakılan kullanıcı kendi hesabını görebilir; finans kayıtlarını göremez.</p></fieldset>`:'<p class="hint">Henüz şirket bulunmuyor. Kullanıcı şirket üyeliği olmadan açılır.</p>';
  const form=`<form class="wide-form" data-form="access-create" data-testid="access-create-form"><div class="access-form-grid">${field('Yerel kullanıcı adı','username','',{max:100,test:'access-username',hint:'Küçük ASCII harfler. E-posta biçimi seçilirse yalnız .local alanı kullanılır.'})}${field('Görünen ad','name','',{max:120,test:'access-name'})}${select('Rol','role',roleOptions(null,helpers),{test:'access-role'})}${passwordField('İlk yerel parola','password','access-password')}</div>${memberships}${reasonField(helpers)}${formError()}<button class="btn btn-primary" type="submit" data-testid="access-create-submit">${icon('plus')} Yerel kullanıcı oluştur</button><p class="hint">Parola bu sayfada tutulur. Sayfa yenilenirse önce güncel kullanıcı listesinden sonucu inceleyin.</p></form>`;
  const events=roster.events.slice().reverse().map(event=>`<tr><td><button class="table-link" data-action="access-event" data-id="${esc(event.id)}" data-testid="access-event-${esc(event.id)}">${esc(actionsLabel[event.action])}</button><div class="cell-secondary">${esc(event.occurredAt)}</div></td><td>${esc(roster.users.find(user=>user.id===event.targetUserId)?.username || event.targetUserId)}</td><td>${esc(roster.users.find(user=>user.id===event.actorId)?.name || event.actorId)}</td><td>${esc(event.reason)}</td><td class="num mono">${esc(event.previousRevision)} → ${esc(event.nextRevision)}</td></tr>`);
  return `${heading(singleUser?'Şirket erişimim':'Kullanıcı ve şirket erişimi',singleUser?'Yerel hesabınızın açık şirket üyeliklerini yönetin.':'Yerel hesapları, rolleri ve açık şirket üyeliklerini yönetin.')}${singleUser?'<div class="access-note" data-testid="single-user-mode"><strong>Tek kullanıcı</strong><p>Parolanızı ve oturumlarınızı Hesabım ekranından yönetebilirsiniz.</p></div>':notice()}${firstCompany}<div data-testid="access-roster">${card(singleUser?'Yerel hesabım':'Kullanıcılar',`${visibleUsers.length} yerel hesap · rol bütün şirketlerde aynıdır`,table(['Kullanıcı','Rol','Durum','Şirket üyelikleri','Revizyon'],rows,'access-users-table','Henüz kullanıcı yok.'))}</div>${singleUser?'':`<div class="access-section">${card('Yeni yerel kullanıcı','Bir dış hesap veya e-posta gönderimi oluşturulmaz.',form)}</div>`}<div class="access-section" data-testid="access-events">${card('Erişim değişiklikleri','İşlemi yapan, değişen kişi ve gerekçe birlikte korunur.',table(['İşlem','Hedef kullanıcı','İşlemi yapan','Gerekçe','Revizyon'],events,'access-events-table','Henüz erişim değişikliği yok.'))}</div>`;
}
export function renderAccountPage({user},helpers){
  const {heading,card,detailItem,formError}=helpers;
  const summary=`<div class="card-body"><div class="detail-grid">${detailItem('Yerel kullanıcı',user.username)}${detailItem('Görünen ad',user.name)}${detailItem('Rol',roleName(user.role))}${detailItem('Şirket üyeliği',String(user.companyIds.length))}${detailItem('Hesap revizyonu',user.revision)}</div>${user.companyIds.length?'':'<p class="access-no-membership" data-testid="account-no-membership">Şirket üyeliğiniz bulunmuyor. Finans kayıtlarını görmek için bir yöneticiden şirket erişimi isteyin.</p>'}</div>`;
  const password=`<form class="wide-form" data-form="account-password" data-id="${esc(user.id)}" data-revision="${esc(user.revision)}" data-testid="account-password-form">${passwordField('Mevcut yerel parola','currentPassword','account-current-password')}${passwordField('Yeni yerel parola','password','account-new-password')}${formError()}<button type="submit" class="btn btn-primary" data-testid="account-password-submit">Parolayı değiştir ve yeniden giriş yap</button><p class="hint">Başarılı değişiklik bu hesapla açık olan bütün oturumları kapatır. Parola bu sayfanın belleğinde tutulur; sayfa yenilendiğinde otomatik tekrar gönderilmez.</p></form>`;
  const sessions=`<form class="wide-form" data-form="account-sessions" data-id="${esc(user.id)}" data-revision="${esc(user.revision)}" data-testid="account-sessions-form"><p class="subtext">Bu hesapla açık olan tüm yerel oturumlar, bu ekran dahil kapatılır.</p>${formError()}<button type="submit" class="btn btn-danger" data-testid="account-sessions-submit">Bütün oturumlarımı kapat</button></form>`;
  return `${heading('Hesabım','Yerel parolanız ve açık oturumlarınız.')}${card('Hesap bilgileri','Erişim değişikliklerinde yeniden giriş gerekir.',summary)}<div class="access-account-grid access-section">${card('Parola değiştir','Mevcut parolanızla doğrulayın.',password)}${card('Oturumları kapat','Açık oturumları tek işlemle sonlandırın.',sessions)}</div>`;
}
export function accessUserBody(user,roster,actor,helpers,{singleUser=false}={}){
  const {detailItem}=helpers;
  return `<div data-testid="access-user-detail" data-user-id="${esc(user.id)}"><div class="detail-grid">${detailItem('Yerel kullanıcı',user.username)}${detailItem('Görünen ad',user.name)}${detailItem('Rol',roleName(user.role))}${detailItem('Durum',user.active?'Aktif':'Pasif')}${detailItem('Şirket üyelikleri',companyNames(user,roster.companies))}${detailItem('Güncel revizyon',user.revision)}</div><div class="detail-toolbar access-user-actions">${singleUser?'':`<button class="btn btn-secondary" data-action="access-edit" data-id="${esc(user.id)}" data-testid="access-edit">Bilgileri ve rolü değiştir</button>`}<button class="btn btn-secondary" data-action="access-membership" data-id="${esc(user.id)}" data-testid="access-membership">Şirket üyeliği</button>${singleUser&&user.id!==actor.id?'':user.id===actor.id?'<button class="btn btn-secondary" data-page="account" data-testid="access-own-account">Kendi parolam ve oturumlarım</button>':`<button class="btn btn-secondary" data-action="access-password-reset" data-id="${esc(user.id)}" data-testid="access-password-reset">Yerel parolayı sıfırla</button><button class="btn btn-danger" data-action="access-sessions" data-id="${esc(user.id)}" data-testid="access-sessions">Oturumları kapat</button>`}</div><p class="hint">${singleUser?'Üyelik değişikliklerinde yeniden giriş gerekir.':'Üyelik ve rol değişiklikleri kullanıcının mevcut oturumlarını kapatır. Son aktif yönetici korunur.'}</p></div>`;
}
export function accessActionBody(kind,user,roster,helpers){
  const {field,select,option,formError}=helpers;
  let inputs,label='Değişikliği kaydet';
  if(kind==='update')inputs=`${field('Görünen ad','name',user.name,{max:120,test:'access-edit-name'})}${select('Rol','role',roleOptions(user,helpers),{test:'access-edit-role'})}${select('Hesap durumu','active',[option('true','Aktif',String(user.active)),option('false','Pasif',String(user.active))].join(''),{test:'access-edit-active'})}`;
  else if(kind==='membership'){
    if(!roster.companies.length)return '<p class="access-no-membership">Üyelik düzenlemek için önce şirket oluşturun.</p>';
    inputs=`${select('Şirket','companyId',roster.companies.map(company=>option(company.id,company.name+' · '+(user.companyIds.includes(company.id)?'Üye':'Üye değil'),null)).join(''),{test:'access-membership-company'})}${select('Üyelik işlemi','granted',[option('true','Üyelik ver','true'),option('false','Üyeliği kaldır','true')].join(''),{test:'access-membership-granted'})}`;
  }else if(kind==='password-reset'){inputs=passwordField('Yeni yerel parola','password','access-reset-password');label='Parolayı sıfırla';}
  else if(kind==='sessions'){inputs='<p class="subtext">Kullanıcının bütün açık oturumları kapatılır. Hesap ve şirket üyelikleri korunur.</p>';label='Bütün oturumları kapat';}
  else throw new Error('Erişim işlemi tanınmadı.');
  const type=kind==='update'?'access-update':'access-'+kind;
  return `<form data-form="${esc(type)}" data-id="${esc(user.id)}" data-revision="${esc(user.revision)}" data-testid="${esc(type)}-form">${inputs}${reasonField(helpers)}${formError()}<button type="submit" class="btn ${kind==='sessions'?'btn-danger':'btn-primary'} full-width" data-testid="${esc(type)}-submit">${esc(label)}</button><p class="hint">Güncel revizyon ${esc(user.revision)}. Kayıt başka bir işlemle değişirse listeyi yenileyip yeniden seçim yapın.</p></form>`;
}
export function accessEventBody(event,roster,helpers){
  const {detailItem,table}=helpers;
  const rows=['name','role','active','companyIds','revision'].map(name=>{
    const label={name:'Görünen ad',role:'Rol',active:'Aktiflik',companyIds:'Şirket üyelikleri',revision:'Revizyon'}[name];
    const value=user=>!user?'—':name==='companyIds'?companyNames(user,roster.companies):name==='role'?roleName(user.role):name==='active'?(user.active?'Aktif':'Pasif'):user[name];
    return `<tr><td>${esc(label)}</td><td>${esc(value(event.before))}</td><td>${esc(value(event.after))}</td></tr>`;
  });
  return `<div data-testid="access-event-detail"><div class="detail-grid">${detailItem('Kaynak işlem',event.id)}${detailItem('İşlemi yapan',roster.users.find(user=>user.id===event.actorId)?.username || event.actorId)}${detailItem('Hedef kullanıcı',event.after.username)}${detailItem('Kayıt zamanı',event.occurredAt)}${detailItem('Gerekçe',event.reason)}</div><p class="access-note">Bu değişikliğin kayıt anındaki bilgileri gösterilir. Güncel durum için kullanıcı listesini yenileyin.</p>${table(['Bilgi','Önce','Sonra'],rows,'access-event-changes')}</div>`;
}
