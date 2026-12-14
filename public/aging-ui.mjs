// Browser view of receivables/payables aging, projected from the settlement list
// the tracking page already loaded and validated. No extra request is made.
import { deriveAging, AGING_BUCKETS } from './aging.mjs';
import { reportCsvButton } from './report-csv-download.mjs';

const esc = value => String(value ?? '').replace(/[&<>"']/g, char => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[char]));

function sideTable(side, id, h) {
  const cells = record => AGING_BUCKETS.map(bucket => '<td class="num money" data-bucket="' + bucket.key + '">' + h.money(record[bucket.key]) + '</td>').join('');
  const rows = side.parties.map(party => '<tr data-testid="' + esc(id) + '-party-' + esc(party.partyId) + '"><td class="cell-primary">' + esc(party.partyName)
    + '<div class="cell-secondary">' + esc(party.documentIds.length) + ' açık belge' + (party.oldestOverdueDays ? ' · en eski gecikme ' + esc(party.oldestOverdueDays) + ' gün' : '') + '</div></td>'
    + cells(party) + '<td class="num money">' + h.money(party.total) + '</td></tr>');
  if (rows.length) rows.push('<tr class="table-total"><td><strong>Toplam</strong></td>' + cells(side.totals) + '<td class="num money"><strong>' + h.money(side.totals.total) + '</strong></td></tr>');
  return h.table(['Cari hesap', ...AGING_BUCKETS.map(bucket => ({ label: bucket.label, num: true })), { label: 'Toplam', num: true }], rows, id, 'Açık tutar yok', 'Bu tarih kesiminde yaşlandırılacak açık belge bulunmuyor.');
}

export function renderAgingSection(list, h) {
  let aging;
  try { aging = deriveAging(list); } catch { return ''; }
  const subtitle = (list.asOf ? esc(list.asOf) + ' tarih kesimi · ' : '') + (list.referenceDate ? esc(list.referenceDate) + ' gününe göre gecikme · ' : '') + 'TRY';
  return '<div class="section-gap" data-testid="aging-section">' + reportCsvButton('aging', 'Yaşlandırmayı CSV indir')
    + h.card('Alacak yaşlandırma', subtitle, sideTable(aging.receivables, 'aging-receivables', h))
    + h.card('Borç yaşlandırma', subtitle, sideTable(aging.payables, 'aging-payables', h))
    + '</div>';
}
