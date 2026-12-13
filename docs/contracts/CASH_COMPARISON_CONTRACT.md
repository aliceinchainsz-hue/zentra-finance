# Finans Atölyesi 0.9 — plan ve gerçekleşen kayıt karşılaştırması

Kullanıcının devam yetkisiyle mevcut 0.8 vade planı ve kaynak nakit kayıtları karşılaştırılır. Yeni mali işlem, hesap türü, değişebilir plan/bütçe, tablo, migration, entegrasyon veya üretim yetkisi eklenmez. Eski kaynaklar/paketler ve4318/4319/4320 önizlemeleri korunur; ayrı çalışma dizini finance-workbench-compare, yeni port4321. Aşağıdaki tarih ve sunum kuralları geliştirici seçimidir; araştırma önerisi kullanıcı mali politikası olarak sunulmaz.

## Tarih sözleşmesi

Salt okunur GET cash-comparison yalnız asOf, actualAsOf, horizonEnd kabul eder; üçü de zorunludur. asOf planın finansal kaynak kesimidir. windowStart, asOf'tan sonraki takvim günüdür. actualAsOf>=asOf; actualAsOf==asOf boş gözlem aralığıdır. horizonEnd>=windowStart ve>=actualAsOf; horizonEnd−windowStart en fazla366gün. 9999-12-31 asOf sonraki güne taşamadığı için reddedilir. Ek/tekrarlı URL parametresi, kaynak alt yolu ve GET dışı yöntem reddedilir. Yetki ve şirket ayrımı mevcut taze read wrapper'ından geçer.

Plan, mevcut kaynakların asOf kesiminde yeniden hesaplanan cash-flow raporudur: referenceDate=windowStart. Sonradan girilen geçmiş tarihli kaynaklar bu yeniden hesaplamayı değiştirebilir; önceki hesaplanmış planı saklayan yeni kayıt oluşturulmaz. actual, aynı read transaction içinde actualAsOf kesimindeki settlement-list'tir. İçeriden service.read çağrısı veya nested BEGIN yapılmaz.

Gerçekleşen pencere (asOf,actualAsOf] aralığıdır. Özgün ödeme/kasa iadesi ve ters fişi kendi mali tarihinde ayrı görünür; currentStatus/reversed filtresiyle geçmiş nakit silinmez. Özgün hareket pencere dışında, ters hareket içerideyse yalnız ters hareket sayılır. Ticari iade ve belge ters kaydı kendi başına nakit gerçekleşmesi değildir.

Planın yalnız actualAsOf'a kadar vadelenen tutarları, aynı tarihe kadar kayıtlardaki nakitle karşılaştırılır. Ufuk sonuna ait bütün plan ayrıca gösterilir. actualAsOf'tan sonraki günlerde gerçekleşen tutar/sapma/kapanış null ve observed:false olur; sıfır gerçekleşti diye sunulmaz. Boş gözlem aralığında to-date plan/actual sıfır, gerçek kapanış baseline açılışa eşittir. Plan ve nakit banka teyidi/tahsilat garantisi anlamına gelmez.

## Kaynak ve kesin hesaplar

actual şirket defterinin her nakit satırı journalId ile tek fiş grubuna toplanır. Nakit neti pozitifse inflow, negatifse outflow, sıfırsa neutral; tutar mutlak exact BigInt'tır. İç transferin iki nakit ayağı tek grubun netini ve gross giriş/çıkışını sıfır yapar; fiş ve satır kimlikleri kaybolmaz. Kaynak tarihleri, cash ID/tür,100/102, özgün/ters bağlar ve tüm dengeli fişler korunur.

Kategori planned-document yalnız baseline plan.scheduledRows'da olan belgeye bağlı nakit olayını belirtir. known-unplanned-document, baseline'da var olup vadeli plana dahil olmayan belgeyi (ufuk dışı/settled/kredi dahil) belirtir. new-document, baseline mali tarih kesiminde belge ID'si bulunmayıp actual kesimine dahil olan belgeyi; other-cash, belgeye bağlı olmayan nakdi belirtir. Kategori createdAt saatinden türetilmez: sonradan girilmiş geçmiş mali tarihli belge yeniden kurulan baseline'a dahil olabilir; önceden girilmiş ileri mali tarihli belge yalnız actual kesiminde bulunabilir. Refund türü ayrıca korunur; bir nakit iadesi pozitif tahsilat planının tamamlanması olarak etiketlenmez. Belge tabloları baseline/actual kalan ve durumları, ticari kredi değişimi ve nakit kaynaklarını ayrı gösterir; nakitsiz kapanma planı geçmişe dönük küçültmez.

