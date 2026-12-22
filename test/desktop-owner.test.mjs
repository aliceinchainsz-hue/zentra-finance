import { test } from 'node:test';
import assert from 'node:assert/strict';
import { join, resolve } from 'node:path';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { createServer } from 'node:net';
import { matchesDesktopOwner } from '../scripts/desktop-owner.mjs';
import { desktop } from '../scripts/desktop-launch.mjs';

test('local desktop identity requires exact executable, launcher, profile and port',t=>{
  const profile=mkdtempSync(join(tmpdir(),'desktop-identity-'));
  t.after(()=>rmSync(profile,{recursive:true,force:true}));
  const bin=process.execPath, entry=resolve('scripts/desktop-launch.mjs'), quote=s=>'"'+s+'"';
  const good={executable:bin,command:[bin,entry,profile].map(quote).join(' ')+' 4371'};
  assert.equal(matchesDesktopOwner(good,bin,entry,profile,4371),true);
  assert.equal(matchesDesktopOwner(good,bin,entry,profile,4372),false);
  assert.equal(matchesDesktopOwner({...good,command:good.command+' extra'},bin,entry,profile,4371),false);
  assert.equal(matchesDesktopOwner({...good,executable:entry},bin,entry,profile,4371),false);
  assert.equal(matchesDesktopOwner(good,bin,entry,tmpdir(),4371),false);
});
test('unrelated listening process is never opened in the browser',async t=>{
  const root=mkdtempSync(join(tmpdir(),'desktop-listener-'));
  t.after(()=>rmSync(root,{recursive:true,force:true}));
  const app=createServer();
  await new Promise(ok=>app.listen(0,'127.0.0.1',ok));
  t.after(()=>new Promise(resolve=>app.close(resolve)));
  const profile=join(root,'new-finance');
  let opens=0;
  const open=async()=>{opens++;};
  assert.equal(await desktop(profile,app.address().port,{open}),73);
  writeFileSync(join(root,'finance.sqlite'),'not a database');
  assert.equal(await desktop(root,app.address().port,{open}),73);
  assert.equal(opens,0);
});
