// Download helpers for the aging and VAT summary CSV files. The request binds the
// snapshot the user is looking at; the server refuses (409) when sources changed.
const RESOURCES = new Set(['aging', 'vat-summary']);
const DATE = /^\d{4}-\d{2}-\d{2}$/;
const SNAPSHOT = /^[a-f0-9]{64}$/;

/** Build the export path for what is on screen: the settlement list (aging) or the VAT report. */
export function reportCsvPath(companyId, resource, view) {
  if (typeof companyId !== 'string' || !companyId || !RESOURCES.has(resource) || !view || !SNAPSHOT.test(view.snapshotId || '')) throw new Error('CSV için önce raporu yükleyin.');
  const query = new URLSearchParams({ snapshot: view.snapshotId });
  if (resource === 'aging') {
    if (!DATE.test(view.asOf || '') || !DATE.test(view.referenceDate || '')) throw new Error('Yaşlandırma için tarih kesimi gerekli.');
    query.set('asOf', view.asOf); query.set('referenceDate', view.referenceDate);
  } else {
    if (view.from) { if (!DATE.test(view.from)) throw new Error('Geçersiz başlangıç tarihi.'); query.set('from', view.from); }
    if (view.asOf) { if (!DATE.test(view.asOf)) throw new Error('Geçersiz tarih kesimi.'); query.set('asOf', view.asOf); }
  }
  return '/api/companies/' + encodeURIComponent(companyId) + '/' + resource + '/export.csv?' + query.toString();
}

const hex = buffer => [...new Uint8Array(buffer)].map(byte => byte.toString(16).padStart(2, '0')).join('');

/** Validate a CSV response against the requested report before offering it as a file. */
export async function readReportCsv(response, { resource, snapshotId, digest = bytes => crypto.subtle.digest('SHA-256', bytes) }) {
  if (!response.ok) {
    let message = 'CSV indirilemedi (HTTP ' + response.status + ').';
    try { const body = await response.json(); if (body?.error?.message) message = body.error.message + (body.error.code ? ' (' + body.error.code + ')' : ''); } catch {}
    throw new Error(message);
  }
  if (!(response.headers.get('content-type') || '').startsWith('text/csv')) throw new Error('Sunucu CSV dosyası döndürmedi.');
  if (response.headers.get('x-csv-report') !== resource) throw new Error('CSV başka bir rapora ait.');
  const bytes = new Uint8Array(await response.arrayBuffer());
  if (String(bytes.length) !== response.headers.get('x-csv-bytes')) throw new Error('CSV dosyası eksik indirildi.');
  if (hex(await digest(bytes)) !== response.headers.get('x-csv-sha256')) throw new Error('CSV dosyasının özeti doğrulanamadı.');
  if (resource === 'vat-summary' && response.headers.get('x-csv-snapshot') !== snapshotId) throw new Error('CSV ekrandaki raporla eşleşmiyor.');
  if (resource === 'aging' && response.headers.get('x-csv-source-snapshot') !== snapshotId) throw new Error('CSV ekrandaki listeyle eşleşmiyor.');
  const filename = /filename="([A-Za-z0-9][A-Za-z0-9_.-]{0,159}\.csv)"/.exec(response.headers.get('content-disposition') || '')?.[1];
  if (!filename) throw new Error('CSV dosya adı doğrulanamadı.');
  return { bytes, filename };
}

export function reportCsvButton(resource, label = 'CSV indir') {
  const button = '<button type="button" class="btn btn-secondary btn-small" data-action="report-csv"'
    + ' data-report="' + resource + '" data-testid="report-csv-download-' + resource + '">' + label + '</button>';
  const status = '<span class="hint" role="status" data-testid="report-csv-status-' + resource + '"></span>';
  return '<div class="report-csv" data-testid="report-csv-' + resource + '">' + button + ' ' + status + '</div>';
}
