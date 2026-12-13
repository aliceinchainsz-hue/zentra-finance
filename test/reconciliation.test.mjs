import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { reconciliationFixture, reconciliationCounts, expectDomain, independentLedgerBalance } from './reconciliation-helpers.mjs';
import { concurrentCommands } from './orders-helpers.mjs';

const C = 'demo-company';
function invoice(f, kind, number, totalNet, date = '2026-10-01', extra = {}) {
  return f.command('document.post', { kind, number, partyId: kind === 'sale' ? 'demo-customer' : 'demo-supplier', date,
    dueDate: '2026-10-31', lines: [{ description: 'Synthetic reconciliation ' + number, quantity: '1', unitPrice: totalNet, taxRate: '20' }], ...extra });
}
function payment(f, document, amount, number, date = '2026-10-02') {
  return f.command('payment.post', { documentId: document.id, cashAccountId: 'demo-bank', amount, number, date });
}
function transfer(f, from, to, amount, reference, date = '2026-10-02') {
  return f.command('transfer.post', { fromCashAccountId: from, toCashAccountId: to, amount, reference, date });
}
function sourceIds(preview) { return preview.rows.map(row => row.sourceId); }
function financialCounts(counts) { return Object.fromEntries(Object.entries(counts).filter(([key]) => ['documents','document_lines','payments','refunds','transfers','journals','journal_lines'].includes(key))); }

test('signed customer, supplier and cash statements retain every exact journal source without changing financial records', async t => {
  const f = await reconciliationFixture(t), sale = invoice(f, 'sale', 'RECON-SALE', '1000'), buy = invoice(f, 'purchase', 'RECON-BUY', '500');
  const incoming = payment(f, sale, '400', 'RECON-IN'), outgoing = payment(f, buy, '250', 'RECON-OUT');
  const before = reconciliationCounts(f.service);
  for (const [kind, target, value, ids] of [
    ['party','demo-customer','800.00',[sale.id,incoming.id]],
    ['party','demo-supplier','-350.00',[buy.id,outgoing.id]],
    ['cash','demo-bank','20150.00',['demo-bank',incoming.id,outgoing.id]],
  ]) {
    const preview = f.preview(kind, target); assert.equal(preview.balance, value);
    assert.deepEqual([...sourceIds(preview)].sort(), ids.sort()); assert.equal(new Set(preview.rows.map(row => row.id)).size, preview.rows.length);
    assert.equal(independentLedgerBalance(preview.rows), BigInt(value.replace('.', '')));
    for (const row of preview.rows) {
      const journal = f.read('journal', { id: row.journalId }), line = journal.lines.find(item => item.lineNo === row.lineNo);
      assert.ok(line, 'review snapshot resolves to the original immutable journal line');
      assert.deepEqual([line.debit,line.credit,line.accountCode], [row.debit,row.credit,row.accountCode]);
    }
    const created = f.create(kind, target, value), confirmed = f.confirm(created);
    assert.equal(created.ledgerBalance, value); assert.equal(created.declaredBalance, value); assert.equal(created.difference, '0.00');
    assert.equal(confirmed.reconciliation.status, 'confirmed'); assert.equal(f.detail(created).freshness.isCurrent, true);
  }
  // New dimensions are born after the migration/seed foundation. Their exact
  // typed creation audit, including the cash receipt's zero balance, must be
  // replayed before even an empty reconciliation snapshot can be trusted.
  const humanText='Synthetic\tquoted "Ödeme" 😀\r\nIndependent second line';
  const newParty=f.command('party.create',{code:'RECON-NEW-PARTY',name:humanText,kind:'both'});
  const newCash=f.command('cash-account.create',{name:humanText,kind:'cash'});
  assert.equal(newCash.balance,'0.00');
  for(const [kind,target] of [['party',newParty.id],['cash',newCash.id]]) {
    const preview=f.preview(kind,target);assert.equal(preview.balance,'0.00');assert.deepEqual(preview.rows,[]);assert.equal(preview.targetName,humanText);
    const created=f.create(kind,target,'0.00','2026-10-03',randomUUID(),{reason:humanText});assert.equal(created.reason,humanText);
    assert.equal(f.confirm(created).reconciliation.status,'confirmed');assert.equal(f.detail(created).freshness.isCurrent,true);
  }
  assert.deepEqual(financialCounts(reconciliationCounts(f.service)), financialCounts(before));
  assert.equal(f.read('overview').cashBalance, '20150.00'); assert.equal(f.read('overview').receivables, '800.00');
  assert.equal(f.read('overview').payables, '350.00'); assert.equal(f.read('trial-balance').difference, '0.00'); assert.equal(f.service.verifyAll().ok, true);
});

