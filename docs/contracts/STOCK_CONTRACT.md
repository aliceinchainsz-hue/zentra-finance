# Stok ve belge akışı — 0.3.0 uygulama sözleşmesi

Paketleme notu: Bu küçük teslimde çıkarılan raw/geçmiş kanıt bağlantıları kanıt arşivi indeksine yönlendirilmiştir. Özgün belge ve kanıtlar tam eski arşivde korunur; bu düzenleme yalnız staging kopyasına uygulanmıştır.

Bu belge 2026-10-03 tarihli geliştirici kapsam kararıdır. Kullanıcı stok paketinin geliştirilmesini yetkilendirdi; aşağıdaki maliyet yöntemi, hesap eşlemesi ve daraltılmış iş kuralları kullanıcı tarafından seçilmiş sayılmaz. Araştırmanın önerileri ve somut kabul matrisi STOCK_RESEARCH_SCOPE.md içinde ayrı gösterilir. Takvim garantisi yoktur.

## Model ve maliyet taslağı

Her şirketin tek sanal deposu ve değişmez ürün kartları vardır: `code`, `name`, `unit`. Bir fatura satırına isteğe bağlı `productId` bağlanır. Hizmet/gider satırları önceki davranışı korur. Ürün faturasının fiziksel stok etkisi yoktur; ayrı, faturaya bağlı kısmi kabul ve teslim olayları miktar yaratır/tüketir. İade yalnız yeniden satılabilir müşteri malıdır; kaynak satış teslimine bağlıdır. Hasarlı/karantina mal, tedarikçi iadesi, sipariş, rezervasyon, çok depo, lot/seri, üretim, birim dönüşümü ve faturadan önce teslim bu paketin kapsamına dahil değildir.

Miktar üç, fiyat dört, parasal değer iki kesir haneli kesin ondalıktır. Hesap BigInt ile yapılır; DB'de her saklanan miktar/değer int64 sınırındadır. Rapor toplamı JavaScript Number'a dönüştürülmez. Maliyet politikası `STOCK-MWA-HALF-UP-v1`, durum **TASLAK**:

- Alış kabulünün net değeri kaynak fatura satırının kümülatif kabul edilen miktar payından hesaplanır. Son kabul kaynak net tutarının tamamını kapatır.
- Satış teslim maliyeti, teslimden hemen önceki stok değeri × teslim miktarı / mevcut miktarın half-up sonucudur. Önceden yuvarlanmış birim fiyat kullanılmaz; bütün miktar çıkarsa kalan stok değerinin tamamı çıkar.
- İade maliyeti kaynak teslimin orijinal maliyetinin kümülatif iade miktarı payıdır. Ticari net/vergi kredisi aynı fatura satırının **bütün teslimlerinden** gelen toplam etkin iade miktarıyla tahsis edilir. Son parça kaynak tutarı tam kapatır.
- Negatif stok, aşırı kabul/teslim/iade ve geri tarihli maliyet yeniden hesaplaması reddedilir. Finans tarihi kaynak ve bütün ilgili geçmiş stok hareketlerinin son tarihinden önce olamaz; aynı tarihte DB kayıt sırası belirleyicidir.

## Muhasebe ve müşteri kredisi

Örnek hesap planı 153 stok, 159 teslim bekleyen stok alışları, 621 gerçekleşmiş teslim maliyetini ekler. Bu eşleme mevzuat uyumu iddiası değildir.

| Olay | Tek atomik mali etki |
|---|---|
| Ürün alış faturası | Net 159 borç, vergi 191 borç, toplam 320 alacak. Hizmet satırı neti 740'ta kalır. |
| Alış kabulü | 153 borç / 159 alacak; vergi ve tedarikçi borcu tekrar oluşmaz. |
| Satış faturası | Önceki 120 / 600, 391 kaydı. |
| Satış teslimi | 621 borç / 153 alacak; satış ve alacak tekrar oluşmaz. |
| Müşteri iadesi | Orijinal maliyet: 153 borç / 621 alacak. Orijinal ticari pay: 600 ve 391 borç / 120 alacak. Miktar ve iki mali etki aynı transaction'dadır. |

İade eski tahsilatı silmez ve kasadan otomatik ödeme yapmaz. Belgenin `outstanding` değeri orijinal toplam − etkin tahsilatlar − etkin ticari iade kredileridir; negatif değer müşteriye borç/kredidir. `customerCredit` bu negatif değerin pozitif gösterimidir. Yeni tahsilat yalnız pozitif kalan tutarı aşmayabilir. Para iadesi ayrı tasarım ve kaynak eşleme gerektirir; bu sürüm onu otomatik yapmaz.

Faturalanmış net satış ile gerçekleşmiş teslim maliyeti ayrı tarihlerde oluşabilir. Rapordaki fark, teslim bekleyen miktarlar varken tamamlanmış veya eşleşmiş brüt kâr diye adlandırılmaz. Envanter görünümü stok değeri, gerçekleşmiş teslim maliyeti, teslim bekleyen alış tutarı ve kabul/teslim bekleyen miktarları ayrı verir.

## Değişmezlik, tarih, yetki ve ters kayıt

Kaynak fatura/satır/ürün/teslim/iade/yevmiye bağlantıları aynı tenant ve şirkettedir. Komutlar güncel rol/şirket üyeliğini sunucuda denetler. Miktar, maliyet, dengeli fiş, idempotency cevabı, audit ve outbox tek `BEGIN IMMEDIATE` içinde oluşur; hata bütününü geri alır. Aynı key ve içerik önceki sonucu döndürür; aynı key farklı içerikle reddedilir. Kesin sıfır değerli miktar olayının `journalId` alanı null olabilir; orijinal fatura `sourceJournalId` yine zorunludur. Sıfırdan farklı finans etkisi fişsiz olamaz.

