# 0.4.0 tedarikçi iadesi ve kaynak bağlı kasa iadesi sözleşmesi

Paketleme notu: Bu küçük teslimde çıkarılan raw/geçmiş kanıt bağlantıları kanıt arşivi indeksine yönlendirilmiştir. Özgün belge ve kanıtlar tam eski arşivde korunur; bu düzenleme yalnız staging kopyasına uygulanmıştır.

2026-10-03. Kullanıcı 0.3.0 kabulünü koruyarak tedarikçi iadesi ve kaynağa bağlı nakit geri ödeme **kayıtlarını** tamamlamayı yetkilendirdi. Bunlar sentetik yerel muhasebe olaylarıdır; gerçek para transferi, banka/ödeme API'si, müşteri işlemi veya resmi belge gönderimi yoktur. Araştırma ayrımı ve 14 kabul senaryosu önerileri kullanıcı kararı saymaz. Aşağıdaki iş/maliyet/vergi kuralları geliştirici taslağıdır. Takvim garantisi verilmez.

Önceki0.3 ZIP,112/26/4 ve16CSV kanıtları değişmez;56 seçilmiş dosya dondurulmuş manifestte korunur. Başlangıç bağımsız kritik incelemede yeni doğrulanmış kritik kusur0'dır. Bu inceleme yeni sürümün uygulama kabulü değildir.

## Tedarikçi iadesinin üç mali temeli

Fiziksel iade yalnız aynı şirketin etkin **alış kabulü satırına** bağlıdır. Kaynak kabul/fatura/ürün/miktar izleri korunur. Kaynak kabulün henüz iade edilmemiş miktarı ve mevcut fiziksel stok aşılamaz. Kabul veya iade kayıtları silinmez; son etkin hareket kuralıyla yeni tersler oluşur. Tedarikçi iadesi eski alış faturasını veya ödemesini teknik olarak ters çevirmez. İade edilen miktar kaynak faturanın kabul bütçesini yeniden açmaz.

| Kesin alan | Taslak hesap |
|---|---|
| M: güncel fiziksel çıkış maliyeti | Hareketten önceki stok havuzunun MWA payı; bütün miktar çıkarsa kalan stok değerinin tamamı. |
| C: `originalReceiptCost` | Kaynak kabulün orijinal maliyetinin kümülatif iade miktarı payı. Bugünkü alış fiyatına veya yuvarlanmış birim maliyete göre değil. |
| N/T: ticari net/vergi kredisi | Kaynak fatura satırının tüm kabullerinden gelen toplam etkin tedarikçi iadesi üzerinden kümülatif orijinal net/vergi tahsisi. |
| V: `valuationVariance` | M−C; pozitifse taslak689 gider borcu, negatifse689 alacağı. |
| R: `allocationResidual` | C−N;159 hesabında açık tahsis kalıntısı. C=N varsayılmaz. |

Tek atomik journal iki bileşeni birlikte kaydeder: fiziksel etki153 alacakM /159 borçC ve689 işaretliM−C; ticari etki320 borçN+T /191 alacakT /159 alacakN. Aynı miktar ikinci kez giderleştirilmez veya vergilendirilmez. Örnek689 **Stok iade değerleme farkı** hesabı mevzuat/standart uyumu iddiası değildir. Para/miktar BigInt; miktar3, fiyat4, değer2 hane, half-up; kaynak başına son parça kalan kuruşu kapatır. Saklanan tekil miktar/değer int64 sınırındadır, rapor toplamları Number'a dönüştürülmez.

159 artık yalnız kabul bekleyen tutar diye etiketlenmez: `purchaseClearing = pendingReceiptValue + returnAllocationResidual`. Rapor bu iki bileşeni ve689 değerleme farkını ayrı gösterir. Tam kaynak kabul/iade kapanışında tahsis kalıntısı sıfırlanır. Faturalanmış satış ve gerçekleşmiş teslim maliyeti ayrı kalır; bekleyen teslimde tamamlanmış brüt kâr iddiası yoktur.

Kritik kuruş kabulü: fatura0.003/net0.01; kabuller0.001/cost0 ve0.002/cost0.01. İkinci kabulden0.001 iade: M0,C0.01,N0,V−0.01,R+0.01. **Maliyet ve ticari kredi0 olsa bile159/689 fişi zorunludur**; nakit iade hakkı0. Sonraki parçalar sonunda miktar/değer/159/689 bütçeleri tam kapanmalıdır. Kesin bütün mali etki0 olan miktar olayı fişsiz olabilir; kaynak fatura fişi ve audit yine zorunludur.

