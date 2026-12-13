# Doğrulama koşucusunun kaynak bütçesi

`tools/resource-guard.mjs` tek kaynak politikasıdır: en az4GiB boş sistem RAM'i,
başlangıçta CPU<50 ve koşu boyunca CPU<75 gerekir. RAM tam4GiB ise kabul edilir;
CPU tam50 başlangıçta ve tam75 koşuda reddedilir. Eksik/geçersiz örnek fail closed
olarak reddedilir. Sistem CPU/RAM ölçümü proje kullanım kotası veya anlık tepe
garantisi değildir; üretim DB acil durdurma mekanizması da değildir. Gerçek
ölçüm500ms aralıklarla yapılır. `scripts/resources.mjs` artık koşulsuz
observational `allowed:true` döndürmez; başlangıç politikasını bildirir.

`tools/verification-runner.mjs` komutları seri kabul eder. Başlangıç reddi çocuk
başlatmaz. İlk kaynak, deadline veya çocuk hatası koşucuda kalıcı olarak kilitlenir.
Koşucu aynı kendi-spawn handle'ına yalnız bir cancellation promise bağlar; RAM/CPU
örnekleri tekrarlansa veya cleanup yeniden istense ikinci durdurma yaşam döngüsü
başlamaz. Daha sonraki komut aynı ilk hatayla reddedilir. Kaynak limitinden sonra
çocuğun doğal ya da SIGTERM işleyicisi üzerinden0 ile kapanması FAIL'i değiştirmez.

Durdurma yalnız bu modülün kendi spawn'ının WeakMap'e kaydedilmiş handle'ını
kabul eder. PID, benzer object, klonlanmış handle veya foreign ChildProcess
yetki vermez. Sinyal verilmeden önce spawn olayı, yakalanmış PID ve açık çocuk
yaşam döngüsü kontrol edilir; kapanmış çocuk tekrar sinyallenmez. Varsayılan
SIGTERM grace1000ms ve gerekirse SIGKILL sonrası close5000ms sınırı vardır;
spawn onayı bekleniyorsa ayrıca en çok1000ms beklenir. Tek stop isteği gerekirse
iki sinyal aşaması içerir. Timeout, kill dönüşü veya `exit` tek başına cleanup
kanıtı değildir: fiziksel `close` olayı receipt'e yazılır. Sınıra kadar close
görülmezse `directChildCleanupProven:false` raporlanır; ilk hata korunur ve sonraki
komut engellenir. Varsayılan komut deadline120s'dir; syntax60s kullanır.

`tools/verify-windows.mjs` ve `scripts/verify.mjs` bu koşucuyu kullanır. Windows
wrapper geniş hesabı olan suite'i korur; bu kaynak paketi o akışı çalıştırma izni
vermez. `scripts/verify.mjs` test concurrency'sini1 yapar. Receipt doğrudan çocuğun
PID/parent/komut/cwd/close ve sinyal denemelerini bağlar; `processTreeCleanupProven`
her zamanfalse'tur. Shell/npm/Node test worker torunlarının gerçek Windows süreç
ağacı temizliği bu düzeltmeyle kanıtlanmış sayılmaz. CMD, taskkill, gerçek ACL,
profil/DB, auth, seed, admin ve native kabul bu döngüde UNRUN kalır.

Hesapsız regresyon yalnız enjekte edilen örnekler ve zararsız kendi Node çocukları
kullanır; gerçek RAM/CPU sıkıştırılmaz. Linux cooperative/forced close kanıtı gerçek
Windows davranışına aktarılamaz: Windows SIGTERM Unix cooperative handler semantiği
sağlamaz. Kaynak finansal row/raw/normalized/proof-work bütçeleri mevcut olarak
korunur; bu düzeltme onları eksik kabul etmez. Önceki fixture fiziksel guard'ı ve
seed:false varsayılanı korunur.65 kapsam dışı dosya ve tarihsel421 sonuç yeni PASS
olarak gösterilmez.

Managed mod yalnız `managedVerificationCommand` tarafından üretilmiş sabit Node
coordinator/harmless leaf komutuyla açıkça etkinleşir. Kopyalanmış command object
bu modu etkinleştirmez. Eski CMD/npm/Node test worker komutları direct modda kalır;
spawnSync çağıranları bu paketle managed kapsamına taşınmaz. Account-free seçim
önceki sekiz dosyayı korur ve yalnız descendant regresyonunu ekler.