Temel eşitlik: actual kapanış−baseline açılış = tüm pencere nakit neti = planlı kaynak neti + plan dışı kaynak neti. Ayrıca her kasa/banka boyutunda iki kesimin defter farkı aynı pencere satırlarına eşittir. Fark 'actual net − aynı tarihe kadar plan net' olarak sunulur; gelecekteki tüm planla erkenden başarı/başarısızlık oranı hesaplanmaz.

Arayüz iki kesimde mevcut native documents/payments/stock-movements/refunds/parties/cash-accounts/transfers/journals/trial-balance uçlarını sabit sayıda okur; fiş veya hesap başına N+1 çağrı yapılmaz. Alt raporlar mevcut0.8 native tanıklarıyla doğrulanır. Tam journal header seti, mizan kaynak satırlarının accountCode/tarih/journal/source/reversal/description/debit/credit multiset'i, kasa kartı boyut bakiyeleri ve transferin from/to/amount ayakları ledger'a birebir bağlanır. Böylece neti sıfır kaynak veya opening tutarı yalnız yeniden hash edilmiş nestedledger ile sessiz değiştirilemez. Yarışla tutarsız kaynak okumada typed ret ve yenileme olur; eksik kaynakla başarı gösterilmez. Bu yerel HTTP tanığı dış imzalı noter iddiası değildir.

Şema6, kayıtlı migration'lar, mevcut mali komutlar/tekrar makbuzları değişmez. Kurulum genelindeki100.000kayıt/16MiB ön bütçe korunur; iki nested rapor ve çoğaltılan olay/belge/bucket çıktısı16MiB toplam sınırına hash/çıktıdan önce tabidir. Map/Set ile join/gruplama yapılır. Karşılaştırma hash'i yalnız top snapshotId ve top/plan/actual generatedAt alanlarını dışarıda bırakır; nested snapshotId'ler ve bütün kaynak/derived değerler hash'e girer. Böylece yalnız üretim saati aynı kaynağın hash'ini değiştirmez.

## Küçük arayüz ve kabul

Mevcut nakit akışı sayfasına ayrı bir karşılaştırma bölümü eklenir; ayrı büyük nav/modül veya ödeme formu yoktur. Üç tarih açıkça seçilir; windowStart salt okunur gösterilir. Varsayılan actual genel tarih kesimi veya bugün, baseline önceki gündür;13haftalık ufuk geliştirici varsayılanıdır. Tarihsel genel görünümde actual onun tarihini aşamaz. Eski0.8 vade planı ve ödeme takibi kendi state'iyle çalışır; yeni bölüm hatası eskisini başarısız yapmaz.

İstekler şirket/oturum/genel tarih/sayfa/yerel üç tarih/selection/dialog sınırına bağlanır. İptal edilen eski response yeni scope'a veri/modal taşımaz. Plan kaynağı baseline kesimiyle, gerçekleşen kaynak actual kesimiyle açılır. Viewer yetkili şirketin salt okumasını kullanabilir; şirket üyeliği yokken veri dönmez. Kaynaklar veya kullanıcı yetkileri testte sessiz atlanmaz.

Gerçek literal testler kısmi ödeme, refund/ters, iptal/kredi, pencere sınırları, gelecekteki gözlenmemiş günler, nötr transfer, yeni/plansız kaynak, boş kesit, bozuk/coherent DTO, yetki/şirket ve0.8 geriye uyumu kapsar. Bağımsız inceleme ve sıralı Chrome/WebKit başsız kabulü yapılır; ağır koşular RAM/CPU ile koordine edilir. Gerçek müşteri/banka/Logo/e-belge/credential/ücretli servis/yayın açılmaz; üretim/mevzuat/native Excel kabulü ve süre garantisi verilmez. Sonuçlar gerçek koşudan sonra ayrı teslim kaydına bağlanır.
