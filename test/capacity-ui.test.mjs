import {mkdtemp} from './support/fixture-paths.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import {rm} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {createApp} from './support/fixture-server.mjs';
import {capacityIndicatorHtml, capacityIndicatorClass} from '../public/capacity-ui.mjs';
import {CAPACITY_WARNING_PERCENT} from '../src/core/capacity-status.mjs';
import {PROFILE_CAPACITY_BYTES} from '../src/core/capacity-limits.mjs';

const esc = x => String(x).replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;').replaceAll('"', '&quot;');
test('capacity indicator renders percent, bar and escaped guidance only when warning', () => {
  const calm = capacityIndicatorHtml({percent: 12, warning: false, guidance: null}, esc);
  assert.match(calm, /Kapasite: %12 kullanıldı/); assert.match(calm, /data-capacity-percent="12"/); assert.doesNotMatch(calm, /style=/); assert.doesNotMatch(calm, /capacity-note/);
  assert.equal(capacityIndicatorClass({warning: false}), 'capacity');
  const warn = capacityIndicatorHtml({percent: 91, warning: true, guidance: '<b>yedek alın</b>'}, esc);
  assert.match(warn, /capacity-note/); assert.match(warn, /&lt;b&gt;yedek alın/); assert.doesNotMatch(warn, /<b>/);
  assert.equal(capacityIndicatorClass({warning: true}), 'capacity capacity-warning');
  assert.match(capacityIndicatorHtml({percent: 'x'}, esc), /%0 /); assert.match(capacityIndicatorHtml({percent: 250}, esc), /data-capacity-percent="100"/);
});

test('GET /api/companies/:id/capacity: session required, read-only GET without parameters, any member may read', async t => {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'finance-capacity-http-'));
  const app = createApp({dbPath: path.join(directory, 'finance.sqlite'), seed: true});
  t.after(async () => { try { await app.close(); } finally { await rm(directory, {recursive: true, force: true}); } });
  await new Promise((resolve, reject) => { app.server.once('error', reject); app.server.listen(0, '127.0.0.1', resolve); });
  const origin = 'http://127.0.0.1:' + app.server.address().port, url = origin + '/api/companies/demo-company/capacity';
  const login = async username => { const r = await fetch(origin + '/api/login', {method: 'POST', headers: {Origin: origin, 'Content-Type': 'application/json'}, body: JSON.stringify({username, password: 'Demo-2026!'})}); return r.headers.get('set-cookie').split(';')[0]; };
  assert.equal((await fetch(url)).status, 401);
  const viewer = await login('viewer@demo.local'), admin = await login('admin@demo.local');
  const ok = await fetch(url, {headers: {Cookie: viewer}}), body = await ok.json();
  assert.equal(ok.status, 200); assert.equal(body.maximumBytes, PROFILE_CAPACITY_BYTES);
  assert.ok(Number.isInteger(body.percent) && body.percent >= 0 && body.percent < CAPACITY_WARNING_PERCENT); assert.equal(body.warning, false); assert.equal(body.guidance, null);
  assert.equal((await fetch(url + '?x=1', {headers: {Cookie: admin}})).status, 400);
  assert.notEqual((await fetch(url, {method: 'POST', headers: {Cookie: admin, Origin: origin}})).status, 200);
  assert.equal((await fetch(origin + '/api/companies/unknown-company/capacity', {headers: {Cookie: admin}})).status >= 400, true);
});
