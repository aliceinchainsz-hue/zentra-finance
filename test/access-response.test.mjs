import test from 'node:test';
import assert from 'node:assert/strict';
import { parseAccessResponse, safeAccessUser } from '../public/access-ui.mjs';
import { accessFixture, newUser, updateUser, LOCAL_PASSWORD } from './access-helpers.mjs';

// Independently specified public vectors. No password-derived data belongs in a
// successful DTO; passwords below are fixed synthetic command inputs only.
const tenantId = 'response-tenant';
const companies = [{ id: 'response-company-a', name: 'Synthetic A', currency: 'TRY' },
  { id: 'response-company-b', name: 'Synthetic B', currency: 'TRY' }];
const actor = { id: 'response-admin', tenantId, username: 'response-admin@test.local', name: 'Synthetic Admin',
  role: 'admin', active: true, companyIds: [companies[0].id], revision: '0' };
const target = { id: 'response-target', tenantId, username: 'response-target@test.local', name: 'Synthetic Target',
  role: 'viewer', active: true, companyIds: [companies[0].id], revision: '7' };
const csrfToken = 'A'.repeat(43);
const copied = value => structuredClone(value);
const response = (value, status = 201, contentType = 'application/json') => new Response(JSON.stringify(value),
  { status, headers: { 'content-type': contentType } });
const ambiguous = error => error.code === 'AMBIGUOUS_RESPONSE' && error.ambiguous === true;
const invalid = error => error.code === 'INVALID_RESPONSE' && error.ambiguous === false;
function event(action, before, after, extra = {}) {
  return { id: 'response-event', tenantId, actorId: actor.id, action, targetUserId: after.id, companyId: null,
    reason: 'Synthetic access response', previousRevision: before?.revision ?? '-1', nextRevision: after.revision,
    before: copied(before), after: copied(after), occurredAt: '2026-10-03T12:00:00.000Z', ...extra };
}
const receipt = event => ({ tenantId, action: event.action, event });
const context = (path, body, expectedUser = target, expectedActor = actor) => ({ path, method: 'POST', key: 'response-key',
  body, expectedUser, expectedActor, knownCompanies: companies });
async function accepts(value, options, status = 201) {
  assert.deepEqual(await parseAccessResponse(response(value, status), options), value);
}
async function rejects(value, options, mutate, expected = ambiguous, status = 201) {
  const forged = copied(value); mutate(forged);
  await assert.rejects(parseAccessResponse(response(forged, status), options), expected);
}

test('access success DTOs reject secret fields at every public level and reject invalid HTTP envelopes', async () => {
  const body = { ...updateUser(target), name: 'Synthetic Renamed', reason: 'Synthetic access response' };
  const value = receipt(event('user.update', target, { ...target, name: body.name, revision: '8' }));
  const options = context('/api/access/users/' + target.id, body);
  await accepts(value, options);
  for (const name of ['password', 'passwordSalt', 'password_hash', 'credentialDigest', 'requestCommitment', 'public_input', 'authVersion']) {
    for (const location of [forged => forged, forged => forged.event, forged => forged.event.before, forged => forged.event.after]) {
      await rejects(value, options, forged => { location(forged)[name] = 'Synthetic forbidden value'; });
    }
  }
  await assert.rejects(parseAccessResponse(response(value, 201, 'text/plain'), options), ambiguous);
  await assert.rejects(parseAccessResponse(new Response('{', { status: 201, headers: { 'content-type': 'application/json' } }), options), ambiguous);
  await assert.rejects(parseAccessResponse(response({ error: { code: 'STALE_USER', message: 'Synthetic conflict' } }, 409), options),
    error => error.code === 'STALE_USER' && error.status === 409);
});

