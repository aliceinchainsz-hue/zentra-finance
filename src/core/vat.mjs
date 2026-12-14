import { formatFixed } from './money.mjs';
import { PROFILE_CAPACITY_ROWS } from './capacity-limits.mjs';

const addExact=(...values)=>values.reduce((sum,value)=>sum+value,0n);
export const VAT_RULE_VERSION='VAT-JOURNAL-191-391-v1';
const OUTPUT='391',INPUT='191';

/**
 * Read-only VAT summary straight from posted journal lines on the output (391)
 * and input (191) VAT accounts. Reversals and commercial returns appear in the
 * period of their own journal date, exactly like the ledger.
 */
export function vatMethods({date,fail}) {
  return {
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
      const journals=new Map(),months=new Map(),types=new Map();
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
      }
      const amounts=r=>({...r,outputVat:formatFixed(r.outputVat),inputVat:formatFixed(r.inputVat),netVat:formatFixed(addExact(r.outputVat,-r.inputVat))});
      const net=addExact(output,-input),scope=this._scope(c,asOf);
      return this._reportSnapshot({...scope,from,scope:from?'Financial dates from '+from+' through '+(asOf??'the latest posted date'):scope.scope,vatRuleVersion:VAT_RULE_VERSION,accounts:{outputVat:OUTPUT,inputVat:INPUT},
        totals:{outputVat:formatFixed(output),inputVat:formatFixed(input),netVat:formatFixed(net)},position:net>0n?'payable':net<0n?'carry-forward':'zero',
        months:[...months.values()].sort((a,b)=>a.month.localeCompare(b.month)).map(amounts),
        sourceTypes:[...types.values()].sort((a,b)=>a.sourceType.localeCompare(b.sourceType)).map(amounts),
        sources:[...journals.values()].map(amounts)});
    },
  };
}
