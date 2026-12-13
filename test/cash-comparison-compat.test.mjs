import {mkdtemp} from './support/fixture-paths.mjs';
import {EXPECTED_SCHEMA_VERSION} from './support/schema-version.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import {rm,readFile} from 'node:fs/promises';
import {mkdirSync} from 'node:fs';
import { createHash,randomUUID } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import os from 'node:os';
import path from 'node:path';
import { FinanceService } from './support/fixture-service.mjs';
import { FinanceService as Version080Service } from './artifacts/comparison-baseline-v080-20261003/src/core/service.mjs';
import { SCHEMA_VERSION } from '../src/core/schema.mjs';
import { restoreBackup } from '../scripts/storage.mjs';
import { comparisonSources,compareParams,stableComparison,assertComparisonHash,financialFingerprint,COMPANY } from './cash-comparison-helpers.mjs';

const sha=value=>createHash('sha256').update(value).digest('hex');
const stringify=value=>JSON.stringify(value,(_,item)=>typeof item==='bigint'?{integer:item.toString()}:item);
// Compare every old row, excluding only the additive7 carrier/migration record.
function projection(service){return Object.fromEntries(service.db.prepare("SELECT name FROM sqlite_schema WHERE type='table' AND name NOT IN ('proof_objects','document_invoice_refs','document_files') ORDER BY name").all().map(table=>{
  const statement=service.db.prepare(`SELECT * FROM "${table.name}"${table.name==='schema_migrations'?' WHERE version<=6':''} ORDER BY rowid`);statement.setReadBigInts(true);return[table.name,statement.all()];}));}
const stable=value=>{const{generatedAt,...rest}=value;return rest;};

test('genuine schema6 0.8 sources and cached payment receipts survive additive comparison reads and operator CLI backup/restore with byte-preserved provenance',async t=>{
  const directory=await mkdtemp(path.join(os.tmpdir(),'finance-comparison-compat-')), opened=new Set();
  const open=(filename,Service=FinanceService)=>{const service=new Service(filename);opened.add(service);return service;};
  const close=service=>{service.close();opened.delete(service);};
  t.after(async()=>{try{for(const service of opened)service.close();}finally{assert.equal(path.dirname(path.resolve(directory)),path.resolve(os.tmpdir()));assert.ok(path.basename(directory).startsWith('finance-comparison-compat-'));await rm(directory,{recursive:true,force:true});}});
  const filename=path.join(directory,'genuine080.sqlite'),old=open(filename,Version080Service);old.seedDemo();
  const fixture=service=>{const admin=service.getUser('admin-user');return{service,admin,command:(action,input,key=randomUUID())=>service.command(admin,COMPANY,action,input,key),read:(resource,params={})=>service.read(admin,COMPANY,resource,params)};};
  const legacy=fixture(old),sources=comparisonSources(legacy,'LEGACY'),input={documentId:sources.sale.id,cashAccountId:'demo-bank',date:'2026-10-03',amount:'1',number:'COMPARE-LEGACY-REPLAY'},key='compare-genuine080-cached';
  const receipt=legacy.command('payment.post',input,key),oldPlan=legacy.read('cash-flow',{asOf:compareParams.asOf,referenceDate:'2026-10-02',horizonEnd:compareParams.horizonEnd}),oldActual=legacy.read('settlement-list',{asOf:compareParams.actualAsOf,referenceDate:compareParams.actualAsOf});
  assert.equal(old.verifyAll().ok,true);assert.equal(Number(old.db.prepare('PRAGMA user_version').get().user_version),6);
  const rowsHash=sha(stringify(projection(old))),fingerprint=financialFingerprint(old);close(old);
  const current=open(filename),f=fixture(current);assert.equal(SCHEMA_VERSION,EXPECTED_SCHEMA_VERSION);for(const table of ['document_invoice_refs','document_files'])assert.equal(current.db.prepare('SELECT count(*) AS n FROM '+table).get().n,0);assert.equal(sha(stringify(projection(current))),rowsHash);
  const report=f.read('cash-comparison',compareParams);assertComparisonHash(report);assert.equal(report.totals.actualNet,'301.00');assert.equal(report.totals.actualClosingBalance,'20301.00');
  assert.deepEqual(stable(report.plan),stable(oldPlan));assert.deepEqual(stable(report.actual),stable(oldActual));assert.deepEqual(f.command('payment.post',input,key),receipt);
  assert.equal(sha(stringify(projection(current))),rowsHash);assert.equal(financialFingerprint(current),fingerprint);close(current);
  const sourceBytes=sha(await readFile(filename)),backupCwd=path.join(directory,'operator-backup');mkdirSync(backupCwd);
  const cli=spawnSync(process.execPath,[fileURLToPath(new URL('../scripts/backup.mjs',import.meta.url))],{cwd:backupCwd,env:{...process.env,FINANCE_DB:filename},windowsHide:true,timeout:30000,encoding:'utf8',maxBuffer:4*1024*1024});
  assert.equal(cli.error,undefined);assert.equal(cli.status,0,cli.stderr);const backup=JSON.parse(cli.stdout);assert.equal(backup.schemaVersion,SCHEMA_VERSION);assert.equal(backup.migratedForVerification,false);assert.equal(sha(await readFile(filename)),sourceBytes);
  const target=path.join(directory,'restored.sqlite'),restored=restoreBackup({backupPath:backup.backupPath,manifestPath:backup.manifestPath,targetPath:target});assert.equal(restored.ok,true);assert.equal(restored.migrated,false);
  const restarted=open(target),replayed=fixture(restarted);assert.equal(sha(stringify(projection(restarted))),rowsHash);assert.deepEqual(stableComparison(replayed.read('cash-comparison',compareParams)),stableComparison(report));assert.deepEqual(replayed.command('payment.post',input,key),receipt);
  assert.equal(restarted.verifyAll().ok,true);assert.equal(sha(await readFile(filename)),sourceBytes,'The retained operator source is untouched by restore/restart/replay');
});