test('historical source prefixes include reversals exactly once; equal net additions stale a review while later-cutoff transactions do not', async t => {
  const f = await reconciliationFixture(t), sale = invoice(f, 'sale', 'RECON-HISTORY', '1000'), received = payment(f, sale, '400', 'RECON-HISTORY-IN');
  const before = f.preview('party','demo-customer','2026-10-03'), record = f.create('party','demo-customer','800.00','2026-10-03');
  f.command('payment.reverse', { id: received.id, date: '2026-10-05', reason: 'Synthetic future reversal' });
  assert.equal(f.preview('party','demo-customer','2026-10-03').sourceDigest, before.sourceDigest);
  assert.equal(f.detail(record).freshness.isCurrent, true); f.confirm(record);
  const later = f.preview('party','demo-customer','2026-10-05'); assert.equal(later.balance, '1200.00');
  assert.equal(later.rows.length, 3); assert.equal(later.rows.filter(row => row.sourceId === received.id).length, 2);
  assert.equal(later.rows.filter(row => row.reversalOf === received.journalId).length, 1);
  const cashPreview = f.preview('cash','demo-bank','2026-10-04'), cashRecord = f.create('cash','demo-bank','20400.00','2026-10-04');
  transfer(f,'demo-bank','demo-cash','1','RECON-BALANCED-A','2026-10-03');
  transfer(f,'demo-cash','demo-bank','1','RECON-BALANCED-B','2026-10-03');
  const equalNet = f.preview('cash','demo-bank','2026-10-04');
  assert.equal(equalNet.balance, cashPreview.balance); assert.notEqual(equalNet.sourceDigest, cashPreview.sourceDigest);
  assert.equal(f.detail(cashRecord).freshness.isCurrent, false);
  assert.throws(() => f.confirm(cashRecord), expectDomain('RECONCILIATION_STALE'));
  const digest = equalNet.sourceDigest; transfer(f,'demo-bank','demo-cash','1','RECON-FUTURE','2026-10-06');
  assert.equal(f.preview('cash','demo-bank','2026-10-04').sourceDigest, digest);
  assert.equal(f.detail(cashRecord).sourceSnapshot.rows.length, cashPreview.rows.length, 'stale original source is preserved, not rewritten');
  assert.equal(f.service.verifyAll().ok, true);
});

test('external balances and differences remain exact beyond int64 and canonicalize signed zero without floating point', async t => {
  const f = await reconciliationFixture(t);
  for (const number of ['RECON-LIMIT-A','RECON-LIMIT-B']) invoice(f,'sale',number,'0','2026-10-01', {
    lines: [{ description: 'Synthetic int64 journal boundary', quantity: '100', unitPrice: '922337203685477.5807', taxRate: '0' }],
  });
  const large = f.create('party','demo-customer','-184467440737095516.14');
  assert.equal(large.ledgerBalance, '184467440737095516.14'); assert.equal(large.declaredBalance, '-184467440737095516.14');
  assert.equal(large.difference, '368934881474191032.28');
  const before = reconciliationCounts(f.service); assert.throws(() => f.confirm(large), expectDomain('RECONCILIATION_DIFFERENCE')); assert.deepEqual(reconciliationCounts(f.service), before);
  for (const [input, expected] of [['-0','0.00'],['000.0','0.00'],['-000.01','-0.01']]) {
    const record = f.create('cash','demo-cash',input); assert.equal(record.declaredBalance, expected);
    assert.equal(record.difference, expected === '-0.01' ? '0.01' : '0.00'); f.voidRecord(record);
  }
  for (const value of ['1,00','1e2','0.001',' 1','1\u0000','bad\ud800','1'.repeat(129)]) {
    const counts = reconciliationCounts(f.service);
    assert.throws(() => f.create('cash','demo-cash',value), expectDomain('VALIDATION',400)); assert.deepEqual(reconciliationCounts(f.service), counts);
  }
  assert.equal(f.service.verifyAll().ok, true);
});

