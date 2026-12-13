# Finans Atölyesi 0.8 — vade ve kaynak işlem takibi

Kullanıcının muhasebe geliştirmesine devam etme talimatı, mevcut kaynak işlemlere bağlı tahsilat/ödeme takibi ve vadeli nakit görünümünü yerel sentetik kapsamda yetkilendirir. Aşağıdaki teknik ve iş kuralları geliştirici seçimidir; araştırma önerisi kullanıcı kararı, mevzuat şartı veya gerçek tahsilat garantisi değildir.

0.6.1 ve0.7.0 kaynakları, teslim arşivleri, 4318 ve4319 önizlemeleri korunur. Yeni çalışma `finance-workbench-flow`, yeni yerel port4320. Gerçek veri, ödeme gönderimi, banka/Logo/e-belge bağlantısı, credential kurulumu, ücretli servis veya yayın açılmaz.

## Mevcut çekirdek ve tek kayıt sahibi

Vade, kısmi ödeme, kalan tutar, ticari iade ve gerekçeli ters kayıt mevcut belgeler/payments/refunds/stock kaynaklarında zaten bulunur. Yeni tablo, migration, ödeme dağıtım modeli, değişebilir plan veya mali fiş türü yaratılmaz; şema6 ve kayıtlı önceki migration tanımları korunur. TRY ve BigInt kesin hesaplar, atomik BEGIN IMMEDIATE, immutable kaynaklar, audit/outbox ve kullanıcı/şirket/action/key idempotency sürer.

Belge kalanı aynı finansal tarih kesiminde `toplam − etkin tahsilat/ödeme − etkin ticari iade kredisi + etkin kasa iadesi` formülüdür. Ters kayıt finansal gününde özgün etki kalkar; önceki tarih kesimi özgün kaydı görür. Belge ters kayıtlı olduğunda kendi etkisi sıfırdır. Satış pozitif kalanı tahsilat, alış pozitif kalanı ödeme yönüdür. Negatif satış kalanı müşteriye borç, negatif alış kalanı tedarikçiden alacaktır. Bu tutarlar sessiz mahsup veya otomatik kasa iadesi yaratmaz.

## Tarih ve planlama anlamı

İki raporda `asOf` zorunlu gerçek finansal tarih kesimidir; yalnız kaynak tarihi bu günün sonuna kadar olan kayıtlar hesaba katılır. `referenceDate` yaşlandırma/planlama günüdür, varsayılanasOf, asOf'tan önce olamaz. Arayüz bugünkü görünümde bugünü, genel geçmiş görünümde seçilen tarihi kullanır. Her iki tarih ekranda görünür.

Cash-flow ayrıca açık `horizonEnd` ister: referenceDate'ten önce veya366günden uzak olamaz. Varsayılan arayüz aralığı13haftadır. Plan mevcut faturaların pozitif kalanı ve özgün dueDate üzerinden günlük giriş/çıkış oluşturur. Vadesi referenceDate'ten önce olan açık tutar o güne taşınan **gecikmiş tutar** olarak işaretlenir; gerçekleşmiş yeni tahsilat diye sunulmaz. Aynı gün vade gecikmiş değildir. Ufuk dışındaki açık tutar ayrıca gösterilir.

Açılış, asOf gününe kadar kayıtlı kasa/banka defter bakiyesidir. Tahmini kapanış `açılış + planlanan giriş − planlanan çıkış`; kâr, banka teyidi veya kullanılabilir gerçek nakit anlamı taşımaz. Negative invoice credits için mevcut modelde refundDueDate yoktur: müşteriye iade/tedarikçiden iade beklentileri **vadelenmemiş** ayrı listede kalır; eski fatura vadesine sessiz atanmaz veya günlük plana netlenmez. Sipariş beklentileri, yeni gelecek faturalar, döviz, faiz, banka limitleri veya öğrenilmiş tahmin eklenmez.

## Rapor ve komut sözleşmesi

GET `settlement-list?asOf=...&referenceDate=...`, GET `cash-flow?asOf=...&referenceDate=...&horizonEnd=...`, GET `settlement-preview?documentId=...`. Yeni endpointlerde ek/bilinmeyen/tekrarlı parametre, kaynak alt yolu ve GET dışı yöntem reddedilir. Şirket yolu yetkili oturumla bağlanır; doğrudan çekirdek çağrılarında da parametre denetlenir.

