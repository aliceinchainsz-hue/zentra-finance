const text=value=>typeof value==='string' && value.trim().length>0;
const object=value=>value!==null && typeof value==='object' && !Array.isArray(value);
const money=value=>typeof value==='string' && /^-?(?:0|[1-9]\d*)\.\d{2}$/.test(value) && value!=='-0.00';
const cents=value=>BigInt(value.replace('.',''));
const date=value=>{
  if(typeof value!=='string' || !/^\d{4}-\d{2}-\d{2}$/.test(value) || value<'1900-01-01')return false;
  try{return new Date(value+'T00:00:00.000Z').toISOString().slice(0,10)===value;}catch{return false;}
};
export function periodCreationMatches(value,{companyId,body}) {
  return object(value) && ['id','createdBy','createdAt','reason'].every(key=>text(value[key]))
    && value.companyId===companyId && value.currency==='TRY' && value.scope==='operational' && value.status==='open'
    && date(value.start) && date(value.end) && value.start<=value.end
    && value.start===body?.start && value.end===body?.end && value.reason===String(body?.reason).trim();
}
export function periodActivityMatches(value,url) {
  if(!object(value) || value.periodId!==url.searchParams.get('periodId') || !/^[a-f0-9]{64}$/.test(value.snapshotId || '')
    || !['open','closed'].includes(value.periodStatus) || !['periodStart','periodEnd','effectiveEnd'].every(key=>date(value[key]))
    || value.periodStart>value.effectiveEnd || value.effectiveEnd>value.periodEnd
    || value.effectiveEnd!==(value.asOf && value.asOf<value.periodEnd?value.asOf:value.periodEnd)
    || !['totalMovementDebit','totalMovementCredit','difference'].every(key=>money(value[key])) || !Array.isArray(value.rows) || value.rows.length===0)return false;
  const seen=new Set();let debit=0n,credit=0n;
  for(const row of value.rows) {
    if(!object(row) || !text(row.accountCode) || !text(row.accountName) || seen.has(row.accountCode)
      || !['openingBalance','movementDebit','movementCredit','closingBalance'].every(key=>money(row[key])) || !Array.isArray(row.sources))return false;
    seen.add(row.accountCode);let sourceDebit=0n,sourceCredit=0n;
    for(const source of row.sources) {
      if(!object(source) || !['sourceType','sourceId','journalId'].every(key=>text(source[key])) || !date(source.date)
        || source.date<value.periodStart || source.date>value.effectiveEnd || !money(source.debit) || !money(source.credit)
        || cents(source.debit)<0n || cents(source.credit)<0n)return false;
      sourceDebit+=cents(source.debit);sourceCredit+=cents(source.credit);
    }
    if(sourceDebit!==cents(row.movementDebit) || sourceCredit!==cents(row.movementCredit)
      || cents(row.openingBalance)+sourceDebit-sourceCredit!==cents(row.closingBalance))return false;
    debit+=sourceDebit;credit+=sourceCredit;
  }
  return debit===cents(value.totalMovementDebit) && credit===cents(value.totalMovementCredit) && debit-credit===cents(value.difference);
}
export function suggestOperationalPeriod(periods,current=new Date()) {
  const end=periods.map(period=>period.end).sort().at(-1);
  if(end==='9999-12-31')return null;
  const start=end?new Date(Date.parse(end+'T00:00:00.000Z')+86400000).toISOString().slice(0,10):current.getUTCFullYear()+'-01-01';
  return {start,end:start.slice(0,4)+'-12-31'};
}
export function operationalPeriodBody(value,h) {
  const rows=value.rows.map(row=>'<tr><td>'+h.esc(row.accountCode)+' · '+h.esc(row.accountName)+'</td><td class="num money">'+h.money(row.openingBalance)+'</td><td class="num money">'+h.money(row.movementDebit)+'</td><td class="num money">'+h.money(row.movementCredit)+'</td><td class="num money">'+h.money(row.closingBalance)+'</td></tr>');
  const sources=value.rows.filter(row=>row.sources.length).map(row=>'<details class="section-gap"><summary>'+h.esc(row.accountCode)+' · '+h.esc(row.accountName)+' · '+row.sources.length+' kaynak satırı</summary>'+h.table(['Tarih','Özgün kaynak',{label:'Borç',num:true},{label:'Alacak',num:true},'Yevmiye'],row.sources.map(source=>'<tr><td>'+h.date(source.date)+'</td><td>'+h.sourceLink(source.sourceId,source.description || source.sourceType)+'</td><td class="num money">'+h.money(source.debit)+'</td><td class="num money">'+h.money(source.credit)+'</td><td>'+h.journalLink(source.journalId)+'</td></tr>'),'period-source-'+row.accountCode)+'</details>').join('');
  return '<div data-testid="period-activity-detail" data-id="'+h.esc(value.periodId)+'"><p class="form-note">Operasyonel ön muhasebe görünümü. Açılış, dönem başlangıcından önceki özgün hareketlerden hesaplanır; ayrıca açılış fişi veya yeni fatura oluşturulmaz. Borç eksi alacak bakiyeleri gösterilir. Yasal defter kapanışı ve vergi hesaplaması ayrı süreçtir.</p>'
    +h.table(['Hesap',{label:'Önceki hareketlerin bakiyesi',num:true},{label:'Dönem borç hareketi',num:true},{label:'Dönem alacak hareketi',num:true},{label:'Son birikimli bakiye',num:true}],rows,'period-activity-table')
    +'<p class="form-note">Dönem hareketi borç/alacak farkı: '+h.money(value.difference)+' TRY. Etkin son tarih: '+h.date(value.effectiveEnd)+'.</p>'+sources+'</div>';
}
