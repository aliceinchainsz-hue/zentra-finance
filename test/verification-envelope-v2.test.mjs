import test from 'node:test';
import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import {encodeVerificationEnvelopeV2,decodeVerificationEnvelopeV2,readLosslessSQLTables,measureLosslessEnvelopeV2} from '../src/core/verification-envelope-v2.mjs';
import {measureVerificationBudget} from '../src/core/verification-budget.mjs';

test('lossless SQL vector keeps exact original JSON TEXT, NULL, JSON-null TEXT, int64, blob and ordering',()=>{
 const db=new DatabaseSync(':memory:');try{
  db.exec("PRAGMA user_version=8; CREATE TABLE source (key TEXT, original TEXT, amount INTEGER, binary BLOB, ratio REAL); INSERT INTO source VALUES('same-very-long-source-identifier-01',' {\"b\":2,\"a\":1} ',9223372036854775807,x'00FF',1.25),('same-very-long-source-identifier-01','null',-9223372036854775808,x'',0.0),('same-very-long-source-identifier-01',NULL,0,NULL,NULL)");
  const adapter={all:(sql,...args)=>db.prepare(sql).all(...args),get:(sql,...args)=>db.prepare(sql).get(...args)},columns=['key','original','amount','binary','ratio'],defs=[{name:'source',table:'"source"',columns,count:3,rawBytes:170}],original=readLosslessSQLTables(adapter,defs),envelope=encodeVerificationEnvelopeV2(8,original);
  assert.deepEqual(decodeVerificationEnvelopeV2(envelope),original);
  assert.equal(original[0].rows[0][1],' {"b":2,"a":1} ');assert.equal(original[0].rows[1][1],'null');assert.equal(original[0].rows[2][1],null);
  assert.deepEqual(original[0].rows[0][2],['i','9223372036854775807']);assert.deepEqual(original[0].rows[1][2],['i','-9223372036854775808']);assert.deepEqual(original[0].rows[0][3],['b','00FF']);
  assert.equal(envelope.textPool.length,1);assert.equal(measureLosslessEnvelopeV2(adapter,defs,8).normalizedBytes,Buffer.byteLength(JSON.stringify(envelope)));
 }finally{db.close();}
});

test('a reversible dictionary counts all metadata and reduces repeated exact payloads without changing any SQL record',()=>{
 const payload='{"source":"'+ 'Exact UTF-8 ölçüm '.repeat(400)+'"}',tables=[{name:'audit',columns:['id','payload'],rows:Array.from({length:64},(_,i)=>[['i',String(i+1)],payload])}],before=JSON.stringify(tables),envelope=encodeVerificationEnvelopeV2(8,tables);
 assert.deepEqual(decodeVerificationEnvelopeV2(envelope),tables);assert.equal(JSON.stringify(tables),before);assert(Buffer.byteLength(JSON.stringify(envelope))<Buffer.byteLength(before)/20);
 for(const mutate of [e=>e.tables[0].rows[0][1]=['t',999],e=>e.textPool.push('unused extra dictionary value'),e=>e.tables[0].rows[0].pop(),e=>e.tables[0].rows[0][0]=['i','1.0']]){const invalid=structuredClone(envelope);mutate(invalid);assert.throws(()=>decodeVerificationEnvelopeV2(invalid),e=>e.code==='INTEGRITY_FAILED');}
});

test('schema8 raw aggregate guard rejects100001 rows and16MiB before any dictionary/row query',()=>{
 let rowQueries=0;for(const [count,raw,stage]of [[100001,0,'rows'],[1,16777217,'raw']]){
  const adapter={all(sql){if(sql.includes('sqlite_schema'))return[{name:'source'}];if(sql.startsWith('PRAGMA'))return[{name:'payload'}];rowQueries++;throw Error('Guard should have already refused');},get(sql){return sql==='PRAGMA user_version'?{user_version:8}:{count,bytes:raw};}};
  assert.throws(()=>measureVerificationBudget(adapter),e=>e.code==='CASHFLOW_SOURCE_TOO_LARGE'&&e.status===413&&e.budget.stage===stage);
 }assert.equal(rowQueries,0);
});

