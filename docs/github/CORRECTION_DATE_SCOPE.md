# İnceleme taleplerinde finansal tarih kesimi — 8 Ekim 2026

Kapalı dönem inceleme talebi mali kayıt oluşturmaz; `operational-review`,
`accountant-review-required`, `financialEffect=none` ve
`legalApplicability=unassessed` sözleşmeleri korunur. Bu dilim talep onayı,
muhasebeci kararı, mali düzeltme veya dönem devir politikası eklemez.

`GET /api/companies/:company/correction-requests?asOf=YYYY-MM-DD` artık
listeyi `sourceDate <= asOf` ile süzer. Parametre verilmezse mevcut bütün
talepler, mevcut audit sırasıyla döner. Ayrıntının aynı kaynak tarih kapısı
korunur. Oluşturma POST'u URL parametresi kabul etmez. Geçersiz, çift veya
bilinmeyen GET parametreleri reddedilir; rol/şirket/oturum denetimleri değişmez.
Denetim ekranı talepleri seçilen finansal tarih kapsamında okur; audit,
bütünlük ve dönem metadata okumaları mevcut kapsamını korur.

Talep ocakta oluşturulmuş olsa da özgün fişi 20 Aralık ise 19 Aralık kesiminde
yoktur, 20 ve 31 Aralık kesiminde vardır. Oluşturma zamanı ayrıca görünür.
Süzme bütün şirket/kaynak ve global namespace doğrulamasından sonra yapılır;
kesim dışındaki bozuk makbuz gizlenmez. Hiçbir mali veya metadata satırı yazılmaz.

`node --test test/correction-requests.test.mjs` gerçek servis, izole sentetik
SQLite ve gerçek localhost HTTP üzerinde tarih sınırı, salt okunur durum,
HTTP parametreleri, UI makbuz doğrulaması, yetki/şirket/CSRF/oturum ve append-only
kaynak bütünlüğünü denetler. Tarayıcı kontrolü aynı üretim HTTP/UI üzerinde
yalnız atılabilir sentetik profil kullanır. Gerçek kullanıcı hesabı/veri,
Windows/native uygulama, muhasebeci/hukuki kabul veya sağlayıcı kabulü değildir.
