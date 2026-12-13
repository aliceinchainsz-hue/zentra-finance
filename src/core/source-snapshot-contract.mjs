import { createHash } from 'node:crypto';

// This is a registered source recipe, never a general JSON compression codec.
// Its renderer is pinned to the immutable reconciliation ledger-prefix v1.
export const SOURCE_SNAPSHOT_MARKER='$financeSourceSnapshot';
export const SOURCE_SNAPSHOT_MAX_BYTES=16*1024*1024;
export const SOURCE_SNAPSHOT_MAX_ROWS=100000;
export const SOURCE_SNAPSHOT_ACTIONS=Object.freeze(['reconciliation.create','reconciliation.confirm','reconciliation.void','period.review-close']);
export const SOURCE_SNAPSHOT_RULE='RECONCILIATION-LEDGER-PREFIX-v1';
export const SOURCE_SNAPSHOT_KEYS=Object.freeze(['companyId','kind','targetId','asOf','currency','ruleVersion','balance','rows']);
export const SOURCE_SNAPSHOT_ROW_KEYS=Object.freeze(['id','journalId','lineNo','date','accountCode','partyId','cashAccountId','debit','credit','balance','sourceType','sourceId','reversalOf','journalNumber','description','sourceAuditId']);
const REFERENCE_KEYS=Object.freeze([SOURCE_SNAPSHOT_MARKER,'tenantId','companyId','kind','targetId','asOf','ruleVersion','anchorId','anchorHash','canonicalSha256','canonicalBytes','jsonSha256','jsonBytes','rowCount','order','keyOrder','rowKeyOrder']);
const sha=value=>createHash('sha256').update(value,'utf8').digest('hex');
const hash=value=>typeof value==='string'&&/^[a-f0-9]{64}$/u.test(value);
const plain=value=>value!==null&&typeof value==='object'&&!Array.isArray(value)&&Object.getPrototypeOf(value)===Object.prototype;
const validDate=value=>typeof value==='string'&&/^\d{4}-\d{2}-\d{2}$/u.test(value)&&Number(value.slice(0,4))>=1900&&Number.isFinite(Date.parse(value+'T00:00:00.000Z'))&&new Date(value+'T00:00:00.000Z').toISOString().slice(0,10)===value;
const equal=(a,b)=>JSON.stringify(a)===JSON.stringify(b);
const error=(message,status=409)=>{const e=new Error(message);e.code=status===413?'RECONCILIATION_SOURCE_TOO_LARGE':'INTEGRITY_FAILED';e.status=status;throw e;};
export function sourceCanonical(value) {
  if(value===null||typeof value==='string'||typeof value==='boolean'||typeof value==='number'&&Number.isFinite(value))return JSON.stringify(value);
  if(Array.isArray(value))return '['+value.map(sourceCanonical).join(',')+']';
  if(plain(value))return '{'+Object.keys(value).sort().map(key=>JSON.stringify(key)+':'+sourceCanonical(value[key])).join(',')+'}';
  return error('Invalid JSON in a registered source snapshot.');
}
const keysFor=(keys,order)=>order==='canonical-v1'?[...keys].sort():[...keys];
export function orderSourceSnapshot(snapshot,order) {
  if(!['canonical-v1','ledger-v1'].includes(order)||!plain(snapshot)||!Array.isArray(snapshot.rows)||!equal(Object.keys(snapshot).sort(),[...SOURCE_SNAPSHOT_KEYS].sort())||snapshot.rows.some(row=>!plain(row)||!equal(Object.keys(row).sort(),[...SOURCE_SNAPSHOT_ROW_KEYS].sort())))error('The source snapshot does not match the pinned ledger formatter.');
  const result={};for(const key of keysFor(SOURCE_SNAPSHOT_KEYS,order))result[key]=key==='rows'?snapshot.rows.map(row=>{const ordered={};for(const field of keysFor(SOURCE_SNAPSHOT_ROW_KEYS,order))ordered[field]=row[field];return ordered;}):snapshot[key];return result;
}
export function sourceSnapshotReference(snapshot,{tenantId,companyId,anchorId,anchorHash,order}) {
  const ordered=orderSourceSnapshot(snapshot,order),canonical=sourceCanonical(ordered),json=JSON.stringify(ordered),canonicalBytes=Buffer.byteLength(canonical),jsonBytes=Buffer.byteLength(json);
  if(ordered.companyId!==companyId)error('The source snapshot differs from its exact company owner.');
  if(canonicalBytes>SOURCE_SNAPSHOT_MAX_BYTES||jsonBytes>SOURCE_SNAPSHOT_MAX_BYTES||ordered.rows.length>SOURCE_SNAPSHOT_MAX_ROWS)error('The reconstructed source snapshot exceeds its supported work budget.',413);
  const ref={[SOURCE_SNAPSHOT_MARKER]:1,tenantId,companyId,kind:ordered.kind,targetId:ordered.targetId,asOf:ordered.asOf,ruleVersion:ordered.ruleVersion,anchorId:String(anchorId),anchorHash,canonicalSha256:sha(canonical),canonicalBytes,jsonSha256:sha(json),jsonBytes,rowCount:ordered.rows.length,order,keyOrder:keysFor(SOURCE_SNAPSHOT_KEYS,order),rowKeyOrder:keysFor(SOURCE_SNAPSHOT_ROW_KEYS,order)};
  return assertSourceSnapshotReference(ref);
}
export function assertSourceSnapshotReference(ref,owner) {
  if(!plain(ref)||!Object.hasOwn(ref,SOURCE_SNAPSHOT_MARKER)||ref[SOURCE_SNAPSHOT_MARKER]!==1||!equal(Object.keys(ref).sort(),[...REFERENCE_KEYS].sort())||!['canonical-v1','ledger-v1'].includes(ref.order)||!equal(ref.keyOrder,keysFor(SOURCE_SNAPSHOT_KEYS,ref.order))||!equal(ref.rowKeyOrder,keysFor(SOURCE_SNAPSHOT_ROW_KEYS,ref.order))||typeof ref.tenantId!=='string'||!ref.tenantId||typeof ref.companyId!=='string'||!ref.companyId||!['party','cash','company'].includes(ref.kind)||typeof ref.targetId!=='string'||!ref.targetId||ref.kind==='company'&&ref.targetId!==ref.companyId||typeof ref.asOf!=='string'||!/^\d{4}-\d{2}-\d{2}$/u.test(ref.asOf)||ref.ruleVersion!==SOURCE_SNAPSHOT_RULE||typeof ref.anchorId!=='string'||ref.anchorId.length>19||!/^(?:0|[1-9][0-9]*)$/u.test(ref.anchorId)||BigInt(ref.anchorId)>9223372036854775807n||!hash(ref.anchorHash)||!hash(ref.canonicalSha256)||!hash(ref.jsonSha256))error('Malformed or unsupported registered source snapshot recipe.');
  if(!validDate(ref.asOf)||['tenantId','companyId','targetId'].some(key=>!ref[key].isWellFormed()))error('A registered source snapshot has an invalid date or Unicode identifier.');
  for(const key of ['canonicalBytes','jsonBytes'])if(!Number.isSafeInteger(ref[key])||ref[key]<0||ref[key]>SOURCE_SNAPSHOT_MAX_BYTES)error('The declared source snapshot exceeds its supported byte budget.',413);
  if(!Number.isSafeInteger(ref.rowCount)||ref.rowCount<0||ref.rowCount>SOURCE_SNAPSHOT_MAX_ROWS)error('The declared source snapshot exceeds its supported row budget.',413);
  if(owner&&(owner.tenantId!==ref.tenantId||owner.companyId!==ref.companyId))error('Registered source snapshot scope differs from its owner.');
  return ref;
}
export function containsSourceSnapshotReference(value) {
  if(Array.isArray(value))return value.some(containsSourceSnapshotReference);
  if(!plain(value))return false;
  return Object.hasOwn(value,SOURCE_SNAPSHOT_MARKER)||Object.values(value).some(containsSourceSnapshotReference);
}
export function parseSourceContractText(text) {
  if(typeof text!=='string'||!text.isWellFormed())error('Registered source proof must be exact UTF-8 TEXT.');
  if(Buffer.byteLength(text)>SOURCE_SNAPSHOT_MAX_BYTES)error('The stored source proof exceeds its supported byte budget.',413);
  try{return JSON.parse(text);}catch{error('Malformed registered source proof JSON.');}
}
export function sourceSnapshotPath(action) {
  if(action==='reconciliation.create')return ['sourceSnapshot'];
  if(action==='reconciliation.confirm'||action==='reconciliation.void')return ['reconciliation','sourceSnapshot'];
  if(action==='period.review-close')return ['review','readinessSnapshot','sourceSnapshot'];
  error('A source snapshot recipe is not permitted for this action.');
}
const atPath=(value,path)=>path.reduce((node,key)=>plain(node)?node[key]:undefined,value);
export function replaceSourceSnapshot(value,path,snapshot) {
  if(!path.length)return snapshot;
  if(!plain(value)||!Object.hasOwn(value,path[0]))error('The source proof has no registered snapshot location.');
  const result={...value};result[path[0]]=replaceSourceSnapshot(value[path[0]],path.slice(1),snapshot);return result;
}
export function sourceTemplateReference(value,path,owner) {
  const candidate=atPath(value,path);if(!containsSourceSnapshotReference(value))return null;
  const ref=assertSourceSnapshotReference(candidate,owner),without=replaceSourceSnapshot(value,path,null);
  if(containsSourceSnapshotReference(without))error('A source snapshot recipe occurs outside its registered location.');
  return ref;
}
export function materializeSourceTemplate(value,path,owner,resolve) {
  const ref=sourceTemplateReference(value,path,owner);if(!ref)return value;
  const snapshot=resolve(ref),expected=sourceSnapshotReference(snapshot,{tenantId:owner.tenantId,companyId:owner.companyId,anchorId:ref.anchorId,anchorHash:ref.anchorHash,order:ref.order});
  if(sourceCanonical(ref)!==sourceCanonical(expected))error('The immutable source does not reproduce the exact registered snapshot.');
  return replaceSourceSnapshot(value,path,orderSourceSnapshot(snapshot,ref.order));
}
// Pre-count before rendering. Physical templates and original snapshot bytes
// both participate; an audit query cannot fan out a small recipe into gigabytes.
export function measureSourceMaterialization(texts,{maxBytes=SOURCE_SNAPSHOT_MAX_BYTES}={}) {
  let bytes=0;
  for(const text of texts) {
    const value=parseSourceContractText(text);let expanded=Buffer.byteLength(text);
    const visit=node=>{if(Array.isArray(node)){for(const child of node)visit(child);}else if(plain(node)){if(Object.hasOwn(node,SOURCE_SNAPSHOT_MARKER)){const ref=assertSourceSnapshotReference(node);expanded+=Math.max(ref.canonicalBytes,ref.jsonBytes)-Buffer.byteLength(JSON.stringify(ref));}else for(const child of Object.values(node))visit(child);}};visit(value);
    bytes+=Math.max(expanded,0);if(bytes>maxBytes)error('The full source proof query exceeds the supported aggregate byte budget.',413);
  }
  return {bytes,maxBytes};
}
