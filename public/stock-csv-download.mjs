import { MAX_CSV_BYTES, csvClientPrimitives } from './csv-download.mjs';
const { readBytes, quotedRows, expectedText, textCell, dateCell, filename, httpError,
  checkAbort, cancelBody, invalid, tooLarge }=csvClientPrimitives;
export const STOCK_CSV_PROFILE='FA-STOCK-CSV-2';
export const STOCK_CSV_HEADERS=Object.freeze([
  'Kayıt Türü','CSV Profili','Metin Koruması','Tutar Profili','Rapor','Şirket Kimliği','Şirket Adı','Para Birimi','Finans Tarihi Kesiti','Tarih Kapsamı','Üretim Zamanı','Kural Sürümü','Rapor Anlık Görüntüsü',
  'Ürün Kimliği','Ürün Kodu','Ürün Adı','Ölçü Birimi','Maliyet Kuralı','Kural Durumu','İşlem Tarihi','Hareket Türü','Stok Hareket Kimliği','Hareket Numarası','Kaynak Belge Kimliği','Kaynak Belge Satırı','Kaynak Teslim Kimliği','Kaynak Teslim Satırı','Mali Fiş Kimliği','Kaynak Belge Fişi','Ters Hareket Kimliği','Miktar Değişimi','Hareket Sonrası Miktar','Stok Değeri Değişimi','Hareket Sonrası Stok Değeri','İade Net Kredisi','İade Vergi Kredisi','Son Stok Miktarı','Son Stok Değeri','Birim Maliyet',
  'Kaynak Alış Kabul Kimliği','Kaynak Alış Kabul Satırı','Özgün Alış Kabul Maliyet Payı','İade Değerleme Farkı','İade Tahsis Kalıntısı',
]);
const exact=(value,scale,nonnegative=false)=>{
  const guarded=value.startsWith('\t'),raw=guarded?value.slice(1):value;
  if(!new RegExp('^-?(?:0|[1-9][0-9]*),[0-9]{'+scale+'}$').test(raw) || (nonnegative&&raw.startsWith('-')))throw invalid('Stok CSV kesin sayı alanı geçersiz.');
  const digits=raw.replace(/^-/,'').split(',')[0].replace(/^0+/,'').length+scale;
  if(guarded!==(digits>15))throw invalid('Stok CSV büyük sayı koruması geçersiz.');
  if(raw.startsWith('-')&&BigInt(raw.replace(',',''))===0n)throw invalid('Stok CSV negatif sıfır desteklenmez.');
  return BigInt(raw.replace(',',''));
};
const blank=(cells,indices)=>{if(indices.some(index=>cells[index]!==''))throw invalid('Stok CSV kayıt türü alanları uyuşmuyor.');};
async function profile(text,context) {
  let common,product,endingQuantity,endingValue,runningQuantity=0n,runningValue=0n,lastDate='';
  const reversals=new Map(),seenLines=new Set();
  const sourceKey=cells=>JSON.stringify([cells[21],cells[24],cells[26],cells[40]]);
  const count=await quotedRows(text,(cells,index)=>{
    if(cells.length!==STOCK_CSV_HEADERS.length)throw invalid('Stok CSV sütun sayısı geçersiz.');
    if(index===0){if(cells.some((value,i)=>value!==STOCK_CSV_HEADERS[i]))throw invalid('Stok CSV başlıkları uyuşmuyor.');return;}
    if(index===1){
      if(cells[0]!=='KAPSAM' || cells[1]!==STOCK_CSV_PROFILE || cells[2]!=='TAB_PREFIX_FOR_RISKY_TEXT'
        || cells[3]!=='DECIMAL_COMMA_LARGE_EXACT_TEXT_TAB' || cells[4]!=='stock-ledger' || cells[5]!==context.companyId
        || cells[7]!=='TRY' || cells[8]!==String(context.asOf??'all') || cells[12]!==context.snapshotId
        || cells[13]!==context.dimensionId || cells[17]!=='STOCK-MWA-HALF-UP-v1' || cells[18]!=='TASLAK')throw invalid('Stok CSV kapsamı uyuşmuyor.');
      [6,9,11,13,14,15,16,17].forEach(i=>textCell(cells[i],true));
      for(const [index,key] of [[6,'companyName'],[9,'scope'],[11,'ruleVersion'],[14,'productCode'],[15,'productName'],[16,'unit'],[17,'costRuleVersion']])
        if(context[key]!==undefined)expectedText(cells[index],context[key]);
      if(!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{3})?Z$/.test(cells[10]) || Number.isNaN(Date.parse(cells[10])))throw invalid('Stok CSV üretim zamanı geçersiz.');
      blank(cells,Array.from({length:17},(_,i)=>19+i));
      blank(cells,[39,40,41,42,43]);
      endingQuantity=exact(cells[36],3,true);endingValue=exact(cells[37],2,true);
      const unitCost=exact(cells[38],4,true);
      const expectedCost=endingQuantity===0n?0n:(endingValue*100000n+endingQuantity/2n)/endingQuantity;
      if((endingQuantity===0n&&endingValue!==0n)||unitCost!==expectedCost)throw invalid('Stok CSV son miktar/değer/birim maliyet tutarsız.');
      common=cells.slice(1,13);product=cells.slice(13,19);return;
    }
    if(cells[0]!=='HAREKET' || !common || common.some((value,i)=>cells[i+1]!==value)
      || product.some((value,i)=>cells[i+13]!==value))throw invalid('Stok CSV satır kapsamı uyuşmuyor.');
    dateCell(cells[19],context.asOf);
    if(cells[19]<lastDate)throw invalid('Stok CSV hareket tarih sırası geçersiz.');
    lastDate=cells[19];
    if(!['receipt','delivery','customer-return','supplier-return','reversal'].includes(cells[20]))throw invalid('Stok CSV hareket türü geçersiz.');
    [21,22,23,24,28].forEach(i=>textCell(cells[i],true));
    [25,26,27,29].forEach(i=>textCell(cells[i]));
    if(cells[20]==='customer-return'){[25,26].forEach(i=>textCell(cells[i],true));}
    const deltaQuantity=exact(cells[30],3),afterQuantity=exact(cells[31],3,true);
    const deltaValue=exact(cells[32],2),afterValue=exact(cells[33],2,true);
    const netCredit=exact(cells[34],2,cells[20]!=='reversal'),taxCredit=exact(cells[35],2,cells[20]!=='reversal');
    const originalReceiptCost=exact(cells[41],2,cells[20]!=='reversal'),variance=exact(cells[42],2),residual=exact(cells[43],2);
    if(cells[20]==='reversal'&&(originalReceiptCost>0n||netCredit>0n||taxCredit>0n))throw invalid('Stok CSV ters iade mali yönü tutarsız.');
    textCell(cells[39]);textCell(cells[40]);
    const supplier=cells[20]==='supplier-return'||(cells[20]==='reversal'&&cells[39]!=='');
    if(supplier){
      [39,40].forEach(i=>textCell(cells[i],true));blank(cells,[25,26]);
      if(variance!==-deltaValue-originalReceiptCost||residual!==originalReceiptCost-netCredit)throw invalid('Stok CSV alış iadesi maliyet/tahsis farkı tutarsız.');
    }else if(cells[39]!==''||cells[40]!==''||originalReceiptCost!==0n||variance!==0n||residual!==0n)throw invalid('Stok CSV alış iade kaynak alanları tutarsız.');
    if(deltaQuantity===0n||runningQuantity+deltaQuantity!==afterQuantity||runningValue+deltaValue!==afterValue)throw invalid('Stok CSV miktar/değer zinciri tutarsız.');
    if((deltaQuantity>0n&&deltaValue<0n)||(deltaQuantity<0n&&deltaValue>0n)||(afterQuantity===0n&&afterValue!==0n))throw invalid('Stok CSV maliyet yönü/boş stok değeri tutarsız.');
    if((cells[20]==='receipt'||cells[20]==='customer-return')&&deltaQuantity<0n || (cells[20]==='delivery'||cells[20]==='supplier-return')&&deltaQuantity>0n)throw invalid('Stok CSV hareket miktar yönü tutarsız.');
    if((cells[20]==='receipt'||cells[20]==='delivery')&&(netCredit!==0n||taxCredit!==0n))throw invalid('Stok CSV kabul/teslim iade kredisi tutarsız.');
    if(cells[27]===''&&(deltaValue!==0n||netCredit!==0n||taxCredit!==0n||originalReceiptCost!==0n||variance!==0n||residual!==0n))throw invalid('Stok CSV mali hareket fişi eksik.');
    const lineKey=sourceKey(cells);
    if(seenLines.has(lineKey))throw invalid('Stok CSV kaynak satırı yinelenemez.');
    seenLines.add(lineKey);
    const financial=[deltaQuantity,deltaValue,netCredit,taxCredit,originalReceiptCost,variance,residual];
    const references=[cells[23],cells[24],cells[25],cells[26],cells[28],cells[39],cells[40]];
    if(cells[20]==='reversal'){
      blank(cells,[29]);
      const original=reversals.get(lineKey);
      if(!original||financial.some((value,i)=>value!==-original.financial[i])
        ||references.some((value,i)=>value!==original.references[i])
        ||Boolean(cells[27])!==original.hasJournal)throw invalid('Stok CSV ters hareket özgün tutar ve kaynaklarla uyuşmuyor.');
      reversals.delete(lineKey);
    }else if(cells[29]!==''){
      if(cells[29]===cells[21])throw invalid('Stok CSV hareket kendi tersi olamaz.');
      const reversalKey=JSON.stringify([cells[29],cells[24],cells[26],cells[40]]);
      if(reversals.has(reversalKey))throw invalid('Stok CSV ters kaynak satırı yinelenemez.');
      reversals.set(reversalKey,{financial,references,hasJournal:Boolean(cells[27])});
    }
    runningQuantity=afterQuantity;runningValue=afterValue;
    blank(cells,[36,37,38]);
  },context.signal);
  if(count<2)throw invalid('Stok CSV kapsam satırı eksik.');
  if(reversals.size)throw invalid('Stok CSV görünür ters hareket satırı eksik.');
  if(runningQuantity!==endingQuantity||runningValue!==endingValue)throw invalid('Stok CSV son bakiye hareketlerle uyuşmuyor.');
}
export async function readStockCsvResponse(response,{companyId,report='stock-ledger',asOf=null,snapshotId,dimensionId='',companyName,scope,ruleVersion,costRuleVersion,productCode,productName,unit,signal,maxBytes=MAX_CSV_BYTES}={}) {
  try {
    checkAbort(signal);
    if(!response || typeof response.headers?.get!=='function')throw invalid('Stok indirme yanıtı bulunamadı.');
    if(!response.ok)throw await httpError(response,signal);
    if(typeof companyId!=='string'||!companyId||report!=='stock-ledger'||typeof dimensionId!=='string'||!dimensionId
      || !/^[a-f0-9]{64}$/.test(snapshotId??'') || (asOf!==null&&typeof asOf!=='string')
      || !Number.isSafeInteger(maxBytes)||maxBytes<1||maxBytes>MAX_CSV_BYTES
      || [companyName,scope,ruleVersion,costRuleVersion,productCode,productName,unit].some(value=>value!==undefined&&typeof value!=='string'))throw invalid('Stok indirme kapsamı geçersiz.');
    if(asOf!==null)dateCell(asOf,null);
    if(response.status!==200||response.redirected)throw invalid('Stok indirme yanıtı beklenmedik.');
    const headers=response.headers;
    if(!/^text\/csv\s*;\s*charset\s*=\s*(?:utf-8|"utf-8")\s*$/i.test(headers.get('content-type')??''))throw invalid('Stok CSV içerik türü geçersiz.');
    const name=filename(headers.get('content-disposition'));
    for(const [key,expected] of Object.entries({'x-csv-profile':STOCK_CSV_PROFILE,'x-csv-company':companyId,'x-csv-report':report,
      'x-csv-as-of':asOf??'all','x-csv-dimension':dimensionId,'x-csv-snapshot':snapshotId}))if(headers.get(key)!==expected)throw invalid('Stok CSV yanıt kapsamı uyuşmuyor: '+key);
    const size=headers.get('x-csv-bytes'),digest=headers.get('x-csv-sha256'),contentLength=headers.get('content-length');
    if(!/^[1-9][0-9]*$/.test(size??'')||!/^[a-f0-9]{64}$/.test(digest??'')||(contentLength!==null&&contentLength!==size))throw invalid('Stok CSV bütünlük başlıkları geçersiz.');
    const expectedLength=Number(size);if(!Number.isSafeInteger(expectedLength)||expectedLength>maxBytes)throw tooLarge();
    const bytes=await readBytes(response,{signal,maxBytes});checkAbort(signal);
    if(bytes.byteLength!==expectedLength||bytes[0]!==0xef||bytes[1]!==0xbb||bytes[2]!==0xbf)throw invalid('Stok CSV bayt uzunluğu/BOM geçersiz.');
    const actual=[...new Uint8Array(await crypto.subtle.digest('SHA-256',bytes))].map(value=>value.toString(16).padStart(2,'0')).join('');
    checkAbort(signal);if(actual!==digest)throw invalid('Stok CSV özeti uyuşmuyor.');
    let text;try{text=new TextDecoder('utf-8',{fatal:true}).decode(bytes.subarray(3));}catch{throw invalid('Stok CSV UTF-8 geçersiz.');}
    await profile(text,{companyId,asOf,snapshotId,dimensionId,companyName,scope,ruleVersion,costRuleVersion,productCode,productName,unit,signal});
    checkAbort(signal);return {bytes,filename:name};
  }catch(error){if(response?.body)await cancelBody(response);throw error;}
}