Rapor kaynakları ve kesin tutarlar aynı read transaction içinde alınır. Snapshot üretim zamanını dışarıda bırakarak kapsamı ve tam kaynak kimliklerini kapsar; aynı bakiye bırakan yeni ödeme+ters hareket de yeni kaynaktır. 100.000 kaynak satırı ve16MiB JSON bütçesi, büyük raporları yüklemeden/yanıtlamadan sınırlar. Özgün vade/tarih/kind/cari/toplam bağları kaynak audit'ıyla doğrulanır; sadece kendi içinde tutarlı yeniden hash edilmiş JSON kaynak tamlığı sayılmaz.

Bütünlük kontrolü global audit/erişim ve şirket kaynaklarını da okuduğundan, ön bütçe kurulumdaki tüm kayıtlı veri tablolarını kapsar. Başka şirket, gelecek tarih veya başka belge kaydı bu yük sınırından kaçamaz. Bu, yerel sentetik paketin açık ölçek sınırıdır; dar tarih sorgusu tek başına global doğrulama bütçesini düşürmez.

Arayüz, raporun içindeki kaynak listesi/hash dışında ayrıca normal belge/ödeme/stok/iade uçlarından okunan aynı şirket kaynaklarını tanık olarak kullanır. Bu bağımsız okuma kesime göre görünür özgün/ters kaynaklara çevrilir; rapordaki kaynak kimlikleriyle tam karşılaştırılır. Mali fişi olmayan sıfır kredili ticari iade de bu listeden sessiz çıkarılamaz. Normal kaynaklar ile rapor arasında eşzamanlı değişiklik olursa görünüm yenilenir; eksik kaynakla başarı gösterilmez. Bu yerel HTTP yanıt denetimi, dış imzalı noter veya kötü niyetle baştan yazılmış bütün geçmişe karşı kriptografik doğrulama iddiası değildir.

Güncel önizleme ayrıca taze normal kasa/banka kartlarını altıncı veri kümesi olarak okur; cashAsOf:null, benzersiz ID, cash/bank türü, TRY ve kanonik bakiye zorunludur. Özgün ve ters ödeme/kasa iadesi fişinin100/102 kodu bu hesaba bağlanır. Belgeye özgü önizleme fişlerinin neti tüm şirket kasa bakiyesiyle karşılaştırılmaz. Korumalı ödeme tekrarı, yazmadan önce alınmış altı veri kümesinin kopyasını korur.\n\nYeni takip formu güncel `settlement-preview` ile mevcut `payment.post` komutuna isteğe bağlı `expectedSnapshot` ekler. Preview bütün kesinleşmiş tarihlerin bugünkü kaynak durumudur; geçmiş görünüm ödeme yetkisi yaratmaz. Snapshot mali kaynakları korur, ödeme tarihinin diğer mevcut kurallarını kaldırmaz. Eşleşme writer transaction'da ilk yeni etkinin önünde denetlenir. Geçerli aynıkey/samebody cached makbuz daha sonraki kaynak değişimi yüzünden yeni işleme dönüşmez; taze rol/üyelik/oturum denetimleri yine cached cevaptan önce uygulanır. Eski ödeme API girdileri ve makbuzları korunur.

Fazla kapama, ters belge, kapalı dönem, kaynak/ödeme/ters kayıt tarih sırası, refund bağımlılığı, benzersiz referans ve iki eşzamanlı ödeme kuralları mevcut çekirdeğe aittir. Hata aynı transaction'ı geri alır; mali yan etki veya yarım günlük kalmaz. Belge/ödeme/iade/fiş drill-down ve geç gelen yanıtın oturum/şirket/tarih/dialog sınırı arayüzde korunur.

## Kabul

Yeni normal/negatif vade, tarih, kısmi ödeme, kredi/iade, ters kayıt, stale snapshot, rol/şirket, gerçek HTTP ve bozulmuş kaynak senaryoları ile mevcut tüm finansal/yetki testleri koşulacaktır. Chrome sandbox açık ve WebKit kabulü başsız, sahipli geçici süreçlerde sırayla yürür; diğer projelere ve kişisel uygulamalara müdahale edilmez. Gerçek sonuçlar ayrı teslim kaydına yazılır; bu sözleşme sonuç kanıtı değildir.

Küçük çalıştırılabilir paket ve ayrı büyük kanıt arşivi teslim edilecektir. Mevcut CSV profilleri korunur; bu pakette yeni CSV/XLSX/PDF biçimi vaat edilmez. Native Excel, gerçek işletme, üretim ölçeği, mevzuat ve dış entegrasyon kabulü açık kalır. Teslim süresi garantisi verilmez.
