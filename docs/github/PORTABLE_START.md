# PRIVATE kaynak ve güvenli devam

0.12.4 güvenli başlangıç adayıdır; mevcut kurulumu veya veri profilini güncellemez. Kaynak dışında runtime, SQLite, auth state, browser profile, log/dump ve kişisel medya yoktur. Sıfır npm bağımlılığı ve Windows/kararlı Node>=24.15.0<25 ile koordine edilmiş seri doğrulama gerekir.

node tools/verify-windows.mjs offline npm-ci, syntax ve tam regresyonu denetler. Gerçek kullanıcı verisi seçilmez. Eşikler4GiB /start<50 CPU /hard>=75 CPU'dur. Önceki kabul kayıtları tarihsel; güncel sonuç transfer/CURRENT_ACCEPTANCE.json ile bound edilmelidir. Hazır workflow manuel çalışır; GitHub CI başarısı veya ücretli hizmet etkinliği iddia edilmez.

Normal npm start, etkin hesabı olmayan profilde FIRST_SETUP_REQUIRED/77 ile durur. Bu adayda girişsiz ilk yönetici kurulum ekranı yoktur. Bilinmeyen credential ile hazır başarı verilmez. Var olan etkin kullanıcı ve tüm iş kayıtları yeniden seed edilmez. Mevcut gerçek profile yönlendirme ve kurulu uygulama değişikliği ayrı yetkilendirme ister; bu paketi Desktop kurulumu üzerine çıkarmayın.

Test örnekleri test/support ve tarihsel golden modüllerde açıkça test-only olarak sınıflandırılır. Normal src/public giriş yolu sabit parola içermez ve test adaptörlerini import etmez. Sabit test-only örnekler credential aktarım kontrolünü geçersiz kılmaz; bilinmeyen token/secret veya normal yolda etkin default bulunursa aktarım durmalıdır.

Üç yıl devir A/B seçimi, logo izni ve seçilmemiş araştırma önerileri kullanıcı kararı değildir. Eski native tanılama kaynakları kabul edilmemiştir; bu dar güvenlik değişikliği onların C0000409/UI/ilk kurulum eksiklerini kapatmaz. Kaynak aktarımı PRIVATE olarak merkezi görevde yapılır; repo oluşturma/push bu Windows görevinde yapılmadı. Açık kaynak lisansı seçilmez, runtime ve isteğe bağlı browser binary'leri paketlenmez.
