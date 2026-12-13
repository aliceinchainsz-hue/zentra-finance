# Gerçek CSV rapor sözleşmesi — 0.2.0

Paketleme notu: Bu küçük teslimde çıkarılan raw/geçmiş kanıt bağlantıları kanıt arşivi indeksine yönlendirilmiştir. Özgün belge ve kanıtlar tam eski arşivde korunur; bu düzenleme yalnız staging kopyasına uygulanmıştır.

## Rapor ve aynı içerik anlık görüntüsü

Üç JSON rapor aynı yetkili okuma transaction'ında şirket adını ve `snapshotId` üretir. Kimlik, raporun şirket/tarih/para birimi, boyutu, kesin değerleri ve kaynak satırlarının canonical SHA-256 özetidir; yalnız `generatedAt` ve kimliğin kendisi kapsam dışıdır. Aynı veriyle sonraki dosyanın üretim zamanı yeni olabilir.

CSV isteği ekranda yüklenen raporun kimliğini zorunlu taşır. Sunucu güncel yetkiyi kontrol edip tek transaction'da aynı raporu okur, kimliği karşılaştırır ve yalnız bu rapor nesnesini formatlar. Formatter yeniden DB okumaz. Arada kaynak/metin/tutar/kapsam değiştiyse `409 REPORT_CHANGED` JSON döner; CSV yanıtı başlamaz. Kullanıcı raporu yenileyip tekrar indirir. Hash kimliği dosya imzası veya dış doğrulama sertifikası değildir.

| Rapor | GET yolu | Parametreler |
| --- | --- | --- |
| Mizan | `/api/companies/:companyId/trial-balance/export.csv` | `snapshot`, isteğe bağlı `asOf` |
| Cari ekstresi | `/api/companies/:companyId/party-ledger/export.csv` | `snapshot`, `partyId`, isteğe bağlı `asOf` |
| Kasa/banka ekstresi | `/api/companies/:companyId/cash-ledger/export.csv` | `snapshot`, `cashAccountId`, isteğe bağlı `asOf` |

Tekrarlı veya tanımsız query alanları reddedilir. Tarih 1900–9999 aralığında gerçek takvim günüdür; boş tarih parametresi yerine parametre kaldırılır. Seçilen boyut aynı şirkete ait olmalıdır. İzleyici dahil mevcut rapor okuma rolleri indirme yapabilir; oturumsuz/başka tenant/şirket erişimi reddedilir. CSV salt okunur GET'tir; finans komutu, idempotency kaydı, fiş veya mali audit oluşturmaz.

## Dosya profili

Profil `FA-CSV-1`: UTF-8 BOM (`EF BB BF`), noktalı virgül ayırıcı, bütün hücrelerde çift tırnak, hücre içi tırnakların iki kez yazılması, kayıt sonunda CRLF. Noktalı virgül açıkça bu profilin dialect'idir; RFC 4180'in comma dialect'i olduğu iddia edilmez. Türkçe ve geçerli Unicode korunur. Kaynak metin normalize edilmez veya sessizce kırpılmaz.

Ortak 13 sütun: kayıt türü, CSV profili, metin koruması, tutar profili, rapor, şirket kimliği/adı, para birimi, finans tarihi kesiti, kapsam, üretim zamanı, mali kural ve rapor içerik kimliği. Kapsam her kayıtta tekrarlanır. İlk `KAPSAM` kaydı boş raporda da vardır; dosya boş ve bağlamsız bırakılmaz.

Mizan 30 sütunludur: `HESAP ÖZETİ` değerleri yalnız Özet Borç/Alacak/Bakiye alanlarına, `KAYNAK HAREKETİ` yalnız Hareket Borç/Alacak alanlarına yazılır. Genel toplamlar yalnız KAPSAM kaydındadır. Böylece özet ile kaynak hareketi aynı tutar sütununda iki kez toplanmaz. Kaynakta tarih/tür/kimlik ve fiş kimliği/numarası/ters fiş bağlantısı bulunur.

Cari/kasa ekstresi 29 sütunludur: seçilen kartın kimliği/adı, hesap kodu, kaynak ve fiş bağlantıları, açıklama, hareket borç/alacak ve hareket sonrası bakiye. Son bakiye yalnız KAPSAM kaydındadır. Kesit sonrası hareket veya ters kayıt dosyaya alınmaz. CSV kaynakları uygulamadaki aynı tarihli kaynak/fiş ekranlarıyla eşleştirilebilir; bu rapor dosyası, tam kurulum restore veya tüm iş verisi taşınabilirliği paketi değildir.

## Kesin tutar ve metin koruması

Para kaynakları kanonik ondalık string'dir; `Number` dönüşümü yapılmaz. Nokta yalnız ondalık virgüle çevrilir, binlik ayırıcı eklenmez. Güvenilir negatif tutar, sadece sıkı sayısal grammar doğrulandığında sayısal hücre kalır.

