# Kaynak ayrıntısı gezinmesi

Belge, ödeme, iade, transfer, stok ve yevmiye ayrıntıları son seçim ve açık
pencere niyetine bağlıdır. Önceki okuma daha geç sonuçlanırsa yeni ayrıntıyı
değiştirmez. Kapatma düğmesi, Escape ve pencere dışı tıklama eski okumayı
geçersiz kılar. Eski okuma hatası yeni pencereye taşınmaz; güncel hata görünür.
Şirket, tarih kapsamı ve oturum kontrolleri birlikte korunur.

Siparişten oluşan fatura ve stok ayrıntısının GET yanıtı, kaynak sipariş ve
yerine getirme olayına ait küçük `orderSource` bağlantısı taşır. Doğrudan
belge/stok listesinden açılan ayrıntı da bu bağlantıyı gösterir ve mevcut
birlikte ters kayıt formuna gider. Bağımsız kaynakların bağlantısı `null` olur.
Şirket, kaynak kimliği, tarih ve olay türü uyuşmazsa yanıt gösterilmez.

Bu ek yalnız okuma ayrıntısı ve gezinmeyi değiştirir. Paylaşılan mali kaynak
eşlemeleri, POST makbuzları, idempotency yanıtları, audit/outbox içeriği,
şema ve ters kayıt komutları değişmez. Pencereyi kapatmak sunucuya gönderilmiş
bir mali işlemi geri almaz.

