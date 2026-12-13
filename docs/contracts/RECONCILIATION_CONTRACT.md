# Finans Atölyesi 0.7 — mutabakat ve gözden geçirilmiş dönem kapanışı

3 Ekim 2026. Kullanıcı muhasebe ürününün geliştirilmesine devam edilmesini açıkça istedi. Önceki teslimdeki cari/kasa mutabakatı ve dönem kapanışı önerisi bu paketin geliştirici seçimidir; araştırma önerileri kullanıcı kararı veya mevzuat kuralı olarak sunulmaz. Beğenilen 0.6.1 uygulaması ve 4318 önizlemesi korunur. Yeni çalışma `finance-workbench-next` içindedir; gerçek müşteri, banka bağlantısı, e-belge, dış hesap, ücretli hizmet veya üretim dağıtımı açılmaz.

## Kapsam ve mali anlam

- Cari ve kasa/banka için açıkça seçilen tarih sonundaki defter ile elle girilen sentetik karşı taraf beyanı karşılaştırılır. Her iki türde işaret `borç − alacak` yönündedir; müşteri/tedarikçi veya banka tarafına göre sessiz ters işaret uygulanmaz.
- Beyan kesin ondalık metindir; ayrı signed-cent parser kullanılır. Negatif ve sıfır desteklenir, `-0` kanonik sıfıra döner. Virgül, exponent, ek hassasiyet ve kontrol karakteri reddedilir. Mevcut mali ödeme/belge kurallarının pozitif tutar denetimleri değiştirilmez.
- Defter toplamı ve fark BigInt ile hesaplanır. Kaynak vektörü tüm ilgili fiş/satır kimliklerini, kesin tutarları ve kaynak bağlarını içerir. Tutar eşitliğini koruyan iki yeni hareket de görüntüyü eskitebilir. Tarih kesimi sonrasındaki ilgisiz hareket görüntüyü eskitemez.
- Mutabakat mali fiş oluşturmaz, geçmiş kaydı değiştirmez ve banka/karşı taraf onayı iddiası değildir. Kullanıcı beyanı bir yerel kontrol kaydıdır.

## Değişmez kaynaklar ve durum

Şema v5 kayıtları değiştirilmeden kayıtlı v6 migration uygulanır. Dört yeni değişmez kaynak tablosu kullanılır: şirketin eski fişleri/kapalı dönemleri ve audit kesimini sabitleyen foundation; mutabakat yaratma görüntüsü; onay/iptal olayları; kapanış gözden geçirme görüntüsü. Mutable yeni durum tablosu gerekmez; durum değişmez olaylardan türetilir.

Yaratma `created` (arayüzde Açık), onay `confirmed`, gerekçeli iptal `void` durumuna gider. Onay yalnız fark sıfır ve güncel aynı kapsam kaynak görüntüsü eşitse verilir. İptal terminaldir; iptal edilmiş kaynak sessiz düzeltilmez. Aynı hedef/tarih için yeni kaynak gerekiyorsa önce önceki aktif kayıt gerekçesiyle iptal edilir. Kapalı dönem için yaratma/onay/iptal reddedilir; kapanışın dayandığı kanıt sonradan değiştirilemez.

Kaynak görüntüsü o komutun audit sırası öncesindeki fiş bütçesiyle tekrar üretilebilir olmalıdır. Yeni geçmiş tarihli fiş bugünkü currentness durumunu `stale` yapar; eski görüntünün tarihsel doğruluğunu bozmaz. Yalnız JSON/hash eşitliği kaynak tamlığı kanıtı sayılmaz. Foundation, olaylar, audit, outbox, receipt, fiş ve dönem bağları açılış, migration, verifyAll ve yedek/geri yükleme kontrollerine dahildir. Bozuk kayıt otomatik onarılmaz.

## HTTP ve çekirdek sözleşmesi