test('committed user update binds actor, tenant, route target, reason, revision and complete original snapshot', async () => {
  const body = { ...updateUser(target), name: 'Synthetic Renamed', role: 'accountant', reason: 'Synthetic access response' };
  const value = receipt(event('user.update', target, { ...target, name: body.name, role: body.role, revision: '8' }));
  const options = context('/api/access/users/' + target.id, body);
  await accepts(value, options);
  await rejects(value, options, forged => { forged.event.actorId = 'other-admin'; });
  await rejects(value, options, forged => {
    forged.tenantId = 'other-tenant'; forged.event.tenantId = 'other-tenant';
    forged.event.before.tenantId = 'other-tenant'; forged.event.after.tenantId = 'other-tenant';
  });
  await rejects(value, options, forged => {
    forged.event.targetUserId = 'other-target'; forged.event.before.id = 'other-target'; forged.event.after.id = 'other-target';
  });
  await rejects(value, options, forged => { forged.event.reason = 'Other reason'; });
  await rejects(value, options, forged => {
    forged.event.previousRevision = '8'; forged.event.before.revision = '8';
    forged.event.nextRevision = '9'; forged.event.after.revision = '9';
  });
  await rejects(value, options, forged => { forged.event.before.name = 'Coherently forged original'; });
  await rejects(value, options, forged => { forged.event.before.role = 'admin'; });
  await rejects(value, options, forged => { forged.event.before.active = false; });
  await rejects(value, options, forged => {
    forged.event.before.companyIds = [companies[1].id]; forged.event.after.companyIds = [companies[1].id];
  });
  await rejects(value, options, forged => { forged.event.after.username = 'another-name@test.local'; });
  await rejects(value, options, forged => { forged.event.after.role = 'admin'; });
  await assert.rejects(parseAccessResponse(response(value), { ...options, expectedActor: { ...actor, role: 'accountant' } }), ambiguous);
  await assert.rejects(parseAccessResponse(response(value), { ...options, expectedActor: { ...actor, active: false } }), ambiguous);
  for (const path of ['/api/access/not-users/' + target.id, '/api/other/users/' + target.id])
    await assert.rejects(parseAccessResponse(response(value), { ...options, path }), ambiguous);
});

test('membership receipt changes exactly the requested company without also granting a role or another membership', async () => {
  const body = { id: target.id, companyId: companies[1].id, granted: true, expectedRevision: target.revision,
    reason: 'Synthetic access response' };
  const after = { ...target, companyIds: [companies[0].id, companies[1].id], revision: '8' };
  const value = receipt(event('membership.set', target, after, { companyId: companies[1].id }));
  const options = context('/api/access/users/' + target.id + '/membership', body);
  await accepts(value, options);
  await rejects(value, options, forged => { forged.event.after.role = 'admin'; });
  await rejects(value, options, forged => { forged.event.after.name = 'Synthetic unrelated change'; });
  await rejects(value, options, forged => { forged.event.after.active = false; });
  await rejects(value, options, forged => { forged.event.after.companyIds.push('other-company'); });
  await rejects(value, options, forged => { forged.event.companyId = 'other-company'; forged.event.after.companyIds = [companies[0].id, 'other-company']; });
  await rejects(value, options, forged => { forged.event.before.companyIds = [companies[1].id]; forged.event.after.companyIds = []; });
  for (const path of ['/api/access/not-users/' + target.id + '/membership',
    '/api/other/users/' + target.id + '/membership', options.path + '/', options.path + '/extra'])
    await assert.rejects(parseAccessResponse(response(value), { ...options, path }), ambiguous);
  const revokeBody = { ...body, companyId: companies[0].id, granted: false };
  const revoke = receipt(event('membership.set', target, { ...target, companyIds: [], revision: '8' }, { companyId: companies[0].id }));
  await accepts(revoke, context(options.path, revokeBody));
});

test('nonsecret cached receipts remain historical and bind a known before or after snapshot', async () => {
  const body = { id: target.id, expectedRevision: target.revision, reason: 'Synthetic access response' };
  const after = { ...target, revision: '8' };
  const value = receipt(event('user.sessions.revoke', target, after));
  const options = context('/api/access/users/' + target.id + '/sessions', body, after);
  await accepts(value, options);
  await rejects(value, options, forged => { forged.event.before.name = 'Forged old name'; forged.event.after.name = 'Forged old name'; });
  const later = { ...target, name: 'Later legitimate name', role: 'accountant', revision: '10' };
  await accepts(value, { ...options, expectedUser: later });
  assert.equal(value.event.after.revision, '8', 'immutable receipt does not become the current roster');
});

