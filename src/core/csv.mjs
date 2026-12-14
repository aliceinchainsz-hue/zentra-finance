import { createHash } from 'node:crypto';

export const CSV_PROFILE_VERSION = 'FA-CSV-1';
export const CSV_TEXT_GUARD = 'TAB_PREFIX_FOR_RISKY_TEXT';
export const CSV_MONEY_PROFILE = 'DECIMAL_COMMA_LARGE_AMOUNT_TEXT_TAB';
export const CSV_MAX_BYTES = 16 * 1024 * 1024;
export const CSV_MAX_RECORDS = 100000;
export const CSV_MAX_CELL_UNITS = 32767;
export const CSV_MAX_CELL_LINE_FEEDS = 253;
export const CSV_RECORD_TYPES = Object.freeze({metadata:'KAPSAM',accountSummary:'HESAP ÖZETİ',source:'KAYNAK HAREKETİ',movement:'HAREKET'});

const COMMON_HEADERS = Object.freeze([
  'Kayıt Türü','CSV Profili','Metin Koruması','Tutar Profili','Rapor',
  'Şirket Kimliği','Şirket Adı','Para Birimi','Finans Tarihi Kesiti',
  'Tarih Kapsamı','Üretim Zamanı','Kural Sürümü','Rapor Anlık Görüntüsü',
]);
const TRIAL_HEADERS = Object.freeze([...COMMON_HEADERS,
  'Hesap Kodu','Hesap Adı','İşlem Tarihi','Kaynak Türü','Kaynak Kimliği',
  'Fiş Kimliği','Fiş Numarası','Ters Kayıt Kaynak Fişi','Açıklama',
  'Özet Borç','Özet Alacak','Özet Bakiye','Hareket Borç','Hareket Alacak',
  'Genel Borç','Genel Alacak','Mizan Farkı',
]);
const LEDGER_HEADERS = Object.freeze([...COMMON_HEADERS,
  'Cari Kimliği','Cari Adı','Kasa/Banka Kimliği','Kasa/Banka Adı',
  'Hesap Kodu','İşlem Tarihi','Kaynak Türü','Kaynak Kimliği',
  'Fiş Kimliği','Fiş Numarası','Ters Kayıt Kaynak Fişi','Açıklama',
  'Hareket Borç','Hareket Alacak','Hareket Sonrası Bakiye','Son Bakiye',
]);
export const CSV_HEADERS = Object.freeze({'trial-balance':TRIAL_HEADERS,'party-ledger':LEDGER_HEADERS,'cash-ledger':LEDGER_HEADERS});


function invalid(message) {
  const error=new Error(message);error.status=400;error.code='CSV_INVALID_INPUT';throw error;
}
function tooLarge(message) {
  const error=new Error(message);error.status=413;error.code='CSV_EXPORT_TOO_LARGE';throw error;
}
function object(value,label) {
  if(!value||typeof value!=='object'||Array.isArray(value))invalid(`${label}: nesne gerekli.`);
  return value;
}
function rawText(value,label,{optional=false}={}) {
  if(optional&&(value===null||value===undefined))return '';
  if(typeof value!=='string'||!value.isWellFormed()||/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/u.test(value))invalid(`${label}: desteklenmeyen metin.`);
  if(value.length>CSV_MAX_CELL_UNITS)invalid(`${label}: hücre karakter sınırı aşıldı.`);
  if((value.match(/\n/gu)??[]).length>CSV_MAX_CELL_LINE_FEEDS)invalid(`${label}: hücre satır sonu sınırı aşıldı.`);
  return value;
}
function cellSize(value,label) {
  if(value.length>CSV_MAX_CELL_UNITS)invalid(`${label}: korumalı hücre karakter sınırı aşıldı.`);
  return value;
}
function textCell(value,label,options) {
  const original=rawText(value,label,options);
  // Classification may normalize fullwidth signs. The exported source text is
  // never normalized, trimmed or truncated; the protective TAB is intentional.
  const significant=original.normalize('NFKC').replace(/^[\p{White_Space}\p{Cf}\p{Cc}]*/u,'');
  const risky=/[\t\r\n]/u.test(original)||/^[=+\-@]/u.test(significant);
  return cellSize(risky?`\t${original}`:original,label);
}
function moneyCell(value,label,{nonnegative=false}={}) {
  if(typeof value!=='string'||!/^(-?)(0|[1-9][0-9]*)\.([0-9]{2})$/u.test(value))invalid(`${label}: kanonik kesin tutar gerekli.`);
  if(nonnegative&&value.startsWith('-'))invalid(`${label}: negatif tutar desteklenmez.`);
  if(value.length>CSV_MAX_CELL_UNITS)invalid(`${label}: hücre karakter sınırı aşıldı.`);
  const unsigned=value.startsWith('-')?value.slice(1):value;
  const whole=unsigned.slice(0,-3).replace(/^0+/u,'');
  const formatted=value.replace('.',',');
  // Excel numeric cells have 15-digit precision. Larger exact amounts are
  // deliberately text cells; financial arithmetic never uses Number here.
  return cellSize(whole.length+2>15?`\t${formatted}`:formatted,label);
}
function financialDate(value,label) {
  if(typeof value!=='string'||!/^\d{4}-\d{2}-\d{2}$/u.test(value))invalid(`${label}: ISO finans tarihi gerekli.`);
  const parsed=new Date(`${value}T00:00:00.000Z`);
  if(!Number.isFinite(parsed.getTime())||parsed.toISOString().slice(0,10)!==value)invalid(`${label}: geçersiz finans tarihi.`);
  return value;
}
function optionalReference(value,label) { return textCell(value,label,{optional:true}); }
const quoted = value => `"${value.replaceAll('"','""')}"`;

