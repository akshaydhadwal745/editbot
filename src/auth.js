// Console auth: users (scrypt hashes + role) in SSM, HMAC-signed session cookie,
// per-IP login throttling, admin user management, self password change.
//   SSM /lens/editbot/console-users = { "akshay": { "hash": "scrypt$salt$hex", "role": "admin" }, ... }
//   (legacy format { "akshay": "scrypt$..." } is still read; first/legacy user becomes admin)
const crypto = require('crypto');
const { cfg, ssmGet, ssmPut } = require('./config');

const COOKIE = 'editbot_session';
const SESSION_HOURS = 24 * 7;
const USERNAME = /^[a-z0-9][a-z0-9._-]{1,31}$/;

function users() {
  let raw = {};
  try { raw = JSON.parse(ssmGet(cfg.ssm.consoleUsers, { fresh: true })); } catch { return {}; }
  const out = {};
  for (const [name, v] of Object.entries(raw)) {
    out[name] = typeof v === 'string' ? { hash: v, role: name === cfg.whatsappUser ? 'admin' : 'user' } : v;
  }
  return out;
}
function saveUsers(u) { ssmPut(cfg.ssm.consoleUsers, JSON.stringify(u), 'Edit Studio console users (username -> {hash, role})'); }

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
const passwordProblem = (p) => (typeof p !== 'string' || p.length < 10 ? 'Password must be at least 10 characters' : null);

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

// Users list is cached briefly so every API call doesn't hit SSM.
let userCache = { at: 0, data: {} };
function cachedUsers() {
  if (Date.now() - userCache.at > 30000) userCache = { at: Date.now(), data: users() };
  return userCache.data;
}
const bustUsers = () => { userCache.at = 0; };

function requireAuth(req, res, next) {
  const s = readSession(req);
  const u = s && cachedUsers()[s.u];
  if (!u) return res.status(401).json({ error: 'login required' });
  // CSRF: state-changing API calls must come from our own JS (custom header) — SameSite=Strict covers the rest.
  if (req.method !== 'GET' && req.get('x-editbot') !== '1') return res.status(403).json({ error: 'bad request origin' });
  req.user = s.u; req.role = u.role || 'user';
  next();
}
function requireAdmin(req, res, next) {
  requireAuth(req, res, () => (req.role === 'admin' ? next() : res.status(403).json({ error: 'admin only' })));
}

function mountAuthRoutes(app) {
  app.post('/api/login', (req, res) => {
    const ip = req.get('x-real-ip') || req.ip;
    if (throttled(ip)) return res.status(429).json({ error: 'Too many attempts. Try again in 15 minutes.' });
    const { username, password } = req.body || {};
    const u = users()[String(username || '').toLowerCase()];
    if (u && typeof password === 'string' && verifyPassword(password, u.hash)) {
      fails.delete(ip);
      res.set('Set-Cookie', cookieHeader(makeSession(String(username).toLowerCase()), SESSION_HOURS * 3600));
      return res.json({ ok: true, user: String(username).toLowerCase(), role: u.role });
    }
    recordFail(ip);
    console.warn(`[console] failed login for "${String(username).slice(0, 40)}" from ${ip}`);
    return res.status(401).json({ error: 'Wrong username or password' });
  });
  app.post('/api/logout', (_req, res) => { res.set('Set-Cookie', cookieHeader('', 0)); res.json({ ok: true }); });
  app.get('/api/me', (req, res) => {
    const s = readSession(req); const u = s && cachedUsers()[s.u];
    res.json(u ? { user: s.u, role: u.role } : { user: null });
  });

  // own password
  app.post('/api/account/password', requireAuth, (req, res) => {
    const { current, next } = req.body || {};
    const all = users(); const me = all[req.user];
    if (!me || !verifyPassword(String(current || ''), me.hash)) return res.status(400).json({ error: 'Current password is wrong' });
    const bad = passwordProblem(next); if (bad) return res.status(400).json({ error: bad });
    me.hash = hashPassword(next); saveUsers(all); bustUsers();
    console.log(`[console] ${req.user} changed their password`);
    res.json({ ok: true });
  });

  // admin: users
  app.get('/api/users', requireAdmin, (_req, res) => {
    res.json(Object.entries(users()).map(([name, u]) => ({ username: name, role: u.role || 'user' })));
  });
  app.post('/api/users', requireAdmin, (req, res) => {
    const username = String(req.body?.username || '').trim().toLowerCase();
    const role = req.body?.role === 'admin' ? 'admin' : 'user';
    if (!USERNAME.test(username)) return res.status(400).json({ error: 'Username: 2–32 chars, lowercase letters, digits, . _ -' });
    const bad = passwordProblem(req.body?.password); if (bad) return res.status(400).json({ error: bad });
    const all = users();
    if (all[username]) return res.status(400).json({ error: 'That user already exists' });
    all[username] = { hash: hashPassword(req.body.password), role }; saveUsers(all); bustUsers();
    console.log(`[console] ${req.user} added user ${username} (${role})`);
    res.json({ ok: true });
  });
  app.post('/api/users/:name/password', requireAdmin, (req, res) => {
    const all = users(); const u = all[req.params.name];
    if (!u) return res.status(404).json({ error: 'not found' });
    const bad = passwordProblem(req.body?.password); if (bad) return res.status(400).json({ error: bad });
    u.hash = hashPassword(req.body.password); saveUsers(all); bustUsers();
    console.log(`[console] ${req.user} reset password for ${req.params.name}`);
    res.json({ ok: true });
  });
  app.delete('/api/users/:name', requireAdmin, (req, res) => {
    const all = users();
    if (!all[req.params.name]) return res.status(404).json({ error: 'not found' });
    if (req.params.name === req.user) return res.status(400).json({ error: 'You cannot remove yourself' });
    delete all[req.params.name]; saveUsers(all); bustUsers();
    console.log(`[console] ${req.user} removed user ${req.params.name}`);
    res.json({ ok: true });
  });
}

module.exports = { hashPassword, verifyPassword, requireAuth, requireAdmin, mountAuthRoutes };
