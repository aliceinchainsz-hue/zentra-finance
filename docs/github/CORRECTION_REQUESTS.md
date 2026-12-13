# Kapalı dönem inceleme talebi — sınırlı ürün adımı

Talep, aynı şirketin kesinleşmiş fişini özgün incelemeli kapanış görüntüsüne
bağlar. Yönetici veya muhasebeci gerekçe ekler; görüntüleyici okuyabilir.
Kaynak mali tarihi, kapanış zamanı ve talep oluşturma zamanı ayrıdır.
UTC zamanları kaydedilir; olayların nedensel sırası audit kimlikleriyle
doğrulanır. Cihaz saati geriye giderse kapanışa bağlı geçerli talep makbuzu
duvar saati sıralaması nedeniyle belirsiz sayılmaz.
Durum daima **muhasebeci değerlendirmesi gerekli** olarak kalır; bilinmeyen
mükellefiyet/yasal çerçeve değerlendirilmiş sayılmaz.

Bu paket fiş, gelir/gider, beyan, gerçek hesap işlemi veya dönem açma/kapatma
üretmez. Özgün kayıt, kapanış görüntüsü, rapor kaynakları ve eski işlem
makbuzları değişmez. Talep ve kaynak kimliği, gerekçe, oluşturan/zaman,
kapanış ve talep audit kimlikleri/hashleri kayıtlıdır. Şema 8 korunur;
değişmez audit kaydı, outbox ve idempotency makbuzu talebin kaynaklarıdır.

`GET /api/companies/:id/correction-preview?journalId=...` özgün kaynağı ve
kapanış bağını doğrular. İsteğe bağlı `asOf` kaynak mali tarihini sınırlar.
`POST /api/companies/:id/correction-requests` yalnız fiş/dönem kimliği,
gerekçe, beklenen kaynak ve kapanış özetlerini kabul eder. Aynı işlem anahtarı
aynı talebi yeniden oluşturmaz; rol/üyelik/oturum güncel olarak denetlenir.
Koleksiyon ve tekil talep GET yolları şirket erişimiyle korunur. Koleksiyon
talep zamanlarını gösteren operasyonel kayıt listesidir, mali `asOf` raporu
değildir. Onay/uygulama/geri çekme yaşam döngüsü bu ilk pakette yoktur.

Fiş ayrıntısından form açılır; gönderilmeden Vazgeç/Escape kayıt oluşturmaz.
Gönderilmiş isteğin penceresini kapatmak sunucuda kaydedilmiş talebi geri
almaz. Geç yanıt eski formu açmaz, yeni oturuma/şirkete sonuç taşımaz.
Belirsiz yanıtın yeniden gönderimi aynı işlem anahtarını korur.

İlk kapsam, incelemeli kapanış görüntüsünde gerçekten bulunan kesinleşmiş
fiştir. Görüntüsüz ithal eski kapanış veya fiş üretmeyen sıfır değerli fiziksel
stok olayı için kaynak/kapanış kanıtı uydurulmaz. Muhasebeci değerlendirmesi
ve gerekirse ayrı bir kaynak akışı gerekir. Resmî defter/beyan düzeltmesi ayrı
süreçtir: [VUK](https://www.gib.gov.tr/mevzuat/kanun/434),
[beyanname düzeltmesi](https://ebeyan.gib.gov.tr/beyan-doc/docs/kullanici-yonetimi/beyannameler).

