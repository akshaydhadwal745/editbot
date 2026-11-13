// GIMP MCP liveness check + self-healing restart.
const net = require('net');
const { execFileSync } = require('child_process');
const { cfg } = require('./config');

function ping(timeoutMs = 20000) {
  return new Promise((resolve) => {
    const sock = net.createConnection({ host: '127.0.0.1', port: cfg.gimpPort });
    let data = ''; let done = false;
    const finish = (ok, why) => { if (done) return; done = true; sock.destroy(); resolve({ ok, why }); };
    sock.setTimeout(timeoutMs, () => finish(false, 'timeout'));
    sock.on('error', (e) => finish(false, e.code || e.message));
    sock.on('connect', () => sock.write(JSON.stringify({ type: 'get_gimp_info', params: {} })));
    sock.on('data', (d) => {
      data += d;
      try { const r = JSON.parse(data); finish(r.status === 'success', r.status === 'success' ? '' : 'bad reply'); } catch { /* wait for more */ }
    });
  });
}

// Make sure GIMP answers; restart the service once if it does not. Returns { ok, restarted, why }.
async function ensureGimp() {
  const first = await ping();
  if (first.ok) return { ok: true, restarted: false };
  console.warn(`[gimp] not answering (${first.why}) — restarting gimp-mcp`);
  try { execFileSync('sudo', ['-n', 'systemctl', 'restart', 'gimp-mcp'], { timeout: 60000 }); } catch (e) { return { ok: false, restarted: false, why: `restart failed: ${e.message}` }; }
  for (let i = 0; i < 24; i++) { // up to ~2 min
    await new Promise(r => setTimeout(r, 5000));
    const p = await ping(10000);
    if (p.ok) return { ok: true, restarted: true };
  }
  return { ok: false, restarted: true, why: `still down after restart (${first.why})` };
}

module.exports = { ping, ensureGimp };
