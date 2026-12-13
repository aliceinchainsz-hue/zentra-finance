import {mkdtemp} from './support/fixture-paths.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import {readFile, rm} from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import os from 'node:os';
import path from 'node:path';
import { FinanceService } from './support/fixture-service.mjs';
import { SCHEMA_VERSION } from '../src/core/schema.mjs';

const COMPANY='demo-company';
const hash=bytes=>createHash('sha256').update(bytes).digest('hex');

// Generation time changes on a read. Source dates, persisted timestamps, exact
// amounts, journal IDs, audit hashes and report snapshot IDs must remain equal.
function persisted(value) {
  if(Array.isArray(value))return value.map(persisted);
  if(value&&typeof value==='object')return Object.fromEntries(Object.entries(value)
    .filter(([key])=>key!=='generatedAt').map(([key,item])=>[key,persisted(item)]));
  return value;
}

function cli(name,args,directory,env={}) {
  const result=spawnSync(process.execPath,[fileURLToPath(new URL(`../scripts/${name}.mjs`,import.meta.url)),...args],{
    cwd:directory,env:{...process.env,...env},encoding:'utf8',timeout:15000,maxBuffer:2*1024*1024,
  });
  assert.equal(result.error,undefined,`${name} CLI process failed`);
  assert.equal(result.status,0,`${name} CLI failed: ${result.stderr}\n${result.stdout}`);
  return JSON.parse(result.stdout);
}

