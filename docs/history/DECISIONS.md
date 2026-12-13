> **Tarihsel belge / historical record.** Güncel davranışı değil, yazıldığı sürümü anlatır. `transfer/` ve `verify-transfer` atıfları kaldırılmış araçlara aittir; bkz. [TRANSFER_MANIFESTS.md](TRANSFER_MANIFESTS.md). Güncel belgeler: [docs/README.md](../README.md).

# Finans Atölyesi — ilk paket kararları

Paketleme notu: Bu küçük teslimde çıkarılan raw/geçmiş kanıt bağlantıları kanıt arşivi indeksine yönlendirilmiştir. Özgün belge ve kanıtlar tam eski arşivde korunur; bu düzenleme yalnız staging kopyasına uygulanmıştır.

Tarih: 2026-10-03. Geçici tarafsız ürün adı; özgün yeni ürün. Kullanıcı Logo üreticisinin uygulamasında değişiklik istemedi.

## Kaynak ve karar ayrımı

Kullanıcı talimatları: bağımsız yeni proje; şirket/cari, satış/alış, kasa/banka, tahsilat/ödeme ve kaynağa izlenebilir raporlar; sentetik veri; otonom geliştirme ve gerçek test; 58 gün üst sınır, mümkün olan erken sağlam teslim. Süre garantisi yok. Diğer bağımsız projelerin kaynakları/süreçleri değiştirilmez. Gerçek müşteri verisi, dış banka/Logo bağlantısı, e-belge gönderimi, ücretli servis, yayın ve credential kurulumu kapsam dışında.

Araştırmadan uygulamada benimsenenler: modüler monolit, deterministik mali çekirdek, atomik kaynak/alt defter/yevmiye/outbox, ters kayıt, idempotency, açık metrik tanımları, tenant ve şirket yetkileri, yedek geri dönüş kanıtı. Bunlar geliştirici seçimidir. Araştırma PostgreSQL önerir; bu ilk yerel pakette kurulum ve kaynak yükünü azaltmak için Node 24.15'in yerleşik SQLite sürücüsü seçildi. Çok sunuculu SaaS, RLS ve üretim hacmi bu seçimin kanıtlanmış kapsamı değildir.

## Somut ilk kapsam

- Bir tenant içinde yetkili şirketler; ayrı tenant ve şirket erişim sınırı. Admin, muhasebeci, izleyici rolleri; sunucuda doğrulama.
- Cari kartları, kasa ve banka hesapları; TRY defter para birimi.
- Çok satırlı satış ve alış kaydının tek atomik komutla kesinleşmesi; değişmeyen satır ve vergi kuralı v1.
- Kaynak belgeye bağlı kısmi/tam tahsilat ve ödeme; fazla kapama reddi; kasa/banka transferi.
- Belge ve ödemenin gerekçeli bağlı ters kaydı; bağlı ödeme dururken belge ters kaydı reddi.
- Mizan, cari ve kasa/banka hareketleri, açık alacak/borç, net satış ve gider özeti; rapordan kaynağa ve fişe geçiş.
- Dönem kapama, aynı anahtarlı tekrar güvenliği, değiştirilemez defter/günlük, atomik outbox ve yerel yedek/izole geri yükleme.

İlk paket yönetim amaçlı sentetik ticari kayıt uygulamasıdır. Resmi muhasebe/e-belge, mevzuat uyumu veya Logo ile yüzde yüz entegrasyon iddiası taşımaz. Stok maliyeti, döviz, bordro, üretim, AI ve dış sistemler sonraki paketlerin ayrı kabul kapsamıdır.

## Teknik sözleşme

Yerleşik Node HTTP, SQLite WAL + synchronous FULL + foreign_keys ON, parametrik SQL; JS modülleri. Ağ bağlantısı gerektiren runtime bağımlılığı yok. Sunucu yalnız 127.0.0.1 üzerinde. Parolalar scrypt, rastgele sunucu oturumu, HttpOnly/SameSite cookie, CSRF ve Origin denetimi. Her istek güncel kullanıcı yetkisini doğrular.

