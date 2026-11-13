// Owner notifications over WhatsApp that respect the 24-hour customer-service window.
// Free-form text is only allowed within 24 h of the owner's last message. Outside it we send the
// approved "hello_world" template once and queue the alert text; the queue is flushed as soon as
// the owner replies (see server.js -> onOwnerMessage).
const { cfg, redis } = require('./config');
const wa = require('./whatsapp');

const WINDOW_MS = 23.5 * 3600e3; // stay safely inside Meta's 24 h
const K = {
  lastIn: (n) => `editbot:lastInbound:${n}`,
  pending: (n) => `editbot:pendingAlerts:${n}`,
  tplAt: (n) => `editbot:templateSentAt:${n}`,
};

async function windowOpen(num) {
  const t = Number(await redis().get(K.lastIn(num)) || 0);
  return Date.now() - t < WINDOW_MS;
}

// Send (or queue) an alert to every owner number.
async function notifyOwner(text) {
  const msg = `⚠️ Edit Studio: ${text}`;
  for (const num of cfg.owners) {
    try {
      if (await windowOpen(num)) { await wa.sendText(num, msg); continue; }
      await redis().rpush(K.pending(num), `${new Date().toISOString().slice(11, 16)} UTC · ${text}`);
      await redis().ltrim(K.pending(num), -30, -1);
      const tplAt = Number(await redis().get(K.tplAt(num)) || 0);
      if (Date.now() - tplAt > 6 * 3600e3) { // at most one template every 6 h
        await wa.sendTemplate(num);
        await redis().set(K.tplAt(num), String(Date.now()));
      }
    } catch (e) { console.error(`[alerts] could not notify ${num.slice(0, 4)}…: ${e.message}`); }
  }
}

// Called for every inbound owner message: opens the window and delivers queued alerts.
async function onOwnerMessage(num) {
  await redis().set(K.lastIn(num), String(Date.now()));
  const items = await redis().lrange(K.pending(num), 0, -1);
  if (!items.length) return;
  await redis().del(K.pending(num));
  await wa.sendText(num, `⚠️ Edit Studio alerts while the chat was closed:\n${items.map(i => `• ${i}`).join('\n')}`).catch(() => {});
}

module.exports = { notifyOwner, onOwnerMessage, windowOpen };