test('immutable create, confirm and void receipts use exact keys; a void source is terminal and historical receipts never repaint current state', async t => {
  const f = await reconciliationFixture(t), preview = f.preview('cash','demo-bank'), key = randomUUID();
  const input = { kind:'cash',targetId:'demo-bank',asOf:'2026-10-03',declaredBalance:'20000.00',expectedSnapshot:preview.sourceDigest,reason:'Synthetic explicit statement' };
  const record = f.command('reconciliation.create',input,key), createdCounts = reconciliationCounts(f.service);
  assert.deepEqual(f.command('reconciliation.create',input,key),record); assert.deepEqual(reconciliationCounts(f.service),createdCounts);
  assert.throws(() => f.command('reconciliation.create',{...input,declaredBalance:'19999.00'},key),expectDomain('IDEMPOTENCY_CONFLICT'));
  assert.throws(() => f.command('reconciliation.create',input),expectDomain('ACTIVE_RECONCILIATION'));
  const confirmKey = randomUUID(), confirmed = f.confirm(record,confirmKey); assert.equal(confirmed.reconciliation.status,'confirmed');
  assert.throws(() => f.confirm(record),expectDomain('NO_CHANGE'));
  const voidKey = randomUUID(), withdrawn = f.voidRecord(record,voidKey); assert.equal(withdrawn.reconciliation.status,'void');
  const counts = reconciliationCounts(f.service);
  assert.deepEqual(f.confirm(record,confirmKey),confirmed); assert.deepEqual(f.voidRecord(record,voidKey),withdrawn);
  assert.equal(f.detail(record).status,'void'); assert.deepEqual(reconciliationCounts(f.service),counts);
  assert.throws(() => f.confirm(record),expectDomain('RECONCILIATION_VOID'));
  const replacement = f.create('cash','demo-bank','20000.00'); assert.notEqual(replacement.id,record.id);
  assert.throws(() => f.service.db.prepare('UPDATE reconciliations SET reason=? WHERE id=?').run('Tamper',record.id));
  assert.throws(() => f.service.db.prepare('DELETE FROM reconciliation_events WHERE reconciliation_id=?').run(record.id));
  assert.equal(f.service.verifyAll().ok,true);
});

