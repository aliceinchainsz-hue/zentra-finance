// Standalone import/export screen. Uses the same session cookie, CSRF token and Idempotency-Key model as the main UI.
const $ = id => document.getElementById(id);
const state = { csrf: null, bundle: null, preview: null };
const escape = value => String(value ?? '').replace(/[&<>"']/g, ch => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[ch]);
const status = text => { $('status').textContent = text; };
async function call(path, { method = 'GET', body } = {}) {
  const headers = method === 'GET' ? {} : { 'Content-Type': 'application/json', 'X-CSRF-Token': state.csrf, 'Idempotency-Key': crypto.randomUUID() };
  const response = await fetch(path, { method, headers, credentials: 'same-origin', body: body === undefined ? undefined : JSON.stringify(body) });
  const data = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(data?.error ? data.error.code + ': ' + data.error.message : 'HTTP ' + response.status);
  return data;
}
const company = () => encodeURIComponent($('company').value);
const options = () => ({ createMissingParties: $('opt-parties').checked, requireStock: $('opt-stock').checked });
for (const id of ['opt-parties', 'opt-stock']) $(id).addEventListener('change', () => { state.preview = null; $('apply').disabled = true; });
function table(rows, columns) {
  return '<table><thead><tr>' + columns.map(c => '<th>' + escape(c) + '</th>').join('') + '</tr></thead><tbody>' +
    rows.map(row => '<tr>' + columns.map(c => '<td>' + escape(row[c]) + '</td>').join('') + '</tr>').join('') + '</tbody></table>';
}
async function init() {
  try {
    const session = await call('/api/session'); state.csrf = session.csrfToken;
    const companies = await call('/api/companies');
    $('company').innerHTML = companies.map(c => '<option value="' + escape(c.id) + '">' + escape(c.name) + '</option>').join('');
    for (const id of ['company', 'export', 'file']) $(id).disabled = false;
    status('Hazır. Önizleme kayıt yazmaz; uygulama yalnız gösterilen önizleme hâlâ geçerliyse çalışır.');
  } catch (error) { status('Oturum bulunamadı. Önce ana ekrandan giriş yapın. (' + error.message + ')'); }
}
$('export').addEventListener('click', async () => {
  try {
    const bundle = await call('/api/companies/' + company() + '/interop/export');
    const url = URL.createObjectURL(new Blob([JSON.stringify(bundle, null, 2)], { type: 'application/json' }));
    const a = Object.assign(document.createElement('a'), { href: url, download: 'zentra-interop-' + $('company').value + '.json' });
    a.click(); setTimeout(() => URL.revokeObjectURL(url), 1000);
    status('Dışa aktarıldı: ' + bundle.products.length + ' ürün, ' + bundle.salesDocuments.length + ' satış belgesi.');
  } catch (error) { status('Dışa aktarma başarısız: ' + error.message); }
});
$('file').addEventListener('change', async () => {
  state.preview = null; $('apply').disabled = true; $('result').innerHTML = '';
  try { state.bundle = JSON.parse(await $('file').files[0].text()); $('preview').disabled = false; status('Dosya okundu. Önizleyin.'); }
  catch { state.bundle = null; $('preview').disabled = true; status('Dosya geçerli JSON değil.'); }
});
$('preview').addEventListener('click', async () => {
  try {
    const p = await call('/api/companies/' + company() + '/interop/preview', { method: 'POST', body: { bundle: state.bundle, options: options() } });
    state.preview = p;
    const s = p.summary;
    $('result').innerHTML = '<p>Ürün: ' + s.productsCreate + ' oluşturulacak, ' + s.productsMatch + ' eşleşti, ' + s.productsAmbiguous + ' belirsiz, ' + (s.productsConflict ?? 0) + ' barkod çakışması. Belge: ' + s.documentsPost + ' kaydedilecek, ' + s.documentsSkip + ' atlanacak, ' + s.documentsReject + ' reddedildi. Yeni cari: ' + s.partiesCreate + ', stok eksiği: ' + s.stockShortfalls + '.</p>' +
      (p.stock.length ? table(p.stock, ['code', 'requested', 'available', 'shortfall']) : '') +
      table(p.products, ['code', 'action', 'rule', 'reason']) + table(p.documents, ['number', 'date', 'total', 'action', 'reason']);
    $('apply').disabled = p.ambiguous || s.documentsPost + s.productsCreate === 0;
    status(p.ambiguous ? 'Belirsiz ürün eşlemesi veya barkod çakışması var; uygulama kapalı.' : 'Önizleme hazır. Kontrol edip onaylayın.');
  } catch (error) { status('Önizleme reddedildi: ' + error.message); }
});
$('apply').addEventListener('click', async () => {
  if (!state.preview) return;
  $('apply').disabled = true;
  try {
    const result = await call('/api/companies/' + company() + '/interop/apply', { method: 'POST', body: { bundle: state.bundle, expectedPreviewDigest: state.preview.previewDigest, options: options() } });
    $('result').innerHTML = table(result.documents, ['number', 'action', 'documentId', 'reason']);
    status('Uygulandı. Tekrar denemek güvenlidir (işlem anahtarları paket özetinden türetilir).');
  } catch (error) { status('Uygulama yapılmadı: ' + error.message); }
  state.preview = null;
});
init();
