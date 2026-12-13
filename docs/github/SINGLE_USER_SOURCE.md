# Tek kullanıcı kaynak adayı — 8 Ekim 2026

Normal `npm start` / `startLocal` tam bir etkin yerel hesabı kabul eder. Etkin
hesapsız profil önceki FIRST_SETUP_REQUIRED / çıkış77 sonucunu korur. Birden
fazla etkin hesap varsa SINGLE_USER_PROFILE_CONFLICT / çıkış78 ile kendi
sunucusunu kapatır. Hesap seçmez, silmez, pasifleştirmez veya parola sıfırlamaz.
Bu davranış önceki çok etkin hesaplı profil başlangıcından farklıdır; mevcut
profilin tek kullanıcıya dönüştürülmesi bu paketin bir işlemi değildir.

Tek kullanıcı modunda yeni kullanıcı, rol/aktiflik değiştirme ve başka
hesabın parola/oturum işlemleri backend tarafından reddedilir. Kontrol mevcut
writer transaction içinde, eski idempotency makbuzu okunmadan yapılır. Kendi
şirket üyeliği ve Hesabım parola/oturum işlemleri açıktır. Her auth/işlem
kontrolü etkin hesap sayısını taze okur; ikinci bağlantının oluşturduğu etkin
hesap eski oturumu veya önceden verilmiş mali makbuzu yetki kaynağı yapamaz.
Parola kanıtı, oturum revizyonu, CSRF, rol ve şirket üyeliği sınırları korunur.

Şirket erişimim ekranı yalnız kendi hesabını gösterir; ilk şirket oluşturma,
kendi şirket üyeliği ve Hesabım akışları korunur. Kullanıcı oluşturma ve rol
düzenleme kontrolleri gösterilmez. Login/session DTO'sunda yalnız bu mod için
tam `userMode: single-user` alanı vardır; bilinmeyen mod/ek alan kabul edilmez.
Mali tutar, stok maliyeti, ters kayıt, audit, kaynak doğrulaması, backup/restore
ve şema8 değişmez. Tek kullanıcı birden fazla şirket üyeliğine engel değildir.

Bu kaynak konfigürasyonu normal başlatmada sabittir; HTTP, form veya environment
mod anahtarı yoktur. Alt düzey `FinanceService` ve `createApp` varsayılanları,
eski yönetilen kullanıcı kaynakları ve sentetik regresyonlar için korunur.
Doğrudan factory kullanan güvenilir geliştirici tek kullanıcı sınırını açık
`{singleUser:true}` ile seçmelidir. Normal başlatma factory'ye bunu her zaman
verir; dış `startLocal` seçenekleri bu sınırı kaldıramaz. Çok kullanıcı desteği
olan kaynak geçmişinin silindiği veya bütün factory kullanımlarının tek
kullanıcıya çevrildiği iddia edilmez.

Yedi yeni SQLite/HTTP/DTO vakası; ilk yönetici, startup, access, mali işlem ve
rollback regresyonları ile gerçek Linux/upstream Chromium akışı özel makbuza
bağlanır. Testler yalnız task-owned UUID Temp/bellek profilleri ve sentetik
credential kullanır; gerçek hesap/profil açılmaz. Browser check mevcut dış
Playwright runtime'ını kullanır, bağımlılık kurulumu yapmaz; Linux Chromium
process sandbox false'dur. Gerçek Windows launcher/kurulu uygulama/OS input
ve uzun soak kabulü değildir. Kaynak paketi kurulu uygulamaya uygulanmadı.

Son kaynakta syntax ve beş gerçek browser kontrolü PASS. Beş seri regresyon
grubu ve son iki düzeltilmiş fixture dosyasının kanıtı birlikte 690 taşınabilir
vaka:689PASS/1FAIL verir. Bu birleşik, dosya bazında son geçerli kanıttır;
tek bir başarılı `npm test` değildir. CSV iptalinde response.finish1/expected0
FAIL açık kaldı. Aynı değişmemiş CSV testi, base üretim service/access/server
baytları private load hook ile kullanıldığında da aynı assertion ile FAIL
verdi. CSV writer/test/eşik değiştirilmedi; tek kullanıcı değişikliğinin neden
olduğu kanıtlanmadı. İlk tüm hatalar ve doğal native exit/EOF kayıtları korunur.

Launcher fixture'ında yalnız sahip olunan alt dizinler açıkça hazırlandı;
multiuser worker mevcut parent fixtureRootProof'u constructor öncesinde adopt
eder. Fiziksel fixture sınırı gevşetilmedi. Bu iki dosyada13 taşınabilir vaka
PASS. İlk ad filtreleri iki Windows platform assertion'ını dışarıda bırakmadı;
bu hatalar kayıtta korunur. Son `--test-skip-pattern="real Windows"` seçim
kanıtı hiçbir native vaka çalıştırmaz; Node'un tek file-loader placeholder
PASS'i Windows kabulü değildir. İki gerçek Windows vaka BLOCKED kalır.