class Output {
  constructor(maxBytes,maxRecords) {
    this.maxBytes=maxBytes;this.maxRecords=maxRecords;this.byteLength=0;this.recordCount=0;
    this.chunks=[];this.current=null;this.used=0;this.hash=createHash('sha256');
  }
  append(value) {
    const length=Buffer.byteLength(value,'utf8');
    if(this.byteLength+length>this.maxBytes)tooLarge('CSV dosya boyutu sınırını aşıyor; daha dar kapsam seçin.');
    const bytes=Buffer.from(value,'utf8');
    this.byteLength+=bytes.length;this.hash.update(bytes);
    for(let offset=0;offset<bytes.length;) {
      if(!this.current)this.current=Buffer.allocUnsafe(64*1024);
      const count=Math.min(bytes.length-offset,this.current.length-this.used);
      bytes.copy(this.current,this.used,offset,offset+count);this.used+=count;offset+=count;
      if(this.used===this.current.length){this.chunks.push(this.current);this.current=null;this.used=0;}
    }
  }
  header(cells) { this.append(`${cells.map(quoted).join(';')}\r\n`); }
  record(cells) {
    if(this.recordCount>=this.maxRecords)tooLarge('CSV kayıt sayısı sınırını aşıyor; daha dar kapsam seçin.');
    this.append(`${cells.map(quoted).join(';')}\r\n`);this.recordCount++;
  }
  finish() {
    if(this.current&&this.used)this.chunks.push(this.current.subarray(0,this.used));
    return {chunks:this.chunks,byteLength:this.byteLength,sha256:this.hash.digest('hex'),recordCount:this.recordCount};
  }
}

function scopeCells(resource,report) {
  const companyId=rawText(report.companyId,'companyId');
  if(!companyId)invalid('companyId: boş kapsam desteklenmez.');
  const companyName=rawText(report.companyName,'companyName');
  if(!companyName)invalid('companyName: boş şirket adı desteklenmez.');
  if(report.currency!=='TRY')invalid('currency: bu profil TRY raporu gerektirir.');
  if(typeof report.snapshotId!=='string'||!/^[a-f0-9]{64}$/u.test(report.snapshotId))invalid('snapshotId: rapor anlık görüntüsü gerekli.');
  if(typeof report.generatedAt!=='string'||!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{3})?Z$/u.test(report.generatedAt)||!Number.isFinite(new Date(report.generatedAt).getTime()))invalid('generatedAt: UTC üretim zamanı gerekli.');
  const asOf=report.asOf===null?'all':financialDate(report.asOf,'asOf');
  if(typeof report.scope!=='string'||!report.scope||typeof report.ruleVersion!=='string'||!report.ruleVersion)invalid('scope/ruleVersion: rapor kapsamı gerekli.');
  return ['',CSV_PROFILE_VERSION,CSV_TEXT_GUARD,CSV_MONEY_PROFILE,resource,
    textCell(companyId,'companyId'),textCell(companyName,'companyName'),'TRY',asOf,
    textCell(report.scope,'scope'),textCell(report.generatedAt,'generatedAt'),textCell(report.ruleVersion,'ruleVersion'),report.snapshotId];
}

function sourceCells(source,label) {
  object(source,label);
  return [financialDate(source.date,`${label}.date`),textCell(source.sourceType,`${label}.sourceType`),textCell(source.sourceId,`${label}.sourceId`),
    textCell(source.journalId,`${label}.journalId`),textCell(source.journalNumber,`${label}.journalNumber`),
    optionalReference(source.reversalOf,`${label}.reversalOf`),textCell(source.description,`${label}.description`)];
}

