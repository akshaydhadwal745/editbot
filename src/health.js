// Health check (run by systemd timer every 5 min). Alerts the owner on WhatsApp when a check
// changes state (ok -> problem, problem -> ok), self-heals GIMP, and keeps the WhatsApp token fresh.
const fs = require('fs');
const http = require('http');
const axios = require('axios');
const { cfg, ssmGet, ssmPut, redis } = require('./config');
const { ensureGimp } = require('./gimp');
const { notifyOwner } = require('./alerts');

const get = (url) => new Promise((resolve) => {
  http.get(url, { timeout: 8000 }, (res) => { res.resume(); resolve(res.statusCode); }).on('error', () => resolve(0)).on('timeout', function () { this.destroy(); resolve(0); });
});

async function checks() {
  const out = {};
  const g = await ensureGimp();
  out.gimp = g.ok ? (g.restarted ? 'ok' : 'ok') : `GIMP is down (${g.why})`;
  if (g.ok && g.restarted) await notifyOwner('GIMP was stuck and has been restarted automatically ✅');
  out.server = (await get(`http://127.0.0.1:${cfg.port}/health`)) === 200 ? 'ok' : 'Webhook/console server is not responding';
  const hb = Number(await redis().get('editbot:worker:heartbeat') || 0);
  out.worker = Date.now() - hb < 120000 ? 'ok' : 'Edit worker is not running (no heartbeat for 2+ min)';
  try {
    const st = fs.statfsSync('/');
    const freeGb = (st.bavail * st.bsize) / 1e9; const freePct = st.bavail / st.blocks * 100;
    out.disk = freeGb > 10 && freePct > 8 ? 'ok' : `Disk almost full: ${freeGb.toFixed(1)} GB free`;
  } catch { out.disk = 'ok'; }
  out.waToken = await checkWaToken();
  return out;
}

// WhatsApp token: system-user tokens never expire (expires_at 0). User tokens last ~60 days;
// within 15 days of expiry we exchange it for a fresh long-lived token (Graph fb_exchange_token).
async function checkWaToken() {
  const last = Number(await redis().get('editbot:waTokenCheckedAt') || 0);
  const cached = await redis().get('editbot:waTokenState');
  if (Date.now() - last < 6 * 3600e3 && cached) return cached; // check every 6 h
  let state = 'ok';
  try {
    const token = ssmGet(cfg.ssm.waToken, { fresh: true });
    const appSecret = ssmGet(cfg.ssm.appSecret);
    const dbg = (await axios.get(`https://graph.facebook.com/${cfg.graphVersion}/debug_token`, { params: { input_token: token, access_token: `${cfg.appId}|${appSecret}` }, timeout: 20000 })).data.data;
    if (!dbg.is_valid) state = 'WhatsApp token is INVALID — the bot cannot send messages. Generate a new one in Meta.';
    else if (dbg.expires_at && dbg.expires_at !== 0) {
      const daysLeft = (dbg.expires_at * 1000 - Date.now()) / 86400e3;
      if (daysLeft < 15) {
        try {
          const r = (await axios.get(`https://graph.facebook.com/${cfg.graphVersion}/oauth/access_token`, { params: { grant_type: 'fb_exchange_token', client_id: cfg.appId, client_secret: appSecret, fb_exchange_token: token }, timeout: 20000 })).data;
          if (r.access_token && r.access_token !== token) {
            ssmPut(cfg.ssm.waToken, r.access_token, 'editbot WhatsApp token (auto-refreshed)');
            await notifyOwner(`WhatsApp token refreshed automatically (was ${daysLeft.toFixed(0)} days from expiry) ✅`);
          } else if (daysLeft < 7) state = `WhatsApp token expires in ${daysLeft.toFixed(1)} days and could not be refreshed — please generate a new one.`;
        } catch (e) {
          if (daysLeft < 7) state = `WhatsApp token expires in ${daysLeft.toFixed(1)} days; refresh failed (${e.response?.data?.error?.message || e.message}).`;
        }
      }
    }
  } catch (e) { state = `Could not check WhatsApp token (${e.response?.data?.error?.message || e.message})`; }
  await redis().set('editbot:waTokenCheckedAt', String(Date.now()));
  await redis().set('editbot:waTokenState', state);
  return state;
}

(async () => {
  const res = await checks();
  for (const [name, state] of Object.entries(res)) {
    const prev = await redis().get(`editbot:health:${name}`);
    if (state !== 'ok' && prev !== state) await notifyOwner(`🔴 ${state}`);
    if (state === 'ok' && prev && prev !== 'ok') await notifyOwner(`🟢 Recovered: ${name}`);
    await redis().set(`editbot:health:${name}`, state);
  }
  await redis().set('editbot:health:lastRun', new Date().toISOString());
  console.log('[health]', JSON.stringify(res));
  await redis().quit();
  process.exit(0);
})().catch(async (e) => { console.error('[health] failed:', e.message); process.exit(1); });
