import test from 'node:test';
import assert from 'node:assert/strict';
import { resolve } from 'node:path';
import { FinanceService } from './support/fixture-service.mjs';
import { scaleOracle, parseScaleArgs, buildScaleFixture, allTablesFingerprint, registeredBudgets, assertScaleFinancialSources, collectScaleReports, assertScaleReportOracles } from '../scripts/scale-acceptance.mjs';

test('512-command-profile oracle has independent literal cents, physical source counts, per-party declarations and daily comparison expectations', () => {
  const oracle = scaleOracle(512, { year: 2026 });
  assert.deepEqual(oracle.money, { receivables:'19200.00', payables:'9602.40', cashBalance:'24795.20', bankBalance:'24714.72', cashAccountBalance:'80.48', netSales:'24002.40', expenses:'12007.20', baselineAR:'30722.56', baselineAP:'15370.24', actualInflow:'10563.04', actualOutflow:'5767.84', actualNet:'4795.20', plannedToDateInflow:'23041.92', plannedToDateOutflow:'11527.68', plannedToDateNet:'11514.24', plannedHorizonNet:'15352.32', plannedToDateClosingBalance:'31514.24', plannedHorizonClosingBalance:'35352.32', closingDifference:'-6719.04', overdueReceivables:'8960.00', overduePayables:'4481.12' });
  assert.deepEqual(oracle.counts, { documents:512, document_lines:512, payments:512, transfers:16, journals:1105, journal_lines:2754, audit:1113, outbox:1113, idempotency:1112 });
  assert.deepEqual(oracle.partyBalances, { sale:['3840.00','5120.00','5120.00','5120.00'], purchase:['-1920.48','-2560.64','-2560.64','-2560.64'] });
  assert.equal(oracle.activePerKind,240); assert.equal(oracle.events,560); assert.deepEqual(oracle.activeByDueDatePerKind,[48,64,64,64]);
  assert.deepEqual(oracle.buckets.map(bucket=>[bucket.plannedNet,bucket.actualNet,bucket.variance,bucket.closingDifference]), [['3838.08','5114.88','1276.80','1276.80'],['3838.08','-319.68','-4157.76','-2880.96'],['3838.08','0.00','-3838.08','-6719.04'],['3838.08',null,null,null]]);
});

test('bounded parametric oracles preserve exact symmetry and reject fractional, undersized, oversized and malformed profiles', () => {
  const small=scaleOracle(32,{year:2026}),large=scaleOracle(2048,{year:2026});
  assert.equal(small.money.receivables,'1200.00'); assert.equal(small.money.payables,'600.15'); assert.equal(small.money.cashBalance,'20299.70');
  assert.equal(large.money.receivables,'76800.00'); assert.equal(large.money.payables,'38409.60'); assert.equal(large.money.cashBalance,'39180.80'); assert.equal(large.money.bankBalance,'38858.88'); assert.equal(large.money.cashAccountBalance,'321.92');
  assert.equal(large.counts.documents,2048);assert.equal(large.activePerKind,960);assert.equal(large.counts.journals,4417);
  for(const documents of [0,16,31,33,2049,4096,512.1,'512',NaN,Infinity])assert.throws(()=>scaleOracle(documents));
  for(const year of [1899,9999,'2026',2026.5])assert.throws(()=>scaleOracle(32,{year}));
});

test('CLI normalizes a new output path and keeps financial-volume and deliberately invalid SQL guard modes separate', () => {
  assert.deepEqual(parseScaleArgs(['--out','data/acceptance/scale-512']),{documents:512,guardOnly:false,out:resolve('data/acceptance/scale-512')});
  assert.deepEqual(parseScaleArgs(['--documents','2048','--out','data/acceptance/scale-2048']),{documents:2048,guardOnly:false,out:resolve('data/acceptance/scale-2048')});
  assert.deepEqual(parseScaleArgs(['--guard-only','--out','data/acceptance/guards']),{documents:512,guardOnly:true,out:resolve('data/acceptance/guards')});
  for(const args of [[],['--out'],['--out',''],['--out','one','--out','two'],['--out','one','--documents','512.0'],['--out','one','--documents','1e3'],['--out','one','--documents','4096'],['--out','one','--unknown'],['--out','one','--guard-only','--documents','32'],['--out','one','--guard-only','--guard-only']])assert.throws(()=>parseScaleArgs(args));
});

test('a small genuine command fixture reconciles literal finance, every source journal/inverse and roles/idempotency without changing any persisted table', t => {
  const service=new FinanceService(':memory:');t.after(()=>service.close());
  const fixture=buildScaleFixture(service,{documents:32}),before=allTablesFingerprint(service),evidence=assertScaleFinancialSources(fixture),budgets=registeredBudgets(service);
  assert.equal(evidence.sourceVerifyAll,true);assert.equal(evidence.journalCount,70);assert.equal(evidence.journalLineCount,174);assert.equal(evidence.inverseCount,4);assert.deepEqual(allTablesFingerprint(service),before);
  assert.equal(budgets.rows,Object.entries(before.counts).filter(([name])=>!name.startsWith('sqlite_')).reduce((sum,[,count])=>sum+count,0));
  assert.ok(budgets.rawBytes>0);assert.ok(budgets.serializedBytes>budgets.rawBytes);assert.equal(budgets.excludesRepeatedDisplayFieldsAndFinalDTO,true);
});

test('native source witnesses validate real historical/current reports before independent cutoff, cash bridge, bucket and collection-priority checks', async t => {
  const service=new FinanceService(':memory:');t.after(()=>service.close());const fixture=buildScaleFixture(service,{documents:32}),before=allTablesFingerprint(service),result=await collectScaleReports(fixture);
  assert.equal(result.availability,'accepted');assert.equal(result.monetaryAssertionsExecuted,true);assert.equal(result.nativeSourceValidation,true);assert.equal(result.readonly,true);assert.equal(result.raw.baseline.sourceSnapshot.payments.length,0);assert.equal(result.raw.priority.visibleCount,15);assert.equal(result.raw.priority.visibleRemaining,'1200.00');assert.deepEqual(allTablesFingerprint(service),before);
});

test('independent volume acceptance rejects cent drift, omitted neutral source identities and invented cutoff buckets while preserving the source database', async t => {
  const service=new FinanceService(':memory:');t.after(()=>service.close());const fixture=buildScaleFixture(service,{documents:32}),result=await collectScaleReports(fixture),before=allTablesFingerprint(service);
  const alteredTotal=structuredClone(result.raw);alteredTotal.comparison.totals.actualInflow='660.20';assert.throws(()=>assertScaleReportOracles(fixture,alteredTotal));
  const omitted=structuredClone(result.raw);omitted.comparison.events=omitted.comparison.events.filter(event=>event.direction!=='neutral');assert.throws(()=>assertScaleReportOracles(fixture,omitted));
  const wrongCut=structuredClone(result.raw);wrongCut.comparison.buckets[3].actualNet='0.00';assert.throws(()=>assertScaleReportOracles(fixture,wrongCut));
  assert.deepEqual(allTablesFingerprint(service),before);
});
