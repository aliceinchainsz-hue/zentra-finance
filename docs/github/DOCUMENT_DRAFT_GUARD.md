# Kesinleşmemiş belgeyi koruma

Yeni belge alanlarında veya satırlarında değişiklik varsa belge sekmesi, ana
menü, Yenile ve şirket seçimi bilgileri silmeden önce onay ister. İptal mevcut
formu, satır sırasını ve ham değerleri korur; şirket değişikliği de iptal olur.
Silerek devam etmek hedef görünümü açar. Yeniden açılan form normal yerel takvim
günüyle ve tek boş satırla başlar; taslak kendiliğinden geri yüklenmez.

Gönderme başlar başlamaz yalnız belge formunun alanları ve satır düğmeleri
kilitlenir. Yanıt beklenirken ikinci gönderme ve formu değiştiren uygulama içi
gezinme engellenir. Doğrulanmış başarı yalnız aynı form, gönderme girişimi,
oturum/şirket/görünüm ve gönderilmiş değerler için belge listesi ile ayrıntıyı
açar. Gecikmiş eski yanıt yeni formu temizleyemez. Hata veya belirsiz yanıt
alanları yeniden açar; aynı değerlerle açıkça tekrar göndermek mevcut işlem
anahtarını kullanır. Uygulama hiçbir mali komutu kendiliğinden tekrar göndermez.

Koruma sadece açık sayfanın belleğindedir. Taslak veya komut gövdesi disk,
localStorage veya sessionStorage'a yazılmaz. Mevcut `finance-pending-v1`
hash/anahtar yapısı ve sunucunun idempotency denetimi değişmez. Çıkış ve oturum
sona ermesi eski formu hemen kaldırır; önceki kullanıcı/şirketin değerleri yeni
oturuma taşınmaz. Tarihler, kesin ondalık hesap, DATE_ORDER, muhasebe kayıtları,
audit, geçmiş ve şema 8 değiştirilmez.

Tarayıcı geri gitme veya yeniden yükleme sırasında kirli belge için standart
`beforeunload` koruması istenir. Tarayıcı kullanıcı etkileşimi ve kendi politikası
nedeniyle bunu göstermeyebilir; bütün cihazlarda sekme kapatma garantisi
değildir. Sunucuya gönderilmiş işlem, gezinme kararıyla iptal edilmiş sayılmaz.

Önceki sürümün gerçek statik Chromium koşusu iki sorunu gözledi: iki satırın
sekme değişiminde tek boş satıra düşmesi ve bekleyen form yeniden yaratılınca
aynı gövde/anahtarla ikinci POST gönderilmesi. Bu, iki muhasebe kaydı oluştuğu
iddiası değildir. Yeni ayrı hesapsız test ve eski on dosyalık seçimin sonuçları,
son commit üzerinde gerçek statik/sentetik tarayıcı kanıtı ve bağımsız inceleme
ayrı kabul kayıtlarına bağlanır; eski sonuçlar taze PASS olarak kullanılmaz.
Gerçek hesap/auth/service/DB, geniş 65 dosya, Windows/kurulu uygulama, genel OS
süreç ağacı ve gerçek mali veri kabulü bu kapsamın dışındadır.
