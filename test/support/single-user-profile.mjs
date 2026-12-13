/** Fresh, owned synthetic profile; never imported by application startup. */
import {randomBytes} from 'node:crypto';
import {FinanceService} from '../../src/core/service.mjs';
import {firstAdminSession} from '../../src/core/first-admin.mjs';
import {assertFixtureDatabasePath} from './fixture-paths.mjs';

export function prepareSingleUserProfile(dbPath) {
  const service=new FinanceService(assertFixtureDatabasePath(dbPath));
  const input={username:'single-'+randomBytes(6).toString('hex'),name:'Sentetik Yerel Kullanıcı',password:randomBytes(24).toString('hex')};
  try {
    const setup=firstAdminSession(service,()=>assertFixtureDatabasePath(dbPath)).submit(input);
    return {input,userId:setup.administratorId};
  } finally {service.close();}
}