/**
 * Format one already-authorized service.read report without additional DB reads.
 * The complete output is validated and bounded before an HTTP response starts.
 * recordCount includes the mandatory KAPSAM record, but excludes the header.
 */
export function renderReportCsv(resource,report,options={}) {
  if(!Object.hasOwn(CSV_HEADERS,resource))invalid('CSV rapor türü desteklenmiyor.');
  object(report,'report');
  object(options,'options');
  const {maxBytes=CSV_MAX_BYTES,maxRecords=CSV_MAX_RECORDS}=options;
  if(!Array.isArray(report.rows))invalid('report.rows: rapor satırları gerekli.');
  if(!Number.isSafeInteger(maxBytes)||maxBytes<0||maxBytes>CSV_MAX_BYTES||!Number.isSafeInteger(maxRecords)||maxRecords<0||maxRecords>CSV_MAX_RECORDS)invalid('CSV çıktı sınırları geçersiz.');
  const common=scopeCells(resource,report),output=new Output(maxBytes,maxRecords);
  output.append('\uFEFF');output.header(CSV_HEADERS[resource]);
  const record=(type,extra)=>output.record([type,...common.slice(1),...extra]);
  if(resource==='trial-balance') {
    const meta=Array(17).fill('');
    meta[14]=moneyCell(report.totalDebit,'totalDebit',{nonnegative:true});
    meta[15]=moneyCell(report.totalCredit,'totalCredit',{nonnegative:true});
    meta[16]=moneyCell(report.difference,'difference');record(CSV_RECORD_TYPES.metadata,meta);
    for(const [index,row] of report.rows.entries()) {
      object(row,`rows[${index}]`);
      if(!Array.isArray(row.sources))invalid(`rows[${index}].sources: kaynak satırları gerekli.`);
      const account=[textCell(row.accountCode,'accountCode'),textCell(row.accountName,'accountName')];
      const summary=Array(17).fill('');summary[0]=account[0];summary[1]=account[1];
      summary[9]=moneyCell(row.debit,'debit',{nonnegative:true});summary[10]=moneyCell(row.credit,'credit',{nonnegative:true});summary[11]=moneyCell(row.balance,'balance');
      record(CSV_RECORD_TYPES.accountSummary,summary);
      for(const [sourceIndex,source] of row.sources.entries()) {
        const detail=Array(17).fill('');detail[0]=account[0];detail[1]=account[1];
        const sourceValues=sourceCells(source,`rows[${index}].sources[${sourceIndex}]`);
        sourceValues.forEach((value,position)=>detail[position+2]=value);
        detail[12]=moneyCell(source.debit,'source.debit',{nonnegative:true});detail[13]=moneyCell(source.credit,'source.credit',{nonnegative:true});
        record(CSV_RECORD_TYPES.source,detail);
      }
    }
  } else {
    const party=resource==='party-ledger';
    const selectedId=rawText(party?report.partyId:report.cashAccountId,party?'partyId':'cashAccountId');
    if(!selectedId)invalid('Defter kapsam kimliği gerekli.');
    const dimension=party?[textCell(selectedId,'partyId'),textCell(report.name,'name'),'','']:['','',textCell(selectedId,'cashAccountId'),textCell(report.name,'name')];
    const meta=[...dimension,...Array(12).fill('')];meta[15]=moneyCell(report.balance,'balance');record(CSV_RECORD_TYPES.metadata,meta);
    for(const [index,row] of report.rows.entries()) {
      object(row,`rows[${index}]`);
      const detail=[...dimension,textCell(row.accountCode,'accountCode'),...sourceCells(row,`rows[${index}]`),
        moneyCell(row.debit,'debit',{nonnegative:true}),moneyCell(row.credit,'credit',{nonnegative:true}),moneyCell(row.balance,'balance'),''];
      record(CSV_RECORD_TYPES.movement,detail);
    }
  }
  const company=report.companyId.replace(/[^A-Za-z0-9_-]/gu,'_').slice(0,100)||'company';
  return {...output.finish(),filename:`${resource}_${company}_${report.asOf??'all'}.csv`,contentType:'text/csv; charset=utf-8',profile:CSV_PROFILE_VERSION,
    textGuard:CSV_TEXT_GUARD,moneyProfile:CSV_MONEY_PROFILE,snapshotId:report.snapshotId};
}

// Shared serialization guards for the distinct stock profile. Existing report
// formatting retains its original contract and exact two-decimal money fields.
export const csvFormatPrimitives = Object.freeze({ Output, rawText, textCell, financialDate,
  scopeCells, object, invalid, tooLarge, cellSize, moneyCell });