test('reviewed closure requires every source-bearing target including zero net, rejects old close and stale readiness, and binds immutable period evidence', async t => {
  const f = await reconciliationFixture(t), sale = invoice(f,'sale','RECON-CLOSE','1000');
  transfer(f,'demo-bank','demo-cash','1','RECON-ZERO-IN'); transfer(f,'demo-cash','demo-bank','1','RECON-ZERO-OUT');
  const period = f.read('periods').find(row=>row.status==='open'), readiness = () => f.read('period-readiness',{id:period.id});
  const required = readiness().requirements.map(row=>`${row.kind}:${row.targetId}`).sort();
  assert.deepEqual(required,['cash:demo-bank','cash:demo-cash','party:demo-customer']); assert.equal(readiness().ready,false);
  assert.throws(()=>f.command('period.close',{id:period.id}),expectDomain('REVIEW_REQUIRED'));
  const mid = f.create('party','demo-customer','1200.00','2026-10-03'); f.confirm(mid);
  assert.equal(readiness().ready,false,'a mid-period confirmed review cannot substitute for exact period end');
  assert.throws(()=>f.command('period.review-close',{id:period.id,reason:'Synthetic blocked close',expectedSnapshot:readiness().snapshotId}),expectDomain('PERIOD_NOT_READY'));
  const records = [f.create('cash','demo-bank','20000.00',period.end),f.create('cash','demo-cash','0.00',period.end),f.create('party','demo-customer','1200.00',period.end)];
  records.forEach(record=>f.confirm(record)); const ready = readiness(); assert.equal(ready.ready,true); assert.deepEqual(ready.blockers,[]);
  invoice(f,'sale','RECON-CLOSE-AFTER-REVIEW','1','2026-10-04',{lines:[{description:'Synthetic later backdated invoice',quantity:'1',unitPrice:'1',taxRate:'0'}]});
  assert.throws(()=>f.command('period.review-close',{id:period.id,reason:'Synthetic stale closing view',expectedSnapshot:ready.snapshotId}),expectDomain('PERIOD_REVIEW_STALE'));
  assert.equal(readiness().ready,false); f.voidRecord(records[2]); const current = f.create('party','demo-customer','1201.00',period.end); f.confirm(current);
  const currentReadiness = readiness(); assert.equal(currentReadiness.ready,true);
  const input = {id:period.id,reason:'Synthetic completed period review',expectedSnapshot:currentReadiness.snapshotId},key=randomUUID();
  const closed = f.command('period.review-close',input,key); assert.equal(closed.status,'closed');
  assert.deepEqual(f.command('period.review-close',input,key),closed);
  assert.equal(f.read('document',{id:sale.id}).outstanding,'1200.00','open receivables are disclosed information, not a settlement requirement');
  assert.throws(()=>f.create('cash','demo-bank','20000.00',period.end),expectDomain('PERIOD_CLOSED'));
  assert.throws(()=>invoice(f,'sale','RECON-CLOSED-WRITE','1'),expectDomain('PERIOD_CLOSED'));
  assert.equal(f.service.db.prepare('SELECT COUNT(*) AS n FROM period_close_reviews WHERE period_id=?').get(period.id).n,1);
  assert.throws(()=>f.service.db.prepare('UPDATE period_close_reviews SET reason=? WHERE period_id=?').run('Tamper',period.id));
  assert.equal(f.service.verifyAll().ok,true);
});

test('fresh authority precedes reconciliation cache replay; viewers and foreign tenant/company targets cannot mutate or inspect scoped sources', async t => {
  const f = await reconciliationFixture(t), viewer=f.service.getUser('viewer-user'),accountant=f.service.getUser('accountant-user'),outsider=f.service.getUser('outsider-user');
  const preview=f.preview('cash','demo-bank','2026-10-03',viewer); assert.equal(preview.balance,'20000.00');
  const body={kind:'cash',targetId:'demo-bank',asOf:'2026-10-03',declaredBalance:'20000.00',expectedSnapshot:preview.sourceDigest,reason:'Synthetic accounting review'},key=randomUUID();
  for(const action of ['reconciliation.create','reconciliation.confirm','reconciliation.void'])
    assert.throws(()=>f.command(action,action==='reconciliation.create'?body:{id:'missing',reason:'Synthetic forbidden action',expectedSnapshot:preview.sourceDigest},randomUUID(),viewer),expectDomain('FORBIDDEN',403));
  assert.throws(()=>f.preview('cash','demo-bank','2026-10-03',outsider),expectDomain('FORBIDDEN',403));
  assert.throws(()=>f.preview('cash','demo-bank','2026-10-03',f.admin,'demo-company-2'),expectDomain('NOT_FOUND',404));
  const created=f.command('reconciliation.create',body,key,accountant); assert.equal(created.createdBy,accountant.id);
  const period=f.read('periods')[0]; assert.throws(()=>f.command('period.review-close',{id:period.id,reason:'Synthetic accountant close denied',expectedSnapshot:f.read('period-readiness',{id:period.id}).snapshotId},randomUUID(),accountant),expectDomain('FORBIDDEN',403));
  f.service.accessCommand(f.admin,'membership.set',{id:accountant.id,companyId:C,granted:false,expectedRevision:accountant.revision,reason:'Synthetic review access withdrawn'},randomUUID());
  assert.throws(()=>f.command('reconciliation.create',body,key,accountant),expectDomain('UNAUTHENTICATED',401));
  assert.throws(()=>f.command('reconciliation.create',body,key,f.service.getUser(accountant.id)),expectDomain('FORBIDDEN',403));
  assert.equal(f.service.verifyAll().ok,true,'historical source actor remains valid after a later membership withdrawal');
});

