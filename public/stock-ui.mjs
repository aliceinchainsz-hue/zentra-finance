import { sourceOrderMatches } from './source-order.mjs';
const esc=value=>String(value ?? '').replace(/[&<>"']/g,char=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[char]));
const text=value=>typeof value==='string' && value.trim().length>0;
const money=value=>typeof value==='string' && /^-?(?:0|[1-9]\d*)\.\d{2}$/.test(value);
const quantity=value=>typeof value==='string' && /^-?(?:0|[1-9]\d*)\.\d{3}$/.test(value);
const unitCost=value=>typeof value==='string' && /^-?(?:0|[1-9]\d*)\.\d{4}$/.test(value);
const date=value=>typeof value==='string' && /^\d{4}-\d{2}-\d{2}$/.test(value);
const object=value=>value!==null && typeof value==='object' && !Array.isArray(value);
const nullableId=value=>value===null || text(value);
const fields=(value,names,predicate=text)=>object(value) && names.every(name=>predicate(value[name]));
const canonicalQuantity=value=>{
  if(typeof value!=='string')return null;
  let raw=value.trim();if(raw.startsWith('.'))raw='0'+raw;
  if(!/^\d+(?:\.\d{1,3})?$/.test(raw))return null;
  const [whole,fraction='']=raw.split('.');return whole.replace(/^0+(?=\d)/,'')+'.'+fraction.padEnd(3,'0');
};
const product=value=>fields(value,['id','code','name','unit']);
const journalEffectFields=['cost','netCredit','taxCredit','creditTotal','originalReceiptCost','valuationVariance','allocationResidual'];
const movement=value=>fields(value,['id','number','kind','documentId','sourceJournalId'])
  && ['receipt','delivery','customer-return','supplier-return','reversal'].includes(value.kind) && ['posted','reversed'].includes(value.status) && date(value.date)
  && ['cost','netCredit','taxCredit','creditTotal','originalReceiptCost','valuationVariance','allocationResidual','refundedAmount','refundableAmount'].every(key=>money(value[key])) && nullableId(value.journalId)
  && value.costRuleVersion==='STOCK-MWA-HALF-UP-v1' && value.currency==='TRY' && nullableId(value.receiptId)
  && (value.journalId!==null || journalEffectFields.every(key=>value[key]==='0.00'));
const movementLine=value=>fields(value,['id','productId','productCode','productName','unit','documentLineId'])
  && ['quantity','quantityDelta','quantityBefore','quantityAfter'].every(key=>quantity(value[key]))
  && ['cost','valueDelta','valueBefore','valueAfter','netCredit','taxCredit','creditTotal','originalReceiptCost','valuationVariance','allocationResidual'].every(key=>money(value[key]))
  && ['deliveryLineId','receiptLineId','originalLineId'].every(key=>nullableId(value[key]))
  && ['returnedQuantity','returnableQuantity'].every(key=>value[key]===null || quantity(value[key]));
const movementDetail=value=>movement(value) && Array.isArray(value.lines) && value.lines.length>0 && value.lines.every(movementLine);
const ledgerRow=value=>fields(value,['id','movementId','sourceId','documentId','documentLineId','productId','productCode','productName','unit','number','sourceJournalId'])
  && value.sourceId===value.movementId && value.sourceType==='stock-movement' && date(value.date)
  && ['receipt','delivery','customer-return','supplier-return','reversal'].includes(value.kind) && ['posted','reversed'].includes(value.status)
  && ['quantityDelta','quantityBefore','quantityAfter','quantityBalance'].every(key=>quantity(value[key]))
  && ['valueDelta','valueBefore','valueAfter','valueBalance','netCredit','taxCredit'].every(key=>money(value[key]))
  && unitCost(value.unitCost) && nullableId(value.journalId) && nullableId(value.receiptId) && nullableId(value.receiptLineId)
  && ['originalReceiptCost','valuationVariance','allocationResidual'].every(key=>money(value[key]));
const inventoryRow=value=>fields(value,['productId','code','name','unit'])
  && ['quantity','pendingReceiptQuantity','pendingDeliveryQuantity','invoicedSaleQuantity','deliveredQuantity','returnedQuantity'].every(key=>quantity(value[key]))
  && money(value.value) && unitCost(value.unitCost);
const journal=value=>fields(value,['id','number','sourceId','sourceType']) && date(value.date)
  && Array.isArray(value.lines) && value.lines.length>0 && value.lines.every(line=>fields(line,['accountCode','accountName']) && money(line.debit) && money(line.credit));
function scope(value,url,snapshot=false) {
  return fields(value,['companyId','companyName','currency','ruleVersion','costRuleVersion','scope','generatedAt']) && value.currency==='TRY'
    && value.companyId===decodeURIComponent(url.pathname.split('/')[3]) && value.asOf===(url.searchParams.get('asOf') || null)
    && value.costRuleVersion==='STOCK-MWA-HALF-UP-v1' && (!snapshot || /^[a-f0-9]{64}$/.test(value.snapshotId || ''));
}
function invalid(key,detail) {
  return Object.assign(new Error(key?'Stok işleminin yanıtı doğrulanamadı. İşlem gerçekleşmiş olabilir; aynı formu değiştirmeden yeniden gönderin. Aynı işlem anahtarı korunur.':'Stok verisi doğrulanamadı. Veriler gösterilmedi; yeniden yükleyin.'),{code:key?'AMBIGUOUS_RESPONSE':'INVALID_RESPONSE',ambiguous:Boolean(key),detail});
}
export const stockPath=path=>/^\/api\/companies\/[^/]+\/(?:products|stock-movements|stock-receipts|stock-deliveries|stock-returns|supplier-returns|stock-ledger|inventory-overview)(?:\/|\?|$)/.test(path);
export async function parseStockResponse(response,{path,method='GET',body,key}={}) {
  const raw=await response.text().catch(()=>{throw invalid(key,'Yanıt akışı tamamlanmadı.');});let value;
  try{value=JSON.parse(raw);}catch{throw invalid(key,'JSON yanıtı eksik veya bozuk.');}
  if(!response.ok) {
    if(!object(value?.error) || !text(value.error.message))throw Object.assign(invalid(null,'HTTP hata yanıtı geçersiz.'),{status:response.status});
    throw Object.assign(new Error(value.error.message),{status:response.status,code:value.error.code,requestId:value.error.requestId});
  }
  if(!/^application\/json(?:\s*;|$)/i.test(response.headers.get('content-type') || ''))throw invalid(key,'JSON içerik türü geçersiz.');
  const url=new URL(path,'http://localhost'),match=url.pathname.match(/^\/api\/companies\/([^/]+)\/([a-z-]+)(?:\/([^/]+))?(?:\/(reverse))?$/);
  if(!match)throw invalid(key,'Stok yanıt yolu geçersiz.');
  const companyId=decodeURIComponent(match[1]),resource=match[2],id=match[3]?decodeURIComponent(match[3]):null;let valid=false;
  if(resource==='products')valid=method==='GET'?Array.isArray(value) && value.every(product):product(value) && value.code===String(body?.code).trim() && value.name===String(body?.name).trim() && value.unit===String(body?.unit).trim();
  else if(resource==='inventory-overview')valid=scope(value,url,true)
    && ['inventoryValue','costOfGoodsSold','purchaseClearing','pendingReceiptValue','returnAllocationResidual','valuationVariance'].every(name=>money(value[name]))
    && Array.isArray(value.rows) && value.rows.every(inventoryRow) && typeof value.hasPendingDeliveries==='boolean'
    && ['pendingReceiptLineCount','pendingDeliveryLineCount'].every(name=>Number.isSafeInteger(value[name]) && value[name]>=0);
  else if(resource==='stock-ledger')valid=scope(value,url,true) && value.productId===url.searchParams.get('productId')
    && fields(value,['productCode','productName','name','unit']) && quantity(value.quantity) && money(value.value) && unitCost(value.unitCost)
    && Array.isArray(value.rows) && value.rows.every(row=>ledgerRow(row) && row.productId===value.productId);
  else if(resource==='stock-movements' && method==='GET' && !id)valid=Array.isArray(value) && value.every(movementDetail);
  else {
    valid=movementDetail(value) && (!id || value.id===id);
    if(valid && method==='GET')valid=scope(value,url) && (value.journalId===null?value.journal===null:journal(value.journal) && value.journal.id===value.journalId)
      && journal(value.sourceJournal) && value.sourceJournal.id===value.sourceJournalId;
    if(valid && method==='GET' && resource==='stock-movements' && id)valid=sourceOrderMatches(value,{companyId,id,date:value.date,documentId:value.documentId,asOf:url.searchParams.get('asOf'),kind:'stock'});
    if(valid && method==='POST' && match[4]==='reverse')valid=value.status==='reversed' && date(value.reversalDate)
      && text(value.reversalReason) && text(value.reversalMovementId) && nullableId(value.reversalJournalId)
      && movementDetail(value.reversalMovement) && value.reversalMovement.id===value.reversalMovementId && value.reversalMovement.reversalOf===value.id
      && value.reversalMovement.journalId===value.reversalJournalId && value.reversalDate===body?.date && value.reversalReason===String(body?.reason).trim();
    else if(valid && method==='POST'){
      const kind={'stock-receipts':'receipt','stock-deliveries':'delivery','stock-returns':'customer-return','supplier-returns':'supplier-return'}[resource];
      const sourceKey=kind==='supplier-return'?'receiptLineId':kind==='customer-return'?'deliveryLineId':'documentLineId';
      valid=value.kind===kind && value.number===String(body?.number).trim() && value.date===body?.date
        && (kind==='customer-return'?value.deliveryId===body?.deliveryId && value.reason===String(body?.reason).trim():kind==='supplier-return'?value.receiptId===body?.receiptId && value.reason===String(body?.reason).trim():value.documentId===body?.documentId)
        && Array.isArray(body?.lines) && body.lines.length===value.lines.length && body.lines.every(input=>value.lines.some(line=>
          line[sourceKey]===input[sourceKey] && line.quantity===canonicalQuantity(input.quantity)));
    }
  }
  if(valid && !Array.isArray(value) && Object.hasOwn(value,'companyId'))valid=value.companyId===companyId;
  if(valid && !Array.isArray(value) && value.kind==='supplier-return')valid=text(value.receiptId)
    && value.lines.every(line=>text(line.receiptLineId));
  if(!valid)throw invalid(key,'Stok kaydı veya istenen kapsam uyuşmuyor.');
  return value;
}
export function stockQuantity(value) {
  const normalized=quantity(value)?value:canonicalQuantity(value);
  if(normalized===null)return '-';
  const [whole,fraction]=normalized.split('.');return esc(whole.replace(/\B(?=(\d{3})+(?!\d))/g,'.')+','+fraction);
}
export function stockPolicy() {
  return '<div class="stock-policy"><strong>Geliştirme taslağı: tek şirket deposu, hareketli ağırlıklı ortalama maliyet.</strong><p>Alış kabulü ve satış teslimi kaynak faturaya bağlıdır. Yalnızca yeniden satılabilir ürünlerin satış iadesi, ürünün özgün teslimat maliyetini stoğa döndürür ve kaynak faturanın net/vergi tutarını müşteri lehine düzeltir. Kasa iadesi ayrı, kaynak bağlı yerel sentetik kayıt olarak yapılır; gerçek para talimatı gönderilmez. Geri tarih ve ters kayıt, ürünün son etkin hareketi ve açık dönem kurallarıyla sınırlıdır. Bu politika resmi muhasebe veya mevzuat uyumu beyanı değildir.</p></div>';
}
const stockSource=(id,label)=>`<button class="table-link" data-action="stock-source" data-id="${esc(id)}" data-testid="stock-source-link-${esc(id)}">${esc(label)}</button>`;
export function stockMovementRows(movements,h) {
  return movements.map(item=>`<tr><td>${stockSource(item.id,item.number)}<div class="cell-secondary">${h.date(item.date)} · ${esc({receipt:'Alış kabulü',delivery:'Satış teslimi','customer-return':'Satış iadesi','supplier-return':'Tedarikçiye iade',reversal:'Ters stok hareketi'}[item.kind])}</div></td><td>${h.sourceLink(item.documentId,'Kaynak fatura')}</td><td class="num money">${h.money(item.cost)}</td><td class="num money">${h.money(item.creditTotal)}</td><td>${h.status(item.status)}</td><td>${h.journalLink(item.journalId)}</td></tr>`);
}
function productsPanel(model,h) {
  const products=model.data.products;
  const form=h.editable()?h.card('Yeni ürün kartı','Stok izlenen ürün; birim etiketi için otomatik dönüşüm yapılmaz',`<div class="card-body"><form data-form="product" data-testid="product-form">${h.field('Ürün kodu','code','',{id:'product-code',test:'product-code',max:40})}${h.field('Ürün adı','name','',{id:'product-name',test:'product-name',max:160})}${h.field('Birim','unit','adet',{id:'product-unit',test:'product-unit',max:30,hint:'Örnek: adet. İşlemler aynı ürün birimiyle kaydedilir.'})}${h.field('Barkod (isteğe bağlı)','barcode','',{id:'product-barcode',test:'product-barcode',max:14,required:false,hint:'GTIN-8/12/13/14; şirket içinde benzersiz, sonradan değiştirilemez.'})}${h.formError()}<button type="submit" class="btn btn-primary full-width" data-testid="product-submit">Ürün kartı oluştur</button></form></div>`):'';
  const list=h.card('Ürün kartları','Güncel katalog; tarihsel miktar ve değer stok defterinde gösterilir',h.table(['Kod','Ürün','Birim','Stok defteri'],products.map(item=>`<tr><td class="mono">${esc(item.code)}</td><td class="cell-primary">${esc(item.name)}</td><td>${esc(item.unit)}</td><td><button class="table-link" data-action="stock-ledger" data-id="${esc(item.id)}">Miktar ve değer defteri</button></td></tr>`),'products-table','Henüz ürün yok','Yeni ürün kartı oluşturun; alış ve satış satırlarında bu ürünü seçin.'));
  return `<div class="${h.editable()?'form-layout':'stack'}">${form}${list}</div>`;
}
function targetNotice(copy,h,sourceId) {
  return `<div class="target-unavailable" role="status" data-testid="stock-target-unavailable">${esc(copy)}${sourceId?`<div>${h.sourceLink(sourceId,'Kaynak faturayı incele')}</div>`:''}</div>`;
}
function fulfillmentPanel(model,h) {
  if(!h.editable())return '';
  const stock=model.stock,kind=stock.kind,doc=stock.document;
  const candidates=model.data.documents.filter(item=>item.kind===(kind==='receipt'?'purchase':'sale') && (item.currentStatus || item.status)==='posted');
  const lines=doc?.lines?.filter(line=>line.productId) || [];
  const eligible=doc && (doc.currentStatus || doc.status)==='posted' && lines.some(line=>typeof line.remainingQuantity==='string' && !/^0\.0+$/.test(line.remainingQuantity));
  const notice=stock.documentId && !eligible?targetNotice('Seçilen kaynak için açık ürün satırı bulunmuyor. Başka bir fatura seçilmedi; kaynağı inceleyin veya uygun belgeyi kendiniz seçin.',h,stock.documentId):'';
  const rows=lines.map(line=>`<div class="stock-line" data-stock-line data-id="${esc(line.id)}" data-testid="stock-line-${esc(line.id)}"><div><strong>${esc(line.productCode)} · ${esc(line.productName || line.description)}</strong><p class="hint">Fatura: ${stockQuantity(line.quantity)} ${esc(line.unit)} · İşlenen: ${stockQuantity(line.fulfilledQuantity)} · Kalan: ${stockQuantity(line.remainingQuantity)}</p></div>${h.field('İşlenecek miktar','quantity','',{id:'stock-quantity-'+line.id,test:'stock-quantity-'+line.id,decimal:true,required:false,hint:'En çok 3 ondalık. Boş satır işlenmez.'})}</div>`).join('');
  return h.card(kind==='receipt'?'Kaynak alış kabulü':'Kaynak satış teslimi','Fatura satırı, miktar hareketi ve maliyet kaydı birlikte izlenir',`<div class="card-body"><form data-form="stock-fulfillment" data-testid="stock-fulfillment-form" data-kind="${esc(kind)}">${h.select('Stok işlemi','kind',h.option('receipt','Alış kabulü',kind)+h.option('delivery','Satış teslimi',kind),{id:'stock-fulfillment-kind',test:'stock-fulfillment-kind'})}${h.select('Kaynak fatura','documentId',h.option('','Fatura seçin',stock.documentId || '')+candidates.map(item=>h.option(item.id,item.number+' · '+(item.partyName || ''),stock.documentId)).join(''),{id:'stock-document',test:'stock-document'})}${notice}${h.field('Hareket tarihi','date',model.today,{type:'date',id:'stock-fulfillment-date',test:'stock-fulfillment-date',minDate:doc?.date})}${h.field('Hareket numarası','number','',{id:'stock-fulfillment-number',test:'stock-fulfillment-number',max:80})}<div class="stock-lines">${rows || '<p class="hint">Ürün satırları için kaynak faturayı seçin.</p>'}</div><p class="form-note">Kısmi miktar işleyebilirsiniz. Maliyet kaynak belge ve stok politikasıyla sunucuda belirlenir; burada tutar girilmez. Yetersiz stok, aşan miktar ve geçersiz tarih reddedilir.</p>${h.formError()}<button type="submit" class="btn btn-primary" data-testid="stock-fulfillment-submit"${eligible?'':' disabled'}>${kind==='receipt'?'Alış kabulünü kaydet':'Satış teslimini kaydet'}</button></form></div>`);
}
function returnPanel(model,h) {
  if(!h.editable())return '';
  const stock=model.stock,delivery=stock.delivery;
  const sources=model.data['stock-movements'].filter(item=>item.kind==='delivery' && (item.currentStatus || item.status)==='posted');
  const eligible=delivery && delivery.kind==='delivery' && (delivery.currentStatus || delivery.status)==='posted' && delivery.lines.some(line=>typeof line.returnableQuantity==='string' && !/^0\.0+$/.test(line.returnableQuantity));
  const rows=(delivery?.lines || []).map(line=>`<div class="stock-line" data-stock-line data-id="${esc(line.id)}" data-testid="stock-return-line-${esc(line.id)}"><div><strong>${esc(line.productCode)} · ${esc(line.productName)}</strong><p class="hint">Teslim edilen: ${stockQuantity(line.quantity)} ${esc(line.unit)}${line.returnedQuantity!==undefined?' · İade edilen: '+stockQuantity(line.returnedQuantity):''}</p></div>${h.field('İade miktarı','quantity','',{id:'stock-return-quantity-'+line.id,test:'stock-return-quantity-'+line.id,decimal:true,required:false,hint:'En çok 3 ondalık. Boş satır işlenmez.'})}</div>`).join('');
  return h.card('Özgün teslimata bağlı satış iadesi','Stok maliyeti ve ticari müşteri alacağı aynı işlemde düzeltilir',`<div class="card-body"><form data-form="stock-return" data-testid="stock-return-form">${h.select('Kaynak satış teslimi','deliveryId',h.option('','Teslimat seçin',stock.deliveryId || '')+sources.map(item=>h.option(item.id,item.number,stock.deliveryId)).join(''),{id:'stock-delivery',test:'stock-delivery'})}${stock.deliveryId && !eligible?targetNotice('Seçilen teslimat iade için kullanılamıyor. Başka teslimat seçilmedi.',h,delivery?.documentId):''}${h.field('İade tarihi','date',model.today,{type:'date',id:'stock-return-date',test:'stock-return-date',minDate:delivery?.date})}${h.field('İade numarası','number','',{id:'stock-return-number',test:'stock-return-number',max:80})}${h.field('İade gerekçesi','reason','',{id:'stock-return-reason',test:'stock-return-reason',max:240})}<div class="stock-lines">${rows || '<p class="hint">İade satırları için özgün satış teslimini seçin.</p>'}</div><div class="readonly-note">Yalnızca yeniden satılabilir ürünler iade alınır. Hasarlı ürün, fire ve karantina deposu bu pakette modellenmez. Tam tahsil edilmiş satış iadesi müşteriye borç oluşturabilir. Bu bakiye tekrar tahsilat olarak kaydedilemez; kaynak bağlı yerel kasa iadesi ayrı kaydedilir.</div>${h.formError()}<button type="submit" class="btn btn-primary" data-testid="stock-return-submit"${eligible?'':' disabled'}>Satış iadesini kaydet</button></form></div>`);
}
function supplierReturnPanel(model,h) {
  if(!h.editable())return '';
  const stock=model.stock,receipt=stock.receipt;
  const sources=model.data['stock-movements'].filter(item=>item.kind==='receipt' && (item.currentStatus || item.status)==='posted');
  const eligible=receipt && receipt.kind==='receipt' && (receipt.currentStatus || receipt.status)==='posted'
    && receipt.lines.some(line=>typeof line.returnableQuantity==='string' && !/^0\.0+$/.test(line.returnableQuantity));
  const rows=(receipt?.lines || []).map(line=>'<div class="stock-line" data-stock-line data-id="'+esc(line.id)+'" data-testid="stock-supplier-return-line-'+esc(line.id)+'"><div><strong>'+esc(line.productCode)+' · '+esc(line.productName)+'</strong><p class="hint">Kabul edilen: '+stockQuantity(line.quantity)+' '+esc(line.unit)+' · İade edilen: '+stockQuantity(line.returnedQuantity)+' · İade edilebilir: '+stockQuantity(line.returnableQuantity)+'</p><p class="hint">Özgün kabul satırı maliyeti: '+h.money(line.cost)+' TRY. Seçilen miktarın kesin dağıtımı ve güncel stoktan çıkış maliyeti sunucuda hesaplanır.</p></div>'+h.field('Tedarikçiye iade miktarı','quantity','',{id:'stock-supplier-return-quantity-'+line.id,test:'stock-supplier-return-quantity-'+line.id,decimal:true,required:false,hint:'En çok 3 ondalık. Boş satır işlenmez.'})+'</div>').join('');
  return h.card('Özgün alış kabulüne bağlı tedarikçi iadesi','Fiziksel çıkış, ticari net/vergi düzeltmesi ve maliyet farkları birlikte','<div class="card-body"><form data-form="stock-supplier-return" data-testid="stock-supplier-return-form">'+h.select('Kaynak alış kabulü','receiptId',h.option('','Alış kabulü seçin',stock.receiptId || '')+sources.map(item=>h.option(item.id,item.number,stock.receiptId)).join(''),{id:'stock-receipt',test:'stock-receipt'})+(stock.receiptId && !eligible?targetNotice('Seçilen kabul için iade edilebilir miktar bulunmuyor. Başka alış kabulü seçilmedi.',h,receipt?.documentId):'')+h.field('Tedarikçi iadesi tarihi','date',model.today,{type:'date',id:'stock-supplier-return-date',test:'stock-supplier-return-date',minDate:receipt?.date})+h.field('Tedarikçi iadesi numarası','number','',{id:'stock-supplier-return-number',test:'stock-supplier-return-number',max:80})+h.field('Tedarikçi iadesi gerekçesi','reason','',{id:'stock-supplier-return-reason',test:'stock-supplier-return-reason',max:240})+'<div class="stock-lines">'+(rows || '<p class="hint">İade satırları için özgün alış kabulünü seçin.</p>')+'</div><div class="readonly-note">Taslak üç tutar politikası: mevcut ortalama stok çıkış maliyeti M, özgün kabul maliyeti C ve fatura net düzeltmesi N ayrı izlenir. 689 değerleme farkı M−C; 159 dağıtım artığı C−N olarak kaydedilir. Yetersiz stok ve kaynak miktarını aşan iade reddedilir. Hasar, fire ve karantina senaryosu modellenmez.</div>'+h.formError()+'<button class="btn btn-primary" type="submit" data-testid="stock-supplier-return-submit"'+(eligible?'':' disabled')+'>Tedarikçiye iadeyi kaydet</button></form></div>');
}
function ledgerPanel(model,h) {
  const report=model.stock.report;
  const filter=`<form class="toolbar" data-form="stock-filter">${h.select('Stok ürünü','productId',h.option('','Ürün seçin',model.stock.productId || '')+model.data.products.map(item=>h.option(item.id,item.code+' · '+item.name,model.stock.productId)).join(''),{id:'stock-ledger-product',test:'stock-ledger-product'})}<button class="btn btn-primary" type="submit" data-testid="stock-ledger-submit">Stok defterini getir</button></form>`;
  if(!report)return filter+h.card('Stok defteri','Miktar, değer ve kaynak bağlantıları',h.empty('Stok defteri için ürün seçin','Ürün kartından veya yukarıdaki seçimden defteri açın.','box'));
  const rows=report.rows.map(row=>`<tr><td>${h.date(row.date)}</td><td>${stockSource(row.sourceId,row.number || row.description || 'Stok hareketi')}<div class="cell-secondary">${esc(row.kind)}</div>${h.sourceLink(row.documentId,'Kaynak fatura')}</td><td class="num mono">${stockQuantity(row.quantityDelta)}</td><td class="num money">${h.money(row.valueDelta)}</td><td class="num mono">${stockQuantity(row.quantityBalance)}</td><td class="num money">${h.money(row.valueBalance)}</td><td class="num money">${h.money(row.originalReceiptCost)}</td><td class="num money">${h.money(row.valuationVariance)}</td><td class="num money">${h.money(row.allocationResidual)}</td><td>${h.journalLink(row.journalId)}<div>${h.journalLink(row.sourceJournalId)}</div>${row.receiptId?`<div>${stockSource(row.receiptId,'Kaynak alış kabulü')}</div>`:''}</td></tr>`);
  return filter+h.csvControls(report)+h.card(report.productCode+' · '+report.name,'Seçili tarihe kadar kesinleşmiş stok hareketleri',`<div class="stock-report-summary"><div><span class="caption">Stok miktarı · ${esc(report.unit)}</span><strong data-testid="stock-ledger-quantity">${stockQuantity(report.quantity)}</strong></div><div><span class="caption">Stok değeri · TRY</span><strong data-testid="stock-ledger-value">${h.money(report.value)}</strong></div><div><span class="caption">Birim maliyet · TRY</span><strong>${h.money(report.unitCost)}</strong></div></div><div class="stock-report-meta">${esc(report.scope)} · Üretim: ${esc(report.generatedAt)}<br>${esc(report.costRuleVersion)} · ${esc(report.ruleVersion)}</div>${h.table(['Tarih','Stok / finans kaynağı',{label:'Miktar etkisi',num:true},{label:'Değer etkisi',num:true},{label:'Stok miktarı',num:true},{label:'Stok değeri',num:true},{label:'Özgün kabul C',num:true},{label:'689 değerleme farkı',num:true},{label:'159 dağıtım artığı',num:true},'Fişler'],rows,'stock-ledger-table','Bu tarihte stok hareketi yok','Seçili ürün için bu tarih kapsamında kesinleşmiş hareket bulunmuyor.')}`);
}
export function renderStockPage(model,h) {
  const tabs=[['products','Ürün kartları'],['fulfillment','Alış kabulü / satış teslimi'],['returns','Satış iadesi'],['supplier-returns','Tedarikçiye iade'],['ledger','Miktar ve değer defteri']];
  const content={products:productsPanel,fulfillment:fulfillmentPanel,returns:returnPanel,'supplier-returns':supplierReturnPanel,ledger:ledgerPanel}[model.stock.tab](model,h);
  const movements=h.card('Stok kaynak hareketleri','Fatura, miktar ve maliyet fişi bağlantıları korunur',h.table(['Hareket','Kaynak fatura',{label:'Maliyet',num:true},{label:'Ticari iade kredisi',num:true},'Durum','Maliyet / iade fişi'],stockMovementRows(model.data['stock-movements'],h),'stock-movements-table','Henüz stok hareketi yok','Ürünlü alış faturası ve alış kabulüyle başlayın.'));
  const inventory=model.data.inventory;
  const inventoryRows=inventory.rows.map(row=>`<tr><td><button class="table-link" data-action="stock-ledger" data-id="${esc(row.productId)}">${esc(row.code)} · ${esc(row.name)}</button><div class="cell-secondary">${esc(row.unit)}</div></td><td class="num mono">${stockQuantity(row.quantity)}</td><td class="num money">${h.money(row.value)}</td><td class="num mono">${stockQuantity(row.pendingReceiptQuantity)}</td><td class="num mono">${stockQuantity(row.pendingDeliveryQuantity)}</td></tr>`);
  const summary=h.card('Stok kapsamı','Miktar ve değer, seçili tarih kapsamındaki fiziksel hareketlerden gelir',`<div class="stock-report-summary"><div><span class="caption">Stok değeri · TRY</span><strong><button class="table-link stock-total-link" data-action="stock-account" data-code="153">${h.money(inventory.inventoryValue)}</button></strong></div><div><span class="caption">Teslim edilen satış maliyeti · TRY</span><strong><button class="table-link stock-total-link" data-action="stock-account" data-code="621">${h.money(inventory.costOfGoodsSold)}</button></strong></div><div><span class="caption">Alış kabulü ve iade artık hesabı · TRY</span><strong><button class="table-link stock-total-link" data-action="stock-account" data-code="159">${h.money(inventory.purchaseClearing)}</button></strong></div><div><span class="caption">Kabul bekleyen değer · TRY</span><strong data-testid="stock-pending-receipt-value">${h.money(inventory.pendingReceiptValue)}</strong></div><div><span class="caption">159 iade dağıtım artığı · TRY</span><strong data-testid="stock-return-residual">${h.money(inventory.returnAllocationResidual)}</strong></div><div><span class="caption">689 değerleme farkı · TRY</span><strong><button class="table-link stock-total-link" data-action="stock-account" data-code="689" data-testid="stock-valuation-total">${h.money(inventory.valuationVariance)}</button></strong></div></div><div class="stock-report-meta" data-testid="stock-valuation-scope">${inventory.hasPendingDeliveries?'Teslim edilmemiş ürünlü satış satırları var. Faturalanan gelir ve teslim maliyeti tam eşleşmiş kâr değildir.':'Aktif ürünlü satışların miktar teslimi tamamlanmış. Nakit kapama ayrı bir işlemdir.'} Katalog günceldir; miktar ve değer ${esc(inventory.asOf || 'tüm kesinleşmiş tarihler')} kapsamındadır.</div>${h.table(['Ürün',{label:'Stok miktarı',num:true},{label:'Stok değeri',num:true},{label:'Kabul bekleyen',num:true},{label:'Teslim bekleyen',num:true}],inventoryRows,'inventory-table','Henüz ürün yok','Ürün kartı oluşturduğunuzda miktar ve kaynak kapsamı burada görünür.')}`);
  return `${h.heading('Ürün ve stok','Faturadan fiziksel harekete, miktardan maliyet defterine.')}${h.scopeForm()}${h.readonly()}${stockPolicy()}${summary}<div class="section-gap">${availabilityPanel(model.data.availability,{...h,stockQuantity})}</div><div class="tabs stock-tabs" role="tablist" aria-label="Stok görünümü">${tabs.map(([key,label])=>`<button class="tab${model.stock.tab===key?' active':''}" role="tab" aria-selected="${model.stock.tab===key}" data-action="stock-tab" data-tab="${key}" data-testid="stock-tab-${key}">${label}</button>`).join('')}</div>${content}<div class="section-gap">${movements}</div><div class="section-gap">${h.foot()}</div>`;
}
import { availabilityPanel } from './order-ui.mjs';
