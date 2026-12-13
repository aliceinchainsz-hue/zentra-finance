# 0.6 yerel kullanıcı, üyelik ve rol yönetimi sözleşmesi

Paketleme notu: Bu küçük teslimde çıkarılan raw/geçmiş kanıt bağlantıları kanıt arşivi indeksine yönlendirilmiştir. Özgün belge ve kanıtlar tam eski arşivde korunur; bu düzenleme yalnız staging kopyasına uygulanmıştır.

2026-10-03. Kullanıcının açık devam yetkisi; özgün yerel sentetik finans/ERP. 0.5 ZIP SHA256 3f4c0851dc8806efe0de6e26953ca5706a0fec6230e4b80977ece555e963143d ve 144 dosyalı access-baseline-v050-20261003 korunur. Araştırmanın RBAC/tenant/audit önerileri kullanıcı kararı değildir; aşağıdakiler geliştirici seçimidir. Mevzuat/Logo/dış kimlik uyumu veya süre garantisi yoktur.

## Kapsam ve yetki

Global kullanıcı rolleri admin/accountant/viewer korunur. Bir kullanıcı her şirket için açık üyelik ister; şirket başına farklı rol bu pakette eklenmez. Tenant admin tüm kendi tenant kullanıcı/şirketlerinin yönetim metadata'sını görür; finans kaynağı okuması/yazması yine kendi açık şirket üyeliğini ister. Sıfır üyelikli admin yönetim ekranıyla erişimi düzeltebilir; sıfır üyelikli diğer aktif kullanıcı hesap ekranına giriş yapabilir ve finans verisi görmez.

Kullanıcı kimliği/tenant/username kalıcıdır. Hard delete yoktur; aktiflik değişir. Yeni kullanıcı yerel kullanıcı adıdır (ASCII küçük harf, 3–100 karakter; @ kullanılırsa .local alanı), e-posta/hesap oluşturma dış hizmeti yoktur. Yeni parola 10–128 iyi biçimli karakter; kontrol karakteri yok, kırpılmaz, yalnız scrypt+salt olarak users içinde saklanır. Mevcut demo parola/kimlikleri yeniden yazılmaz.

Admin create/update/reset/session-revoke ve üyelik grant/revoke komutlarını gerekçeyle yazar. Accountant/viewer bu endpointlere, farklı tenant kullanıcısına veya şirketine erişemez. Kullanıcı kendi parolasını mevcut parolayla değiştirip tüm oturumlarını kapatabilir. Son aktif tenant adminin pasifleştirilmesi/rol düşürülmesi BEGIN IMMEDIATE içinde reddedilir. İki yöneticinin eşzamanlı değişimi en az bir aktif admin bırakır. Kimlik saltları/hashleri bozuk kaynak otomatik onarılmaz. Geçmiş finans/order actor kimliğinin geçerliliği bugünkü rol/aktiflik/üyeliğe bağlanmaz.

## Komut/API/DTO

GET /api/access -> {tenantId,actorId,users:[safeUser],companies:[{id,name,currency}],events:[safeEvent]}; yalnız admin. GET /api/account -> {user:safeUser}; kendi aktif hesap. Hiçbir DTO parola/salt/hash/digest/request commitment içermez.

safeUser={id,tenantId,username,name,role,active:boolean,companyIds:[id],revision:decimal-string}. safeEvent={id,tenantId,actorId,action,targetUserId,companyId:null|id,reason,previousRevision:decimal-string,nextRevision:decimal-string,before:null|safeUser,after:safeUser,occurredAt}. POST cevabı {tenantId,action,event:safeEvent}; tarihsel receipt olup güncel roster ayrıca okunur. Create previousRevision '-1', next '0'; bütün diğer değişimler +1. İptal/no-op yeni anahtarla değişiklik gibi yazılmaz (NO_CHANGE409); aynı anahtar birebir ilk receipt'i verir.

POST /api/access/users action user.create body {username,name,role,password,companyIds,reason}.
POST /api/access/users/:id action user.update body {id,name,role,active,expectedRevision,reason}.
POST /api/access/users/:id/membership action membership.set body {id,companyId,granted:boolean,expectedRevision,reason}.
POST /api/access/users/:id/password action user.password.reset body {id,password,expectedRevision,reason}.
POST /api/access/users/:id/sessions action user.sessions.revoke body {id,expectedRevision,reason}.
POST /api/account/password action account.password.change body {currentPassword,password,expectedRevision}; hedef session userId, sabit gerekçe 'Yerel parola değişikliği'.
POST /api/account/sessions action account.sessions.revoke body {expectedRevision}; hedef session userId, sabit gerekçe 'Kendi yerel oturumlarını kapatma'.

Route id session/URL'den gelir, body actor/tenant hedefi belirlemez. Mutations Origin/CSRF/Idempotency-Key ister; unknown fields/invalid revision/scope reddedilir. expectedRevision stale yeni komut için STALE_USER409; exact cached replay önce fresh actor authority, sonra gizli olmayan input fingerprint kontrolü; normal komutta target revision tekrar uygulanmaz. Gizli komut replay ayrıca current target revision===receipt.nextRevision ve NEW password current users scrypt hash eşitliği ister; daha sonraki herhangi target değişimi STALE_SECRET_RECEIPT409 olur. Cached self-change currentPassword proof'unu yeniden istemez; ilk değişimde doğrulanır. Secret reset self-admin için SELF_PASSWORD_RESET409; kişi kendi account.password.change kullanır.

## Oturum ve tekrar