Ters kayıt yeni ve değişmez ters hareket/fiş üretir. Kaynak olay etkilenen **her** ürünün son etkin iş hareketi olmalıdır; sıfır maliyetli olaylar bu denetime dahildir. Tamamlanmış ters çiftler son etkin hareket hesabından çıkarılır. Teslime bağlı etkin iade teslim tersini engeller; herhangi etkin stok hareketi kaynak faturanın tersini engeller. İade tersinde hem orijinal maliyet hem ticari kredi geri alınır. Ters tarih bütün ilgili stok geçmişinden önce olamaz. Kapalı dönem bütün miktar olaylarını da engeller. Ürün belgelerinde tahsilat/iade tarihleri karşılıklı son olay sınırlarıyla tutarlı kalır.

`asOf` geçmiş raporu, o finans tarihinde mevcut hareket, ödeme, iade ve ters kayıtları içerir. Sonraki ters kayıt önceki kesitin durum ve bakiyesini değiştirmez. Ürün kartları güncel ana veridir; geçmiş ana veri kataloğu olduğu iddia edilmez. Raporun `snapshotId` değeri indirilecek aynı şirket/ürün/tarih içeriğini bağlar.

## Yerel API

Önceki oturum, CSRF, Origin/Host, rol ve idempotency sözleşmesi [CONTRACT.md](CONTRACT.md) geçerlidir. Şirket `:c` yolları:

| Yol | Gövde / çıktı |
|---|---|
| `POST /api/companies/:c/products` | `{code,name,unit}` → ürün kartı |
| `POST .../stock-receipts` | `{documentId,number,date,lines:[{documentLineId,quantity}]}` |
| `POST .../stock-deliveries` | Aynı kaynak fatura satırı yapısı |
| `POST .../stock-returns` | `{deliveryId,number,date,reason,lines:[{deliveryLineId,quantity}]}` |
| `POST .../stock-movements/:id/reverse` | `{date,reason}` |
| `GET .../products`, `.../stock-movements` | Şirket kapsamlı kart/hareket listeleri |
| `GET .../stock-movements/:id` | Satır, kaynak fatura/teslim, kendi ve kaynak fişi, ters hareket izi |
| `GET .../stock-ledger?productId=...&asOf=...` | Kesin miktar/değer defteri; tarih isteğe bağlı |
| `GET .../inventory-overview?asOf=...` | Envanter ve bekleyen kaynak miktar/tutarları |
| `GET .../stock-ledger/export.csv?productId=...&snapshot=...&asOf=...` | Aşağıdaki CSV; tarih isteğe bağlı, snapshot zorunlu |

Hareket türleri `receipt`, `delivery`, `customer-return`, `reversal`'dır. Defter satırının `id` değeri stok satırı, `movementId`/`sourceId` değeri hareket başlığıdır. `sourceType` `stock-movement`'tır. `documentLineId` ve orijinal `sourceJournalId`, sıfır maliyetli hareketlerde de korunur.

## CSV ve SQLite yükseltmesi

Yeni stok defteri CSV profili `FA-STOCK-CSV-1`, tam 39 sütundur; ortak ilk 13 sütun [CSV_CONTRACT.md](CSV_CONTRACT.md) ile aynıdır. Sonraki sütunlar ürün, maliyet kuralı/taslak durumu, hareket tarihi/türü, hareket ve kaynak fatura/teslim/satır/fiş/ters hareket kimlikleri, miktar ve değer değişimi/sonrası, iade net/vergi kredisi ve son stok miktarı/değeri/birim maliyettir. `KAPSAM` satırında son üç değer bulunur; `HAREKET` satırlarında bulunmaz, toplam iki kez sayılamaz. Miktar 3, tutar 2, birim maliyet 4 haneli ondalık virgüldür. Büyük kesin sayılar `DECIMAL_COMMA_LARGE_EXACT_TEXT_TAB`, riskli metinler TAB korumasıyla yazılır. UTF-8 BOM, noktalı virgül, CRLF, SHA256 ve byte boyu doğrulanır. 16 MiB/100.000 kayıt sınırı ve kaynak satırı ön denetimi vardır. Tarayıcı bütün dosyayı profil/kapsam/bütünlük kontrolünden geçirmeden indirme oluşturmaz. Native Excel içe aktarma/yeniden kaydetme kabulü bu sözleşmeyle iddia edilmez.

DB teknolojisi SQLite kalır. Kayıtlı v1 → v2 yükseltmesi stok tabloları, değişmez fatura ürün bağları ve yükseltme manifesti ekler. Bilinen tam v1 şeması ve finans/audit kaynak tutarlılığı yazan PRAGMA'lardan önce, ardından writer transaction altında tekrar denetlenir. Değiştirilmiş şema veya tutarsız kaynak sessizce onarılmaz; yükseltme atomiktir. Eski fatura, fiş, audit ve idempotency kayıtları korunur. v1 yedeği orijinal dosyayı yükseltmeden salt okunur alınır; finans doğrulaması sahipli geçici kopyada yapılır. Restore yalnız yeni hedefi yükseltir; yedek kaynağı değişmez. Çok sunuculu üretim ve PostgreSQL geçişi bu paketin kapsamı değildir.

Çalışan uygulama, gerçek test sayıları, native dosyalar ve açık riskler sürüm sonunda ayrı teslim kanıtına yazılacaktır. Bu sözleşme tek başına test başarısı belgesi değildir.
