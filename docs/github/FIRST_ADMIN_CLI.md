# Yerel ilk yönetici kaynak akışı

Bu kaynak paketi yalnız açıkça seçilen **yeni ve gerçekten boş** bir yerel
profilde ilk yönetici kurulumunu sağlar. Normal başlangıç hesap üretmez.
HTTP kurulum endpoint'i, kalıcı bootstrap anahtarı, demo credential,
mevcut hesap sıfırlama veya OS izinlerini değiştirme adımı yoktur.
0.12.4 güvenli başlangıç notundaki ilk-admin eksikliği bu ayrı kaynak akışıyla
giderilir; eski aktarım ve kabul kayıtları tarihsel kanıt olarak korunur.

## Kullanıcının gerçek kurulum adımı

Gerçek profil veya hesap üzerinde bu geliştirme kapsamında kurulum yapılmadı.
Kullanıcı, gerçek kurulum için kaynak adayını ayrı dizine aldıktan ve hedef
profilin yerel sahipliğini doğruladıktan sonra işlemi kendisi açıkça başlatır:

~~~powershell
npm run setup:first-admin -- --profile "C:\kullaniciya-ait-ozel-dizin\yeni-finance-profili"
~~~

Node >=24.15.0 <25 ve yerel etkileşimli terminal gerekir. Hedef dizin henüz
bulunmamalıdır; üst dizin önceden var olmalı ve mevcut kullanıcıya ait özel
erişim taşımalıdır. Windows'ta ACL yalnız okunur; sahip mevcut kullanıcı
olmalıdır, izin veren principals yalnız mevcut kullanıcı, SYSTEM veya
Administrators olabilir. Doğrulama başarısızsa işlem kapanır; kaynak ACL'yi
düzeltmez veya hak yükseltmez. Gerçek Windows ACL/native kabulü hâlâ açıktır.
POSIX'te kullanıcı sahipliği ve grup/diğer erişimin kapalı olması denetlenir.
Sembolik bağlantı ve mevcut hedefler reddedilir.

Kullanıcı adı, görünen ad, parola ve parola tekrarı terminalde yankılanmadan
girilir. Parola argv veya ortam değişkeninden alınmaz. Mevcut yerel kullanıcı
adı ve scrypt politikası korunur: parola 10–128 karakter, kontrol karakteri
ve bozuk Unicode yok; baştaki/sondaki boşluklar kırpılmaz. İptal veya giriş
hatası, profil oluşturulmadan kapanır. JavaScript belleği için güvenli
sıfırlama garantisi verilmez.

Kurulum yalnız bir yerel tenant ve etkin admin oluşturur. Şirket, üyelik,
finans belgesi, yevmiye, yıl devri veya dış hesap üretmez. Ardından aynı
veritabanı normal uygulamada açıkça seçilir:

~~~powershell
$env:FINANCE_DB = "C:\kullaniciya-ait-ozel-dizin\yeni-finance-profili\finance.sqlite"
npm start
~~~

Normal giriş ekranında kullanıcının kendi belirlediği credential'larla
giriş yapılır. Şirketsiz admin mevcut Kullanıcı ve şirket erişimi ekranına
gider ve **İlk şirketinizi oluşturun** formunu görür. Açık şirket oluşturma
işlemi mevcut şirket/üyelik/dönem akışını kullanır; otomatik şirket açılmaz.
Yıl devri A/A/A seçimi kullanıcı yanıtını bekler ve bu pakete dahil değildir.

## Kesinleşme ve tekrar sınırı

Kullanıcı girişi ve scrypt hesaplaması writer transaction dışında yapılır.
Sahiplik ve mevcut şemanın bütün uygulama tablolarının boşluğu
`BEGIN IMMEDIATE` altında tekrar denetlenir. Pasif hesap, yetim tenant,
iş/audit kaydı veya bozuk şema bulunan profil kurulum için boş sayılmaz.
Yazımlar, audit, erişim baseline'ı ve son bütünlük denetimi tek transaction
ile kesinleşir; ara hata tüm kurulum satırlarını geri alır.

Yeni dizin yalnız bir kurulum tarafından oluşturulabilir. Var olan hedef
asla açılıp onarılmaz, silinmez veya sıfırlanmaz. Başarısız kurulumdan kalmış
yeni dizin de otomatik tekrar kurulmaz; kullanıcı ayrıca incelemelidir.
Kilitli DB güvenli hata verir. Kesinleşen oturum kapanır, aynı veya farklı
alanlarla tekrar admin yaratamaz. Commit sonrası terminal yanıtı kaybolursa
çıkış 74 ve belirsiz sonuç bildirilir; kurulum tekrar açılmaz. Başarı mesajı
olmaması işlemin geri alındığı anlamına gelmez.

Audit yalnız teknik kimlikler, rol ve işlemin yerel kaynağını tutar.
Kullanıcı adı, görünen ad, parola, salt ve hash CLI çıktısı/audit payload'ı
ve hata mesajlarına yazılmaz. Mevcut özel kullanıcı tablosu ve dahili erişim
baseline'ı mevcut credential doğrulama mimarisini korur. Ham storage hatası
ve cause dışarı verilmez.

## Doğrulamanın kapsamı

Yeni ilk-admin testleri yalnız bellek veya koşucunun sahip olduğu geçici
sentetik profilleri kullanır; credential'lar koşu sırasında üretilir.
Yeni CLI için gerçek Linux PTY ve şirketsiz admin için gerçek yerel HTTP /
Chromium kontrolleri kaynak davranışını sınar. Eski `test:account-free`
kapsamı değişmez ve yeni hesaplı sentetik testlerden ayrı raporlanır.
Güncel test sayıları, frozen commit/tree ve bağımsız inceleme harici özel
kanıt paketine bağlanır; bu belge kendi başına PASS kaydı değildir.

Gerçek Windows ACL, Windows paket/native açılış, kullanıcı ekranı ve gerçek
profil kurulumu ayrıca kullanıcıya ait açık kabul adımlarıdır. Bulut
sonuçları bu adımların geçtiği anlamına gelmez. Gerçek profile migration,
rol/parola değişikliği, main/merge/deployment veya provider bağlantısı yoktur.
