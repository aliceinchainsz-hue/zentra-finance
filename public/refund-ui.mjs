const esc=value=>String(value ?? '').replace(/[&<>"']/g,char=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[char]));
const object=value=>value!==null && typeof value==='object' && !Array.isArray(value);
const text=value=>typeof value==='string' && value.trim().length>0;
const amount=value=>typeof value==='string' && /^-?(?:0|[1-9]\d*)\.\d{2}$/.test(value);
const date=value=>typeof value==='string' && /^\d{4}-\d{2}-\d{2}$/.test(value);
const fields=(value,names,predicate=text)=>object(value) && names.every(name=>predicate(value[name]));
const positive=value=>amount(value) && !value.startsWith('-') && value!=='0.00';
const normalizedAmount=value=>{
  if(typeof value!=='string' || !/^\d+(?:\.\d{1,2})?$/.test(value.trim()))return null;
  const [whole,fraction='']=value.trim().split('.');return whole.replace(/^0+(?=\d)/,'')+'.'+fraction.padEnd(2,'0');
};
const refund=value=>fields(value,['id','number','documentId','returnId','cashAccountId','journalId','sourceJournalId','sourceReturnJournalId','reason'])
  && ['customer-refund','supplier-refund'].includes(value.kind) && ['posted','reversed'].includes(value.status)
  && date(value.date) && positive(value.amount) && value.currency==='TRY' && value.ruleVersion==='SOURCE-CREDIT-REFUND-v1';
const journal=value=>fields(value,['id','number','sourceId','sourceType']) && date(value.date)
  && Array.isArray(value.lines) && value.lines.length>0 && value.lines.every(line=>fields(line,['accountCode','accountName']) && amount(line.debit) && amount(line.credit));
function invalid(key,detail){
  return Object.assign(new Error(key?'Kasa iadesi yanıtı doğrulanamadı. Kayıt oluşmuş olabilir; aynı formu değiştirmeden tekrar gönderin. Aynı işlem anahtarı korunur.':'Kasa iadesi verisi doğrulanamadı. Veriler gösterilmedi; yeniden yükleyin.'),{code:key?'AMBIGUOUS_RESPONSE':'INVALID_RESPONSE',ambiguous:Boolean(key),detail});
}
export const refundPath=path=>/^\/api\/companies\/[^/]+\/refunds(?:\/|\?|$)/.test(path);
export const refundEligibleDocument=doc=>Boolean(doc) && (doc.currentStatus || doc.status)==='posted'
  && amount(doc.outstanding) && doc.outstanding.startsWith('-') && positive(doc.refundableAmount);
export function refundTargetAvailable(doc,source){
  return refundEligibleDocument(doc) && Boolean(source) && (source.currentStatus || source.status)==='posted'
    && source.documentId===doc.id && source.kind===(doc.kind==='sale'?'customer-return':'supplier-return') && positive(source.refundableAmount);
}
export async function parseRefundResponse(response,{path,method='GET',body,key,expectedKind}={}){
  let value;
  try {value=JSON.parse(await response.text());}catch {throw invalid(key,'JSON yanıtı eksik veya bozuk.');}
  if(!response.ok){
    if(!object(value?.error) || !text(value.error.message))throw Object.assign(invalid(null,'HTTP hata yanıtı geçersiz.'),{status:response.status});
    throw Object.assign(new Error(value.error.message),{status:response.status,code:value.error.code,requestId:value.error.requestId});
  }
  if(!/^application\/json(?:\s*;|$)/i.test(response.headers.get('content-type') || ''))throw invalid(key,'JSON içerik türü geçersiz.');
  const url=new URL(path,'http://localhost'),match=url.pathname.match(/^\/api\/companies\/([^/]+)\/refunds(?:\/([^/]+))?(?:\/(reverse))?$/);
  if(!match)throw invalid(key,'Kasa iadesi yanıt yolu geçersiz.');
  const id=match[2]?decodeURIComponent(match[2]):null;
  let valid=method==='GET' && !id?Array.isArray(value) && value.every(refund):refund(value) && (!id || value.id===id);
  if(valid && !Array.isArray(value) && expectedKind)valid=value.kind===expectedKind;
  if(valid && method==='GET' && id){
    valid=fields(value,['companyId','companyName','scope','generatedAt','ruleVersion']) && value.companyId===decodeURIComponent(match[1])
      && value.asOf===(url.searchParams.get('asOf') || null) && journal(value.journal) && value.journal.id===value.journalId
      && journal(value.sourceJournal) && value.sourceJournal.id===value.sourceJournalId
      && journal(value.sourceReturnJournal) && value.sourceReturnJournal.id===value.sourceReturnJournalId
      && object(value.sourceDocument) && value.sourceDocument.id===value.documentId && amount(value.sourceDocument.outstanding)
      && object(value.sourceReturn) && value.sourceReturn.id===value.returnId && value.sourceReturn.documentId===value.documentId
      && value.kind===(value.sourceDocument.kind==='sale'?'customer-refund':'supplier-refund')
      && value.sourceReturn.kind===(value.kind==='customer-refund'?'customer-return':'supplier-return');
  }
  if(valid && method==='POST'){
    if(match[3]==='reverse')valid=value.status==='reversed' && text(value.reversalJournalId) && date(value.reversalDate)
      && text(value.reversalReason) && value.reversalDate===body?.date && value.reversalReason===String(body?.reason).trim();
    else valid=value.status==='posted' && ['reversalJournalId','reversalDate','reversalReason'].every(name=>value[name]===null)
      && Boolean(body) && ['documentId','returnId','cashAccountId','number','date','reason'].every(name=>value[name]===String(body[name]).trim())
      && normalizedAmount(body.amount)!==null && value.amount===normalizedAmount(body.amount);
  }
  if(!valid)throw invalid(key,'İade kaydı, kaynak veya istenen kapsam uyuşmuyor.');
  return value;
}
export function refundPolicy(){
  return '<div class="refund-policy"><strong>Kaynak bağlı, yerel sentetik kasa kaydı</strong><p>Müşteri iadesinde seçilen hesaptan çıkış; tedarikçi iadesinde seçilen hesaba giriş kaydedilir. Bankaya talimat, gerçek para gönderimi veya dış ödeme bağlantısı yapılmaz. Tutar hem seçilen iade kaynağının kalan kredisini hem de kaynak faturanın negatif bakiyesini aşamaz. Gerekçe, tarih ve kaynak bağlantısı korunur.</p></div>';
}
export function refundRows(refunds,data,h){
  return refunds.map(item=>{
    const document=data.documents.find(doc=>doc.id===item.documentId),source=data['stock-movements'].find(movement=>movement.id===item.returnId),cash=data['cash-accounts'].find(account=>account.id===item.cashAccountId);
    return '<tr><td>'+h.sourceLink(item.id,item.number)+'<div class="cell-secondary">'+h.date(item.date)+' · '+(item.kind==='customer-refund'?'Müşteriye kasa çıkışı':'Tedarikçiden kasa girişi')+'</div></td><td>'+h.sourceLink(item.documentId,document?.number || item.documentId)+'<div><button class="table-link" data-action="stock-source" data-id="'+esc(item.returnId)+'">'+esc(source?.number || 'İade kaynağı')+'</button></div><div class="cell-secondary">'+esc(cash?.name || item.cashAccountId)+'</div></td><td class="num money">'+h.money(item.amount)+'</td><td>'+h.status(item.status)+'</td><td>'+h.journalLink(item.journalId)+'</td></tr>';
  });
}
export function renderRefundPanel(model,h){
  const data=model.data,state=model.refund,doc=data.documents.find(item=>item.id===state.documentId),source=data['stock-movements'].find(item=>item.id===state.returnId);
  const docs=data.documents.filter(refundEligibleDocument),sources=doc?data['stock-movements'].filter(item=>item.documentId===doc.id && item.kind===(doc.kind==='sale'?'customer-return':'supplier-return') && (item.currentStatus || item.status)==='posted' && positive(item.refundableAmount)):[];
  const available=refundTargetAvailable(doc,source),unavailable=(state.documentId && !refundEligibleDocument(doc)) || (state.returnId && !available);
  const warning=unavailable?'<div class="target-unavailable" role="status" data-testid="refund-target-unavailable"><strong>Seçilen fatura veya iade kaynağı için açık kasa iadesi tutarı bulunmuyor.</strong><p>Başka fatura, iade kaynağı veya hesap seçilmedi. Kaynağı inceleyin; devam etmek için uygun kayıtları kendiniz seçin.</p>'+(state.documentId?h.sourceLink(state.documentId,'Kaynak faturayı incele'):'')+'</div>':'';
  const form=h.editable()?h.card('Kaynak bağlı kasa iadesi','Kısmi veya tam tutar; yön kaynak faturadan belirlenir','<div class="card-body"><form data-form="refund" data-testid="refund-form">'+warning
    +h.select('İade bakiyeli kaynak fatura','documentId',h.option('','Fatura seçin',refundEligibleDocument(doc)?null:'')+docs.map(item=>h.option(item.id,item.number+' · '+(item.kind==='sale'?'Müşteriye borç':'Tedarikçiden alacak')+' '+item.refundableAmount+' TRY',doc?.id)).join(''),{id:'refund-document',test:'refund-document'})
    +h.select('Ticari iade kaynağı','returnId',h.option('','İade kaynağı seçin',available?null:'')+sources.map(item=>h.option(item.id,item.number+' · Kullanılabilir '+item.refundableAmount+' TRY',available?source?.id:null)).join(''),{id:'refund-return',test:'refund-return'})
    +'<div class="refund-budget" data-testid="refund-budget">'+(available?'<strong>'+(doc.kind==='sale'?'Müşteriye yerel kasa çıkışı':'Tedarikçiden yerel kasa girişi')+'</strong><div>Ticari iade kredisi: '+h.money(source.creditTotal)+' TRY · Kaydedilen kasa iadesi: '+h.money(source.refundedAmount)+' TRY</div><div>Bu kaynak için kullanılabilir tutar: '+h.money(source.refundableAmount)+' TRY</div><div>Faturanın negatif bakiyesi için kalan: '+h.money(doc.refundableAmount)+' TRY</div>':'İade tutarı için kaynak faturayı ve ticari iade kaynağını seçin.')+'</div>'
    +h.select('Yerel kasa / banka alt hesabı','cashAccountId',h.option('','Hesap seçin','')+data['cash-accounts'].map(item=>h.option(item.id,item.name+' · '+item.balance+' TRY')).join(''),{id:'refund-cash-account',test:'refund-cash-account'})
    +h.field('Kasa iadesi tarihi','date',model.today,{type:'date',minDate:source?.date,id:'refund-date',test:'refund-date'})
    +h.field('Kasa iadesi tutarı (TRY)','amount','',{decimal:true,id:'refund-amount',test:'refund-amount',hint:'En çok iki ondalık; nokta ayıracı. Her iki kaynak sınırı sunucuda kontrol edilir.'})
    +h.field('Kasa iadesi numarası','number','',{max:80,id:'refund-number',test:'refund-number'})
    +h.field('Kasa iadesi gerekçesi','reason','',{max:240,id:'refund-reason',test:'refund-reason'})+h.formError()
    +'<button class="btn btn-primary full-width" type="submit" data-testid="refund-submit"'+(available?'':' disabled')+'>Yerel kasa iadesini kaydet</button><p class="form-note">Müşteri çıkışı için seçilen hesabın yeterli bakiyesi gerekir. Aktif kasa iadesi varken bağlı faturanın ödeme, stok iadesi ve ters kayıt işlemleri sınırlıdır. Kasa iadesi ters kaydı, fatura ve hesap üzerindeki son aktif iade sırasını izler.</p></form></div>'):'';
  return refundPolicy()+'<div class="'+(h.editable()?'form-layout':'stack')+'">'+form+h.card('Kaynak bağlı kasa iadeleri','Yerel sentetik kayıtlar; gerçek ödeme talimatı yok',h.table(['İade kaydı','Fatura / iade / hesap',{label:'Tutar',num:true},'Durum','Fiş'],refundRows(data.refunds,data,h),'refunds-table','Henüz kasa iadesi yok','Negatif fatura bakiyesi ve aktif ticari iade kaynağı birlikte bulunduğunda yerel kasa kaydı oluşturabilirsiniz.'))+'</div>';
}
