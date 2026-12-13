import { randomBytes, createHash, timingSafeEqual } from 'node:crypto';

const digest = value => createHash('sha256').update(value).digest('hex');
const sessionDuration = 4 * 60 * 60 * 1000;

export class Sessions {
  constructor() { this.sessions = new Map(); this.attempts = new Map(); }
  prune() {
    const now = Date.now();
    for (const [key, session] of this.sessions) if (session.expires <= now) this.sessions.delete(key);
    for (const [key, attempt] of this.attempts) if (attempt.expires <= now) this.attempts.delete(key);
  }
  rateLimit(ip) {
    this.prune();
    let attempt = this.attempts.get(ip);
    if (!attempt) { attempt = { count: 0, expires: Date.now() + 15 * 60 * 1000 }; this.attempts.set(ip, attempt); }
    if (++attempt.count > 20) return false;
    return true;
  }
  create(userId, authVersion = '0') {
    if (typeof authVersion !== 'string' || !/^(0|[1-9][0-9]*)$/.test(authVersion)) throw new TypeError('Geçerli oturum revizyonu gereklidir.');
    this.prune();
    if (this.sessions.size >= 1000) throw Object.assign(new Error('Oturum kapasitesi dolu.'), { status: 503, code: 'SESSION_CAPACITY' });
    const token = randomBytes(32).toString('base64url');
    const session = { userId, authVersion, csrfToken: randomBytes(32).toString('base64url'), expires: Date.now() + sessionDuration };
    this.sessions.set(digest(token), session);
    return { token, session };
  }
  token(req) {
    const cookie = String(req.headers.cookie || '').split(';').map(x => x.trim()).find(x => x.startsWith('finance_session='));
    const value = cookie?.slice('finance_session='.length);
    return value && /^[a-zA-Z0-9_-]{43}$/.test(value) ? value : null;
  }
  get(req) {
    const token = this.token(req);
    const session = token ? this.sessions.get(digest(token)) : null;
    if (!session || session.expires <= Date.now()) { if (token) this.sessions.delete(digest(token)); return null; }
    return session;
  }
  remove(req) { const token = this.token(req); if (token) this.sessions.delete(digest(token)); }
  verifyCsrf(session, provided) {
    if (typeof provided !== 'string' || !/^[A-Za-z0-9_-]{43}$/.test(provided)) return false;
    return timingSafeEqual(Buffer.from(provided), Buffer.from(session.csrfToken));
  }
}
