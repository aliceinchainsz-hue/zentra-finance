> **Tarihsel belge / historical record.** Güncel davranışı değil, yazıldığı sürümü anlatır. `transfer/` ve `verify-transfer` atıfları kaldırılmış araçlara aittir; bkz. [TRANSFER_MANIFESTS.md](TRANSFER_MANIFESTS.md). Güncel belgeler: [docs/README.md](../README.md).

> **Tarihsel not / Historical note:** Bu dosya, açık kaynak yayınından önceki iç sürüm notlarının arşividir. Güncel bilgi için [README.md](../../README.md), lisans için [LICENSE](../../LICENSE) (MIT) geçerlidir. İçerikteki "PRIVATE", "lisans seçilmedi" gibi ifadeler tarihseldir.

# Zentra Finance 0.13.1-rc.1 (yerel kaynak adayı)

Yedekleme ve güncelleme notları. Önceki paket bilgileri aşağıda tarihsel olarak korunur.

# Zentra Finance 0.13.0-local.20261020.2 — restore hedef yan dosyası koruması

Bu ayrı aday, restore hedefindeki eski rollback journal'ın yeni veritabanına
uygulanmasını önler. Ana dosya, WAL, SHM ve journal adları dangling bağlantılar
dâhil boş olmalıdır; kontrol başlangıçta ve yayımlamadan hemen önce yapılır.
İkinci sınırlı güvenilirlik incelemesi, native kanıt ve test kapsamı.

0.13.0-local.20261020.1'in 905 testlik nihai sonucu ve arşivi değişmeden korunur;
aşağıdaki kapasite notları o önceki adayın tarihsel kapsamıdır.

Validation03 ayrı ve değişmeden korunur. Bu aday, PDF eklemesinin desteklenen
yedek doğrulamasını kapasite aşımıyla bozmasını önler; UUID/PDF ve işlem makbuzu
commit öncesi mevcut tam profil bütçesinde sınanır, aşım bütünüyle geri alınır.
Somut kusur, üç önce/sonra regresyonu ve kabul sınırları.
Bu değişmiş adayın ayrı nihai kaynak ve doğrulama kapsamı.

Yeni kapsam: alış numarası şirket + mevcut tedarikçi cari kimliğine göre tekildir;
satış numarası şirket genelinde tekil kalır. Fatura UUID'si ve özgün PDF baytları
yerel SQLite kanıt kayıtlarında saklanır, audit/SHA-256 ile denetlenir ve desteklenen
yedeğe dahildir. Şema 9 geçişi eski mali/auth/audit satırlarını değiştirmeyen
kayıtlı bir geçiştir; gerçek eski depo bu çalışmada açılıp yükseltilmedi.
Özellik, API, test ve kabul sınırları.
20 Ekim tek tam test koşusu ve kalan Windows engelleri.
Bu 21 Windows hatasının iki kök nedeni ve hedefli kapanışı.
Yalnız yeni özel veri klasörü için uygulanmamış ACL onay planı.

10 Ekim 2026 submit tanısı ve ek pencere varyantları: ilk release/ready bekleme hatasının tarihsel nedeni UNKNOWN korunur. İki kontrollü odak zamanlaması bir programlı fill mekanizmasını ayırdı; native/route gözlemiyle tek hedefli kontrol geçti. Beş bağımsız gerçek geç/kayıp yanıt varyantında10/10 geçti. Uygulama baytları aynı. Tanı, sürücü düzeltmesi ve ayrı kabul sınırları.

10 Ekim 2026 dönem kapanışı geç yanıtı: boş/kaynaklı mevcut operasyonel dönemin gerçek201 kaydı sonrasında pencere kapatılıp yeniden açıldığında, geç201 ve kayıp yanıt yeni şirket taslağı/dönem okumasını korudu; 4/4 yeni kontrol geçti. Uygulama kodu ve mali politika aynı. Bağımsız dar kanıt ve kabul sınırı.

10 Ekim 2026 kalan mali pencereler: stok/sipariş ters kaydı ve sipariş işlemi kaydedilip başka taslak yenilemeyi engellediğinde kayıt durumu bildirilir. Escape, reddedilen ham taslağı koruyan sahipli kapanış yolunu kullanır. 17 varyantta 85 ayrılma, 34 gerçek commit sonrası geç/kayıp yanıt, üç kayıt durum kontrolü; ayrıca 16 mevcut pencere regresyonu ve 145 ilgili birim testi geçti. Kaynak kapsamı, korunan FAIL kayıtları ve kabul sınırı.

10 Ekim2026 cari/ürün/transfer/sipariş gezinmesi: ham taslaklar açık bırakma seçimiyle korunur; aynı sayfadaki diğer taslak sahipli başarıyla silinmez ve eski sipariş cevabı yeni sekme formunu ele geçiremez.203 birim,14 yeni ve9/13/5 mevcut browser kapsamı geçti. Eski kusurlar, ayrı sonuçlar ve kalan formlar.

