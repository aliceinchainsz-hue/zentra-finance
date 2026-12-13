/** Pure rendering of the capacity indicator (used by app.mjs and tested in node). No inline style attribute:
 * the CSP blocks style-src-attr, so app.mjs sets the bar width through CSSOM (applyCapacityBar). */
export function capacityIndicatorHtml(c, esc) {
  const percent = Math.max(0, Math.min(100, Number.isInteger(c?.percent) ? c.percent : 0));
  return '<div class="capacity-label">Kapasite: %' + esc(String(percent)) + ' kullanıldı</div><div class="capacity-bar"><span data-capacity-percent="' + percent + '"></span></div>' + (c?.warning ? '<div class="capacity-note" data-testid="capacity-note">' + esc(c.guidance ?? '') + '</div>' : '');
}
export const capacityIndicatorClass = c => 'capacity' + (c?.warning ? ' capacity-warning' : '');
export function applyCapacityBar(box) { const bar = box.querySelector('[data-capacity-percent]'); if (bar) bar.style.width = Number(bar.dataset.capacityPercent) + '%'; }
