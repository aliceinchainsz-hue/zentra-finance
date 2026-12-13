# Hesapsız regresyon ve fiziksel fixture sınırı

Belge oluşturma yanıtı bütünlüğü için `node --test --test-concurrency=1
test/document-receipt.test.mjs` ayrı çalıştırılır. Sunucunun değişmeyen
`src/core/money.mjs` hesabı test oracle'ıdır: sıralı satırlar, ürün bağı,
satır başına kesin BigInt yuvarlama ve toplamlar aynı gönderimi anlatmalıdır.
Eksik/uyuşmayan satır, tutar, para birimi, hesap kuralı veya kesinleşme durumu
2xx olsa da `AMBIGUOUS_RESPONSE` olarak kalır. Var olan uygulama bu durumda
taslağı ve aynı tekrar anahtarını korur; kendiliğinden tekrar göndermez.
Doğrulanan makbuz, sunucunun ilk gönderimde sakladığı sonuçtur; sonraki ödeme
veya ters kayıt sonrası GET görünümüyle karşılaştırılmaz. Yetkilendirme,
yevmiye kaydı, schema ve sunucu idempotency akışı değişmez.

Bu saf test service, hesap, seed veya DB açmaz. On dosyalık eski hesapsız
koşucu ve ayrı belge taslak testi korunur: envanter şimdi 77 dosya,
10 eski seçili + 2 ayrı hesapsız belge dosyası + 65 kapsam dışıdır.
Kaynak ve sentetik tarayıcı kontrolleri gerçek finansal servis, Windows
veya üretim kabulü sayılmaz.

`npm run test:account-free` veya doğrudan `node scripts/test-account-free.mjs`,
Node 24.15.0–24.x ile on açık test dosyasını seri çalıştırır. Koşucu kendi geçici
kökünü yaratır; çocuk ortamına yalnız TMPDIR/TEMP/TMP, XDG_CONFIG_HOME,
XDG_CACHE_HOME ve TZ aktarır. HOME değiştirilmez; FINANCE_*, NODE_OPTIONS,
auth token veya kullanıcı config değişkenleri çocuğa aktarılmaz. Çocuk için
512 MiB JS heap ve 120 saniye sınırı vardır. Son receipt dosya seçimini, çocuk
çıkışını ve sahip olunan kökün temizlenmesini bildirir. Üst Node/npm sürecini
başlatan ortamın ayrıca güvenilir olması gerekir; çalışmış preload kodunu bu
koşucu geriye dönük engelleyemez.

İlk beş dosya önceki hesapsız 55 testi korur: api-client, cashflow-request-order,
csv-client, returns-csv ve verification-envelope-v2. Cashflow taşıması kontrollü
VM promise taklididir; statik kullanıcı kimliği hesap oluşturmaz. Codec SQL
vektörleri yalnız bellekteki hesap içermeyen tablolara yazılır. Üç mevcut saf
normalization vektörü verification-budget-vectors dosyasına metni değiştirilmeden
taşındı; geniş test glob'u onları hâlâ içerir. Fixture-confinement kontrolleri
yalnız zararsız geçici dosyalar, fiziksel alias reddi ve seed callback taklitleri
kullanır; gerçek service/seed/account modülü çalıştırmaz.

verification-resources dosyası kaynak RAM/CPU gözlemlerini enjekte eder ve yalnız
kendi başlattığı zararsız32MiB heap sınırındaki Node çocuklarının yaşam döngüsünü
doğrular. Çocuklar dosya, DB, hesap veya service açmaz; ortamları yalnız TZ içerir.
Reddedilen başlangıç, kilitlenen ilk hata, tek durdurma isteği, grace/force sonrası
fiziksel close ve sonraki komutun başlamaması sınanır. Unix SIGTERM işleyicisinin
0 ile kapanması limit hatasını başarıya dönüştürmez. [Kaynak politika ve Windows
sınırları](VERIFICATION_RESOURCES.md) ayrıca açıklanır.

verification-descendants yalnız sabit Node coordinator ve zararsız leaf için
owner-local handle, scope/generation, IPC schema, mühürlenen admission ve tek
ortak cleanup deadline vektörlerini ekler. PID/PPID veya receipt kill yetkisi
taşımaz. Farklı scope sentinel'ı dokunulmadan kalır; PID reuse yalnız eski/forged
metadata alias simülasyonudur, gerçek OS PID reuse oluşturulmaz veya kanıtlanmaz.
Hatalı ACK fixture'ları leaf cleanup'tan sonra gönderilir; leaf3s, coordinator4s
bağımsız yaşam sınırı taşır. Managed descendant close kanıtı genel OS süreç ağacı
ve gerçek Windows kabulünden ayrıdır. Önceki sekiz dosya aynı seçimde korunur.

