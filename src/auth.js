// Console auth: users + scrypt hashes in SSM, HMAC-signed session cookie,
// simple per-IP login throttling.
const crypto = require('crypto');
const { cfg, ssmGet } = require('./config');

const COOKIE = 'editbot_session';
const SESSION_HOURS = 24 * 7;

function users() {
  try { return JSON.parse(ssmGet(cfg.ssm.consoleUsers, { fresh: true })); } catch { return {}; }
}

function hashPassword(password, salt = crypto.randomBytes(16).toString('hex')) {
  const h = crypto.scryptSync(password, salt, 64, { N: 16384, r: 8, p: 1 }).toString('hex');
  return `scrypt$${salt}$${h}`;
}
function verifyPassword(password, stored) {
  const [alg, salt, h] = String(stored || '').split('$');
  if (alg !== 'scrypt' || !salt || !h) return false;
  const test = crypto.scryptSync(password, salt, 64, { N: 16384, r: 8, p: 1 });
  const ref = Buffer.from(h, 'hex');
  return ref.length === test.length && crypto.timingSafeEqual(ref, test);
}

const secret = () => ssmGet(cfg.ssm.sessionSecret);
const sign = (data) => crypto.createHmac('sha256', secret()).update(data).digest('base64url');

function makeSession(username) {
  const body = Buffer.from(JSON.stringify({ u: username, exp: Date.now() + SESSION_HOURS * 3600e3 })).toString('base64url');
  return `${body}.${sign(body)}`;
}
function readSession(req) {
  const raw = (req.headers.cookie || '').split(';').map(s => s.trim()).find(s => s.startsWith(`${COOKIE}=`));
  if (!raw) return null;
  const [body, sig] = raw.slice(COOKIE.length + 1).split('.');
  if (!body || !sig) return null;
  const expect = sign(body);
  if (sig.length !== expect.length || !crypto.timingSafeEqual(Buffer.from(sig), Buffer.from(expect))) return null;
  try {
    const s = JSON.parse(Buffer.from(body, 'base64url').toString());
    if (!s.exp || s.exp < Date.now()) return null;
    return s;
  } catch { return null; }
}
const cookieHeader = (value, maxAgeSec) =>
  `${COOKIE}=${value}; Path=/; HttpOnly; Secure; SameSite=Strict; Max-Age=${maxAgeSec}`;

// throttle: 8 failed attempts per IP per 15 min
const fails = new Map();
function throttled(ip) {
  const f = fails.get(ip);
  if (!f) return false;
  if (Date.now() - f.first > 15 * 60e3) { fails.delete(ip); return false; }
  return f.count >= 8;
}
function recordFail(ip) {
  const f = fails.get(ip);
  if (!f || Date.now() - f.first > 15 * 60e3) fails.set(ip, { first: Date.now(), count: 1 });
  else f.count++;
}

function requireAuth(req, res, next) {
  const s = readSession(req);
  if (!s) return res.status(401).json({ error: 'login required' });
  // CSRF: API calls must come from our own JS (custom header) — SameSite=Strict covers the rest.
  if (req.method !== 'GET' && req.get('x-editbot') !== '1') return res.status(403).json({ error: 'bad request origin' });
  req.user = s.u;
  next();
}

function mountAuthRoutes(app) {
  app.post('/api/login', (req, res) => {
    const ip = req.get('x-real-ip') || req.ip;
    if (throttled(ip)) return res.status(429).json({ error: 'Too many attempts. Try again in 15 minutes.' });
    const { username, password } = req.body || {};
    const u = users();
    if (typeof username === 'string' && typeof password === 'string' && u[username] && verifyPassword(password, u[username])) {
      fails.delete(ip);
      res.set('Set-Cookie', cookieHeader(makeSession(username), SESSION_HOURS * 3600));
      return res.json({ ok: true, user: username });
    }
    recordFail(ip);
    console.warn(`[console] failed login for "${String(username).slice(0, 40)}" from ${ip}`);
    return res.status(401).json({ error: 'Wrong username or password' });
  });
  app.post('/api/logout', (_req, res) => { res.set('Set-Cookie', cookieHeader('', 0)); res.json({ ok: true }); });
  app.get('/api/me', (req, res) => { const s = readSession(req); res.json({ user: s ? s.u : null }); });
}

module.exports = { hashPassword, verifyPassword, requireAuth, mountAuthRoutes };
