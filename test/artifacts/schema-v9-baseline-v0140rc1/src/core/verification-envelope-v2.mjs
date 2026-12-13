import { Buffer } from 'node:buffer';
import { PROFILE_CAPACITY_BYTES, PROFILE_CAPACITY_ROWS, PROFILE_CAPACITY_MIB } from './capacity-limits.mjs';
import { createHash } from 'node:crypto';
import { TextDecoder } from 'node:util';

// One fatal, non-streaming decoder is reused; each decode() call is independent.
const STRICT_UTF8=new TextDecoder('utf8',{fatal:true,ignoreBOM:true});
export const VERIFICATION_ENVELOPE_V2='CASHFLOW-LOSSLESS-SQL-VECTOR-v2';
export const ENVELOPE_MAX_BYTES=PROFILE_CAPACITY_BYTES;
const bytes=value=>Buffer.byteLength(JSON.stringify(value),'utf8');
const shape=(v,keys)=>v&&typeof v==='object'&&!Array.isArray(v)&&Object.keys(v).length===keys.length&&keys.every(k=>Object.hasOwn(v,k));
const quote=name=>'"'+name.replaceAll('"','""')+'"';
const fail=message=>{const e=new Error(message);e.code='INTEGRITY_FAILED';e.status=409;throw e;};
const oversized=(normalizedBytes)=>{const e=new Error(`Cash-flow lossless full-field verification envelope exceeds the ${PROFILE_CAPACITY_MIB} MiB normalized JSON budget before financial derivation.`);e.code='CASHFLOW_SOURCE_TOO_LARGE';e.status=413;e.budget={stage:'normalized',normalizedBytes,maximumBytes:ENVELOPE_MAX_BYTES};throw e;};
const realSyntax=value=>typeof value==='string'&&/^-?(?:0|[1-9]\d*)(?:\.\d+)?(?:e[+-]?\d+)?$/i.test(value)&&Number.isFinite(Number(value));
function compareText(a,b){return Buffer.compare(Buffer.from(a,'utf8'),Buffer.from(b,'utf8'));}
function collectPool(tables){
 const frequencies=new Map();
 for(const table of tables)for(const row of table.rows)for(const cell of row)if(typeof cell==='string')frequencies.set(cell,(frequencies.get(cell)??0)+1);
 return selectPool(frequencies);
}
/** The exact dictionary selection for given TEXT frequencies (shared with the capacity fast path). */
export function selectPool(frequencies){
 const textPool=[],lookup=new Map();
 // Sort by exact UTF-8 byte order; each key is encoded once instead of on every comparison.
 const ordered=[...frequencies].map(([text,count])=>[text,count,Buffer.from(text,'utf8')]).sort((a,b)=>Buffer.compare(a[2],b[2]));
 for(const [text,count]of ordered){
  if(count<2)continue;
  const literal=bytes(text),reference=bytes(['t',textPool.length]);
  // Count the literal, dictionary separator and every reference. Global pool
  // metadata is counted in the ACTUAL complete envelope below, never omitted.
  if(count*literal<=literal+1+count*reference)continue;
  lookup.set(text,textPool.length);textPool.push(text);
 }
 return {textPool,lookup};
}
export function encodeVerificationEnvelopeV2(schemaVersion,tables){
 if(!Number.isInteger(schemaVersion)||schemaVersion<8||!Array.isArray(tables))throw new TypeError('Registered schema8+ SQL tables required.');
 const {textPool,lookup}=collectPool(tables);
 return {format:VERIFICATION_ENVELOPE_V2,schemaVersion,textPool,tables:tables.map(({name,columns,rows})=>({name,columns,rows:rows.map(row=>row.map(cell=>typeof cell==='string'&&lookup.has(cell)?['t',lookup.get(cell)]:cell))}))};
}
export function decodeVerificationEnvelopeV2(envelope,{serialized}={}){
 // serialized is accepted only from measureLosslessEnvelopeV2, which passes
 // JSON.stringify(envelope) of this exact, unmodified object.
 if(serialized!==undefined&&typeof serialized!=='string')throw new TypeError('Serialized envelope must be a string.');
 if(!shape(envelope,['format','schemaVersion','textPool','tables'])||envelope.format!==VERIFICATION_ENVELOPE_V2||!Number.isInteger(envelope.schemaVersion)||envelope.schemaVersion<8||!Array.isArray(envelope.textPool)||!Array.isArray(envelope.tables))fail('Invalid lossless SQL envelope header.');
 const canonicalText=serialized??JSON.stringify(envelope),normalizedBytes=Buffer.byteLength(canonicalText,'utf8');if(normalizedBytes>ENVELOPE_MAX_BYTES)oversized(normalizedBytes);
 if(!envelope.textPool.every((value,index)=>typeof value==='string'&&value.isWellFormed()&&(index===0||compareText(envelope.textPool[index-1],value)<0)))fail('Dictionary TEXT values must be unique and ordered exactly.');
 let count=0,expandedValueBytes=0;const names=new Set(),expanded=[];
 const occurrence=(cell)=>{
  expandedValueBytes+=cell===null?0:typeof cell==='string'?Buffer.byteLength(cell,'utf8'):cell[0]==='b'?cell[1].length/2:Buffer.byteLength(cell[1],'utf8');
  if(expandedValueBytes>ENVELOPE_MAX_BYTES){const e=new Error(`Expanded SQL field occurrences exceed the unchanged ${PROFILE_CAPACITY_MIB} MiB source work budget.`);e.code='CASHFLOW_SOURCE_TOO_LARGE';e.status=413;e.budget={stage:'expanded-values',expandedValueBytes,maximumBytes:ENVELOPE_MAX_BYTES};throw e;}
  return cell;
 };
 for(const table of envelope.tables){
  if(!shape(table,['name','columns','rows'])||typeof table.name!=='string'||names.has(table.name)||!Array.isArray(table.columns)||!table.columns.length||!table.columns.every(c=>typeof c==='string')||new Set(table.columns).size!==table.columns.length||!Array.isArray(table.rows))fail('Invalid lossless SQL table metadata.');names.add(table.name);
  const rows=table.rows.map(row=>{
   if(!Array.isArray(row)||row.length!==table.columns.length||++count>PROFILE_CAPACITY_ROWS)fail('Lossless SQL row count or field cardinality differs.');
   return row.map(cell=>{
    if(cell===null)return cell;
    if(typeof cell==='string'){if(!cell.isWellFormed())fail('SQL TEXT cannot contain invalid UTF-8 Unicode surrogates.');return occurrence(cell);}
    if(!Array.isArray(cell)||cell.length!==2)fail('SQL cell type was lost or invented.');
    const [type,value]=cell;
    if(type==='t'){if(!Number.isSafeInteger(value)||value<0||value>=envelope.textPool.length)fail('Dictionary reference is out of range.');return occurrence(envelope.textPool[value]);}
    if(type==='i'&&typeof value==='string'&&/^(?:0|-[1-9]\d*|[1-9]\d*)$/.test(value)&&BigInt(value)>=-9223372036854775808n&&BigInt(value)<=9223372036854775807n)return occurrence(['i',value]);
    if(type==='b'&&typeof value==='string'&&/^(?:[A-F0-9]{2})*$/.test(value))return occurrence(['b',value]);
    if(type==='r'&&realSyntax(value))return occurrence(['r',value]);
    fail('Invalid typed SQL integer, real or blob.');
   });
  });expanded.push({name:table.name,columns:table.columns,rows});
 }
 // Reject duplicate/unused pool records and noncanonical representations. Every
 // persisted field must survive expansion, including original JSON TEXT/order.
 if(JSON.stringify(encodeVerificationEnvelopeV2(envelope.schemaVersion,expanded))!==canonicalText)fail('Lossless SQL envelope is not its canonical complete representation.');
 return expanded;
}
export function readLosslessSQLTables({all,get},definitions){
 return definitions.map(({name,table,columns})=>{
  const declared=get('SELECT sql FROM sqlite_schema WHERE type=\'table\' AND name=?',name)?.sql??'';
  const info=all('PRAGMA table_info('+table+')');
  const primary=info.filter(c=>Number(c.pk)>0).sort((a,b)=>Number(a.pk)-Number(b.pk)).map(c=>quote(c.name));
  const order=/\bWITHOUT\s+ROWID\b/i.test(declared)?primary.join(','):'rowid';if(!order)fail('Registered SQL table has no stable row order.');
  const cells=columns.map(column=>{const f=quote(column);return `json(CASE typeof(${f}) WHEN 'null' THEN 'null' WHEN 'text' THEN json_array('u',hex(CAST(${f} AS BLOB))) WHEN 'integer' THEN json_array('i',CAST(${f} AS TEXT)) WHEN 'real' THEN json_array('r',printf('%!.17g',${f})) WHEN 'blob' THEN json_array('b',hex(${f})) ELSE NULL END)`;});
  // Expression columns have no proof origin metadata. This is raw bounded SQL
  // measurement after the 100k/16MiB physical aggregate gate, not hydration or
  // financial derivation; no pool reference or JSON TEXT is opened here.
  const originalReals=columns.map((column,index)=>`CASE WHEN typeof(${quote(column)})='real' THEN ${quote(column)} ELSE NULL END AS original_real_${index}`);
  const rows=all(`SELECT json_array(${cells.join(',')}) AS cells,${originalReals.join(',')} FROM ${table} ORDER BY ${order}`).map(row=>JSON.parse(row.cells).map((cell,index)=>{
   if(Array.isArray(cell)&&cell[0]==='r'){
    if(!realSyntax(cell[1])||!Object.is(Number(cell[1]),row['original_real_'+index]))fail('Original SQL REAL cannot be represented and recovered exactly as a finite IEEE754 value.');
    return cell;
   }
   if(!Array.isArray(cell)||cell[0]!=='u')return cell;
   try {return STRICT_UTF8.decode(Buffer.from(cell[1],'hex'));}
   catch {fail('SQL TEXT contains invalid original UTF-8; no lossy dictionary normalization is allowed.');}
  }));
  return {name,columns,rows};
 });
}
export function measureLosslessEnvelopeV2(adapter,definitions,schemaVersion){
 const source=readLosslessSQLTables(adapter,definitions),envelope=encodeVerificationEnvelopeV2(schemaVersion,source),serialized=JSON.stringify(envelope),normalizedBytes=Buffer.byteLength(serialized,'utf8');
 if(normalizedBytes>ENVELOPE_MAX_BYTES)oversized(normalizedBytes);
 decodeVerificationEnvelopeV2(envelope,{serialized});
 const tables=envelope.tables.map((table,index)=>({name:table.name,columns:table.columns,rows:table.rows.length,rawBytes:Number(definitions[index].rawBytes),normalizedBytes:bytes(table)}));
 return {format:VERIFICATION_ENVELOPE_V2,schemaVersion,registeredRows:definitions.reduce((n,d)=>n+Number(d.count),0),rawBytes:definitions.reduce((n,d)=>n+Number(d.rawBytes),0),normalizedBytes,maximumRows:PROFILE_CAPACITY_ROWS,maximumBytes:ENVELOPE_MAX_BYTES,tables,dictionaryEntries:envelope.textPool.length,dictionaryBytes:bytes(envelope.textPool),actualEnvelopeSHA256:createHash('sha256').update(serialized).digest('hex'),includesAllRegisteredFieldsAndRows:true,preservesEveryOriginalSQLTypeAndTEXTByte:true,physicalAggregateGateCheckedFirst:true,estimateOnlyDoesNotRewriteSource:true};
}