`owned-verification-child.mjs` eski doğrudan handle API'sini korur. Scope registry
yerel actual ChildProcess handle'ını bir command generation'a kaydeder; başka scope,
klonlanmış handle, PID/PPID veya seri hale getirilmiş generation/receipt yetki
vermez. IPC yalnız yakalanmış coordinator'ın duplex stdio pipe'ında sabit schema ve
8192 byte frame sınırıyla değerlendirilir. Eksik frame EOF, geçersiz JSON ve
oversized frame kanalı kapatır; data hiçbir handle/PID yetkisi yaratmaz. Parent
kendi pipe'ını destroy edebilir; child disconnect olayında kendi leaf'ini kapatır.
Native child.disconnect kullanılmaz: kurulu Node24 native IPC muhasebesi parent
disconnect'te close sayımını eksik bırakmıştır. Özel sayaç/manuel close emit veya
exitCode'dan kanıt üretme yoktur; gerçek ChildProcess close olayı zorunludur. Mühürlenen scope yeni veya geç admission'ı
OS spawn'dan önce reddeder; yalnız bir leaf'e izin verir. Generation özel channel
ve gerçek handle ile birlikte kullanılır; same-user düşmanca process'e karşı
kriptografik güvenlik veya OS sandbox garantisi değildir.

Kaynak hata önce parent'ta kilitlenir. Tek managed stop promise coordinator'a
bildirilir; coordinator yalnız kendi yerel leaf handle'ını SIGTERM ve gerekirse
SIGKILL ile kapatır, fiziksel close receipt'ini gönderir ve kendisi kapanır. Root
grace+closeTimeout toplamını tek cleanup bütçesi olarak tutar (varsayılan6000ms);
child remaining süreyi uzatamaz. Son250ms'ye kadar root close olmazsa root yalnız
kendi coordinator handle'ını kalan bütçede durdurur. PID/groupkill/taskkill
fallback yoktur. Eksik, geç, stale, forged, malformed, duplicate veya oversized ACK
kanıtı geçersiz yapar; ilk resource FAIL ve sonraki command yasağı korunur.

`managedDescendantsCleanupProven` yalnız kabul edilmiş, mühürlenmiş scope içindeki
önceden ready mesajıyla admitted PID'e bağlanmış, actual owner tarafından fiziksel
close'u görülen leaf receipt'i ve root'un gördüğü
coordinator close'u birlikte varsa true olur. Bu sınırlı, trusted-source protokol
kanıtıdır. Boş receipt yalnız admission başlamadan mühürlenmiş bootstrap için
kabul edilir. Açık initialization sonrası leaf ready gelmeden stop olursa fiziksel
owner cleanup gözlense bile descendant kanıtı incomplete/false kalır. Geç ACK
fixture'ı leaf close'tan sonra1500ms bekler; root kendi kalan süresini uzatmaz.
`processTreeCleanupProven` her zamanfalse kalır; kayıtsız descendant,
CMD/npm/internal worker, gerçek Windows ve native kabul kapanmış sayılmaz. PID
reuse regresyonu yalnız numeric metadata alias simülasyonudur; gerçek OS reuse
ölçümü veya atomik native process handle güvencesi değildir.

Leaf3s ve coordinator4s bağımsız yaşam sınırları yalnız zararsız fixture içindir. IPC disconnect halinde
owner kendi leaf'inin fiziksel close'unu diagnostic olarak bildirir; ACK olmadığı
için managed kanıt false kalır. Root gerçek ChildProcess close'u bekler;
bilinmeyen orphan PID sinyallemez.
Fault ACK'ları owner-local leaf cleanup'tan sonra üretilir; negatif testler orphan
PID öldürmeyi gerektirmez. Üretim service/profil/DB/auth/seed/admin ve gerçek kaynak
stresi çalıştırılmaz. Finansal boyut bütçeleri ve65 dışlanan dosya UNRUN sınırı
korunur. Linux fixture protokol kanıtı gerçek Windows süreç ağacına aktarılmaz.
