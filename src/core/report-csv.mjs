import { csvFormatPrimitives, CSV_PROFILE_VERSION, CSV_TEXT_GUARD, CSV_MONEY_PROFILE, CSV_MAX_BYTES, CSV_MAX_RECORDS } from './csv.mjs';

// CSV export for the aging report and the VAT summary. Same profile as the
// other report CSVs: UTF-8 BOM, semicolon separator, every cell quoted, risky
// text (starting with = + - @ or containing TAB/CR/LF) prefixed with a TAB so
// spreadsheet programs never evaluate it as a formula, exact decimal-comma money.
const { Output, rawText, textCell, financialDate, object, invalid, moneyCell } = csvFormatPrimitives;

const COMMON = Object.freeze(['Kayıt Türü','CSV Profili','Metin Koruması','Tutar Profili','Rapor','Şirket Kimliği','Para Birimi',
  'Finans Tarihi Kesiti','Üretim Zamanı','Kural Sürümü','Rapor Anlık Görüntüsü']);
export const AGING_CSV_HEADERS = Object.freeze([...COMMON,'Gecikme Referans Tarihi','Taraf','Cari Kimliği','Cari Adı',
  'Vadesi Gelmemiş','1-30 Gün','31-60 Gün','61-90 Gün','90 Günden Fazla','Toplam','En Eski Gecikme (Gün)','Belge Kimlikleri',
  'Müşteri İade Bakiyesi','Tedarikçi İade Alacağı']);
export const VAT_CSV_HEADERS = Object.freeze([...COMMON,'Başlangıç Tarihi','Ay','KDV Oranı','Kaynak Türü','İşlem Tarihi','Fiş Kimliği',
  'Fiş Numarası','Kaynak Kimliği','Açıklama','Hesaplanan KDV','İndirilecek KDV','Fark','Fiş Sayısı','Durum']);
export const REPORT_CSV_RECORD_TYPES = Object.freeze({metadata:'KAPSAM',party:'CARİ',total:'TOPLAM',month:'AY',rate:'ORAN',source:'KAYNAK'});
const BUCKETS = ['current','days1to30','days31to60','days61to90','over90'];

function limits(options) {
  object(options,'options');
  const {maxBytes=CSV_MAX_BYTES,maxRecords=CSV_MAX_RECORDS}=options;
  if(!Number.isSafeInteger(maxBytes)||maxBytes<0||maxBytes>CSV_MAX_BYTES||!Number.isSafeInteger(maxRecords)||maxRecords<0||maxRecords>CSV_MAX_RECORDS)invalid('CSV çıktı sınırları geçersiz.');
  return new Output(maxBytes,maxRecords);
}
function common(resource,report) {
  object(report,'report');
  const companyId=rawText(report.companyId,'companyId');if(!companyId)invalid('companyId: boş kapsam desteklenmez.');
  if(report.currency!=='TRY')invalid('currency: bu profil TRY raporu gerektirir.');
  if(typeof report.snapshotId!=='string'||!/^[a-f0-9]{64}$/u.test(report.snapshotId))invalid('snapshotId: rapor anlık görüntüsü gerekli.');
  if(typeof report.generatedAt!=='string'||!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{3})?Z$/u.test(report.generatedAt))invalid('generatedAt: UTC üretim zamanı gerekli.');
  const rule=resource==='aging'?report.agingRuleVersion:report.vatRuleVersion;
  if(typeof rule!=='string'||!rule)invalid('ruleVersion: kural sürümü gerekli.');
  return [CSV_PROFILE_VERSION,CSV_TEXT_GUARD,CSV_MONEY_PROFILE,resource,textCell(companyId,'companyId'),'TRY',
    report.asOf===null?'all':financialDate(report.asOf,'asOf'),textCell(report.generatedAt,'generatedAt'),textCell(rule,'ruleVersion'),report.snapshotId];
}
const count=(value,label)=>{if(!Number.isSafeInteger(value)||value<0)invalid(label+': sayı gerekli.');return String(value);};
const filename=(resource,report)=>resource+'_'+(report.companyId.replace(/[^A-Za-z0-9_-]/gu,'_').slice(0,100)||'company')+'_'+(report.asOf??'all')+'.csv';
const finish=(resource,report,output)=>({...output.finish(),filename:filename(resource,report),contentType:'text/csv; charset=utf-8',profile:CSV_PROFILE_VERSION,textGuard:CSV_TEXT_GUARD,moneyProfile:CSV_MONEY_PROFILE,snapshotId:report.snapshotId});