Para API'de ondalık string; hesaplar BigInt ölçekli tamsayı. Tutar ölçeği 2, miktar 3, birim fiyat 4, vergi yüzdesi 2. Satır neti miktar × birim fiyattan kuruşa half-up; satır vergisi netten kuruşa half-up. TRY toplamları ayrı; kayan noktalı para hesabı yasak. Saklanan tekil tutarlar ve fiş toplamları SQLite int64 sınırında doğrulanır; rapor toplamları kesin BigInt ile bu sınırı aşabilir. Kural `TRY-LINE-HALF-UP-v1`; örnek vergi oranları mevzuat beyanı değildir.

Defter posted iken satır güncelleme/silme yok; posted geçişinde borç=alacak ve en az iki satır veritabanında da zorunlu. Kaynak etkisi benzersiz. BEGIN IMMEDIATE finans komutunu seri ve atomik işler; dış yan etki yok. İdempotency sonucu aynı transaction'da; scope tenant/şirket/kullanıcı/komut, key + canonical payload hash. Audit hash zinciri ve append-only trigger; işletim sahibi DB dosyasını değiştirebildiğinden kriptografik dış noter güvencesi iddia edilmez.

Raporlar kesin kayıtların aynı DB görünümünden üretilir; kural sürümü, kapsam, TRY ve üretim zamanı görünür. Yedek SQL snapshot ve SHA256 manifest; geri yükleme çalışan DB üzerine yapılmaz, yalnız yeni izole dosyaya, integrity+audit+defter kontrolü sonrası. Oturumlar yedeğe taşınmaz.

## Kaynak koordinasyonu ve kabul

İlk ölçüm: RAM 31.16 GiB, boş 15.46 GiB, yük %50; CPU %13.6, 24 mantıksal çekirdek. CIM erişimi yok; kernel32 salt okunur ölçüm kullanıldı. Kullanıcının son kaynak netleştirmesi: 12 GiB yalnız iptal edilmiş belirli RYN testine aitti; finans projesine genel RAM kotası veya bu gerekçeyle tek-worker sınırı konmaz. Kaynak ölçümü gözlemseldir; uygun paralellik mevcut yük ve ayrık dosya/süreç sahipliğiyle seçilir. Test dosyaları üç paralel worker, tarayıcı kabulü bir sahipli tarayıcıyla koordine edilir. Gerçek kaynak sıkışması görülürse yeni ağır koşu yeniden değerlendirilir; yapay eşik nedeniyle beklenmez. Kişisel uygulamalar, diğer proje süreçleri ve güvenlik ayarlarına müdahale yok; tarayıcı sandbox'ı açık.

Kabul: satış→kısmi/tam tahsilat ve alış→ödeme; kaynak-fiș-rapor mutabakatı; küsurat ve büyük tutar; dengesiz/kapalı dönem retleri; aynı key tekrar ve farklı payload; çift tahsilat yarışı; tenant/şirket/rol/CSRF retleri; ters kayıt; restart kalıcılığı; izole backup/restore ve bozuk yedek reddi; gerçek tarayıcı akışı. Her test sonucu ve çözülemeyen risk teslim raporuna yazılır.

Sonraki büyük paket önerisi: sipariş/teslim/iade ve stok miktar-maliyet akışı; önce bu çekirdeğin kabulü, sonra PostgreSQL persistence ve daha geniş kullanıcı/şirket yönetimi. Takvim garantisi yerine kabul kanıtı.

2026-10-03 son kullanıcı önceliği: mevcut ekran kabulü engelini ve ilk paket kusurlarını çözmek; yeni sipariş/stok kapsamı şimdi açılmayacak. Önceki paragraf araştırmadan türetilmiş gelecek önerisidir, bu tur için uygulama yetkisi değildir. Acil güncelleme için güvenle durdurma yapıldı; kullanıcının açık devam talimatıyla yalnız mevcut kabul ve kusur giderme işi yeniden başladı.

Teknik referans: https://nodejs.org/api/sqlite.html (yerleşik sürücü; yerel Node 24.15.0 üzerinde BigInt round-trip ayrıca doğrulandı).

