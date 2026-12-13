/** Test-only seed; never imported by normal application startup. */
import {randomBytes,scryptSync} from 'node:crypto';
export const SYNTHETIC_ADMIN_USERNAME='admin@demo.local';
export const SYNTHETIC_ADMIN_PASSWORD="Demo-2026!";
const now=()=>new Date().toISOString();
import {assertFixtureDatabasePath} from './fixture-paths.mjs';
export {assertFixtureDatabasePath} from './fixture-paths.mjs';
export function seedSyntheticSingleUser(service){return seedSyntheticDemo(service,{singleUser:true});}
export function seedSyntheticDemo(service,{singleUser=false}={}){
 if(typeof singleUser!=='boolean')throw new TypeError('Synthetic single-user mode requires a boolean.');
 assertFixtureDatabasePath(service.dbPath);
    if(service._get('SELECT id FROM tenants LIMIT 1')) return;
    service._transaction(()=>{
      // Another first-start connection may have seeded after the outer check.
      if(service._get('SELECT id FROM tenants LIMIT 1')) return;
      service._run('INSERT INTO tenants(id,name) VALUES(?,?)','demo-tenant','Sentetik Demo');
      if(!singleUser)service._run('INSERT INTO tenants(id,name) VALUES(?,?)','other-tenant','Ayrı sentetik tenant');
      for(const [userId,username,name,role,tenantId] of [
        ['admin-user','admin@demo.local','Demo Yönetici','admin','demo-tenant'],
        ['accountant-user','accountant@demo.local','Demo Muhasebeci','accountant','demo-tenant'],
        ['viewer-user','viewer@demo.local','Demo İzleyici','viewer','demo-tenant'],
        ['outsider-user','outsider@demo.local','Ayrı Tenant','admin','other-tenant']]) {
        if(singleUser&&userId!=='admin-user')continue;
        const salt=randomBytes(16).toString('hex'),hash=scryptSync(SYNTHETIC_ADMIN_PASSWORD,salt,64).toString('hex');
        service._run('INSERT INTO users(id,tenant_id,username,name,role,password_salt,password_hash) VALUES(?,?,?,?,?,?,?)',userId,tenantId,username,name,role,salt,hash);
      }
      for(const [c,t,n] of [['demo-company','demo-tenant','Demo Finans A.Ş.'],['demo-company-2','demo-tenant','İkinci Demo Şirket'],['other-company','other-tenant','Ayrı Tenant Şirketi']]) if(!singleUser||t==='demo-tenant')service._installCompany(c,t,n,now());
      for(const [u,c] of [['admin-user','demo-company'],['admin-user','demo-company-2'],['accountant-user','demo-company'],['viewer-user','demo-company'],['outsider-user','other-company']]) if(!singleUser||u==='admin-user')service._run('INSERT INTO memberships(user_id,company_id) VALUES(?,?)',u,c);
      for(const [partyId,code,name,kind] of [['demo-customer','C001','Sentetik Müşteri','customer'],['demo-supplier','S001','Sentetik Tedarikçi','supplier']]) service._run('INSERT INTO parties(id,company_id,code,name,kind,created_at) VALUES(?,?,?,?,?,?)',partyId,'demo-company',code,name,kind,now());
      service._run('INSERT INTO cash_accounts(id,company_id,name,kind,created_at) VALUES(?,?,?,?,?)','demo-bank','demo-company','Sentetik TRY Banka','bank',now());
      service._run('INSERT INTO cash_accounts(id,company_id,name,kind,created_at) VALUES(?,?,?,?,?)','demo-cash','demo-company','Sentetik TRY Kasa','cash',now());
      const admin=service.getUser('admin-user');
      const year=new Date().getUTCFullYear();
      service._postJournal(admin,'demo-company',{journalId:'demo-opening-journal',date:`${year}-01-01`,description:'Sentetik banka açılışı',sourceType:'opening',sourceId:'demo-bank',lines:[{accountCode:'102',cashAccountId:'demo-bank',debit:2000000n,credit:0n},{accountCode:'500',debit:0n,credit:2000000n}]});
      service._audit(admin,'demo-company','demo.seed','opening','demo-bank',{amount:'20000.00',synthetic:true});
      service._outbox(admin,'demo-company','demo.seeded','demo-bank',{synthetic:true,openingJournalId:'demo-opening-journal'});
      service._captureAccessBaselines();
      service._captureReconciliationBaselines();
    });
}