access_security kalıcı auth_version/revision tutar. Login oturumu epoch'u yakalar; her HTTP isteği session epoch'u güncel user epoch'una eşler. Core _authorize aynı captured epoch'u transaction kilidinde yeniden kontrol eder; body-await arasındaki revoke bile yazmayı durdurur. İsim değişimi dahil user.update, grant/revoke, password, revoke-all epoch +1; pasifleştir→aktifleştir eski cookie'yi canlandırmaz. Company.create implicit creator membership mevcut akış gibi actor epoch'unu artırmadan company.create auditinde replay edilir. Başka kullanıcılar için değişim aktörün oturumunu düşürmez. Kendi epoch'unu değiştiren başarılı komut cevabından sonra oturum kapatılır; diğer eski session'lar ilk istekte AUTH_REQUIRED401 alır. Mevcut 4 saat, token digest, CSRF ve login rate limit korunur.

Gizli olmayan komutlar ayrı admin/self-authorized tenant wrapper ile mevcut idempotency tablosunda canonical SHA256 commitment kullanır. company_id='tenant' scope; audit company_id NULL, outbox company_id='tenant'. Yetki transaction içinde cached response'dan önce kontrol edilir. user.create ve parola komutları generic payload_hash'a giremez: yeni PRIVATE access_receipts tablosunda yalnız secret alanları çıkarılmış canonical public_input SHA256, safe response ve event kimliği tutulur. Paroladan türetilmiş ikinci hash/verifier/commitment receipt, audit, outbox veya istemciye yazılmaz. Cached replay target current revision ile receipt nextRevision eşitliğini ister, gelen NEW password yalnız users içindeki mevcut scrypt hash'e karşı doğrulanır; farklı NEW password same-key409, sonraki target revizyonu STALE_SECRET_RECEIPT409. currentPassword yeni işlemin kimlik proof'udur; cached replay identity'sine girmez ve eski parola tekrar doğrulanmaz. Private DB backup users salt/hash ve private source credentialDigest içerir; dış parola kasası veya sertifika değildir.

UI secret formları yalnız bellek içi aynı-key/body tekrar tutar; sessionStorage/localStorage/URL/log/kalıcı artifact içine password, full body, salt/hash veya password-derived digest yazmaz. Sayfa yenilemesinden sonra secret form anahtarı/gövdesi otomatik kurtarılmaz; roster/olaydan sonucu okunur ve geçerli yerel parola ile yeniden giriş yapılır. Gizli olmayan erişim formları mevcut key+nonsecret signature kalıcılığı kullanabilir; tenant/global scope doğru bağlanır. Başarı DTO'su command+actor+tenant+target+revision+reason+before/after vektörüne bağlanır, bozuk201 güvenli belirsiz sonuç olur. Başarılı self epoch değişimi/logoutepoch sonrası geç gelen roster/komut yanıtı yönetim ekranını yeniden açamaz.

## Şema v5 ve kaynak denetimi

v1/v2/v3/v4 DDL ve eski migration hashleri değişmez. Kayıtlı v4→v5 additive tables; users/memberships eski sütunlarına dokunulmaz:

- access_security(user_id PK/FK users, auth_version INTEGER>=0, credential_digest64hex). Mutable güncel state; user_id kalıcı, epoch yalnız +1.
- access_baselines(tenant_id PK/FK tenants, audit_anchor_id INTEGER>=0, snapshot TEXT, created_at). Immutable. Canonical snapshot={tenantId,companyIds,users}; companyIds başlangıçtaki bütün tenant şirketlerinin sıralı kimlikleridir, üyesi olmayan şirketler de dahildir. Users ilk safe kullanıcıları, revision0/credentialDigest ve üyelik listelerini içerir; özel DB kaynağı, public değildir. Replay kullanılabilir şirket kümesini yalnız kaynak sırasındaki geçerli company.create audit olayıyla büyütür. Kullanıcı/üyelik olayı henüz kurulmamış gelecekteki şirkete bağlanamaz.
- access_events(id PK,tenant_id,actor_id,target_user_id,company_id nullable,action,reason,previous_revision INTEGER>=-1,next_revision INTEGER>=0,before_state TEXT nullable,after_state TEXT,credential_digest64hex,occurred_at). Immutable private source; before/after safe snapshots; private digest public olaydan çıkartılır. Create -1→0; diğerleri +1.
- access_receipts(tenant_id,user_id,action,key PK composite,target_user_id,payload_hash64hex NONSECRET,public_input TEXT,response TEXT,created_at). Immutable private secret-command receipt, yalnız create/password actions.

Exact DDL/FK/trigger/manifest denetimi, baseline/events/receipts append-only, users id/tenant/username/delete koruması. Aynı-tenant membership trigger'ları sürer. Schema owner core owner ile tam kolon isimlerini bu sözleşmeye göre eşler. Migration var olan users credential biçimini ve tenant membership bağını preflight'ta kontrol eder; security/baseline satırları eski scrypt verisini yeniden yazmadan kurulup aynı lock'ta doğrulanır. Fresh seedDemo tüm users/companies/membership/seed audit kurduktan sonra bu transaction içinde ilk baseline'ı yakalar; eski kaynak anchor'ından sonraki global audit replay company.create implicit üyeliği ve access eventlerini birlikte işler. Sıfır-company tenant dahil bütün users/security/baselines/event/audit/outbox/receipt eşlemeleri verifyAll, constructor prewrite, migration lock, backup/restore içinde kontrol edilir. Rol/aktiflik/üyelik/credentialDigest/authVersion raw SQL ile tutarsız değiştirilirse kaynak byte değiştirilmeden açılış/backup/restore reddedilir. Eski baseline sıfır adminli meşru legacy tenantı otomatik yükseltmez; yeni komut son aktif admini kaldıramaz.

## Kabul ve sınır