2026-10-03 ilk paket kapanışında dosya dışa aktarmanın henüz uygulanmadığı bağımsız envanterle doğrulandı. En yakın sonraki paket için minimum mizan/cari/kasa CSV önerisi, önceki stok/sipariş önerisinin önüne alınmıştır: mevcut finans raporlarının gerçek dosya çıktısı ve veri çıkışı boşluğunu önce kapatır. Bu geliştirici önerisidir; yeni kapsam uygulama yetkisi veya kullanıcı kararı değildir. Bu tur yalnız mevcut kusurlar ve kabul kapatıldı; stok/sipariş açılmadı. Ayrıntı ve kabul ölçütleri CLOSURE.md içindedir.

2026-10-03 sonraki açık kullanıcı kararı: yalnız mizan, cari ve kasa/banka için gerçek CSV indirme paketini geliştirmek ve gerçek indirilen dosya baytlarıyla kabul etmek. 0.2.0 bu yetkiyle açıldı. Şirket/rol/tarih ve ekrandaki rapor snapshot'ı korunur; kesin tutar, kaynak referansı, Türkçe/Excel Unicode, formül metni, boş/hatalı/tekrar/büyük/iptal yolları birlikte ele alınır. XLSX/PDF, stok/sipariş, dış bağlantı, gerçek veri ve yayın yetkisi verilmedi. [CSV sözleşmesi](../contracts/CSV_CONTRACT.md) ve ayrı teslim kaydı güncel kapsamı gösterir; önceki paragraf tarihsel öneridir.

CSV teknik seçimleri geliştirici kararıdır: FA-CSV-1 BOM/noktalı virgül/quoted/CRLF profili; riskli metin için açık TAB koruması; 15 basamağı aşan tutar için kesin metin; 16 MiB/100.000 kayıt bütçesi; rapor içeriği değiştiğinde manuel yenileme; indirmeden önce boyut/SHA/profil ve her satırda kapsam doğrulaması. Native Excel veya yeniden kaydetmede evrensel davranış iddiası yoktur. CSV salt okunur rapor dosyasıdır; operatör DB restore paketinin yerine geçmez.

Son RYN görünür pencere rezervasyonu açıkça iptal edildi; genel bekleme uygulanmaz. Finans kabulü başsız ve yalnız sahipli süreç/geçici dizinlerle sürer. Diğer projelere ve kişisel uygulamalara müdahale edilmez; güvenlik eşiği değiştirilmez.

2026-10-03 yeni açık kullanıcı yetkisi: 0.2 CSV kabulünden sonra sentetik ürün kartı, miktar, alış kabulü, satış teslimi/iade, açık maliyet ve finans kaynak izi paketini geliştirmek. Önceki kapsam sınırlamaları tarihsel teslimlere aittir. 0.3 için SQLite kalır; kayıtlı atomik v1→v2 geçişi stok tabloları ve fatura satırına isteğe bağlı ürün bağı ekler. Var olan satırlarda yeni bağ null kalır; eski mali fişler, audit ve idempotency sonuçları yeniden yazılmaz. Hareketli ağırlıklı ortalama ve 159/153/621 eşlemesi geliştirici taslağıdır, kullanıcı kararı veya mevzuat uyumu iddiası değildir. Tam ticari iade ve orijinal maliyet aynı transaction içindedir; kasa iadesi otomatik değildir. [Somut sözleşme](../contracts/STOCK_CONTRACT.md) ve araştırma/kabul ayrımı geçerlidir. Yeni kapsam kararı sipariş/çok depo/üretim, PostgreSQL, ücretli hizmet veya dış bağlantı yetkisi vermez.

2026-10-03 **0.4.0 için yeni açık kullanıcı yetkisi**: korunan 0.3.0 stok paketinin devamında tedarikçi iadesi ve kaynağa bağlı sentetik nakit geri ödeme kayıtları. Şirket/rol, kesin miktar/tutar, alış kabul maliyet izi, kısmi/tekrarlı iade, idempotency/eşzamanlılık, ters/dönem/tarih, finans-stok-kasa ve CSV mutabakatı birlikte kabul edilir. Eski ZIP ve 112/26/4 ile16 native dosya kanıtı korunur. Gerçek transfer/banka/ödeme API, müşteri işlemi ve resmi belge yetkilendirilmez.