test('current return/refund backup CLI, isolated restore and restart retain exact three-base valuation, partial credits, reversed cash sources and historical snapshots',async t=>{
  const directory=await mkdtemp(path.join(os.tmpdir(),'finance-returns-backup-'));
  const sourcePath=path.join(directory,'source.sqlite'),opened=new Set();
  const open=file=>{const service=new FinanceService(file);opened.add(service);return service;};
  const close=service=>{service.close();opened.delete(service);};
  t.after(async()=>{
    try{for(const service of opened)service.close();}
    finally{
      assert.equal(path.dirname(path.resolve(directory)),path.resolve(os.tmpdir()));
      assert.ok(path.basename(directory).startsWith('finance-returns-backup-'));
      await rm(directory,{recursive:true,force:true});
    }
  });
  const service=open(sourcePath);service.seedDemo();const admin=service.getUser('admin-user');let nextKey=0;
  const command=(action,input,key=`returns-backup-${++nextKey}`)=>service.command(admin,COMPANY,action,input,key);
  const read=(resource,params={})=>service.read(admin,COMPANY,resource,params);
  const product=command('product.create',{code:'SYNTHETIC-BACKUP-RETURNS',name:'Synthetic pooled return backup',unit:'adet'});
  const tinyProduct=command('product.create',{code:'SYNTHETIC-BACKUP-PENNY',name:'Synthetic three-base penny backup',unit:'adet'});
  const invoice=(item,kind,number,quantity,unitPrice,taxRate='0',date='2026-10-01')=>command('document.post',{
    kind,number,partyId:kind==='sale'?'demo-customer':'demo-supplier',date,dueDate:'2026-10-31',
    lines:[{productId:item.id,description:`Synthetic ${number}`,quantity,unitPrice,taxRate}],
  });
  const pay=(doc,amount,number,date='2026-10-02')=>command('payment.post',{
    documentId:doc.id,cashAccountId:'demo-bank',number,date,amount,
  });
  const receipt=(doc,quantity,number)=>command('stock.receipt.post',{
    documentId:doc.id,number,date:'2026-10-02',lines:[{documentLineId:doc.lines[0].id,quantity}],
  });
  const supplierReturn=(received,quantity,number,date)=>command('stock.supplier-return.post',{
    receiptId:received.id,number,date,reason:'Synthetic supplier backup return',
    lines:[{receiptLineId:received.lines[0].id,quantity}],
  });
  const refundInput=(doc,returned,amount,number,date,cashAccountId)=>({
    documentId:doc.id,returnId:returned.id,cashAccountId,number,date,amount,reason:'Synthetic source-bound backup cash refund',
  });
  const reverse=(refund,date)=>command('refund.reverse',{id:refund.id,date,reason:'Synthetic backup refund reversal'});

  const purchaseA=invoice(product,'purchase','BACKUP-RETURN-BUY-A','2','5','20');
  const purchaseB=invoice(product,'purchase','BACKUP-RETURN-BUY-B','2','7','20');
  pay(purchaseA,'12','BACKUP-RETURN-PAID-A');pay(purchaseB,'16.80','BACKUP-RETURN-PAID-B');
  const receiptA=receipt(purchaseA,'2','BACKUP-RETURN-RECEIPT-A');
  const receiptB=receipt(purchaseB,'2','BACKUP-RETURN-RECEIPT-B');
  const tinyPurchase=invoice(tinyProduct,'purchase','BACKUP-RETURN-TINY-BUY','0.003','3.3333');
  const tinyReceiptA=receipt(tinyPurchase,'0.001','BACKUP-RETURN-TINY-RECEIPT-A');
  const tinyReceiptB=receipt(tinyPurchase,'0.002','BACKUP-RETURN-TINY-RECEIPT-B');
  const tinyReturn=supplierReturn(tinyReceiptB,'0.001','BACKUP-RETURN-TINY','2026-10-03');
  assert.deepEqual([tinyReturn.cost,tinyReturn.originalReceiptCost,tinyReturn.netCredit,tinyReturn.valuationVariance,tinyReturn.allocationResidual],
    ['0.00','0.01','0.00','-0.01','0.01']);
  assert.ok(tinyReturn.journalId,'Original receipt value and residual require a journal even when current cost and commercial credit are zero');

  const supplierReturnA=supplierReturn(receiptA,'1','BACKUP-RETURN-SUPPLIER-A','2026-10-04');
  assert.deepEqual([supplierReturnA.cost,supplierReturnA.originalReceiptCost,supplierReturnA.netCredit,supplierReturnA.taxCredit,supplierReturnA.valuationVariance],
    ['6.00','5.00','5.00','1.00','1.00']);
  const incomingBody=refundInput(purchaseA,supplierReturnA,'2','BACKUP-RETURN-IN-A','2026-10-05','demo-cash');
  const incomingKey='returns-backup-incoming-replay';
  const incomingA=command('refund.post',incomingBody,incomingKey);
  const supplierReturnB=supplierReturn(receiptA,'0.500','BACKUP-RETURN-SUPPLIER-B','2026-10-06');
  const incomingB=command('refund.post',refundInput(purchaseA,supplierReturnB,'1','BACKUP-RETURN-IN-B','2026-10-07','demo-cash'));

  const sale=invoice(product,'sale','BACKUP-RETURN-SALE','1','10','20','2026-10-06');
  pay(sale,'12','BACKUP-RETURN-CUSTOMER-PAID','2026-10-07');
  const delivery=command('stock.delivery.post',{documentId:sale.id,number:'BACKUP-RETURN-DELIVERY',date:'2026-10-07',
    lines:[{documentLineId:sale.lines[0].id,quantity:'1'}]});
  const customerReturn=(quantity,number,date)=>command('stock.return.post',{
    deliveryId:delivery.id,number,date,reason:'Synthetic customer backup return',lines:[{deliveryLineId:delivery.lines[0].id,quantity}],
  });
  const customerReturnA=customerReturn('0.500','BACKUP-RETURN-CUSTOMER-A','2026-10-08');
  const outgoingA=command('refund.post',refundInput(sale,customerReturnA,'2','BACKUP-RETURN-OUT-A','2026-10-09','demo-bank'));
  const customerReturnB=customerReturn('0.250','BACKUP-RETURN-CUSTOMER-B','2026-10-10');
  const outgoingB=command('refund.post',refundInput(sale,customerReturnB,'1','BACKUP-RETURN-OUT-B','2026-10-11','demo-bank'));
  const incomingReversed=reverse(incomingB,'2026-10-12');
  const outgoingReversed=reverse(outgoingB,'2026-10-12');
  assert.deepEqual([incomingA.kind,outgoingA.kind],['supplier-refund','customer-refund']);
  for(const item of [incomingReversed,outgoingReversed])assert.ok(item.reversalJournalId&&item.reversalDate==='2026-10-12');
  const inventory=read('inventory-overview');
  assert.deepEqual([read('stock-ledger',{productId:product.id}).quantity,read('stock-ledger',{productId:product.id}).value],['2.250','13.50']);
  assert.deepEqual([inventory.inventoryValue,inventory.purchaseClearing,inventory.pendingReceiptValue,inventory.returnAllocationResidual,inventory.valuationVariance,inventory.costOfGoodsSold],
    ['13.51','0.01','0.00','0.01','1.49','1.50']);
  assert.deepEqual([read('document',{id:purchaseA.id}).supplierCredit,read('document',{id:sale.id}).customerCredit],['7.00','7.00']);
  assert.deepEqual([read('cash-ledger',{cashAccountId:'demo-bank'}).balance,read('cash-ledger',{cashAccountId:'demo-cash'}).balance],['19981.20','2.00']);
  assert.equal(read('trial-balance').difference,'0.00');
  assert.equal(service.verifyAll().ok,true);

  const movementIds=[receiptA,receiptB,tinyReceiptA,tinyReceiptB,tinyReturn,supplierReturnA,supplierReturnB,delivery,customerReturnA,customerReturnB].map(s=>s.id);
  const refundIds=[incomingA,incomingB,outgoingA,outgoingB].map(s=>s.id);
  const capture=current=>{
    const user=current.getUser('admin-user');assert.ok(user?.companyIds.includes(COMPANY));
    const get=(resource,params={})=>current.read(user,COMPANY,resource,params);
    return persisted({
      products:get('products'),documents:get('documents'),payments:get('payments'),refunds:get('refunds'),movements:get('stock-movements'),
      journals:get('journals'),audit:get('audit'),trial:get('trial-balance'),overview:get('overview'),inventory:get('inventory-overview'),
      ledgers:[product,tinyProduct].map(p=>get('stock-ledger',{productId:p.id})),
      cashLedgers:['demo-bank','demo-cash'].map(cashAccountId=>get('cash-ledger',{cashAccountId})),
      documentDetails:[purchaseA,purchaseB,tinyPurchase,sale].map(d=>get('document',{id:d.id})),
      movementDetails:movementIds.map(id=>get('stock-movement',{id})),refundDetails:refundIds.map(id=>get('refund',{id})),
      history:['2026-10-02','2026-10-05','2026-10-08','2026-10-10','2026-10-11','2026-10-12'].map(asOf=>({
        asOf,documents:get('documents',{asOf}),refunds:get('refunds',{asOf}),movements:get('stock-movements',{asOf}),
        trial:get('trial-balance',{asOf}),overview:get('overview',{asOf}),inventory:get('inventory-overview',{asOf}),
        ledgers:[product,tinyProduct].map(p=>get('stock-ledger',{productId:p.id,asOf})),
        cashLedgers:['demo-bank','demo-cash'].map(cashAccountId=>get('cash-ledger',{cashAccountId,asOf})),
      })),
      idempotency:current.db.prepare('SELECT tenant_id,company_id,user_id,action,key,payload_hash,response,created_at FROM idempotency ORDER BY company_id,user_id,action,key').all(),
      outbox:current.db.prepare('SELECT id,tenant_id,company_id,event_type,entity_id,payload,created_at FROM outbox ORDER BY id').all(),
    });
  };
  const expected=capture(service);close(service);
  const sourceBytes=await readFile(sourcePath),sourceHash=hash(sourceBytes);
  const backup=cli('backup',[],directory,{FINANCE_DB:sourcePath});
  assert.equal(backup.schemaVersion,SCHEMA_VERSION);assert.equal(backup.verificationSchemaVersion,SCHEMA_VERSION);
  assert.equal(backup.migratedForVerification,false);assert.equal(backup.integrity.ok,true);
  const backupBytes=await readFile(backup.backupPath),manifestBytes=await readFile(backup.manifestPath),backupHash=hash(backupBytes);
  const manifest=JSON.parse(manifestBytes.toString('utf8'));
  assert.equal(manifest.schemaVersion,SCHEMA_VERSION);assert.equal(manifest.integrity.schemaVersion,SCHEMA_VERSION);
  assert.equal(manifest.sha256,backupHash);assert.equal(backup.sha256,backupHash);
  assert.deepEqual(await readFile(sourcePath),sourceBytes,'Backup CLI never rewrites the operator source');
  const targetPath=path.join(directory,'isolated-restore','restored.sqlite');
  const restoredMetadata=cli('restore',[backup.backupPath,backup.manifestPath,targetPath],directory);
  assert.equal(restoredMetadata.ok,true);assert.equal(restoredMetadata.sourceId,backup.id);
  assert.equal(restoredMetadata.sourceSchemaVersion,SCHEMA_VERSION);assert.equal(restoredMetadata.restoredSchemaVersion,SCHEMA_VERSION);
  assert.equal(restoredMetadata.migrated,false);assert.equal(restoredMetadata.integrity.ok,true);
  assert.deepEqual(await readFile(sourcePath),sourceBytes);assert.deepEqual(await readFile(backup.backupPath),backupBytes);
  assert.deepEqual(await readFile(backup.manifestPath),manifestBytes);

  for(const current of [open(sourcePath),open(targetPath)]){
    assert.deepEqual(capture(current),expected,'Restart/restore retain complete exact snapshots, source identities and persisted retry/audit history');
    const beforeAudit=current.read(current.getUser('admin-user'),COMPANY,'audit');
    assert.deepEqual(current.command(current.getUser('admin-user'),COMPANY,'refund.post',incomingBody,incomingKey),incomingA,
      'A successful source-bound refund retry survives restart even after later source activity');
    assert.deepEqual(current.read(current.getUser('admin-user'),COMPANY,'audit'),beforeAudit,'Committed retry creates no second refund or audit event');
    assert.deepEqual(capture(current),expected);
    const integrity=current.verifyAll();assert.equal(integrity.schemaVersion,SCHEMA_VERSION);assert.equal(integrity.ok,true,JSON.stringify(integrity.errors));
    close(current);
  }
  assert.deepEqual(await readFile(sourcePath),sourceBytes,'Read-only restart and committed retry must preserve original SQLite bytes');
  assert.equal(hash(await readFile(sourcePath)),sourceHash);assert.equal(hash(await readFile(backup.backupPath)),backupHash);
  assert.deepEqual(await readFile(backup.backupPath),backupBytes);assert.deepEqual(await readFile(backup.manifestPath),manifestBytes);
});
