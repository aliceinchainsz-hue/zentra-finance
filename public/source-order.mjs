// Optional read-only navigation metadata. Financial command receipts stay unchanged.
const fields=['companyId','orderId','orderNumber','eventId','eventKind','date','documentId','stockMovementId'];
const text=value=>typeof value==='string' && value.trim().length>0;
export function sourceOrderMatches(value,{companyId,id,date,documentId,asOf=null,kind}) {
  if(!Object.hasOwn(value,'orderSource') || value.orderSource===null)return true;
  const source=value.orderSource;
  if(!source || typeof source!=='object' || Array.isArray(source)
    || Object.keys(source).length!==fields.length || !fields.every(key=>text(source[key])))return false;
  return source.companyId===companyId && source.date===date && (!asOf || source.date<=asOf)
    && (kind==='document'
      ?source.eventKind==='fulfill' && source.documentId===id
      :source.stockMovementId===id && source.documentId===documentId
        && source.eventKind===(value.kind==='reversal'?'fulfill-reversal':'fulfill')
        && ['receipt','delivery','reversal'].includes(value.kind));
}
