# Operasyonel dönem sürekliliği — ilk ürün adımı

7 Ekim 2026 kullanıcı kararı, Türkiye uygulamalarıyla uyumlu bir modelin
araştırılarak geliştirilmesine izin verdi. Süreklilik aynı şirketin operasyonel
ön muhasebe kayıtlarında uygulanır. Vergi mükellefiyeti veya yasal defter türü
varsayılmaz. [VUK 174](https://www.gib.gov.tr/mevzuat/kanun/434) takvim yılı ve
özel hesap dönemini ayrı ele alır; uygulamadaki tarih tanımı özel hesap dönemi
için idari onay yerine geçmez. [e-Defter düzeni](https://www.gib.gov.tr/mevzuat/kanun/434/teblig/8161)
ayrı süreçtir. Bu paket yasal kapanış, berat veya beyanname üretmez.

Yönetici kontrol merkezinde başlangıç, bitiş ve gerekçesiyle yeni operasyonel
dönem tanımlar. Varsayılan sonraki takvim yılıdır; tarih aralığı düzenlenebilir.
Yeni aralık tanımlı son dönemin bitişinden sonra başlamalıdır. Örneğin
2027 Ocak–Haziran geçiş aralığı ardından 2027 Temmuz–2028 Haziran tanımlanabilir.
Önceki dönem kendiliğinden kapanmaz; kapalı dönem yeniden açılmaz.

`POST /api/companies/:companyId/periods` yalnız yönetici, mevcut CSRF,
şirket erişimi ve işlem anahtarı kontrolleriyle çalışır. Gövde
`{start,end,reason}`; sonuç denetim günlüğü ve outbox ile aynı işlemde kaydedilir.
Aynı anahtar aynı tanımı yeniden oluşturmaz. Şema 8 ve eski kapanış kuralları
korunur; yeni tanım mali fiş, fatura veya açılış kaydı oluşturmaz.

Yeni dönem UUID kayıtları ve `period.created`/`period.create` izleri, oluşturma
denetim kaydıyla eşleşmelidir. Bilinmeyen şirket kapsamındaki yeni tip işlem
makbuzları ve şirketsiz oluşturma denetim izleri de bütünlük kontrolüne dahildir. Şema 8 eski açık dönemlerin tam
envanterini imzalamaz; bu kontrol eski keyfi kimliklerin kökenini kanıtladığı
iddiasında değildir. Tarihsel temelde kayıtlı kapalı dönemler korunur.

`GET /api/companies/:companyId/period-activity?periodId=...` dönem hareketi
görünümüdür. İsteğe bağlı `asOf` tarih kapsamı korunur. Hesap bazında önceki
hareketlerin bakiyesi, dönem borç/alacak hareketleri ve son birikimli bakiye
ayrı gösterilir. Hareketler özgün belge/ödeme ve yevmiye kaynaklarına bağlıdır.
Bütün hesap bakiyeleri operasyonel okumadır; sonuç hesaplarının yasal yıl
sonu kapatılması veya otomatik devri olarak sunulmaz.

Sentetik örnekte aralık faturası 120 TRY ve aralık tahsilatı 40 TRY'dir.
Ocakta kalan 80 TRY aynı faturaya bağlanır; yeni satış veya devir faturası
oluşturulmaz. 31 Aralık tarihli görünüm ocak tahsilatından sonra da 80 TRY açık
kalır. Ocak hareketinde yalnız ocak tahsilatı, başlangıç bakiyesinde önceki
hareketler görülür. Eski kapanış makbuzu ve rapor kaynakları korunur.

Kapalı yıl hatasının kaynak bağlı, gerekçeli, denetimli düzeltme talebi sonraki
ürün adımıdır. Hatanın yasal veya vergisel uygulanması belirsizse muhasebeci
incelemesi gerekir; bu paket otomatik olarak yeni yıl gelir/gideri yazmaz.
[Beyanname düzeltmesi](https://ebeyan.gib.gov.tr/beyan-doc/docs/kullanici-yonetimi/beyannameler)
ile operasyonel talep kaydı ayrı işlerdir.

