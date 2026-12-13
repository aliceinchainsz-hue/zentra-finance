// Optional Linux/source browser check. Uses an existing authorized runtime.
import assert from 'node:assert/strict';
import { browserArtifactDir } from './support/browser-artifacts.mjs';
import {tmpdir} from 'node:os';
import {join,resolve} from 'node:path';
import {pathToFileURL} from 'node:url';
import {mkdir,writeFile,rm} from 'node:fs/promises';
import {randomBytes} from 'node:crypto';
import {mkdtemp} from './support/fixture-paths.mjs';
import {prepareSingleUserProfile} from './support/single-user-profile.mjs';
import {createApp} from '../src/server.mjs';
import {checkResources} from '../scripts/resources.mjs';

const runtime=process.env.PLAYWRIGHT_CORE_PATH,executable=process.env.PLAYWRIGHT_EXECUTABLE_PATH;
if(!runtime||!executable)throw new Error('Configure existing authorized Playwright and Chromium paths.');
const artifacts=browserArtifactDir(process.env.SINGLE_USER_BROWSER_ARTIFACTS, 'single-user-browser');
let directory,app,browser,context,page;
const checks=[],problems=[];
let result;
try {
  const resources=await checkResources();assert.equal(resources.allowed,true,'Existing resource start gate');
  await mkdir(artifacts,{recursive:true});
  directory=await mkdtemp(join(tmpdir(),'zentra-single-user-browser-'));
  const f=prepareSingleUserProfile(join(directory,'finance.sqlite'));
  app=createApp({dbPath:join(directory,'finance.sqlite'),singleUser:true});
  await new Promise((done,reject)=>{app.server.once('error',reject);app.server.listen(0,'127.0.0.1',done);});
  const origin='http://127.0.0.1:'+app.server.address().port;
  const playwright=await import(pathToFileURL(resolve(runtime)).href);
  browser=await playwright.chromium.launch({executablePath:resolve(executable),headless:true,chromiumSandbox:false,ignoreDefaultArgs:['--enable-unsafe-swiftshader','--unsafely-disable-devtools-self-xss-warnings']});
  context=await browser.newContext({viewport:{width:1440,height:1000},locale:'tr-TR'});
  page=await context.newPage();page.setDefaultTimeout(10000);
  page.on('pageerror',error=>problems.push({kind:'pageerror',message:error.message}));
  page.on('request',req=>{if(!req.url().startsWith(origin+'/'))problems.push({kind:'external-request',origin:new URL(req.url()).origin});});
  const ui=name=>page.getByTestId(name);
  async function login(password){
    await ui('login-form').waitFor();await ui('login-username').fill(f.input.username);await ui('login-password').fill(password);
    await ui('login-submit').click();await ui('nav-access').waitFor();
  }
  await page.goto(origin);await login(f.input.password);
  await ui('single-user-mode').waitFor();await ui('first-company-form').waitFor();
  assert.equal(await ui('access-create-form').count(),0);assert.equal(await ui('nav-access').innerText(),'Şirket erişimim');
  checks.push('Fresh sole account enters company access; second-user creation is absent');
  await page.locator('#first-company-name').fill('Sentetik Tarayıcı Şirketi');
  const created=page.waitForResponse(r=>r.url()===origin+'/api/companies'&&r.request().method()==='POST');
  await ui('first-company-submit').click();assert.equal((await created).status(),201);await ui('nav-overview').waitFor();
  assert.equal(app.service._get('SELECT count(*) AS n FROM companies').n,1n);
  const actor=app.service.getUser(f.userId),company=app.service.companies(actor)[0];
  assert.equal(app.service.read(actor,company.id,'overview').trialBalanceDifference,'0.00');
  checks.push('First company is created through real HTTP; sole membership and balanced empty books persist');
  await ui('nav-access').click();await ui('access-user-'+f.userId).click();await ui('access-user-detail').waitFor();
  assert.equal(await ui('access-edit').count(),0);assert.equal(await ui('access-password-reset').count(),0);
  await ui('access-membership').waitFor();await ui('access-own-account').click();await ui('account-password-form').waitFor();
  checks.push('Self detail retains membership and account navigation while role/reset controls are absent');
  const next=randomBytes(24).toString('hex');
  await ui('account-current-password').fill(randomBytes(24).toString('hex'));await ui('account-new-password').fill(next);
  const refused=page.waitForResponse(r=>r.url()===origin+'/api/account/password'&&r.request().method()==='POST');
  await ui('account-password-submit').click();assert.equal((await refused).status(),403);await ui('account-password-submit').waitFor();
  assert.ok((await page.locator('[data-form="account-password"] .form-error').innerText()).includes('Mevcut'));
  checks.push('Wrong current-password proof stays visible without changing the credential');
  await ui('account-current-password').fill(f.input.password);
  const changed=page.waitForResponse(r=>r.url()===origin+'/api/account/password'&&r.request().method()==='POST');
  await ui('account-password-submit').click();assert.equal((await changed).status(),201);await ui('login-form').waitFor();
  await login(next);await ui('nav-account').click();await ui('account-sessions-form').waitFor();
  await page.setViewportSize({width:390,height:844});await ui('account-sessions-submit').scrollIntoViewIfNeeded();
  const closed=page.waitForResponse(r=>r.url()===origin+'/api/account/sessions'&&r.request().method()==='POST');
  await ui('account-sessions-submit').click();assert.equal((await closed).status(),201);await ui('login-form').waitFor();
  checks.push('Password change expires the session; fresh login and own session revocation work at mobile viewport');
  assert.equal(problems.length,0);assert.ok(app.service.verifyAll().ok);
  result={status:'PASS_LINUX_SOURCE_BROWSER',at:new Date().toISOString(),checks,problems,resources,browserVersion:browser.version(),platform:process.platform,executablePath:resolve(executable),browserSandbox:false,syntheticOnly:true,realWindowsAcceptance:false,logoApplied:false};
} catch(error){result={status:'FAIL',at:new Date().toISOString(),checks,problems,error:{name:error.name,message:error.message},syntheticOnly:true};process.exitCode=1;}
finally {
  try {if(context)await context.close();if(browser)await browser.close();if(app)await app.close();if(directory)await rm(directory,{recursive:true,force:true});}
  catch(error){result={...result,status:'FAIL_CLEANUP',cleanupError:error.message};process.exitCode=1;}
  if(result){await mkdir(artifacts,{recursive:true});await writeFile(join(artifacts,'RESULT.json'),JSON.stringify(result,null,2)+'\n',{mode:0o600});console.log(JSON.stringify({status:result.status,checks:checks.length,problems:problems.length}));}
}