local-calendar-date dosyası tarayıcının yerel takvim günü için sabit zamanlı
regresyon ekler. Zararsız Node çocukları yalnız TZ ile gerçek Date yerel
getter'larını UTC+03, negatif ofset, ay/yıl, artık gün ve ilkbahar/sonbahar DST
sınırlarında çalıştırır. VM kontrolleri gerçek app.mjs render, submit ve cashflow
işlevlerini sentetik kimlik, FormData ve API taklitleriyle çalıştırır; güncel
varsayılanları, gece yarısından sonra otomatik cashflow tarihlerini, açık kullanıcı
tarihlerini, tarihsel kesimi ve geciken yanıtın
oturum/şirket/görünüm sınırlarını denetler. Önceki dokuz dosya değiştirilmeden
korunur. VM taklitleri gerçek tarayıcı saat dilimi veya mali servis kabulü değildir.
Tarayıcı kontrolü ayrıca yapılırsa yalnız statik public dosyaları ve yakalanan
sentetik HTTP yanıtları kullanır; hesap, giriş, service veya DB çalıştırmaz.

Fixture dosya yolları artık test/support/fixture-paths.mjs içindeki mkdtemp veya
mkdtempSync ile yeni yaratılmış köklere dayanır. Kök dev/inode/uid kimliği kaydedilir.
Kayıtsız kökler, eksik parent, traversal, symlink parent/target, çok bağlantılı
dosyalar ve SQLite WAL/SHM/journal alias'ları DB açılmadan reddedilir. Geçerli
hedef canonical yol olarak service constructor ve app callback'ine aktarılır.
Bellek fixture'ı dosya açmaz. Eksik parent otomatik olarak yaratılmaz.

Mevcut geniş fixture kökü yaratıcıları bu helper'a taşındı. Bağımsız worker'lar
yalnız güvenilir parent tarafından gönderilen fiziksel kök metadata'sını açıkça
adopt eder ve mevcut kimlikle eşleştirir. Bu metadata kriptografik sahiplik kanıtı
veya keyfi çağırana karşı yetkilendirme sınırı değildir; env/HTTP girdisi değildir.
Fixture app adapter seed varsayılanı false'tur; seed isteyen mevcut çağıranlar
açık boolean true kullanır. seedDemo doğrudan çağrısı da fiziksel guard'ı kullanır.

`npm test` özgün geniş glob'u korur. Önceki 70 dosyadan 64 seed grafiğine erişen
dosya ve taklit account/password işlemleri içeren pending-storage dosyası,
hesapsız komuttan çıkarılmış 65 dosyadır. Önceki iki dosya ve kaynak koşucu regresyonuyla mevcut envanter
bu aşamada 75 dosya, 10 seçili ve 65 kapsam dışıydı. Kaynak uyarlaması bu geniş fixture'ların
çalıştırıldığı veya kabul edildiği anlamına gelmez. Tarihsel 421 regresyon ve
5 güvenlik PASS yeni sonuç olarak kullanılmaz; tam domain/HTTP/auth/native kabul
ve ilk yönetici kurulumu ayrı kalır.

Belge taslak koruması için `test/document-draft-guard.test.mjs` ayrıca ve tek
başına çalıştırılır: `node --test --test-concurrency=1
test/document-draft-guard.test.mjs`. Korunan `test:account-free` koşucusunun on
dosyalık seçimi değişmez; bu taslak aşamasında envanter 76 dosyaydı: 10 eski seçili, 1 ayrı
hesapsız belge testi ve 65 kapsam dışı. Yeni test yalnız bellek içindeki DOM,
sentetik kimlik ve kontrollü API yanıtlarını kullanır; account/service/seed/DB
açmaz. Gerçek `app.mjs` gezinme, gönderme, oturum sınırı ve unload işlevleri VM'de
çalışır. Mevcut hash/anahtar saklama helper'ı da yalnız bellek taklidiyle sınanır.
Bu test tarayıcı onay penceresi veya gerçek mali kesinleşme kabulü değildir.
Kaynak bütçesi ve sahip olunan close denetimi dış koşucuda ayrıca korunmalıdır.
[Davranış ve kabul sınırı](DOCUMENT_DRAFT_GUARD.md).

Bu değişiklik üretim profilinin izinlerini, şifrelemesini, static-file handler'ını,
hesaplarını veya saklama politikasını değiştirmez. chmod/ACL işlemi yapılmaz.
Kontroller sahip olunan durağan fixture yollarında açılış öncesi fiziksel
snapshot sınırını doğrular; aynı kullanıcı yetkisindeki eşzamanlı düşmanca
filesystem değiştirme yarışına karşı atomik SQLite descriptor açılışı iddia
edilmez. Gerçek Windows/reparse ve cihaz kabulü ayrıca gereklidir.