test('secret reset receipt accepts original or just-committed target and rejects a later target revision', async () => {
  const body = { id: target.id, expectedRevision: target.revision, password: LOCAL_PASSWORD, reason: 'Synthetic access response' };
  const after = { ...target, revision: '8' };
  const value = receipt(event('user.password.reset', target, after));
  const options = context('/api/access/users/' + target.id + '/password', body);
  await accepts(value, options);
  await accepts(value, { ...options, expectedUser: after });
  const afterCompanyCreation = { ...after, companyIds: [...after.companyIds, companies[1].id] };
  await accepts(value, { ...options, currentUser: afterCompanyCreation });
  await accepts(value, { ...options, expectedUser: afterCompanyCreation, currentUser: afterCompanyCreation });
  await assert.rejects(parseAccessResponse(response(value), { ...options, expectedUser: { ...after, revision: '9' } }), ambiguous);
  await assert.rejects(parseAccessResponse(response(value), { ...options, currentUser: { ...after, revision: '9' } }), ambiguous);
  await assert.rejects(parseAccessResponse(response(value), { ...options, currentUser: { ...after, companyIds: [] } }), ambiguous);
  await assert.rejects(parseAccessResponse(response(value), { ...options, currentUser: { ...after, tenantId: 'other-tenant' } }), ambiguous);
  await rejects(value, options, forged => { forged.event.after.role = 'admin'; forged.event.before.role = 'admin'; });
  await assert.rejects(parseAccessResponse(response(value), { ...options, expectedActor: target }), ambiguous);
});

test('own password and session receipts bind self actor and fixed reasons; fresh replay cannot close a new epoch again', async () => {
  const before = { ...target, role: 'viewer' }, after = { ...before, revision: '8' };
  const body = { expectedRevision: '7', currentPassword: 'Synthetic-Old-Password!', password: LOCAL_PASSWORD };
  const own = receipt(event('account.password.change', before, after,
    { actorId: before.id, reason: 'Yerel parola değişikliği' }));
  const options = context('/api/account/password', body, before, before);
  await accepts(own, options);
  await accepts(own, { ...options, expectedActor: after, expectedUser: after });
  for (const path of ['/api/account/password/', '/api/account/password/extra', '/api/other/password'])
    await assert.rejects(parseAccessResponse(response(own), { ...options, path }), ambiguous);
  await rejects(own, options, forged => { forged.event.actorId = actor.id; });
  await rejects(own, options, forged => { forged.event.reason = 'Administrator reset'; });
  await assert.rejects(parseAccessResponse(response(own), { ...options,
    expectedActor: { ...after, revision: '9' }, expectedUser: { ...after, revision: '9' } }), ambiguous);
  const sessions = receipt(event('account.sessions.revoke', before, after,
    { actorId: before.id, reason: 'Kendi yerel oturumlarını kapatma' }));
  await accepts(sessions, context('/api/account/sessions', { expectedRevision: '7' }, before, before));
  await accepts(sessions, context('/api/account/sessions', { expectedRevision: '7' }, after, after));
  await assert.rejects(parseAccessResponse(response(sessions), context('/api/account/sessions/extra',
    { expectedRevision: '7' }, before, before)), ambiguous);
});

test('user creation receipt binds requested local identity, initial role and exact allowed membership vector', async () => {
  const body = { username: 'new-response@test.local', name: 'Synthetic New User', role: 'viewer', password: LOCAL_PASSWORD,
    companyIds: [companies[0].id], reason: 'Synthetic access response' };
  const created = { ...target, id: 'new-response-id', username: body.username, name: body.name, role: body.role, revision: '0' };
  const value = receipt(event('user.create', null, created));
  const options = context('/api/access/users', body, null);
  await accepts(value, options);
  await rejects(value, options, forged => { forged.event.after.role = 'admin'; });
  await rejects(value, options, forged => { forged.event.after.username = 'different@test.local'; });
  await rejects(value, options, forged => { forged.event.after.companyIds.push(companies[1].id); });
  await rejects(value, options, forged => { forged.event.after.active = false; });
  await rejects(value, options, forged => { forged.event.before = copied(target); });
  await assert.rejects(parseAccessResponse(response(value), { ...options, knownCompanies: [] }), ambiguous);
  await accepts(value, { ...options, expectedUser: created });
  await accepts(value, { ...options, currentUser: { ...created, companyIds: [companies[0].id, companies[1].id] } });
  await assert.rejects(parseAccessResponse(response(value), { ...options, expectedUser: { ...created, revision: '1' } }), ambiguous);
  await assert.rejects(parseAccessResponse(response(value), { ...options, currentUser: { ...created, revision: '1' } }), ambiguous);
});

