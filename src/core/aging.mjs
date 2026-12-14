import { deriveAging } from '../../public/aging.mjs';

/** Read-only receivables/payables aging built on the source-backed settlement list. */
export function agingMethods({fail,now}) {
  return {
    _agingReport(c,params) {
      const list=this._settlementList(c,params);
      let aging;
      try { aging=deriveAging(list); }
      catch(error) { if(error?.code==='VALIDATION')fail('INTEGRITY_FAILED','Aging could not be derived from the settlement sources: '+error.message,409); throw error; }
      return this._cashflowSnapshot({companyId:c,asOf:list.asOf,referenceDate:list.referenceDate,currency:'TRY',ruleVersion:list.ruleVersion,settlementSnapshotId:list.snapshotId,...aging,generatedAt:now()});
    },
  };
}