/** Format an already authorized aging report; performs no reads. */
export function renderAgingCsv(report,options={}) {
  const output=limits(options),base=common('aging',report),width=AGING_CSV_HEADERS.length-COMMON.length;
  output.append('\uFEFF');output.header(AGING_CSV_HEADERS);
  const reference=financialDate(report.referenceDate,'referenceDate');
  const record=(type,cells)=>{const row=[type,...base,reference,...cells];while(row.length<AGING_CSV_HEADERS.length)row.push('');output.record(row);};
  const meta=Array(width-1).fill('');meta[width-3]=moneyCell(report.customerCredits,'customerCredits',{nonnegative:true});meta[width-2]=moneyCell(report.supplierCredits,'supplierCredits',{nonnegative:true});
  record(REPORT_CSV_RECORD_TYPES.metadata,meta);
  for(const [side,label] of [['receivables','Alacak'],['payables','Borç']]) {
    const data=object(report[side],side);if(!Array.isArray(data.parties))invalid(side+'.parties: liste gerekli.');
    for(const [index,party] of data.parties.entries()) {
      object(party,side+'.parties['+index+']');
      if(!Array.isArray(party.documentIds))invalid('documentIds: liste gerekli.');
      record(REPORT_CSV_RECORD_TYPES.party,[label,textCell(party.partyId,'partyId'),textCell(party.partyName,'partyName'),...BUCKETS.map(key=>moneyCell(party[key],key)),
        moneyCell(party.total,'total'),count(party.oldestOverdueDays,'oldestOverdueDays'),textCell(party.documentIds.map(id=>rawText(id,'documentId')).join(' '),'documentIds')]);
    }
    const totals=object(data.totals,side+'.totals');
    record(REPORT_CSV_RECORD_TYPES.total,[label,'','',...BUCKETS.map(key=>moneyCell(totals[key],key)),moneyCell(totals.total,'total')]);
  }
  return finish('aging',report,output);
}

/** Format an already authorized VAT summary; performs no reads. */
export function renderVatCsv(report,options={}) {
  const output=limits(options),base=common('vat-summary',report);
  output.append('\uFEFF');output.header(VAT_CSV_HEADERS);
  const from=report.from===null?'':financialDate(report.from,'from');
  const amounts=item=>[moneyCell(item.outputVat,'outputVat'),moneyCell(item.inputVat,'inputVat'),moneyCell(item.netVat,'netVat')];
  // Columns after the common block: from, month, rate, sourceType, date, journalId, journalNumber, sourceId, description, output, input, net, count, status
  const record=(type,{month='',rate='',sourceType='',date='',journalId='',journalNumber='',sourceId='',description='',values=['','',''],journals='',status=''})=>
    output.record([type,...base,from,month,rate,sourceType,date,journalId,journalNumber,sourceId,description,...values,journals,status]);
  const totals=object(report.totals,'totals');
  record(REPORT_CSV_RECORD_TYPES.metadata,{values:[moneyCell(totals.outputVat,'outputVat'),moneyCell(totals.inputVat,'inputVat'),moneyCell(totals.netVat,'netVat')],status:textCell(report.position,'position')});
  for(const list of ['months','rates','sources'])if(!Array.isArray(report[list]))invalid(list+': liste gerekli.');
  const rate=value=>value===null?'Eşleşmeyen':textCell(value,'taxRate');
  for(const m of report.months)record(REPORT_CSV_RECORD_TYPES.month,{month:textCell(object(m,'month').month,'month'),values:amounts(m),journals:count(m.journalCount,'journalCount')});
  for(const r of report.rates)record(REPORT_CSV_RECORD_TYPES.rate,{rate:rate(object(r,'rate').taxRate),values:amounts(r),journals:count(r.journalCount,'journalCount')});
  for(const s of report.sources) {
    object(s,'source');if(!Array.isArray(s.rates))invalid('source.rates: liste gerekli.');
    const shared={month:textCell(s.month,'month'),sourceType:textCell(s.sourceType,'sourceType'),date:financialDate(s.date,'date'),journalId:textCell(s.journalId,'journalId'),
      journalNumber:textCell(s.journalNumber,'journalNumber'),sourceId:textCell(s.sourceId,'sourceId'),description:textCell(s.description,'description')};
    for(const r of s.rates)record(REPORT_CSV_RECORD_TYPES.source,{...shared,rate:rate(object(r,'rate').taxRate),values:amounts(r)});
  }
  return finish('vat-summary',report,output);
}
