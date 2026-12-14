import { formatFixed } from './money.mjs';
import { PROFILE_CAPACITY_ROWS } from './capacity-limits.mjs';

const addExact=(...values)=>values.reduce((sum,value)=>sum+value,0n);
export const VAT_RULE_VERSION='VAT-JOURNAL-191-391-v1';
export const VAT_RATE_RULE_VERSION='VAT-RATE-SOURCE-LINES-v1';
const OUTPUT='391',INPUT='191';
const abs=value=>value<0n?-value:value;
const rateKey=value=>value===null?'':value;

/**
 * Read-only VAT summary straight from posted journal lines on the output (391)
 * and input (191) VAT accounts. Reversals and commercial returns appear in the
 * period of their own journal date, exactly like the ledger.
 *
 * Rate split: each journal's VAT is attributed to the tax rates of its own
 * source lines (document lines; for commercial returns the returned stock lines
 * and their invoice line rate; for a reversal the reversed journal's source).
 * Only an exact match is attributed; anything else stays "unattributed"
 * (taxRate null), so the rate rows always add up to the journal totals.
 */
export function vatMethods({date,fail}) {
  return {
    _vatRateWeights(c,sourceType,sourceId) {
      if(sourceType==='document'||sourceType==='document-reversal')
        return this._all('SELECT tax_rate,SUM(tax) AS tax FROM document_lines WHERE document_id=(SELECT id FROM documents WHERE company_id=? AND id=?) GROUP BY tax_rate ORDER BY tax_rate',c,sourceId).map(r=>({taxRate:r.tax_rate,weight:abs(BigInt(r.tax??0n))}));
      if(sourceType==='stock-movement')
        return this._all('SELECT d.tax_rate,SUM(CASE WHEN s.tax_credit<0 THEN -s.tax_credit ELSE s.tax_credit END) AS tax FROM stock_lines s JOIN document_lines d ON d.id=s.document_line_id WHERE s.company_id=? AND s.movement_id=? GROUP BY d.tax_rate ORDER BY d.tax_rate',c,sourceId).map(r=>({taxRate:r.tax_rate,weight:BigInt(r.tax??0n)}));
      return [];
    },
    _vatSplit(c,journal,amount) {
      if(amount===0n)return [];
      const size=abs(amount),sign=amount<0n?-1n:1n;
      const attempt=weights=>{const total=weights.reduce((sum,w)=>sum+w.weight,0n);return total===size?weights.filter(w=>w.weight>0n).map(w=>({taxRate:w.taxRate,amount:sign*w.weight})):null;};
      let split=attempt(this._vatRateWeights(c,journal.sourceType,journal.sourceId));
      if(!split&&journal.reversalOf){const original=this._get('SELECT source_type,source_id FROM journals WHERE company_id=? AND id=?',c,journal.reversalOf);if(original)split=attempt(this._vatRateWeights(c,original.source_type,original.source_id));}
      return split??[{taxRate:null,amount}];
    },
    _vatSummary(c,asOf,params) {
      const from=params.from===undefined?null:date(params.from,'from');
      if(from&&asOf&&from>asOf)fail('VALIDATION','from tarihi asOf tarihinden sonra olamaz.');
      const clauses=["l.company_id=?","j.status='posted'","l.account_code IN ('391','191')"],args=[c];
      if(from){clauses.push('j.date>=?');args.push(from);}
      if(asOf){clauses.push('j.date<=?');args.push(asOf);}
      const where=clauses.join(' AND ');
      const count=this._get('SELECT COUNT(*) AS count FROM journal_lines l JOIN journals j ON j.company_id=l.company_id AND j.id=l.journal_id WHERE '+where,...args).count;
      if(count>BigInt(PROFILE_CAPACITY_ROWS))fail('VAT_SOURCE_TOO_LARGE','KDV özeti kaynak satırı sınırını aşıyor; daha dar bir tarih aralığı seçin.',413);
      const lines=this._all('SELECT l.account_code,l.debit,l.credit,j.id AS journal_id,j.number AS journal_number,j.date,j.source_type,j.source_id,j.reversal_of,j.description FROM journal_lines l JOIN journals j ON j.company_id=l.company_id AND j.id=l.journal_id WHERE '+where+' ORDER BY j.date,j.created_at,j.id,l.line_no',...args);
      const journals=new Map(),months=new Map(),types=new Map(),rates=new Map();
      let output=0n,input=0n;
      for(const l of lines) {
        const out=l.account_code===OUTPUT?addExact(l.credit,-l.debit):0n,inp=l.account_code===INPUT?addExact(l.debit,-l.credit):0n;
        output=addExact(output,out);input=addExact(input,inp);
        const j=journals.get(l.journal_id)??{date:l.date,month:l.date.slice(0,7),journalId:l.journal_id,journalNumber:l.journal_number,sourceType:l.source_type,sourceId:l.source_id,reversalOf:l.reversal_of,description:l.description,outputVat:0n,inputVat:0n};
        j.outputVat=addExact(j.outputVat,out);j.inputVat=addExact(j.inputVat,inp);journals.set(l.journal_id,j);
      }
      for(const j of journals.values()) {
        const m=months.get(j.month)??{month:j.month,outputVat:0n,inputVat:0n,journalCount:0};
        m.outputVat=addExact(m.outputVat,j.outputVat);m.inputVat=addExact(m.inputVat,j.inputVat);m.journalCount++;months.set(j.month,m);
        const t=types.get(j.sourceType)??{sourceType:j.sourceType,outputVat:0n,inputVat:0n,journalCount:0};
        t.outputVat=addExact(t.outputVat,j.outputVat);t.inputVat=addExact(t.inputVat,j.inputVat);t.journalCount++;types.set(j.sourceType,t);
        const byRate=new Map();
        for(const [field,amount] of [['outputVat',j.outputVat],['inputVat',j.inputVat]])for(const part of this._vatSplit(c,j,amount)) {
          const entry=byRate.get(rateKey(part.taxRate))??{taxRate:part.taxRate,outputVat:0n,inputVat:0n};entry[field]=addExact(entry[field],part.amount);byRate.set(rateKey(part.taxRate),entry);
        }
        j.rates=[...byRate.values()];
        for(const entry of j.rates) {
          const r=rates.get(rateKey(entry.taxRate))??{taxRate:entry.taxRate,outputVat:0n,inputVat:0n,journalCount:0};
          r.outputVat=addExact(r.outputVat,entry.outputVat);r.inputVat=addExact(r.inputVat,entry.inputVat);r.journalCount++;rates.set(rateKey(entry.taxRate),r);
        }
      }
      const amounts=r=>({...r,outputVat:formatFixed(r.outputVat),inputVat:formatFixed(r.inputVat),netVat:formatFixed(addExact(r.outputVat,-r.inputVat))});
      const rateOrder=(a,b)=>a.taxRate===null?1:b.taxRate===null?-1:(a.taxRate.length-b.taxRate.length)||a.taxRate.localeCompare(b.taxRate);
      const net=addExact(output,-input),scope=this._scope(c,asOf);
      return this._reportSnapshot({...scope,from,scope:from?'Financial dates from '+from+' through '+(asOf??'the latest posted date'):scope.scope,vatRuleVersion:VAT_RULE_VERSION,rateRuleVersion:VAT_RATE_RULE_VERSION,accounts:{outputVat:OUTPUT,inputVat:INPUT},
        totals:{outputVat:formatFixed(output),inputVat:formatFixed(input),netVat:formatFixed(net)},position:net>0n?'payable':net<0n?'carry-forward':'zero',
        months:[...months.values()].sort((a,b)=>a.month.localeCompare(b.month)).map(amounts),
        rates:[...rates.values()].sort(rateOrder).map(amounts),
        sourceTypes:[...types.values()].sort((a,b)=>a.sourceType.localeCompare(b.sourceType)).map(amounts),
        sources:[...journals.values()].map(j=>({...amounts(j),rates:j.rates.sort(rateOrder).map(amounts)}))});
    },
  };
}
