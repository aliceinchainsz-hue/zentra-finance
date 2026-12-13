// Validate the server's outcome before a financial command can release its retry key.
import { documentReceiptMatches } from './document-receipt.mjs';
import { documentEvidenceMatches } from './document-evidence-ui.mjs';
import { sourceOrderMatches } from './source-order.mjs';
import { periodCreationMatches,periodActivityMatches } from './period-ui.mjs';
import { correctionPreviewMatches,correctionRequestMatches } from './correction-ui.mjs';
// Fetch can reject with DOMException (whose message is read-only), or a frozen
// error supplied by a transport. UI classification must not mutate that cause.
export function editableApiError(cause) {
  const error = new Error(typeof cause?.message === 'string' ? cause.message : String(cause ?? 'Request failed'), {cause});
  for (const field of ['name','status','code','ambiguous','detail','requestId']) {
    if (cause?.[field] !== undefined) error[field] = cause[field];
  }
  return error;
}
const object = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const text = value => typeof value === 'string' && value.trim().length > 0;
const amount = value => typeof value === 'string' && /^-?\d+\.\d{2}$/.test(value);
const financialDate = value => typeof value === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(value);
const normalizedDecimal = value => {
  if(typeof value!=='string' || !/^-?\d+(?:\.\d+)?$/.test(value.trim()))return null;
  const [integer,fraction='']=value.trim().split('.');
  return integer.replace(/^(-?)0+(?=\d)/,'$1')+'.'+fraction.replace(/0+$/,'');
};
const fields = (value, names, predicate=text) => object(value) && names.every(name=>predicate(value[name]));
const posted = value => ['posted','reversed'].includes(value);
const list = (value, predicate) => Array.isArray(value) && value.every(predicate);
const company = value => fields(value,['id','name','currency']);
const party = value => fields(value,['id','code','name']) && ['customer','supplier','both'].includes(value.kind);
const cashAccount = value => fields(value,['id','name']) && ['cash','bank'].includes(value.kind) && amount(value.balance);
const document = value => fields(value,['id','number','partyId','journalId']) && ['sale','purchase'].includes(value.kind)
  && ['date','dueDate'].every(name=>financialDate(value[name])) && ['net','tax','total','outstanding'].every(name=>amount(value[name])) && posted(value.status);
const payment = value => fields(value,['id','number','documentId','cashAccountId','journalId']) && ['receipt','payment'].includes(value.kind)
  && financialDate(value.date) && amount(value.amount) && posted(value.status);
const transfer = value => fields(value,['id','fromCashAccountId','toCashAccountId','reference','journalId'])
  && financialDate(value.date) && amount(value.amount) && value.status==='posted';
