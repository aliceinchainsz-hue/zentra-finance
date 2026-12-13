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
const PASSWORD='Demo-2026!';
const hash=bytes=>createHash('sha256').update(bytes).digest('hex');

// Report generation time is volatile. All persisted timestamps, source IDs,
// financial dates, immutable journal rows and report snapshot IDs stay asserted.
function withoutGenerationTime(value) {
  if(Array.isArray(value))return value.map(withoutGenerationTime);
  if(value&&typeof value==='object')return Object.fromEntries(Object.entries(value)
    .filter(([key])=>key!=='generatedAt').map(([key,item])=>[key,withoutGenerationTime(item)]));
  return value;
}

function cli(script,args,directory,env={}) {
  const result=spawnSync(process.execPath,[fileURLToPath(new URL(`../scripts/${script}.mjs`,import.meta.url)),...args],{
    cwd:directory,env:{...process.env,...env},encoding:'utf8',timeout:10000,maxBuffer:2*1024*1024,
  });
  assert.equal(result.error,undefined,`${script} CLI process failed`);
  assert.equal(result.status,0,`${script} CLI failed: ${result.stderr}\n${result.stdout}`);
  return JSON.parse(result.stdout);
}

test('current stock backup CLI, restore CLI and restart preserve partial weighted receipts, commercial credit, reversals and exact source snapshots without rewriting either source',async t=>{
  const directory=await mkdtemp(path.join(os.tmpdir(),'finance-stock-backup-'));
  const sourcePath=path.join(directory,'source.sqlite'),opened=new Set();
  const open=file=>{const service=new FinanceService(file);opened.add(service);return service;};
  const close=service=>{service.close();opened.delete(service);};
  t.after(async()=>{
    try{for(const service of opened)service.close();}
    finally{
      assert.equal(path.dirname(path.resolve(directory)),path.resolve(os.tmpdir()));
      assert.ok(path.basename(directory).startsWith('finance-stock-backup-'));
      await rm(directory,{recursive:true,force:true});
    }
  });
  const service=open(sourcePath);service.seedDemo();const admin=service.getUser('admin-user');let key=0;
  const command=(action,input)=>service.command(admin,COMPANY,action,input,`stock-backup-${++key}`);
  const read=(resource,params={})=>service.read(admin,COMPANY,resource,params);
  const product=command('product.create',{code:'SYNTHETIC-BACKUP',name:'Synthetic stock backup product',unit:'adet'});
  const invoice=(kind,number,quantity,unitPrice,taxRate='0',date='2026-10-01')=>command('document.post',{
    kind,number,partyId:kind==='sale'?'demo-customer':'demo-supplier',date,dueDate:'2026-10-31',
    lines:[{productId:product.id,description:`Synthetic ${number}`,quantity,unitPrice,taxRate}],
  });
  const purchaseA=invoice('purchase','BACKUP-STOCK-BUY-A','3','0.3333');
  const purchaseB=invoice('purchase','BACKUP-STOCK-BUY-B','2','0.5555');
  const receipt=(doc,quantity,number)=>command('stock.receipt.post',{
    documentId:doc.id,number,date:'2026-10-02',lines:[{documentLineId:doc.lines[0].id,quantity}],
  });
  const receiptA=receipt(purchaseA,'2','BACKUP-STOCK-PARTIAL-A');
  const receiptB=receipt(purchaseB,'2','BACKUP-STOCK-ALL-B');
  assert.deepEqual([receiptA.cost,receiptB.cost],['0.67','1.11']);
  const sale=invoice('sale','BACKUP-STOCK-SALE','5','10','20','2026-10-02');
  command('payment.post',{documentId:sale.id,cashAccountId:'demo-bank',number:'BACKUP-STOCK-PAID',date:'2026-10-03',amount:'60'});
  const delivery=command('stock.delivery.post',{
    documentId:sale.id,number:'BACKUP-STOCK-DELIVERY',date:'2026-10-03',lines:[{documentLineId:sale.lines[0].id,quantity:'1.001'}],
  });
  const returned=(quantity,number,date)=>command('stock.return.post',{
    deliveryId:delivery.id,number,date,reason:'Synthetic backup return',lines:[{deliveryLineId:delivery.lines[0].id,quantity}],
  });
  const returnA=returned('0.500','BACKUP-STOCK-RETURN-A','2026-10-04');
  const returnB=returned('0.501','BACKUP-STOCK-RETURN-B','2026-10-05');
  const reversal=command('stock.reverse',{id:returnB.id,date:'2026-10-06',reason:'Synthetic backup return reversal'});
  assert.equal(delivery.cost,'0.45');
  assert.deepEqual([returnA.cost,returnB.cost],['0.22','0.23']);
  assert.ok(reversal.reversalMovementId&&reversal.reversalJournalId);
  const ending=read('stock-ledger',{productId:product.id}),inventory=read('inventory-overview');
  assert.deepEqual([ending.quantity,ending.value,inventory.purchaseClearing,inventory.costOfGoodsSold],['3.499','1.55','0.33','0.23']);
  assert.equal(inventory.rows.find(row=>row.productId===product.id).pendingReceiptQuantity,'1.000');
  assert.equal(inventory.rows.find(row=>row.productId===product.id).pendingDeliveryQuantity,'3.999');
  assert.equal(read('document',{id:sale.id}).outstanding,'-6.00');
  assert.equal(read('document',{id:sale.id}).customerCredit,'6.00');
  assert.equal(read('overview').cashBalance,'20060.00','Commercial return and its reversal do not refund cash');
  for(const event of [receiptA,receiptB,delivery,returnA,returnB]){
    assert.ok(ending.rows.some(row=>row.movementId===event.id&&row.sourceId===event.id&&row.journalId===event.journalId&&row.sourceJournalId===event.sourceJournalId));
  }
  assert.ok(ending.rows.some(row=>row.movementId===reversal.reversalMovementId&&row.journalId===reversal.reversalJournalId));
  assert.equal(service.verifyAll().ok,true);

  const capture=current=>{
    const user=current.authenticate('admin@demo.local',PASSWORD);assert.ok(user);
    const get=(resource,params={})=>current.read(user,COMPANY,resource,params);
    return withoutGenerationTime({
      products:get('products'),documents:get('documents'),payments:get('payments'),movements:get('stock-movements'),journals:get('journals'),audit:get('audit'),
      trial:get('trial-balance'),overview:get('overview'),inventory:get('inventory-overview'),ledger:get('stock-ledger',{productId:product.id}),
      documentsDetail:[purchaseA,purchaseB,sale].map(doc=>get('document',{id:doc.id})),
      movementDetails:[receiptA,receiptB,delivery,returnA,returnB,{id:reversal.reversalMovementId}].map(event=>get('stock-movement',{id:event.id})),
      history:['2026-10-02','2026-10-04','2026-10-05','2026-10-06'].map(asOf=>({
        ledger:get('stock-ledger',{productId:product.id,asOf}),inventory:get('inventory-overview',{asOf}),trial:get('trial-balance',{asOf}),
        document:get('document',{id:sale.id,asOf}),
      })),
    });
  };
  const expected=capture(service);close(service);
  const sourceBytes=await readFile(sourcePath),sourceHash=hash(sourceBytes);
  const backup=cli('backup',[],directory,{FINANCE_DB:sourcePath});
  assert.equal(backup.schemaVersion,SCHEMA_VERSION);assert.equal(backup.integrity.ok,true);assert.equal(backup.integrity.schemaVersion,SCHEMA_VERSION);
  const manifestBytes=await readFile(backup.manifestPath),manifest=JSON.parse(manifestBytes.toString('utf8'));
  const backupBytes=await readFile(backup.backupPath),backupHash=hash(backupBytes);
  assert.equal(manifest.schemaVersion,SCHEMA_VERSION);assert.equal(manifest.sha256,backupHash);assert.equal(backup.sha256,backupHash);
  assert.deepEqual(await readFile(sourcePath),sourceBytes,'Read-only backup CLI must preserve source SQLite bytes');
  assert.equal(hash(await readFile(sourcePath)),sourceHash);

  const targetPath=path.join(directory,'isolated-restore','restored.sqlite');
  const restoredMetadata=cli('restore',[backup.backupPath,backup.manifestPath,targetPath],directory);
  assert.equal(restoredMetadata.ok,true);assert.equal(restoredMetadata.sourceId,backup.id);
  assert.equal(restoredMetadata.sourceSchemaVersion,SCHEMA_VERSION);assert.equal(restoredMetadata.restoredSchemaVersion,SCHEMA_VERSION);assert.equal(restoredMetadata.migrated,false);
  assert.equal(restoredMetadata.integrity.ok,true);
  for(const file of [sourcePath,backup.backupPath])assert.equal(hash(await readFile(file)),file===sourcePath?sourceHash:backupHash);
  assert.deepEqual(await readFile(backup.manifestPath),manifestBytes,'Restore must not edit the backup manifest');

  const restartedSource=open(sourcePath),restored=open(targetPath);
  assert.deepEqual(capture(restartedSource),expected,'Restart retains historical and current report snapshots and every source/journal ID');
  assert.deepEqual(capture(restored),expected,'Restored stock, commercial credits and linked reversals retain exact finance and quantity reports');
  for(const current of [restartedSource,restored]){const integrity=current.verifyAll();assert.equal(integrity.schemaVersion,SCHEMA_VERSION);assert.equal(integrity.ok,true,JSON.stringify(integrity.errors));close(current);}
  assert.deepEqual(await readFile(sourcePath),sourceBytes,'Read-only restart checks must retain original source SQLite bytes');
  assert.deepEqual(await readFile(backup.backupPath),backupBytes,'Restore and restart must retain original backup bytes');
  assert.equal(hash(await readFile(sourcePath)),sourceHash);assert.equal(hash(await readFile(backup.backupPath)),backupHash);
});