10 Ekim2026 ödeme/kasa gezinmesi: kaydedilmemiş normal ödeme ve yeni kasa hesabı girdileri menü/yenileme/sekme/şirket/çıkışta açık bırakma seçimiyle korunur. Bekleyen yazma sırasında gezinme ve geç yanıt sahipliği korunur.199 birim,13 yeni ve5 mevcut yerel Linux browser kontrolü geçti. Kapsam, eski FAIL ve kalan form işleri.

10 Ekim 2026 gerçek süreli sentetik günlük kullanım: 1800.000 saniyelik pencerede 30 döngü, 60 native CSV ve üç kontrollü yeniden açma geçti. Ölçülen süre, kaynaklar ve kabul sınırı.

10 Ekim 2026 okuma/filtre ve mali backend matrisi: sekiz okuma formunda 52, eksik mali varyantlarda 43 gerçek sentetik Linux browser kontrolü geçti. Üretim kodu aynı kaldı. 95 yeni kontrol, tek kapsam tablosu ve kalan bağımsız iş.

10 Ekim 2026 hesap/oturum formları: sekiz akış gerçek sentetik Linux tarayıcısında doğrulandı. Altı formun gönderim sırasında değiştirilebilen alanları kilitlendi; ilk seçilmiş şirketler korunur. 228 ilgili test, 22 yeni kontrol + beş mevcut erişim regresyonu ve kalan iş ayrımı.

10 Ekim 2026 kalan günlük formlar: 24 mali yazma formu incelendi. Kanıtlanan gönderim sırasında taslak değişimi ve mutabakat seçim sahipliği kusurları düzeltildi. 169 ilgili test, 12 Linux browser kontrolü ve bütün form kapsamı; mali kurallar, hesap/parola akışları ve kurulu uygulama değişmedi.

10 Ekim 2026 ödeme formu düzeltmesi: kaynak belge, hesap, tarih, tutar ve referans gönderim boyunca kilitli kalır; belirsiz yanıt sonrasında özgün değerler açık tekrar için korunur. 63 ilgili test, beş yerel Linux tarayıcı kontrolü ve kabul sınırı.

9 Ekim 2026 kaynak dilimi, geciken dönem kapanış kontrolünün yeni ayrıntıyı değiştirmesini engeller. On hedef test ve üç gerçek Linux browser kontrolü; mali kurallar ve kurulu uygulama değişmedi.

8 Ekim CSV düzeltmesi: çift tıklamada indirme düğmesinin yeri sabit kalır; ikinci tık iptal kontrolünü tetiklemez. Kontrollü aktarım iptali, gerçek tarayıcıda iptal/Geri ve taze tekrar doğrulandı. [Davranış, son kaynak testleri ve kabul sınırı](../github/CSV_ABORT_CONTRACT.md).

8 Ekim 2026 günlük ters kayıt düzeltmesi: stok hareketi ve kasa iadesi penceresi kapatıldığında geç yanıt yeni formu değiştirmez. Normal başarı, belirsiz yanıt sonrası aynı anahtarla açık tekrar ve mevcut mali kurallar korunur. [Dar davranış ve kanıt sınırı](../github/STOCK_REFUND_DIALOG_OWNER.md).

8 Ekim tarih kapsamı düzeltmesi: kapalı dönem inceleme talepleri seçilen
finansal tarih kesiminde, özgün fişin tarihiyle (gün dahil) süzülür.
Talebin oluşturulma zamanı mali kaynak tarihi yerine kullanılmaz. Tarih
kesimi kaynak bütünlüğü kontrolünü atlamaz; mali satır, kapanış, audit veya
işlem makbuzu yazmaz. [HTTP/UI kapsamı ve sentetik doğrulama sınırı](../github/CORRECTION_DATE_SCOPE.md).

7 Ekim günlük kullanım düzeltmesi: belge ve tahsilat/ödeme için gerekçeli ters
kayıt penceresi kapatılıp yeniden açıldığında eski gönderimin yanıtı yeni formu
değiştirmez. Normal kayıt, yanıt doğrulaması ve özgün işlem anahtarı korunur.
[Pencere sahipliği ve sentetik kabul sınırı](../github/REVERSAL_DIALOG_OWNER.md).

Hesap/credential oluşturmayan ayrı regresyon komutu: `npm run test:account-free`
(doğrudan `node scripts/test-account-free.mjs`). Açık dosya seçimi, geçici kök
sahipliği, fiziksel fixture sınırları ve kapsam dışı kabuller
[ACCOUNT_FREE_TESTS.md](../github/ACCOUNT_FREE_TESTS.md) içinde tanımlıdır.
Bu komut geniş `npm test` veya gerçek Windows kabulünün yerine geçmez.
Managed descendant regresyonu yalnız sabit Node coordinator ve zararsız leaf
üzerinde her gerçek owner'ın kendi handle'ıyla durdurma ve close receipt'ini
doğrular. PID/PPID/generation verisi kill yetkisi değildir; genel OS tree ve
gerçek Windows kabulü false/UNRUN kalır. Önceki sekiz hesapsız dosya korunur.