test('login and session envelopes bind requested or captured identity and exact CSRF token format', async () => {
  const value = { user: copied(actor), csrfToken };
  const login = { path: '/api/login', method: 'POST', body: { username: ' RESPONSE-ADMIN@TEST.LOCAL ', password: LOCAL_PASSWORD } };
  await accepts(value, login, 200);
  await rejects(value, login, forged => { forged.user.username = 'other-admin@test.local'; }, invalid, 200);
  for (const malformed of ['x', 'A'.repeat(42), 'A'.repeat(44), '='.repeat(43), ' '.repeat(43)]) {
    await rejects(value, login, forged => { forged.csrfToken = malformed; }, invalid, 200);
  }
  const session = { path: '/api/session', method: 'GET', expectedActor: actor };
  await accepts(value, session, 200);
  await accepts(value, { path: '/api/session', method: 'GET' }, 200);
  await accepts({ ...value, user: { ...actor, companyIds: [companies[0].id, companies[1].id] } }, session, 200);
  for (const [name, changed] of [['id', 'other-id'], ['tenantId', 'other-tenant'], ['username', 'other@test.local'],
    ['name', 'Changed name'], ['role', 'viewer'], ['revision', '1']]) {
    await rejects(value, session, forged => { forged.user[name] = changed; }, invalid, 200);
  }
});

test('zero-membership account and admin roster envelopes remain tenant-scoped and exclude foreign or duplicate sources', async () => {
  const emptyActor = { ...actor, companyIds: [] };
  const roster = { tenantId, actorId: actor.id, users: [emptyActor, target], companies, events: [] };
  const options = { path: '/api/access', method: 'GET', expectedActor: emptyActor };
  await accepts(roster, options, 200);
  await rejects(roster, options, forged => { forged.actorId = target.id; }, invalid, 200);
  await rejects(roster, options, forged => { forged.users[1].tenantId = 'foreign-tenant'; }, invalid, 200);
  await rejects(roster, options, forged => { forged.users.push(copied(forged.users[1])); }, invalid, 200);
  await rejects(roster, options, forged => { forged.users[1].companyIds = ['foreign-company']; }, invalid, 200);
  await rejects(roster, options, forged => { forged.events.push(event('user.sessions.revoke', target, { ...target, revision: '8' }, { actorId: 'unknown-actor' })); }, invalid, 200);
  await assert.rejects(parseAccessResponse(response(roster, 200), { ...options, expectedActor: { ...emptyActor, role: 'viewer' } }), invalid);
  const self = { ...target, companyIds: [] };
  await accepts({ user: self }, { path: '/api/account', method: 'GET', expectedActor: self }, 200);
  await assert.rejects(parseAccessResponse(response({ user: actor }, 200), { path: '/api/account', method: 'GET', expectedActor: self }), invalid);
});

test('actual immutable source receipts for all seven access actions satisfy the independent client contract', async t => {
  const f = await accessFixture(t);
  const safeActor = id => f.roster().users.find(user => user.id === id);
  let before = null;
  const actualCompanies = f.roster().companies;
  const run = async (action, path, body, actorId = 'admin-user') => {
    const expectedActor = safeActor(actorId), expectedUser = before;
    const result = f.command(action, body, 'actual-response-' + action, f.service.getUser(actorId));
    await accepts(result, { path, method: 'POST', key: 'actual-response-' + action, body,
      expectedActor, expectedUser, knownCompanies: actualCompanies });
    before = result.event.after; return result;
  };
  await run('user.create', '/api/access/users', newUser('response-source', { reason: 'Synthetic actual source' }));
  const id = before.id, companyId = actualCompanies[0].id;
  await run('user.update', '/api/access/users/' + id, updateUser(before, { role: 'accountant' }));
  await run('membership.set', '/api/access/users/' + id + '/membership',
    { id, companyId, granted: true, expectedRevision: before.revision, reason: 'Synthetic actual membership' });
  await run('user.password.reset', '/api/access/users/' + id + '/password',
    { id, password: 'Synthetic-Reset-2026!', expectedRevision: before.revision, reason: 'Synthetic actual reset' });
  await run('user.sessions.revoke', '/api/access/users/' + id + '/sessions',
    { id, expectedRevision: before.revision, reason: 'Synthetic actual revoke' });
  await run('account.password.change', '/api/account/password',
    { currentPassword: 'Synthetic-Reset-2026!', password: 'Synthetic-Changed-2026!', expectedRevision: before.revision }, id);
  await run('account.sessions.revoke', '/api/account/sessions', { expectedRevision: before.revision }, id);
  assert.equal(f.service.verifyAll().ok, true);
});