## Kaynak bağlı sentetik nakit iadesi

`refund.post` hem `documentId` hem etkin müşteri/tedarikçi `returnId` ister; bunlar gerçekten aynı kaynak ve şirket olmalıdır. Cari, belge yönü ve journal hesapları sunucu tarafından türetilir. Başka şirket, cari, iade veya kasa hesabına sessiz seçim/fallback yapılmaz.

Kalan tutar iki bağımsız sınırın küçüğüdür: (1) seçilen iadenin ticari toplam kredisi−ona bağlı etkin nakit iadeleri, (2) kaynak faturanın gerçek negatif açık bakiyesinin mutlak değeri. Kredi sadece mevcut borcu azaltmışsa nakit iade oluşmaz. Kısmi/tekrarlı kayıtlar aynı bütçeyi tüketir; pozitif kesin tutar gerekir. Eski tahsilat/ödeme silinmez. Her iki fatura yönünde `outstanding = toplam − etkin orijinal ödemeler − etkin ticari iade kredileri + etkin nakit iadeleri`.

| Kayıt | Yön ve tek mali etki |
|---|---|
| `customer-refund` | Müşteriye sentetik kasa çıkışı:120 borç /100 veya102 alacak. |
| `supplier-refund` | Tedarikçiden sentetik kasa girişi:100 veya102 borç /320 alacak. |

Nakit iade miktar, KDV, satış veya stok maliyetini tekrar değiştirmez. Müşteri nakit iadesi ve tedarikçi nakit iadesinin tersi çıkıştır; seçilen kasanın güncel kullanılabilir bakiyesini aşamaz. Bu yeni kural eski modüllerin bütün işlemlerinde genel bir overdraft yasağı uygulandığı iddiası değildir. UI açıkça yerel kayıt olduğunu söyler; banka transferi veya gerçek ödeme gönderildiği izlenimi vermez.

## Bağımlılık, tarih ve değişmezlik

Etkin nakit iade varken aynı faturanın kaynak ticari iadesi, tahsilat/ödemesi ve faturası ters çevrilemez. Önce nakit iadeler terslenir. Nakit iadenin tersi aynı fatura **ve** aynı kasa hesabının son etkin nakit iade kaydı olmalıdır. Ters fiş exact inverse'dür; orijinal kayıt ve kaynak bağları korunur. Tedarikçiye fiziksel iade tersi ayrıca her ürünün son etkin stok hareketi olmalıdır. Bağlı tedarikçi iadesi alış kabulünün tersini engeller. Teknik ters ile ticari iade ayrı tutulur.

Yeni kayıt/ters tarihi kaynak iade, bütün ilgili fatura ödeme/iade/nakit iade ve ters tarihleri ile seçilen kasanın son posted journal tarihinden önce olamaz. Böylece gelecekteki kasa girişi geçmiş iade için kullanılamaz. Nakit iade geçmişi olan kasada sonraki normal ödeme/transfer tarihleri de son nakit iade/ters tarihinden önce olamaz; bu geçmişi olmayan eski akış davranışı korunur. Kapalı dönem fiziksel miktar ve fişli/fişsiz bütün olayları engeller. Geri maliyetleme ve eski kaydın sessiz onarımı yoktur.

Rol ve şirket üyeliği her komutta transaction içinde idempotency replay'den önce yeniden denetlenir. Aynı key+body aynı sonucu, farklı body ret üretir. Bütçe/yarış kontrolü, stok/cari/kasa, journal, idempotency, audit ve outbox tek `BEGIN IMMEDIATE` içindedir. Başarısız komut kısmi kayıt bırakmaz. Etkin hareket/refund hesapları `asOf` finans tarihi ve ters tarihini birlikte kullanır; sonraki ters geçmiş bakiyeye sızmaz.

## API ve çıktı alanları

Şirket yolları `/api/companies/:c`; mevcut oturum/CSRF/Host/Origin ve viewer/admin/accountant ayrımı geçerlidir.