[0.4 sözleşmesi](../contracts/RETURNS_CONTRACT.md) geliştirici taslağı maliyet/vergi/iş kurallarını açıkça ayırır: fiziksel havuz çıkışı M, özgün alış kabul payı C, fatura net payı N, değerleme farkı V=M-C ve tahsis kalıntısı R=C-N ayrı izlenir. 689 "Stok iade değerleme farkları" ve159 eşlemeleri mevzuat veya kullanıcı seçimi iddiası değildir. Refund ayrı, kaynak iadeye ve negatif kaynak fatura bakiyesine aynı anda bağlıdır; aynı komutta gerçek dış transfer yoktur. Kayıtlı SQLite v1/v2 kaynaklar yazan işlemlerden önce tam doğrulanır ve yalnız bilinen atomik v3 geçişi uygulanır. PostgreSQL, ücretli servis, OS güvenlik değişikliği ve yayın açılmaz. Araştırma önerileri kullanıcı kararı olarak sunulmaz; teslim süresi garantisi verilmez.

0.4 uygulama ve kabul kapanışı: teslim kaydı 137/137 otomatik,31/31 gerçek WebKit UI,4/4 CLI ve20 gerçek CSV indirmesini gösterir; önceki0.3 kanıtları ayrı56 dosyalı arşiv ve değişmeyen ZIP içinde korunur. Kaynak bütünlüğünde finans tarihi ve tam audit kimliği yeniden oynatılarak doğrulanır; eski geçerli v2 müşteri iadelerinin tarih politikası sürümüne göre korunur. Hatalı başarı yanıtında aynı anahtarla tekrar güvenliği hem iade hem refund mali vektörünü ve ters kaydını doğrular. Çıkış yanıtı beklerken düzenlenebilen giriş alanlarının demo yöneticiye dönme yarışı gerçek UI kabulünde bulundu: giriş alanları, demo düğmeleri ve gönderim bekleme boyunca kilitlenir; sonra gerçekten gönderilen izleyici hesabının sunucu kimliği ve şirketleri doğrulanır. Sunucu rol kontrolünde geçiş veya parola kalıcılığı eklenmez.

Sonraki büyük paket geliştirici önerisi: sipariş, kısmi yerine getirme ve stok rezervasyonu; mevcut belge/teslim/ödeme kaynak zincirine bağlanan tutarlı miktar ve açık sipariş izleri. Bu öneri yeni uygulama yetkisi veya tarih garantisi değildir. PostgreSQL, çok depo, gerçek banka ve mevzuat kabulü kendi ayrı karar ve kanıtlarını gerektirir.

2026-10-03 **0.5.0 için açık kullanıcı devam yetkisi**: korunan0.4 çalışan paketinden sipariş, kısmi yerine getirme ve stok rezervasyonu paketine geçildi. Önceki öneri artık bu dar uygulama kapsamı için yetkilendirilmiştir; dış sistem/gerçek işlem/yayın yetkisine dönüşmez. [Somut sözleşme](../contracts/ORDERS_CONTRACT.md) ve araştırma ayrımı geliştirici seçimlerini kullanıcı kararlarından ayırır. Değişmeyen ürün siparişi; normal kısmi fatura+eşleşen fiziksel hareket; rezervasyonun sıfır mali etkisi; tüm negatif stok yollarında global koruma; iptal/ters kayıt ve bağımsız kuruş yuvarlama farkı açık kabul politikalarıdır. Ticari iade sipariş miktarını yeniden açmaz; teknik ters kayıt otomatik rezervasyon yaratmaz.

SQLite v4 geçişi yeni immutable sipariş/olay tablolarını ekler. Bilinen tüm kaynak sürümleri yazan PRAGMA öncesi tam read-only doğrulanır, yazıcı kilidi altında tekrar edilir; bozuk kaynak onarılmaz. Atomik sipariş oluşturma/yerine getirme kaynakları, ilgili audit aktörü ve ilk/ters mali fiş yaratıcısı birbirine bağlanır. Aynı anahtarlı yanıtta olay öncesi immutable kaynak tarihçesi güncel rezervasyon toplamıyla karıştırılmaz. 0.5 teslimi161/161 otomatik,37/37 WebKit,4/4 CLI,66 sözdizimi ve23 gerçek dosya kabulünü belgelemektedir. Yeni24 otomatik test ve dört coherent-taint varyantı bu toplamın içindedir.0.4'ün131 dosyası ve değişmeyen ZIP'i korunur.