`DECIMAL_COMMA_LARGE_AMOUNT_TEXT_TAB`: tamsayının baştaki sıfırları hariç basamak sayısı + iki kuruş basamağı 15'i aşıyorsa tutar hücresinin içine gerçek TAB öneki eklenir; büyük kesin tutar Excel'in sayısal hassasiyet sınırına sokulmaz. Bu bir metin koruma profilidir; bu hücreler normal sayı gibi SUM'a katılmayabilir. Kesin metin olarak import tercih edilebilir. CSV'nin doğrulanmış baytları veya profil, tüm spreadsheet uygulamalarında otomatik numeric kesinlik garantisi değildir. Native Excel bu ortamda çalıştırılmamıştır. [Excel sınırları](https://support.microsoft.com/en-us/excel/excel-specifications-and-limits).

`TAB_PREFIX_FOR_RISKY_TEXT`: güvenilmeyen metnin Unicode whitespace/format/control ve NFKC sınıflandırması sonrası ilk anlamlı karakteri `= + - @` ise veya özgün metinde TAB/CR/LF varsa quoted hücrenin içine gerçek TAB öneki eklenir. Fullwidth işaretler de sınıflandırılır; özgün kaynak karakterleri değiştirilmez. Quote escaping hücre sınırını, TAB öneki formül yorumlama sınırını korur. Bu dönüşüm kasıtlıdır ve metadata'da beyan edilir; tüm tüketicilerde veya dosya düzenlenip yeniden dışa aktarılınca evrensel güvenlik iddiası yapılmaz. [OWASP CSV Injection](https://community.owasp.org/attacks/CSV_Injection).

NUL, desteklenmeyen C0/DEL, eşleşmemiş UTF-16 surrogate, koruma öneki dahil 32.767 UTF-16 birimini aşan hücre ve 253'ten fazla LF reddedilir. Yeni şirket/cari/açıklama girişlerinde de geçersiz Unicode/NUL, SQLite'a kayıplı dönüşmeden önce reddedilir; geçerli emoji/TAB/CRLF desteklenen metinde korunur. HTTP JSON gövdesi strict UTF-8 decode edilir. Önceki kaynaklar sessizce değiştirilmez.

## Bütünlük, boyut ve iptal

Çıktı en fazla 16 MiB ve başlık hariç 100.000 CSV kaydıdır; KAPSAM/özet/hareket kayıtları bu sayıya dahildir. Kaynak satırı bütçesi aynı yetkili snapshot'ta materyalizasyondan önce sayılır. Boyut/kayıt sınırı aşımında `413 CSV_EXPORT_TOO_LARGE`; geçersiz profil verisinde `400 CSV_INVALID_INPUT`. Kısmi başarılı dosya veya sessiz truncation yoktur.

Tam dosya doğrulandıktan sonra HTTP 200 başlar. Güvenli ASCII dosya adı, `text/csv; charset=utf-8`, attachment ve no-store kullanılır. `Content-Length`, `X-CSV-Bytes`, SHA-256, profil, şirket, rapor, tarih, boyut ve içerik kimliği başlıkları aynı rapora bağlıdır. Sunucu 64 KiB parçaları backpressure ile yazar; bağlantı kapanınca drain bekleyişi bırakılır ve yanıt kesilir. CSV yanıtı başladıktan sonra arkasına JSON hata eklenmez. Sınırlı dosya üretimi senkrondur; iptal bir CPU preemption garantisi değildir, indirme/istemci veri akışını keser.

İstemci stream'i 16 MiB ile sınırlar; tam uzunluğu, SHA-256'yı, BOM/strict UTF-8'i, quoted CSV grammar'ını, sütun/kayıt türlerini ve her kaydın kapsamını doğrular. JSON/HTML, eksik/bozuk/yanlış kapsamlı 200 dosya sayılmaz. Yalnız doğrulamadan sonra Blob ve native indirme oluşturulur. İptal, gezinme, tarih/şirket/rapor değişimi veya logout eski job'ı abort eder; eski sonuç yeni görünümde dosya başlatamaz. Aynı anda ikinci düğme isteği kapalıdır. Hata/iptal sonrası yeni GET ile tekrar denenebilir. Object URL'ler gecikmeli veya oturum/unload sınırında temizlenir.

## Kabul ayrımı

Final kabul, gerçek UI düğmesinden native download event/saveAs ile indirilen dosyanın bayt/SHA/bağımsız parser içerik eşleşmesini kapsar. Salt formatter, HTTP transport fixture veya kaynak kod incelemesi bunun yerine sunulmaz. Büyük streaming/backpressure fixture'ı kullanılırsa bunun mali DB kaydı kanıtı olmadığı açıkça etiketlenir. Test sayıları, final çalıştırma ve açık sınırlar ayrı CSV teslim kaydında bulunur. Chromium native ortam engeli ayrı kalır; aynı başarısız launch tekrar edilmez. Sentetik veri, headless testler ve sahipli geçici dizinler kullanılır; diğer projelere yazılmaz.
