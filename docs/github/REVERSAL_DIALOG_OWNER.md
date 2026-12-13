# Ters kayıt penceresinin gönderim sahibi

Satış/alış belgesi ve tahsilat/ödeme için ortak gerekçeli ters kayıt formu,
gönderildiği açık pencere ve form öğesine bağlıdır. Pencere kapatılırsa veya
başka bir ters kayıt formuyla değiştirilirse eski yanıt yeni formu kapatmaz,
gerekçesini silmez, eski başarı penceresini açmaz veya eski hatayı göstermez.
Yeni formun kendi kaydı kullanıcı tarafından ayrıca gönderilir.

Pencereyi kapatmak sunucuya zaten gönderilmiş işlemi geri almaz. Özgün kayıt
sonucu mevcut liste/ayrıntı üzerinden yeniden incelenebilir. Geçerli yanıtın
doğrulanması ve aynı işlem anahtarıyla belirsiz sonucu açıkça tekrar deneme
davranışı korunur. Uygulama kendiliğinden yeni mali POST göndermez. Aynı açık
formun normal başarısı özgün ters yevmiyeyi açmaya devam eder; çift tıklama
tek gönderim olarak kalır.

Koruma yalnız renderer yaşam döngüsüdür. Muhasebe motoru, oturum/yetki,
API/yanıt doğrulaması, idempotency, şema 8, tarih kuralları ve depolama değişmez.
Kaynakta sahte başarı veya gerçek veri işlemi eklenmez.

