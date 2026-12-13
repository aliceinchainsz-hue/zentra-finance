export const MAX_CSV_BYTES=16*1024*1024;
export const CSV_PROFILE='FA-CSV-1';
const reports=new Set(['trial-balance','party-ledger','cash-ledger']);
const commonHeaders=['Kayıt Türü','CSV Profili','Metin Koruması','Tutar Profili','Rapor','Şirket Kimliği','Şirket Adı','Para Birimi','Finans Tarihi Kesiti','Tarih Kapsamı','Üretim Zamanı','Kural Sürümü','Rapor Anlık Görüntüsü'];
const trialHeaders=['Hesap Kodu','Hesap Adı','İşlem Tarihi','Kaynak Türü','Kaynak Kimliği','Fiş Kimliği','Fiş Numarası','Ters Kayıt Kaynak Fişi','Açıklama','Özet Borç','Özet Alacak','Özet Bakiye','Hareket Borç','Hareket Alacak','Genel Borç','Genel Alacak','Mizan Farkı'];
const ledgerHeaders=['Cari Kimliği','Cari Adı','Kasa/Banka Kimliği','Kasa/Banka Adı','Hesap Kodu','İşlem Tarihi','Kaynak Türü','Kaynak Kimliği','Fiş Kimliği','Fiş Numarası','Ters Kayıt Kaynak Fişi','Açıklama','Hareket Borç','Hareket Alacak','Hareket Sonrası Bakiye','Son Bakiye'];
const invalid=detail=>Object.assign(new Error('CSV dosyası doğrulanamadı; dosya indirilmedi. Yeniden deneyin.'),{code:'CSV_INVALID_RESPONSE',detail});
const tooLarge=()=>Object.assign(new Error('CSV dosyası 16 MiB sınırını aşıyor. Dosya indirilmedi; daha dar bir rapor kapsamı seçin.'),{code:'CSV_TOO_LARGE'});
const abortError=()=>new DOMException('CSV indirme iptal edildi.','AbortError');
function checkAbort(signal){if(signal?.aborted)throw abortError();}
async function cancelBody(response){if(response.body && !response.body.locked)await response.body.cancel().catch(()=>{});}
async function readBytes(response,{signal,maxBytes}) {
  checkAbort(signal);
  if(!response.body || typeof response.body.getReader!=='function')throw invalid('Yanıt akışı bulunamadı.');
  const reader=response.body.getReader(),chunks=[];let length=0,complete=false;
  const abort=()=>{reader.cancel().catch(()=>{});};
  signal?.addEventListener('abort',abort,{once:true});
  try {
    while(true){
      checkAbort(signal);const result=await reader.read();checkAbort(signal);
      if(result.done){complete=true;break;}
      if(!(result.value instanceof Uint8Array))throw invalid('Yanıt bayt akışı geçersiz.');
      length+=result.value.byteLength;if(length>maxBytes)throw tooLarge();chunks.push(result.value);
    }
    const bytes=new Uint8Array(length);let offset=0;
    for(const chunk of chunks){bytes.set(chunk,offset);offset+=chunk.byteLength;}
    checkAbort(signal);return bytes;
  } finally {
    signal?.removeEventListener('abort',abort);
    if(!complete)await reader.cancel().catch(()=>{});
    reader.releaseLock();
  }
}
async function quotedRows(text,consume,signal) {
  if(!text || !text.endsWith('\r\n'))throw invalid('CSV satır sonu eksik.');
  let position=0,rowIndex=0;
  while(position<text.length){
    const cells=[];
    while(true){
      if(text[position]!=='"')throw invalid('CSV hücresi çift tırnakla başlamalı.');
      ++position;let value='',closed=false;
      while(position<text.length){
        const char=text[position++];
        if(char==='"'){
          if(text[position]==='"'){value+='"';++position;}
          else{closed=true;break;}
        }else value+=char;
      }
      if(!closed)throw invalid('CSV hücresi tamamlanmadı.');
      if(value.length>32767 || (value.match(/\n/g) || []).length>253 || /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/.test(value))throw invalid('CSV hücre içeriği geçersiz.');
      cells.push(value);
      if(text[position]===';'){++position;continue;}
      if(text.slice(position,position+2)!=='\r\n')throw invalid('CSV ayırıcı veya satır sonu geçersiz.');
      position+=2;consume(cells,rowIndex++);break;
    }
    if(rowIndex>100001)throw tooLarge();
    if(rowIndex%512===0){checkAbort(signal);await new Promise(resolve=>setTimeout(resolve,0));checkAbort(signal);}
  }
  return rowIndex;
}
const riskyText=value=>/[\t\r\n]/u.test(value) || /^[=+\-@]/u.test(value.normalize('NFKC').replace(/^[\p{White_Space}\p{Cf}\p{Cc}]*/u,''));
function textCell(value,required=false) {
  if(required && !value)throw invalid('CSV metin alanı eksik.');
  if(riskyText(value) && !value.startsWith('\t'))throw invalid('CSV metin koruması eksik.');
}
function expectedText(value,expected) {
  if(value!==(riskyText(expected)?'\t'+expected:expected))throw invalid('CSV metin kapsamı uyuşmuyor.');
}
function moneyCell(value,nonnegative=false) {
  const guarded=value.startsWith('\t'),raw=guarded?value.slice(1):value;
  const whole=raw.replace(/^-/,'').split(',')[0].replace(/^0+/,'');
  if(!/^-?(?:0|[1-9]\d*),\d{2}$/.test(raw) || (nonnegative && raw.startsWith('-')) || guarded!==(whole.length+2>15))throw invalid('CSV tutar profili geçersiz.');
}
function dateCell(value,asOf) {
  if(!/^\d{4}-\d{2}-\d{2}$/.test(value) || value<'1900-01-01' || value>'9999-12-31')throw invalid('CSV işlem tarihi geçersiz.');
  try{if(new Date(value+'T00:00:00.000Z').toISOString().slice(0,10)!==value)throw invalid('CSV işlem tarihi geçersiz.');}
  catch(error){if(error.code)throw error;throw invalid('CSV işlem tarihi geçersiz.');}
  if(asOf && value>asOf)throw invalid('CSV hareketi tarih kapsamının dışında.');
}
function blanks(cells,indices){if(indices.some(index=>cells[index]!==''))throw invalid('CSV satır türü alanları uyuşmuyor.');}
async function validateProfile(text,{companyId,report,asOf,snapshotId,dimensionId,companyName,scope,ruleVersion,signal}) {
  const trial=report==='trial-balance',headers=[...commonHeaders,...(trial?trialHeaders:ledgerHeaders)];let common,dimension;
  const rows=await quotedRows(text,(cells,index)=>{
    if(cells.length!==headers.length)throw invalid('CSV sütun sayısı geçersiz.');
    if(index===0){if(cells.some((cell,column)=>cell!==headers[column]))throw invalid('CSV sütun başlıkları uyuşmuyor.');return;}
    if(index===1){
      if(cells[0]!=='KAPSAM' || cells[1]!==CSV_PROFILE || cells[2]!=='TAB_PREFIX_FOR_RISKY_TEXT'
        || cells[3]!=='DECIMAL_COMMA_LARGE_AMOUNT_TEXT_TAB' || cells[4]!==report || cells[5]!==companyId
        || cells[7]!=='TRY' || cells[8]!==String(asOf || 'all') || cells[12]!==snapshotId)throw invalid('CSV rapor kapsamı uyuşmuyor.');
      textCell(cells[6],true);textCell(cells[9],true);textCell(cells[11],true);
      if(companyName!==undefined)expectedText(cells[6],companyName);
      if(scope!==undefined)expectedText(cells[9],scope);
      if(ruleVersion!==undefined)expectedText(cells[11],ruleVersion);
      if(!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{3})?Z$/.test(cells[10]) || Number.isNaN(Date.parse(cells[10])))throw invalid('CSV üretim zamanı geçersiz.');
      common=cells.slice(1,13);
      if(trial){blanks(cells,Array.from({length:14},(_,i)=>i+13));moneyCell(cells[27],true);moneyCell(cells[28],true);moneyCell(cells[29]);}
      else {
        if(cells[report==='party-ledger'?13:15]!==dimensionId)throw invalid('CSV hesap kapsamı uyuşmuyor.');
        textCell(cells[report==='party-ledger'?14:16],true);
        dimension=cells.slice(13,17);blanks(cells,report==='party-ledger'?[15,16]:[13,14]);blanks(cells,Array.from({length:11},(_,i)=>i+17));moneyCell(cells[28]);
      }
      return;
    }
    if(!common || common.some((cell,column)=>cells[column+1]!==cell))throw invalid('CSV satır kapsamı uyuşmuyor.');
    if(trial){
      textCell(cells[13],true);textCell(cells[14],true);
      if(cells[0]==='HESAP ÖZETİ'){blanks(cells,[15,16,17,18,19,20,21,25,26,27,28,29]);moneyCell(cells[22],true);moneyCell(cells[23],true);moneyCell(cells[24]);}
      else if(cells[0]==='KAYNAK HAREKETİ'){
        dateCell(cells[15],asOf);[16,17,18,19].forEach(i=>textCell(cells[i],true));[20,21].forEach(i=>textCell(cells[i]));
        blanks(cells,[22,23,24,27,28,29]);[25,26].forEach(i=>moneyCell(cells[i],true));
      }else throw invalid('CSV satır türü geçersiz.');
    }else {
      if(cells[0]!=='HAREKET' || !dimension || dimension.some((cell,column)=>cells[column+13]!==cell))throw invalid('CSV hareket hesap kapsamı uyuşmuyor.');
      [13,14,15,16,17,19,20,21,22,23,24].forEach(i=>textCell(cells[i],[17,19,20,21,22].includes(i)));
      dateCell(cells[18],asOf);moneyCell(cells[25],true);moneyCell(cells[26],true);moneyCell(cells[27]);blanks(cells,[28]);
    }
  },signal);
  if(rows<2)throw invalid('CSV kapsam satırı eksik.');
}
function filename(disposition) {
  const match=/^attachment;\s*filename="([A-Za-z0-9][A-Za-z0-9._-]{0,179}\.csv)"$/i.exec(disposition || '');
  if(!match || match[1].includes('..'))throw invalid('İndirme dosyası adı geçersiz.');
  return match[1];
}
async function httpError(response,signal) {
  let payload;
  try {
    const bytes=await readBytes(response,{signal,maxBytes:65536});
    payload=JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(bytes));
  } catch(error){if(error.name==='AbortError')throw error;}
  const detail=payload?.error;
  return Object.assign(new Error(typeof detail?.message==='string'?detail.message:'CSV isteği tamamlanamadı. Dosya indirilmedi.'),{
    status:response.status,code:typeof detail?.code==='string'?detail.code:'CSV_HTTP_ERROR',requestId:detail?.requestId,
  });
}
export async function readCsvResponse(response,{companyId,report,asOf=null,snapshotId,dimensionId='',companyName,scope,ruleVersion,signal,maxBytes=MAX_CSV_BYTES}={}) {
  try {
    checkAbort(signal);
    if(!response || typeof response.headers?.get!=='function')throw invalid('İndirme yanıtı bulunamadı.');
    if(!response?.ok)throw await httpError(response,signal);
    if(!Number.isSafeInteger(maxBytes) || maxBytes<1 || maxBytes>MAX_CSV_BYTES)throw invalid('İndirme boyutu sınırı geçersiz.');
    if(typeof companyId!=='string' || !companyId || !reports.has(report) || !/^[a-f0-9]{64}$/.test(snapshotId || '')
      || (asOf!==null && !/^\d{4}-\d{2}-\d{2}$/.test(asOf)) || typeof dimensionId!=='string'
      || (report==='trial-balance'?dimensionId!=='':!dimensionId)
      || [companyName,scope,ruleVersion].some(value=>value!==undefined && typeof value!=='string'))throw invalid('İstenen rapor kapsamı geçersiz.');
    if(asOf!==null)dateCell(asOf,null);
    if(response.status!==200 || response.redirected)throw invalid('Beklenmeyen indirme yanıtı.');
    const headers=response.headers;
    if(!/^text\/csv\s*;\s*charset\s*=\s*(?:utf-8|"utf-8")\s*$/i.test(headers.get('content-type') || ''))throw invalid('CSV içerik türü geçersiz.');
    const name=filename(headers.get('content-disposition'));
    const receipt={'x-csv-profile':CSV_PROFILE,'x-csv-company':companyId,'x-csv-report':report,
      'x-csv-as-of':asOf || 'all','x-csv-dimension':dimensionId,'x-csv-snapshot':snapshotId};
    for(const [header,expected] of Object.entries(receipt))if(headers.get(header)!==expected)throw invalid('CSV kapsam başlığı uyuşmuyor: '+header);
    const size=headers.get('x-csv-bytes'),digest=headers.get('x-csv-sha256'),contentLength=headers.get('content-length');
    if(!/^[1-9]\d*$/.test(size || '') || !/^[a-f0-9]{64}$/.test(digest || ''))throw invalid('CSV bütünlük başlığı geçersiz.');
    if(contentLength!==null && contentLength!==size)throw invalid('CSV uzunluk başlıkları uyuşmuyor.');
    const expectedLength=Number(size);if(!Number.isSafeInteger(expectedLength) || expectedLength>maxBytes)throw tooLarge();
    const bytes=await readBytes(response,{signal,maxBytes});checkAbort(signal);
    if(bytes.byteLength!==expectedLength)throw invalid('CSV yanıtı eksik veya beklenenden uzun.');
    if(bytes[0]!==0xef || bytes[1]!==0xbb || bytes[2]!==0xbf)throw invalid('UTF-8 BOM bulunamadı.');
    const actualDigest=[...new Uint8Array(await crypto.subtle.digest('SHA-256',bytes))].map(byte=>byte.toString(16).padStart(2,'0')).join('');
    checkAbort(signal);if(actualDigest!==digest)throw invalid('CSV içerik özeti uyuşmuyor.');
    let text;try{text=new TextDecoder('utf-8',{fatal:true}).decode(bytes.subarray(3));}catch{throw invalid('UTF-8 metni geçersiz.');}
    await validateProfile(text,{companyId,report,asOf,snapshotId,dimensionId,companyName,scope,ruleVersion,signal});checkAbort(signal);
    return {bytes,filename:name};
  } catch(error){if(response?.body)await cancelBody(response);throw error;}
}

// The stock profile reuses byte/quote/Unicode/abort checks while retaining its
// own exact quantity fields and report schema. Legacy report behavior is fixed.
export const csvClientPrimitives=Object.freeze({readBytes,quotedRows,expectedText,textCell,dateCell,
  filename,httpError,checkAbort,cancelBody,invalid,tooLarge});