Sonraki büyük paket önerisi yerel kullanıcı/şirket üyeliği ve rol yönetimidir; açık yetki değişikliği ve denetim kabulüyle mevcut demo kullanıcı sınırını kapatır. Bu geliştirici önerisidir, alınmış kullanıcı kararı veya takvim garantisi değildir.

## 0.6 yerel erişim yönetimi geliştirici kararları

2026-10-03. Kullanıcının açık devam yetkisiyle global admin/accountant/viewer rolleri ve açık şirket üyeliği korunur. Şirket başına karışık rol bu pakete eklenmez. Sıfır üyelikli tenant admin yalnız yönetim metadata ekranıyla erişimi düzeltebilir; finans verisi okumak için kendi üyeliği gerekir. Yerel kullanıcı, gerekçeli rol/aktiflik/üyelik, parola değişimi/reset ve bütün oturumları iptal etme denetlenebilir kaynak olayları oluşturur. Son aktif admin kilit içinde korunur.

Şema v5 additif access_security/access_baselines/access_events/access_receipts tablolarını ekler; v1–v4 DDL ve mali aktör geçmişi korunur. Girişte yakalanan kalıcı oturum revizyonu HTTP ve transaction içinde yeniden kontrol edilir. İsim değişimi dahil açık erişim değişimi eski oturumları geçersiz kılar. Company.create içindeki ilk creator üyeliği önceki akışla uyum için revizyonu artırmadan kaynak auditinden replay edilir; sıradan grant/revoke için bu istisna uygulanmaz.

Parola yalnız mevcut users scrypt/salt alanlarında yer alır. Gizli komut receiptleri yalnız secret alanları çıkarılmış input commitment tutar; yeni parola veya parola türevi ikinci verifier hiçbir receipt/audit/outbox/UI özetine yazılmaz. Exact replay güncel hedef revizyonu ve users içindeki mevcut scrypt karşılaştırmasına bağlıdır; sonraki hedef değişimi eski secret receipt retryını kapatır. Parola uçlarında cache hit dahil ayrı 20/15 dakika sınırı kullanılır. Secret form retry yalnız bellektedir. Bu kararlar araştırmadan türetilmiş geliştirici seçimidir, araştırma önerisi kullanıcı kararı değildir. [Tam sözleşme](../contracts/ACCESS_CONTRACT.md).

2026-10-03 **0.6.0 gerçek kabulü**: 195/195 otomatik test,77 JavaScript syntax,4/4 CLI; ardışık iki izole WebKit app'de37 finans +6 erişim UI grubu ve25 ayrı native CSV. Yeni kaynak modelinde future-company grant ve orphan access outbox kök nedenleri kapatıldı; login/session/secret receipt/exact path yanıt bağları ayrıca düzeltildi. Teslim ilk helper hatalarını ve son gerçek sonuçları ayrı kanıtlarla tutar. Sonraki cari/kasa mutabakatı ve dönem kapanışı kapsamı geliştirici önerisidir; kullanıcı kararı veya takvim garantisi değildir.

2026-10-03 **0.6.1 kabul kapanışı için açık kullanıcı yetkisi**: mevcut finans ve yetki/oturum kapsamını kurulu Chromium üzerinde ekran girdisi olmadan doğrulamak; yeni muhasebe modülü açmamak. Başsız Chrome154 Chromium sandbox açıkken izinli alternatif yürütme bağlamında43/43 geçti. Aynı sandbox ayarındaki kısıtlı bağlam GPU alt süreç erişim reddi ve sayfa açamama üretir; kesin Windows politika/nesne kök nedeni belirlenmedi. Chromiumun otomatik favicon.ico isteğinde yakalanan404 self-hosted SVG ve açık icon linkiyle düzeltildi. Tam195 otomatik/4CLI ve WebKit43 regresyonu yeniden geçti; 25 nativeCSV her engine altında doğrulandı. Native Excel kurulu COM/EXE yolu mevcut bağlamda bulunmadığı için open/import/save-reopen kabulü açık kalır; yeni kurulum, görünür pencere, OS girdi kontrolü, harici hesap/gerçek veri/yayın yoktur. Somut kapanış ve kanıtlar. Yeni modül veya teslim takvimi kararı alınmadı.
