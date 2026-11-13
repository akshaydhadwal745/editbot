// Settings API: manage the Claude Code tokens the editor uses. Tokens belong to a console user:
// each user's edits run on that user's own Claude accounts.
// Stored per user in SSM /lens/editbot/claude-tokens-<user> as JSON:
//   [{ "label": "servertechpro@gmail.com", "token": "sk-ant-oat...", "addedAt": "ISO", "lastTest": { "at": "ISO", "status": "ok|limited|invalid|error", "detail": "..." } }]
// Order = priority (first is primary). Tokens are never returned to the browser.
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');
const { cfg, ssmGet, ssmPut } = require('./config');
const { requireAuth } = require('./auth');

const paramFor = (user) => `${cfg.ssm.claudeTokens}-${String(user).replace(/[^a-z0-9._-]/g, '')}`;
function parse(name) {
  try { const v = JSON.parse(ssmGet(name, { fresh: true })); return Array.isArray(v) ? v : null; } catch { return null; }
}
function loadTokens(user) {
  const own = parse(paramFor(user));
  if (own) return own;
  // one-time migration: the original shared list belongs to the WhatsApp/admin user
  if (user === cfg.whatsappUser) return parse(cfg.ssm.claudeTokens) || [];
  return [];
}
function saveTokens(user, list) {
  ssmPut(paramFor(user), JSON.stringify(list), `Edit Studio Claude Code tokens for ${user} (ordered, tried first to last)`);
}
const mask = (t) => (t ? `${t.slice(0, 10)}…${t.slice(-4)}` : '');
const publicList = (list) => list.map((t, i) => ({ index: i, label: t.label, masked: mask(t.token), addedAt: t.addedAt, lastTest: t.lastTest || null, primary: i === 0 }));

// Real check: one tiny Claude Code call with the token in a throwaway HOME.
function testToken(token) {
  return new Promise((resolve) => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'editbot-tokentest-'));
    const child = spawn(cfg.claudeBin, ['-p', 'Reply with exactly: TOKEN OK', '--output-format', 'json', '--max-turns', '1'], {
      env: { PATH: `${path.dirname(cfg.claudeBin)}:/usr/bin:/bin`, HOME: home, CLAUDE_CODE_OAUTH_TOKEN: token },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let out = '', err = '';
    child.stdout.on('data', d => { out += d; });
    child.stderr.on('data', d => { err += d; });
    const timer = setTimeout(() => child.kill('SIGTERM'), 90000);
    child.on('close', () => {
      clearTimeout(timer); fs.rmSync(home, { recursive: true, force: true });
      let parsed = null; try { parsed = JSON.parse(out); } catch { /* */ }
      const text = `${parsed?.result || ''} ${err}`.trim();
      let status = 'error';
      if (parsed && !parsed.is_error && /TOKEN OK/i.test(parsed.result || '')) status = 'ok';
      else if (/limit|quota|rate/i.test(text)) status = 'limited';
      else if (/revoked|invalid|authenticat|401|403|expired/i.test(text)) status = 'invalid';
      resolve({ at: new Date().toISOString(), status, detail: text.slice(0, 200) });
    });
  });
}

function mountSettings(app) {
  const api = (method, route, fn) => app[method](route, requireAuth, (req, res) =>
    Promise.resolve(fn(req, res)).catch(e => { console.error(`[settings] ${route}:`, e.message); res.status(500).json({ error: 'server error' }); }));

  api('get', '/api/settings/claude', (req, res) => res.json(publicList(loadTokens(req.user))));

  api('post', '/api/settings/claude', async (req, res) => {
    const label = String(req.body?.label || '').trim().slice(0, 120);
    const token = String(req.body?.token || '').trim();
    if (!label) return res.status(400).json({ error: 'Give the token a label (e.g. the account email)' });
    if (!/^sk-ant-oat[0-9A-Za-z_-]{20,}$/.test(token)) return res.status(400).json({ error: 'That does not look like a Claude Code token (from `claude setup-token`, starts with sk-ant-oat)' });
    const test = await testToken(token);
    if (test.status === 'invalid' || test.status === 'error') return res.status(400).json({ error: `Token test failed: ${test.detail || test.status}` });
    const list = loadTokens(req.user).filter(t => t.label !== label && t.token !== token);
    list.push({ label, token, addedAt: new Date().toISOString(), lastTest: test });
    saveTokens(req.user, list);
    console.log(`[settings] token saved for "${label}" (${test.status}) by ${req.user}`);
    res.json({ ok: true, test, tokens: publicList(list) });
  });

  api('post', '/api/settings/claude/:index/test', async (req, res) => {
    const list = loadTokens(req.user); const t = list[Number(req.params.index)];
    if (!t) return res.status(404).json({ error: 'not found' });
    t.lastTest = await testToken(t.token);
    saveTokens(req.user, list);
    res.json({ ok: true, test: t.lastTest, tokens: publicList(list) });
  });

  api('post', '/api/settings/claude/:index/primary', (req, res) => {
    const list = loadTokens(req.user); const i = Number(req.params.index);
    if (!list[i]) return res.status(404).json({ error: 'not found' });
    list.unshift(list.splice(i, 1)[0]);
    saveTokens(req.user, list);
    res.json({ ok: true, tokens: publicList(list) });
  });

  api('delete', '/api/settings/claude/:index', (req, res) => {
    const list = loadTokens(req.user); const i = Number(req.params.index);
    if (!list[i]) return res.status(404).json({ error: 'not found' });
    if (list.length === 1) return res.status(400).json({ error: 'Add another token before removing the last one' });
    const [removed] = list.splice(i, 1);
    saveTokens(req.user, list);
    console.log(`[settings] token removed "${removed.label}" by ${req.user}`);
    res.json({ ok: true, tokens: publicList(list) });
  });
}

module.exports = { mountSettings, loadTokens };