const journal = value => fields(value,['id','number','sourceType','sourceId']) && financialDate(value.date) && value.status==='posted';
const journalLine = value => fields(value,['accountCode','accountName']) && amount(value.debit) && amount(value.credit);
const source = value => fields(value,['sourceType','sourceId','journalId']) && financialDate(value.date);
const period = value => fields(value,['id']) && ['start','end'].every(name=>financialDate(value[name])) && ['open','closed'].includes(value.status);
function reportScope(value, url) {
  return fields(value,['companyId','currency','ruleVersion','generatedAt','scope']) && value.currency==='TRY'
    && value.companyId===decodeURIComponent(url.pathname.split('/')[3]) && value.asOf===(url.searchParams.get('asOf') || null);
}
function invalid(key,detail) {
  const error=new Error(key
    ? 'Sunucu yanıtı doğrulanamadı. İşlem gerçekleşmiş olabilir; aynı formu değiştirmeden tekrar gönderin. Aynı işlem anahtarı korunur.'
    : 'Sunucu yanıtı doğrulanamadı. Veriler gösterilmedi; tekrar yükleyin.');
  error.code=key?'AMBIGUOUS_RESPONSE':'INVALID_RESPONSE';error.ambiguous=Boolean(key);error.detail=detail;
  return error;
}
export function validateOutcome(path, value, {method='GET',body,key,expectedActor}={}) {
  const url=new URL(path,'http://localhost');
  let valid=false;
  if(url.pathname==='/api/session' || url.pathname==='/api/login') {
    valid=object(value) && fields(value.user,['id','username','name','tenantId'])
      && ['admin','accountant','viewer'].includes(value.user.role) && Array.isArray(value.user.companyIds) && text(value.csrfToken);
  } else if(url.pathname==='/api/logout') valid=object(value) && value.ok===true;
  else if(url.pathname==='/api/companies') valid=method==='GET'?list(value,company):company(value);
  else {
    const match=url.pathname.match(/^\/api\/companies\/([^/]+)\/([a-z-]+)(?:\/([^/]+))?(?:\/(reverse|close))?$/);
    if(match) {
      const [, , resource, encodedId, operation]=match;
      const id=encodedId?decodeURIComponent(encodedId):null;
      const validators={parties:party,'cash-accounts':cashAccount,documents:document,payments:payment,transfers:transfer,journals:journal,periods:period};
      if(validators[resource]) {
        valid=method==='GET'&&!id?list(value,validators[resource]):validators[resource](value);
        if(valid && id)valid=value.id===id;
        if(valid && operation==='reverse')valid=value.status==='reversed' && text(value.reversalJournalId)
          && financialDate(value.reversalDate) && text(value.reversalReason)
          && (!body || (value.reversalDate===body.date && value.reversalReason===String(body.reason).trim()));
        if(valid && operation==='close')valid=value.status==='closed';
        if(valid && method==='POST' && resource==='periods' && !id)valid=periodCreationMatches(value,{companyId:decodeURIComponent(match[1]),body});
        if(valid && method==='GET' && id && ['documents','payments','transfers','journals'].includes(resource)) {
          valid=resource==='journals'?list(value.lines,journalLine):object(value.journal) && journal(value.journal) && list(value.journal.lines,journalLine);
          if(valid && resource==='documents')valid=Array.isArray(value.lines) && value.lines.length>0
            && value.lines.every(line=>fields(line,['description','quantity','unitPrice','taxRate']) && ['net','tax','total'].every(name=>amount(line[name])))
            && list(value.payments,payment);
          if(valid && resource==='documents' && Object.hasOwn(value,'evidence'))valid=documentEvidenceMatches(value.evidence,{companyId:decodeURIComponent(match[1]),documentId:id});
          if(valid && resource==='documents')valid=sourceOrderMatches(value,{companyId:decodeURIComponent(match[1]),id,date:value.date,asOf:url.searchParams.get('asOf'),kind:'document'});
          if(valid && Object.hasOwn(value,'asOf'))valid=reportScope(value,url);
        }
      } else if(resource==='document-evidence')valid=documentEvidenceMatches(value,{companyId:decodeURIComponent(match[1]),documentId:method==='POST'?body?.documentId:id,input:method==='POST'?body:undefined});
      else if(resource==='correction-preview')valid=method==='GET'&&!id&&correctionPreviewMatches(value,{companyId:decodeURIComponent(match[1]),asOf:url.searchParams.get('asOf')})&&value.sourceJournalId===url.searchParams.get('journalId');
      else if(resource==='correction-requests') {
        const context={companyId:decodeURIComponent(match[1]),asOf:url.searchParams.get('asOf'),id,body:method==='POST'?body:undefined,actor:method==='POST'?expectedActor:undefined};
        valid=method==='GET'&&!id?list(value,v=>correctionRequestMatches(v,context)):correctionRequestMatches(value,context);
      } else if(resource==='overview')valid=reportScope(value,url)
        && ['receivables','payables','cashBalance','netSales','expenses','trialBalanceDifference'].every(name=>amount(value[name]));
      else if(resource==='trial-balance')valid=reportScope(value,url) && ['totalDebit','totalCredit','difference'].every(name=>amount(value[name]))
        && list(value.rows,row=>fields(row,['accountCode','accountName']) && ['debit','credit','balance'].every(name=>amount(row[name])) && list(row.sources,source));
      else if(['party-ledger','cash-ledger'].includes(resource))valid=reportScope(value,url) && amount(value.balance)
        && list(value.rows,row=>source(row) && ['debit','credit','balance'].every(name=>amount(row[name])));
      else if(resource==='audit')valid=Array.isArray(value);
      else if(resource==='period-activity')valid=method==='GET' && !id && reportScope(value,url) && periodActivityMatches(value,url);
      else if(resource==='integrity')valid=object(value) && typeof value.ok==='boolean';
      if(valid && method==='POST' && body) {
        if(Object.hasOwn(body,'amount'))valid=normalizedDecimal(value.amount)!==null && normalizedDecimal(value.amount)===normalizedDecimal(body.amount);
        for(const name of ['number','code','name','kind','partyId','documentId','cashAccountId','fromCashAccountId','toCashAccountId','date','dueDate','reference']) {
          if(operation==='reverse' && name==='date')continue;
          if(Object.hasOwn(body,name) && Object.hasOwn(value,name) && value[name]!==String(body[name]).trim())valid=false;
        }
      }
      if(valid && method==='POST' && resource==='documents' && !id)valid=documentReceiptMatches(value,body);
    }
  }
  if(!valid)throw invalid(key,'Unexpected resource outcome');
  return value;
}
export async function parseApiResponse(response, context) {
  let result;
  try {
    const raw=await response.text();
    if(!raw.trim())throw new Error('Empty response body');
    result=JSON.parse(raw);
  } catch(error) {
    if(response.ok)throw invalid(context.key,'Invalid JSON response');
  }
  if(!response.ok) {
    const error=new Error(result?.message || result?.error?.message || (typeof result?.error==='string'?result.error:'İstek tamamlanamadı. Tekrar deneyin.'));
    error.status=response.status;error.code=result?.code || result?.error?.code || 'HTTP_ERROR';throw error;
  }
  if(!response.headers.get('content-type')?.toLowerCase().includes('application/json'))throw invalid(context.key,'Unexpected response content type');
  return validateOutcome(context.path,result,context);
}