test('an oversized actual normalized envelope is refused with unchanged16MiB cap',()=>{
 const tables=[{name:'source',columns:['text'],rows:[[ 'x'.repeat(16777216) ]]}];assert.throws(()=>decodeVerificationEnvelopeV2(encodeVerificationEnvelopeV2(8,tables)),e=>e.code==='CASHFLOW_SOURCE_TOO_LARGE'&&e.status===413&&e.budget.maximumBytes===16777216);
});

test('invalid original SQL UTF8 cannot become replacement-character TEXT in normalization',()=>{
 const db=new DatabaseSync(':memory:');try{
  db.exec("CREATE TABLE source (payload TEXT); INSERT INTO source VALUES(CAST(x'FFFFFF' AS TEXT))");
  const adapter={all:(sql,...args)=>db.prepare(sql).all(...args),get:(sql,...args)=>db.prepare(sql).get(...args)};
  assert.throws(()=>readLosslessSQLTables(adapter,[{name:'source',table:'"source"',columns:['payload']}]),e=>e.code==='INTEGRITY_FAILED');
 }finally{db.close();}
});

test('finite SQL REAL edge values recover exactly and NUL/BOM original TEXT bytes survive',()=>{
 const db=new DatabaseSync(':memory:');try{
  db.exec('CREATE TABLE source (ratio REAL, payload TEXT)');
  const insert=db.prepare('INSERT INTO source VALUES(?,?)');
  for(const value of [Number.MAX_VALUE,Number.MIN_VALUE,-Number.MIN_VALUE,2.2250738585072014e-308,Math.PI,0,-0,-Number.MAX_VALUE])insert.run(value,'\uFEFForiginal\u0000text');
  const adapter={all:(sql,...args)=>db.prepare(sql).all(...args),get:(sql,...args)=>db.prepare(sql).get(...args)},defs=[{name:'source',table:'"source"',columns:['ratio','payload'],count:8,rawBytes:400}];
  const source=readLosslessSQLTables(adapter,defs),persisted=db.prepare('SELECT ratio FROM source ORDER BY rowid').all();
  for(let i=0;i<source[0].rows.length;i++){assert.equal(Number(source[0].rows[i][0][1]),persisted[i].ratio);assert.equal(source[0].rows[i][1],'\uFEFForiginal\u0000text');}
  assert.deepEqual(decodeVerificationEnvelopeV2(encodeVerificationEnvelopeV2(8,source)),source);assert(measureLosslessEnvelopeV2(adapter,defs,8).preservesEveryOriginalSQLTypeAndTEXTByte);
 }finally{db.close();}
});

test('SQL infinite REAL and coercible nonnumeric REAL tokens cannot obtain a lossless claim',()=>{
 const db=new DatabaseSync(':memory:');try{
  db.exec('CREATE TABLE source (ratio REAL)');db.prepare('INSERT INTO source VALUES(?)').run(Infinity);
  const adapter={all:(sql,...args)=>db.prepare(sql).all(...args),get:(sql,...args)=>db.prepare(sql).get(...args)},defs=[{name:'source',table:'"source"',columns:['ratio'],count:1,rawBytes:3}];
  assert.throws(()=>measureLosslessEnvelopeV2(adapter,defs,8),e=>e.code==='INTEGRITY_FAILED');
  for(const invalid of [' ','0x10','Infinity','NaN'])assert.throws(()=>decodeVerificationEnvelopeV2(encodeVerificationEnvelopeV2(8,[{name:'source',columns:['ratio'],rows:[[['r',invalid]]]}])),e=>e.code==='INTEGRITY_FAILED');
 }finally{db.close();}
});

test('small dictionary bodies cannot evade the16MiB expanded occurrence limit',()=>{
 const text='x'.repeat(1024),tables=[{name:'source',columns:['payload'],rows:Array.from({length:16385},()=>[text])}],envelope=encodeVerificationEnvelopeV2(8,tables);
 assert(Buffer.byteLength(JSON.stringify(envelope))<1024*1024);
 assert.throws(()=>decodeVerificationEnvelopeV2(envelope),e=>e.status===413&&e.code==='CASHFLOW_SOURCE_TOO_LARGE'&&e.budget.stage==='expanded-values'&&e.budget.maximumBytes===16777216);
 const boundary=[{name:'source',columns:['payload'],rows:Array.from({length:16384},()=>[text])}];assert.deepEqual(decodeVerificationEnvelopeV2(encodeVerificationEnvelopeV2(8,boundary)),boundary);
});