Bu PRIVATE kaynak adayı normal başlangıçta otomatik demo hesap üretimini ve giriş ekranındaki hazır credential'ları kaldırır. Kurulu uygulamaya güncelleme yapılmadı. Kullanıcının mevcut parola değişimi, diğer hesaplar ve gerçek veri profili kullanılmadı veya değiştirilmedi. Değişiklik sınırı.

Şirket/cari, satış/alış, kasa/banka, tahsilat/ödeme ve kaynak yevmiyeye kadar izlenebilir raporlar korunur. Mali hesaplar kesin ondalık, dengeli yevmiye, gerekçeli ters kayıt, idempotency, rol/şirket ayrımı, audit ve izole restore denetimlerini kullanır. Şema 8'dir; kaynak düzeltmesi hiçbir kullanıcı/credential/veri migrasyonu eklemez. Var olan sentetik iş kayıtları silinmez.

Windows ve kararlı Node >=24.15.0 <25 gerekir. Npm bağımlılığı, bundler veya zorunlu build adımı yoktur. Paketi yeni bir dizine çıkarın; kurulu uygulamanın üstüne kopyalamayın. Gerçek/günlük veri profiline yönlendirme veya kurulum değişikliği ayrıca yetkilendirilmelidir.

Normal giriş alanları boştur. Normal uygulama yalnız mevcut etkin kullanıcı hesabıyla giriş kabul eder. Etkin hesabı olmayan boş profil FIRST_SETUP_REQUIRED ve CLI çıkışı 77 ile kapanır; otomatik bilinen parola veya gizli oluşturulmuş admin yoktur. İlk yönetici için ayrı, yerel ve etkileşimli `npm run setup:first-admin -- --profile <yeni-profil-dizini>` kaynak akışı vardır. Dizin önceden bulunmamalı, üst dizin mevcut kullanıcıya ait ve özel olmalıdır. İşlem gerçek bir yerel hesap oluşturur; bu geliştirme sırasında yalnız atılabilir sentetik profillerde sınanmıştır. Gerçek kurulum kullanıcının ayrıca gerçekleştireceği açık adımdır. [İlk yönetici CLI, sahiplik ve kabul sınırları](../github/FIRST_ADMIN_CLI.md).

Kendi parola değişimi Hesabım ekranındadır. Normal tek kullanıcı çalışmasında kullanıcı oluşturma ve rol/aktiflik değiştirme kapalıdır. Alt düzey yönetilen kullanıcı factory'si tarihsel kaynak ve sentetik regresyonlar için korunur. Kişisel admin oluşturmak eski demo hesaplarını kendiliğinden kapatmaz; birden fazla etkin hesap normal başlangıçta reddedilir. Bu kaynak paketi mevcut hesapların rollerini veya parolalarını değiştirmez.

Yetkilendirilmiş, koordine edilmiş doğrulama için:

~~~powershell
node tools/verify-windows.mjs
~~~

Wrapper en az4GiB boş RAM, başlangıç CPU<50 ve koşu CPU<75 eşiklerini korur; testler seri çalışır. Kaynak koşucu ilk limit hatasını kilitler, yalnız kendi başlattığı çocuk sürece bir durdurma yaşam döngüsü uygular ve sınırlı sürede fiziksel close kanıtını bekler. Çocuk sonradan0 ile çıksa bile koşu FAIL kalır ve sonraki komut başlamaz. PID tek başına durdurma yetkisi değildir. Linux zararsız çocuk regresyonları gerçek Windows süreç ağacı kabulü değildir; [koşucu sınırları](../github/VERIFICATION_RESOURCES.md). Test adaptörleri yalnız izole Temp/bellek/test-artifact veritabanlarını kullanır; gerçek veri test fixture'ı değildir. Kullanıcı oturumu veya fiziksel ekran kullanılmaz. Güncel gerçek sonuçlar transfer/CURRENT_ACCEPTANCE.json dosyasına bağlanır; eski0.12.3 belge ve kabul kayıtları bu adayın taze kabulü değildir.

Sabit örnek değerler yalnız test/support ve test kaynaklarında fixture olarak bulunabilir; normal src/public başlangıcından erişilmezler. Parola değerleri bu belgede paylaşılmaz. Golden modüller tarihsel test girdileridir. Test dosyalarındaki örnekler canlı credential veya kullanıcı auth veritabanı değildir.

Ayrı uygulama/sürücü PID ile gerçek bir saatlik sentetik gözlem ve kabul.

## Şirket/dönem ve mali taslak ayrılma koruması

Şirket/dönem, stok/iade/mutabakat girişleri ve mali pencereler ham taslaklarını açık bırakma seçimiyle korur. Sahipli kayıt sonrası diğer taslak korunur; geç yanıt ve gecikmiş kapanış olayı yeni görünümü ele geçirmez. Ayrı PRIVATE paket: kapsam, gerçek yerel API kontrolleri ve kabul sınırları. Son ilgili birim245/245; yeni browser koşuları23/22/16/25/16 ve mevcut9/14/13/5 ayrı geçmiştir. Ortak24 form kaydı, gerçek Windows/Android/işletme kabulü değildir.
