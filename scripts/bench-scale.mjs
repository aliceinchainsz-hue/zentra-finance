/**
 * Write-latency scaling curve (FIN-002). Usage: node scripts/bench-scale.mjs [maxDocuments=5000]
 * Posts synthetic sale documents into an in-memory fixture profile and reports p50/p95 of the
 * next 10 writes at each checkpoint, plus profile rows/bytes. Synthetic data only.
 */
import {performance} from 'node:perf_hooks';
import {FinanceService} from '../test/support/fixture-service.mjs';
const max=Number(process.argv[2]??5000),checkpoints=(process.env.BENCH_CHECKPOINTS?process.env.BENCH_CHECKPOINTS.split(",").map(Number):[100,500,1000,2500,3000,5000,10000]).filter(n=>n<=max),date='2026-10-03',c='demo-company';
const s=new FinanceService(':memory:');s.seedDemo();const u=s.getUser('admin-user');let i=0;
const post=()=>{i++;return s.command(u,c,'document.post',{kind:'sale',number:'SCALE-'+i,partyId:'demo-customer',date,dueDate:date,lines:[{description:'Synthetic scale line',quantity:'1',unitPrice:'10',taxRate:'20'}]},'scale-'+i);};
const q=(a,p)=>+a.slice().sort((x,y)=>x-y)[Math.ceil(a.length*p)-1].toFixed(2);
try{
  for(const target of checkpoints){
    while(i<target)post();
    const m=[];for(let k=0;k<10;k++){const t=performance.now();post();m.push(performance.now()-t);}
    const b=s._cashflowVerificationBudget();
    console.log(JSON.stringify({documents:i,p50:q(m,.5),p95:q(m,.95),registeredRows:b.registeredRows,rawBytes:b.rawBytes,normalizedBytes:b.normalizedBytes,limitBytes:b.maximumBytes,...(s._capacityFast?{fastPath:{...s._capacityFast.stats}}:{})}));
  }
}catch(error){console.log(JSON.stringify({documents:i,stopped:error.code,status:error.status,message:error.message}));}
finally{s.close();}
