import { test } from 'node:test';
import { execFileSync } from 'node:child_process';
import assert from 'node:assert/strict';
import { mkdtempSync, existsSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomBytes } from 'node:crypto';
import { startFirstAdminWeb } from '../scripts/first-admin-web.mjs';
import { prepareNewFirstAdminProfile } from '../scripts/first-admin-profile.mjs';

test('loopback setup checks origin, token, payload, creates one admin and permanently closes',async t=>{
  const root=mkdtempSync(join(tmpdir(),'http-enrollment-'));
  t.after(()=>{rmSync(root,{recursive:true,force:true});});
  if (process.platform==='win32') {
    const sid=execFileSync('whoami.exe',['/user','/fo','csv'],{encoding:'utf8'}).match(/S-1-5-(?:[0-9]+-)+[0-9]+/)[0];
    execFileSync('icacls.exe',[root,'/setowner','*'+sid],{stdio:'ignore'});
    execFileSync('icacls.exe',[root,'/inheritance:r','/grant:r','*'+sid+':(OI)(CI)F'],{stdio:'ignore'});
  }
  let elevatedDefaultOwner=false;
  if (process.platform==='win32') {
    // Hosted elevated tokens may create descendants with a different default owner.
    // Probe the actual factory; never turn a real HTTP/storage failure into a skip.
    try { prepareNewFirstAdminProfile(join(root,'ownership-probe')).session.close(); }
    catch(error) {
      if (error.code!=='SETUP_OWNER_REQUIRED') throw error;
      elevatedDefaultOwner=true;
    }
  }
  const profile=join(root,'profile'), gui=await startFirstAdminWeb(profile);
  t.after(async()=>{await gui.close().catch(()=>{});});
  const url=new URL(gui.url), origin=url.origin;
  const page=await fetch(origin);
  assert.equal(page.status,200);
  assert.equal(page.headers.get('cache-control'),'no-store');
  assert.match(page.headers.get('content-security-policy'),/frame-ancestors 'none'/);
  assert.match(await page.text(),/Hesabını oluştur/u);
  const password=randomBytes(24).toString('hex');
  const body=JSON.stringify({username:'test-admin',name:'Synthetic QA',password,confirmation:password});
  const post=(overrides={},payload=body)=>fetch(origin+'/setup',{method:'POST',headers:{origin,'content-type':'application/json','x-zentra-setup':url.hash.slice(1),...overrides},body:payload});
  assert.equal((await post({origin:'http://example.invalid'})).status,403);
  assert.equal((await post({'x-zentra-setup':'invalid'})).status,403);
  assert.equal((await post({},'{')).status,400);
  assert.equal(existsSync(profile),false);
  if (elevatedDefaultOwner) {
    t.diagnostic('Windows factory rejected synthetic descendant default owner; verifying HTTP fails closed.');
    assert.equal((await post()).status,409);
    assert.equal(await gui.done,false);
    const db=join(profile,'finance.sqlite');
    assert.equal(existsSync(db)?statSync(db).size:0,0);
    return;
  }
  const outcomes=await Promise.allSettled([post(),post()]);
  assert.equal(outcomes.filter(x=>x.status==='fulfilled'&&x.value.status===201).length,1);
  assert.equal(await gui.done,true);
  assert.equal(existsSync(join(profile,'finance.sqlite')),true);
  await assert.rejects(startFirstAdminWeb(profile),error=>error.code==='SETUP_PROFILE_EXISTS');
});
