# CSV çift tıklama ve iptal sözleşmesi — 8 Ekim 2026

Gerçek tarayıcı çift tıklamasında ilk tık CSV indirmesini başlatıyordu; İptal et
kontrolü görünür olunca CSV indir düğmesi kayıyor, ikinci gerçek tık İptal et
kontrolüne geliyordu. Kaynak öncesi iz iki trusted click'i ve gerçek
AbortController çağrısını gösterir. `public/styles.css` içindeki tek kural,
kontroller için iki sabit grid sütunu ayırır. Gizli İptal et kontrolü gizli
kalır; indirme düğmesinin tıklanabilir alanı işlem sırasında yer değiştirmez.
Backend, mali hesap, yetki, SHA doğrulaması ve dosya yayınlama kodu değişmez.

Önceki CSV FAIL bundan ayrı bir test sözleşmesi sorunuydu. Test, client
headers alıp duraklatıldığında response.finish'in her zaman 0 olmasını
bekliyordu. 4000 satırlı wire fixture o sırada bütünüyle OS tamponlarına
teslim edilebilir. Node [ServerResponse finish tanımı](https://nodejs.org/docs/latest-v24.x/api/http.html#event-finish_2)
bu olayı OS teslimi olarak tanımlar; client'ın dosyayı aldığını veya
kaydettiğini kanıtlamaz. Önceki tek kullanıcı makbuzunda hem aday hem base
üretim kaynaklarıyla görülen finish1/expected0 FAIL tarihsel olarak korunur.

`test/csv.test.mjs` artık gerçek Node write(false) sonrası gerçek drain
bildirimini test içinde tutar. Client headers alır, bekleyen writer'ın finish
olmadığı doğrulanır ve yalnız sahip olunan client bağlantısı kapatılır.
Close sonrası writer'ın drain listener'ı kaldırılır, yazım ilerlemez;
fixture observer dışında listener kalmaz. Wire satırları mali scale kabulü
değildir. 4000 satır ve üretim 100000 source-row / 16MiB eşikleri değişmez;
ön-header 413, snapshot/REPORT_CHANGED ve yetki kontrolleri korunur.

Negatif kontrol production dosyasını yazmadan Node load hook'unda yalnız
pending drain wait'in close subscription'ını kaldırır. Native exit1, aynı
listener assertion'ında `2 !== 1` FAIL verir; iki EOF ve doğal close kaydedilir.
Normal kaynak aynı kontrollü iptal testinde PASS verir. Bu negatif koşu
beklenen kanıttır; normal kaynak regresyonuna başarısız vaka eklenmez.

`test/csv-abort-browser.mjs` gerçek source HTTP, native Chromium input,
WebCrypto SHA ve native download/saveAs kullanır. HTTP cevabı veya gövdesi
uydurulmaz. Test hook'u yalnız zaten hesaplanmış native digest sonucunun
CSV okuyucuya teslimini tutar; normal kodun iptal/sahiplik sınırı sınanır.
Dört Linux source kontrolü PASS:

- 1440px ve 390px çift tıklamada düğme alanı sabit, bir yetkili GET; açık
  iptal sonrası Blob/download/yeni dosya yok. OS finish bu iki koşuda da 1.
- Taze tekrar bir yeni GET ve bir gerçek dosya oluşturur. Bağımsız CSV parser,
  byte sayısı, SHA256, şirket/snapshot ve borç/alacak toplamları uyuşur.
- Gerçek Browser Back uygulamanın beforeunload iptalini çalıştırır; Forward
  veya varsa bekletilmiş cache doğrulaması geç dosya yayımlamaz.

Son aynı kaynakta 187 JavaScript syntax kontrolü PASS; CSV odaklı
19/19 test PASS. 85 unit dosyasının beş seri grubu 690 çalıştırılmış Node vakası
sayar: 690 PASS / 0 FAIL / 0 TAP SKIP. `^real Windows ` filtresi
yalnız iki native launcher gövdesini kapsam dışı bırakır; Node bunları TAP
toplamında saymaz. İki native vaka UNRUN/BLOCKED; taşınabilir 690
vakanın tamamı PASS. Bu beş
seri grubun kaynağı aynıdır; tek komut `npm test` veya Windows kabulü iddiası
yoktur. Önceki beş single-user browser kontrolü tarihsel kanıttır; bu görevde
yeniden çalıştırılmadı.

Node24.19.0 / Linux / mevcut upstream Chromium151.0.7922.173 ve mevcut dış
Playwright runtime kullanıldı; paket kurulmadı. Chromium process sandbox
false, gerçek cihaz/Windows/kurulu ürün/OS-input kabulü false kalır. Mevcut
koşucu en az4GiB RAM, start CPU<50, hard CPU<75 ve komut başına120s limitini
korur. Pozitif koşular doğal native0/null signal, iki EOF ve close verir.
Direct-child cleanup kanıtı vardır; genel OS süreç ağacı kanıtı yoktur.

