import { chromium } from 'playwright-core';
import { startFirstAdminWeb } from '../scripts/first-admin-web.mjs';
import { createServer } from 'node:net';
import { startLocal } from '../src/server.mjs';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomBytes } from 'node:crypto';
import assert from 'node:assert/strict';

const root=mkdtempSync(join(tmpdir(),'gui-enrollment-'));
let app,browser,runtime;
try {
  if(process.platform==='win32'){
    const sid=spawnSync('whoami.exe',['/user','/fo','csv'],{encoding:'utf8'}).stdout.match(/S-1-5-(?:[0-9]+-)+[0-9]+/)[0];
    assert.equal(spawnSync('icacls.exe',[root,'/setowner','*'+sid],{stdio:'ignore'}).status,0);
    assert.equal(spawnSync('icacls.exe',[root,'/inheritance:r','/grant:r','*'+sid+':(OI)(CI)F'],{stdio:'ignore'}).status,0);
  }
  const profile=join(root,'profile');
  app=await startFirstAdminWeb(profile);
  browser=await chromium.launch({headless:true,...(process.argv.includes('--edge')?{channel:'msedge'}:{})});
  const page=await browser.newPage();
  await page.goto(app.url);
  await page.getByRole('heading',{name:'Hesabını oluştur'}).waitFor();
  assert.equal(new URL(page.url()).hash,'');
  assert.equal(await page.locator('img').evaluate(img=>img.complete&&img.naturalWidth>0),true);
  await page.getByLabel('Kullanıcı adı').fill('browser-admin');
  await page.getByLabel('Görünen ad').fill('Synthetic Browser QA');
  const password=randomBytes(16).toString('hex');
  await page.getByLabel('Parola',{exact:true}).fill(password);
  await page.getByLabel('Parolayı doğrula').fill(password+'different');
  await page.getByRole('button',{name:'Hesabı oluştur'}).click();
  await page.getByText('Parolalar eşleşmiyor.').waitFor();
  assert.equal(existsSync(profile),false);
  await page.getByLabel('Parolayı doğrula').fill(password);
  await page.getByRole('button',{name:'Hesabı oluştur'}).click();
  await page.getByText(/Hesap oluşturuldu/).waitFor();
  assert.equal(await app.done,true);
  assert.equal(existsSync(join(profile,'finance.sqlite')),true);
  const reservation=createServer();
  await new Promise(resolve=>reservation.listen(0,'127.0.0.1',resolve));
  const port=reservation.address().port;
  await new Promise(resolve=>reservation.close(resolve));
  runtime=await startLocal({dbPath:join(profile,'finance.sqlite'),port,output:()=>{}});
  assert.equal(runtime.ok,true);
  await page.goto('http://127.0.0.1:'+port+'/');
  await page.getByTestId('login-username').fill('browser-admin');
  await page.getByTestId('login-password').fill(password);
  await page.getByTestId('login-submit').click();
  await page.getByTestId('main-content').waitFor();
  console.log('Browser first-admin QA PASS: logo, matching password, new profile, bootstrap shutdown and normal account login.');
} finally {
  await browser?.close();
  await runtime?.app?.close();
  await app?.close().catch(()=>{});
  rmSync(root,{recursive:true,force:true});
}