test('real access names and immutable event reasons preserve permitted human whitespace without accepting control corruption or loosening identity binding',async t=>{
  const f=await accessFixture(t),name='Sentetik\t"İsim"\r\n😀',reason='Sentetik\t"beyan"\r\nİkinci satır 😀';
  const createdCompany=f.service.createCompany(f.admin(),{name:'Sentetik\tŞirket\r\n😀'},'human-response-company');
  const knownCompanies=f.roster().companies,expectedActor=f.roster().users.find(user=>user.id==='admin-user');
  assert.equal(knownCompanies.find(company=>company.id===createdCompany.id).name,'Sentetik\tŞirket\r\n😀');
  const createBody=newUser('human-source',{name,reason,companyIds:[createdCompany.id]});
  const created=f.command('user.create',createBody,'human-response-create');
  const createOptions={path:'/api/access/users',method:'POST',key:'human-response-create',body:createBody,expectedActor,expectedUser:null,knownCompanies};
  await accepts(created,createOptions);assert.equal(created.event.after.name,name);assert.equal(created.event.reason,reason);assert.equal(safeAccessUser(created.event.after),true);
  const before=created.event.after,updatedName='Yeni\t"İsim"\r\n😀',updateBody=updateUser(before,{name:updatedName,reason});
  const updated=f.command('user.update',updateBody,'human-response-update');
  const updateOptions={path:'/api/access/users/'+before.id,method:'POST',key:'human-response-update',body:updateBody,expectedActor,expectedUser:before,knownCompanies};
  await accepts(updated,updateOptions);assert.equal(updated.event.before.name,name);assert.equal(updated.event.after.name,updatedName);assert.equal(updated.event.reason,reason);
  const user=updated.event.after;
  // SQLite uses null-prototype row objects. The actual HTTP wire serializes them
  // as plain JSON objects, preserving every public field and human text byte.
  await accepts(JSON.parse(JSON.stringify(f.roster())),{path:'/api/access',method:'GET',expectedActor},200);
  await accepts(f.service.accountRead(f.service.getUser(user.id)),{path:'/api/account',method:'GET',expectedActor:user},200);
  await accepts({user,csrfToken},{path:'/api/login',method:'POST',body:{username:user.username,password:LOCAL_PASSWORD}},200);
  await accepts({user,csrfToken},{path:'/api/session',method:'GET',expectedActor:user},200);
  for(const invalidText of ['Bad\u0000name','Bad\u000bname','Bad\u000cname','Bad\u007fname','Bad\ud800','Bad\udfff']){
    assert.equal(safeAccessUser({...user,name:invalidText}),false);
    // Bind request and response to the same malicious human value, so rejection
    // cannot be explained merely by a reason/name mismatch with the request.
    const badName=copied(updated);badName.event.after.name=invalidText;
    await assert.rejects(parseAccessResponse(response(badName),{...updateOptions,body:{...updateBody,name:invalidText}}),ambiguous);
    const badReason=copied(updated);badReason.event.reason=invalidText;
    await assert.rejects(parseAccessResponse(response(badReason),{...updateOptions,body:{...updateBody,reason:invalidText}}),ambiguous);
  }
  for(const property of ['id','tenantId','username']){
    const bad={...user,[property]:user[property]+'\tidentifier'};assert.equal(safeAccessUser(bad),false);
    await assert.rejects(parseAccessResponse(response({user:bad,csrfToken},200),{path:'/api/session',method:'GET'}),invalid);
  }
  await rejects(updated,updateOptions,forged=>{forged.event.before.name='Coherently wrong\tbefore\r\n😀';});
  await rejects(updated,updateOptions,forged=>{forged.event.actorId='other-valid-admin';});
  assert.equal(f.service.verifyAll().ok,true);
});
