# Stok ve kasa iadesi ters kayıt penceresi — 8 Ekim 2026

Stok hareketi ve kaynak bağlı kasa iadesi için gerekçeli ters kayıt gönderimi,
gönderildiği açık pencereye ve aynı form öğesine bağlıdır. Bekleyen formu
kapatıp yeni form açınca eski başarı yeni gerekçeyi silmez, yeni pencereyi
kapatmaz veya eski ayrıntıyı yeniden açmaz. Eski ret yeni ekrana taşınmaz.
Belge/ödeme için önce tamamlanan koruma ayrı tarihli kazanım olarak korunur.

Pencereyi kapatmak sunucuya gönderilmiş ters kaydı geri almaz. Özgün işlem
sonucu mevcut liste ve ayrıntıdan ayrıca kontrol edilir. Aynı açık formdaki
doğrulanmış başarı mevcut ters stok kaynağını veya kasa iadesi ayrıntısını açar.
Çift tıklama tek gönderimdir. Belirsiz yanıt, formu ve özgün işlem anahtarını
korur; tekrar yalnız kullanıcının açık gönderimiyle yapılır.

Bu dilim yalnız renderer yaşam döngüsünü tamamlar. Mali tutar/miktar,
stok maliyeti, kaynak bağlantıları, ters kayıt kuralları, muhasebe politikası,
şema 8, API doğrulaması, audit/idempotency ve hesap/yetki davranışı değişmez.

`node --test --test-concurrency=1 test/reversal-dialog-owner.test.mjs`,
gerçek gönderim işlevini bellek içindeki DOM/taşıma taklitleriyle sınar.
Hesap, service veya DB açmaz. Değişmeyen üst kaynakta altı kusur ve altı
normal kontrol ayrılmıştır; eski sonuç yeni ürün kabulü sayılmaz.