test('two real independent writers deduplicate an identical review key and permit only one active target/date for different keys', async t => {
  const f=await reconciliationFixture(t),preview=f.preview('cash','demo-bank');
  const input={kind:'cash',targetId:'demo-bank',asOf:'2026-10-03',declaredBalance:'20000.00',expectedSnapshot:preview.sourceDigest,reason:'Synthetic writer race'},key=randomUUID();
  const same=await concurrentCommands(f,[{action:'reconciliation.create',input,key},{action:'reconciliation.create',input,key}]);
  assert.ok(same.every(item=>item.result)); assert.deepEqual(same[0].result,same[1].result);
  assert.equal(f.read('reconciliations').length,1); f.voidRecord(same[0].result);
  const different=await concurrentCommands(f,[{action:'reconciliation.create',input,key:randomUUID()},{action:'reconciliation.create',input,key:randomUUID()}]);
  assert.equal(different.filter(item=>item.result).length,1); assert.equal(different.filter(item=>item.error?.code==='ACTIVE_RECONCILIATION').length,1);
  assert.equal(f.read('reconciliations').filter(item=>item.status!=='void').length,1); assert.equal(f.service.verifyAll().ok,true);
});

test('create, confirm and reviewed-close source/audit/outbox/cache failures roll back snapshots, event state and period updates atomically', async t => {
  const f=await reconciliationFixture(t),preview=f.preview('cash','demo-bank'),input={kind:'cash',targetId:'demo-bank',asOf:'2026-10-03',declaredBalance:'20000.00',expectedSnapshot:preview.sourceDigest,reason:'Synthetic rollback statement'};
  function injected(table,call) {
    const before=reconciliationCounts(f.service),periods=f.read('periods');
    f.service.db.exec(`CREATE TEMP TRIGGER reconciliation_test_fault BEFORE INSERT ON ${table} BEGIN SELECT RAISE(ABORT,'RECONCILIATION_TEST_FAULT'); END`);
    try{assert.throws(call);}finally{f.service.db.exec('DROP TRIGGER reconciliation_test_fault');}
    assert.deepEqual(reconciliationCounts(f.service),before);assert.deepEqual(f.read('periods'),periods);assert.equal(f.service.verifyAll().ok,true);
  }
  for(const table of ['reconciliations','audit','outbox','idempotency'])injected(table,()=>f.command('reconciliation.create',input));
  const record=f.command('reconciliation.create',input);injected('reconciliation_events',()=>f.confirm(record));assert.equal(f.detail(record).status,'created');
  const period=f.read('periods').find(row=>row.status==='open'),periodRecord=f.create('cash','demo-bank','20000.00',period.end);f.confirm(periodRecord);
  const readiness=f.read('period-readiness',{id:period.id});assert.equal(readiness.ready,true);
  const close={id:period.id,reason:'Synthetic atomic reviewed close',expectedSnapshot:readiness.snapshotId};
  for(const table of ['period_close_reviews','audit','outbox','idempotency'])injected(table,()=>f.command('period.review-close',close));
  assert.equal(f.read('periods').find(row=>row.id===period.id).status,'open');
});
