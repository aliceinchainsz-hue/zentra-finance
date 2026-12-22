import { createServer } from 'node:http';
import { randomBytes, timingSafeEqual } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { once } from 'node:events';
import { prepareNewFirstAdminProfile, validateNewFirstAdminProfile } from './first-admin-profile.mjs';
import { validateFirstAdminInput } from '../src/core/first-admin.mjs';

export async function startFirstAdminWeb(profile, { timeout = 300_000 } = {}) {
  validateNewFirstAdminProfile(profile);
  const token = randomBytes(32).toString('hex');
  const nonce = randomBytes(18).toString('base64');
  const mark = readFileSync(new URL('../public/zentra-mark.svg', import.meta.url));
  const page = readFileSync(new URL('./first-admin-web.html', import.meta.url),'utf8').replaceAll('@@NONCE@@',nonce);
  let used = false, end, timer;
  const done = new Promise(resolve => { end = resolve; });
  function close(outcome = false) {
    clearTimeout(timer);
    return new Promise(resolve => server.close(() => {end(outcome); resolve();}));
  }
  const server = createServer({requestTimeout:10000, headersTimeout:5000}, async (req,res) => {
    const origin = 'http://127.0.0.1:' + server.address()?.port;
    const reply = (status, body, type = 'text/plain; charset=utf-8') => {
      res.writeHead(status,{'Content-Type':type,'Cache-Control':'no-store','Referrer-Policy':'no-referrer','Connection':'close',
        'Content-Security-Policy':"default-src 'none'; script-src 'nonce-"+nonce+"'; style-src 'nonce-"+nonce+"'; connect-src 'self'; img-src 'self'; base-uri 'none'; frame-ancestors 'none'; form-action 'none'",
        'X-Content-Type-Options':'nosniff','Cross-Origin-Resource-Policy':'same-origin'});
      res.end(body);
    };
    if (req.headers.host !== origin.slice(7) || req.headers['sec-fetch-site'] === 'cross-site') return reply(403,'Forbidden');
    if (req.method === 'GET' && req.url === '/') return reply(200,page,'text/html; charset=utf-8');
    if (req.method === 'GET' && req.url === '/mark.svg') return reply(200,mark,'image/svg+xml');
    if (req.method !== 'POST' || req.url !== '/setup') return reply(404,'Not found');
    const supplied = req.headers['x-zentra-setup'];
    if (req.headers.origin !== origin || req.headers['content-type'] !== 'application/json' ||
        typeof supplied !== 'string' || !/^[a-f0-9]{64}$/.test(supplied) ||
        !timingSafeEqual(Buffer.from(supplied),Buffer.from(token))) return reply(403,'Forbidden');
    if (used) return reply(409,'Setup closed');
    let bytes=0, parts=[];
    try {
      for await (const part of req) {
        bytes += part.length;
        if(bytes > 4096) { reply(413,'Too large'); return; }
        parts.push(part);
      }
      const input = JSON.parse(Buffer.concat(parts).toString('utf8'));
      if (!input || Object.keys(input).sort().join(',') !== 'confirmation,name,password,username' ||
          typeof input.password !== 'string' || input.password !== input.confirmation) return reply(400,'Invalid or mismatched fields');
      const fields = {username:input.username,name:input.name,password:input.password};
      validateFirstAdminInput(fields);
      if (used) return reply(409,'Setup closed');
      used=true;
      const setup=prepareNewFirstAdminProfile(profile);
      try { setup.session.submit(fields); } finally { setup.session.close(); }
      reply(201,'Created');
      void close(true);
    } catch {
      if (!res.headersSent) reply(used ? 409 : 400,used ? 'Setup closed' : 'Invalid fields');
      if (used) void close(false);
    } finally { parts=[]; }
  });
  server.listen(0,'127.0.0.1');
  await once(server,'listening');
  timer=setTimeout(()=>void close(),timeout);
  return { url:'http://127.0.0.1:'+server.address().port+'/#'+token, done, close };
}
