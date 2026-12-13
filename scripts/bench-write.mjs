/** Write-latency benchmark (FIN-002). Usage: node scripts/bench-write.mjs [projectRoot]. Synthetic in-memory data only. */
import os from 'node:os';import path from 'node:path';import {pathToFileURL} from 'node:url';import {createHash} from 'node:crypto';import {performance} from 'node:perf_hooks';
const root=process.argv[2]??process.cwd();const date='2026-10-03',c='demo-company';
const post=(s,u,i)=>s.command(u,c,'document.post',{kind:'sale',number:'SYNTH-'+i,partyId:'demo-customer',date,dueDate:date,lines:[{description:'Synthetic benchmark',quantity:'1',unitPrice:'10',taxRate:'20'}]},'ram-'+i);
const quant=(a,q)=>+a.slice().sort((x,y)=>x-y)[Math.ceil(a.length*q)-1].toFixed(2);
if(os.freemem()<2*1024**3)throw Error('low RAM');
const {FinanceService}=await import(pathToFileURL(path.join(root,'test/support/fixture-service.mjs')).href);
for(const rep of [1,2,3])for(const n of [0,262144,1048576]){const s=new FinanceService(':memory:');try{s.seedDemo();const u=s.getUser('admin-user');let d;for(let i=0;i<5;i++)d=post(s,u,i);
if(n){const x=Buffer.alloc(n,32);x.write('%PDF-1.4\n% synthetic\n');x.write('\n%%EOF\n',n-7);s.command(u,c,'document.evidence.add',{documentId:d.id,fileName:'synthetic.pdf',contentBase64:x.toString('base64'),sha256:createHash('sha256').update(x).digest('hex')},'evidence');}
const m=[];for(let i=5;i<25;i++){const t=performance.now();post(s,u,i);m.push(performance.now()-t);}
console.log(JSON.stringify({rep,pdfBytes:n,samples:m.length,p50:quant(m,.5),p95:quant(m,.95),max:quant(m,1),integrity:s.verifyAll().ok,docs:Number(s._get('select count(*) as n from documents').n)}));}finally{s.close();}}