- `POST /supplier-returns`: `{receiptId,number,date,reason,lines:[{receiptLineId,quantity}]}` → `stock.supplier-return.post`.
- `POST /refunds`: `{documentId,returnId,cashAccountId,number,date,amount,reason}` → `refund.post`; kind çağıran tarafından seçilmez.
- `POST /refunds/:id/reverse`: `{date,reason}` → `refund.reverse`.
- `GET /refunds`, `GET /refunds/:id?asOf=...`: kaynak belge/iade, orijinal/iade/ters fiş ve tarih kapsamlı detay.
- Mevcut stok listesi/detail/defter yeni `supplier-return` türünü, `receiptId`, satır `receiptLineId`, `originalReceiptCost`, `valuationVariance`, `allocationResidual` alanlarını içerir. Eski türlerde bu üç yeni parasal alan0'dır. Ters satırda özgün kabul payı/farklar işaretli tersidir; başlıktaki özgün maliyet izi mutlak maliyettir.
- Belge/iadeler kalan kaynak kredisini, etkin nakit iadeyi, müşteri kredisi veya tedarikçiden alacağı ayrı gösterir. Kaynak journal kimlikleri0 maliyetli olaylarda da korunur.

Mizan/cari/kasa CSV'lerinde yeni `stock-movement`, `refund`, `refund-reversal` kaynakları ve journal kimlikleri atlanmaz. Yeni stok CSV **FA-STOCK-CSV-2**, daima44 sütundur: önceki39 sütun sırası aynen kalır, son5 tam adları **Kaynak Alış Kabul Kimliği**, **Kaynak Alış Kabul Satırı**, **Özgün Alış Kabul Maliyet Payı**, **İade Değerleme Farkı**, **İade Tahsis Kalıntısı**. `KAPSAM` son5 boş, `HAREKET` refs ve işaretli üç kesin2hane değer taşır. Tedarikçi iadelerinde kaynak kabul refleri zorunlu; orijinal müşteri iadesinin teslim refleri korunur. UTF-8 BOM/semicolon/quotedCRLF, TAB formül/büyük kesin sayı,3/2/4scale,16MiB/100000 kayıt, boyut/SHA/snapshot ve tarayıcı indirme öncesi tam profil/chain kontrolü sürer. Eski0.3 dosyası/profile/kanıtı donduruldu; yeni çıktıyla karıştırılmaz. Native Excel import/save-reopen iddia edilmez.

## SQLite ve kabul

SQLite kalır. Kayıtlı v2→v3 geçişinde tam v2 şeması, FK/audit/finans/stok kaynakları ilk yazmadan önce ve writer lock altında doğrulanır. Envanter graph ve göç manifestinin bilinen tanımları tek transaction'da genişletilir; FK denetimi açık, deferred kontrol yalnız kayıtlı atomic rebuild içindir. Satır/kimlik/seq/sqlite_sequence, eskijournal/audit/idem verileri önce/sonra karşılaştırılır; bütün v3 kontrolünden önce COMMIT yoktur. Bilinmeyen/değişmiş şema onarılmaz. Ön küçük FK-ON graph deneyi geçti; bu mali fixture kabulünün yerine geçmez. v1/v2 yedek kaynağı salt okunur kalır, doğrulama sahipli kopyada ve restore yalnız yeni hedefte yapılır.

Tam kaynak doğrulayıcısı tarih sırasını fişin kayıt sırası ve fişsiz olaylarda global komut audit sırasıyla yeniden kurar. Ödeme, stok ve nakit iade kaynaklarının posta/ters audit kaydı tekil olmalı; kimlik, tarih, kesin tutar ve fiş bağları kaynakla eşleşmelidir. Eksik ödeme audit kaydı da kabul edilmez. Eski v1/v2 müşteri iadesinin geçerli ödeme tarihi kuralı korunur; yeni 0.4 DTO'sunun hash zincirindeki `originalReceiptCost` alanı yeni genişletilmiş kaynak politikası için ayırt edicidir. Dosya zamanı karar kaynağı değildir. Yerel dosya sahibinin bütün geçmişi yeniden oluşturmasına karşı dış imzalı noter güvencesi iddia edilmez.

Final kabul: kaynak üstünde otomatik exact/partial/retry/race/role/company/close/reversal/asOf testleri; gerçek UI ve indirilen CSV; yeni stok/nakit iade journal/cari/kasa mutabakatı; migration/restart/backup/restore kaynak değişmezliği. Gerçek sayılar testler tamamlanınca ayrı teslim kaydına yazılacaktır. Bu sözleşme tek başına çalıştırılmış test veya üretim/mevzuat kabulü değildir. Chromium ortam engeli tekrar launch döngüsü veya güvenlik düşürmeyle aşılmayacak; yerel sentetik paketin sınırı korunur.