Mevcut localhost/Host/Origin, HttpOnly oturum, CSRF ve Idempotency-Key denetimleri sürer. URL şirketi/hedefi gövdeyle değiştirilemez; tekrar eden/bilinmeyen alanlar reddedilir. Komutlar `BEGIN IMMEDIATE` içinde taze kullanıcı, rol ve şirket üyeliğini cached cevaptan önce denetler. Başarısız komut kısmi kayıt bırakmaz.

| Yol / çekirdek kaynak veya komut | Girdi / amaç |
|---|---|
| GET `reconciliation-preview` | `kind=party|cash`, `targetId`, `asOf`; kaynak defter, kesin bakiye, `sourceDigest` ve `sourceSnapshot` nesnesi |
| GET `reconciliations`, GET `reconciliations/:id` | Mevcut iş akışı durumu, kayıt tarihi, sabit görüntü ve güncel kaynakla karşılaştırma |
| POST `reconciliations` / `reconciliation.create` | `{kind,targetId,asOf,declaredBalance,reason,expectedSnapshot}`; preview `sourceDigest` bağlanır |
| POST `reconciliations/:id/confirm` / `reconciliation.confirm` | `{id,reason,expectedSnapshot}`; sabit `sourceDigest`, sıfır fark ve taze kaynak |
| POST `reconciliations/:id/void` / `reconciliation.void` | `{id,reason}`; gerekçeli terminal iptal |
| GET `periods/:id/readiness` / `period-readiness` | `{id}`; dönem sonu kapsamı, `requirements`, `blockers`, `ready` ve `snapshotId` |
| POST `periods/:id/review-close` / `period.review-close` | `{id,reason,expectedSnapshot}`; yönetici, taze hazırlık ve atomik kapanış |

Güncel mutabakat iş akışı durumu finansal tarih kesimindeki geçmiş durum gibi sunulmaz. Mutabakatın kendi `asOf` tarihi vardır; arayüzde genel geçmiş mali görünüm seçiliyken komutlar kapalıdır. Dönem hazırlığı her zaman seçilen dönemin son tarihini kullanır.

## Dönem kapanışı

Dönem sonuna kadar herhangi bir posted fiş satırı olan her cari ve kasa boyutu için tam dönem sonu tarihli, sıfır farkla onaylanmış ve kaynakları güncel bir mutabakat gerekir. Net bakiyesi sıfır olan veya geçmiş dönemden devreden boyutlar atlanmaz. Açık siparişler ve tahsilat bekleyen faturalar bilgi olarak gösterilir; tek başına kapanış engeli yapılmaz. Bütünlük ve defter dengesi kontrolleri zorunludur. Hazırlık görüntüsü mali kaynakları, mutabakat durumlarını ve dönem kimliğini kapsar.

Yeni `period.review-close` iki ayrı yetki kapısında da yalnız yöneticiye açıktır. Gerekçe ve hazırlık görüntüsü zorunludur. Seçimden sonra kaynak veya mutabakat durumu değişmişse yeni görüntü görülmeden kapanış yapılamaz. Görüntü, audit/outbox/receipt, dönem güncellemesi ve kapanış kaynağı tek transaction içindedir.

Eski `period.close` yeni anahtarla kapanış yapamaz (`REVIEW_REQUIRED`). Yalnız gerçekten v6 öncesinde yaratılmış aynı anahtar/içerik makbuzları taze yetki denetiminden sonra tarihsel cevap olarak dönebilir. Legacy kapalı dönemler migration foundation ile ayrılır; v6 sonrası her yeni kapalı dönem gözden geçirilmiş kapanış kaynağına sahip olmalıdır. Böylece eski endpoint yeni denetimi atlayamaz.

## Kabul ve teslim

Kesin tutar/işaret, kaynak değiştiren sıfır net hareket, kesim öncesi/sonrası ters kayıt, stale/onay/iptal, aynı anahtar/farklı içerik, yarış/rollback, rol/şirket ayrımı, eski kapatma yolu, migration bozulma/geri alma ve backup/restore doğrulanacaktır. Bunlar henüz gerçek sonuç sayıları değildir; çalıştırılmış sonuçlar ayrı teslim kaydına yazılır.

