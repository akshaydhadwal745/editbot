// Webhook receiver: verifies Meta's signature, accepts owner messages only,
// queues photo edits. Everyone else is ignored silently.
const crypto = require('crypto');
const path = require('path');
const express = require('express');
const { Queue } = require('bullmq');
const fs = require('fs');
const { cfg, ssmGet, redis } = require('./config');
const { onOwnerMessage } = require('./alerts');
const wa = require('./whatsapp');
const store = require('./store');
const { mountAuthRoutes } = require('./auth');
const { mountConsole } = require('./console');
const { mountSettings } = require('./settings');

const queue = new Queue('editbot', { connection: cfg.redis });
const app = express();
app.set('trust proxy', 'loopback');
app.disable('x-powered-by');

// Keep the raw body for X-Hub-Signature-256 verification.
app.use(express.json({ limit: '2mb', verify: (req, _res, buf) => { req.rawBody = buf; } }));
app.use((_req, res, next) => {
  res.set({ 'X-Frame-Options': 'DENY', 'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'same-origin',
    'Content-Security-Policy': "default-src 'self'; img-src 'self' blob: data:; style-src 'self' 'unsafe-inline'; script-src 'self'; frame-ancestors 'none'" });
  next();
});

app.get('/health', (_req, res) => res.json({ ok: true }));
mountAuthRoutes(app);
mountConsole(app, queue);
mountSettings(app);
app.use(express.static(path.join(__dirname, '..', 'public'), { index: 'index.html', maxAge: '5m' }));

app.get('/webhook', (req, res) => {
  const ok = req.query['hub.mode'] === 'subscribe' && req.query['hub.verify_token'] === ssmGet(cfg.ssm.verifyToken);
  if (ok) return res.status(200).send(req.query['hub.challenge']);
  return res.sendStatus(403);
});

function validSignature(req) {
  const sig = req.get('x-hub-signature-256') || '';
  const expected = 'sha256=' + crypto.createHmac('sha256', ssmGet(cfg.ssm.appSecret)).update(req.rawBody || '').digest('hex');
  return sig.length === expected.length && crypto.timingSafeEqual(Buffer.from(sig), Buffer.from(expected));
}

const seen = new Set(); // de-dup Meta retries within this process

app.post('/webhook', async (req, res) => {
  if (!validSignature(req)) { console.warn('[webhook] bad signature'); return res.sendStatus(401); }
  res.sendStatus(200); // Meta needs a fast 200

  for (const entry of req.body.entry || []) {
    for (const change of entry.changes || []) {
      if (change.field !== 'messages') continue;
      for (const msg of change.value?.messages || []) {
        const from = String(msg.from || '').replace(/\D/g, '');
        if (!cfg.owners.includes(from)) { console.log(`[webhook] ignored non-owner ${from.slice(0, 4)}…`); continue; }
        if (seen.has(msg.id)) continue;
        seen.add(msg.id); if (seen.size > 5000) seen.clear();
        wa.markRead(msg.id);
        try {
          await onOwnerMessage(from); // opens the 24 h window + delivers queued alerts
          const user = cfg.whatsappUser;
          if (msg.type === 'image') {
            const prompt = (msg.image?.caption || '').trim();
            if (!prompt) {
              await wa.sendText(from, '📷 Got the photo, but no instructions. Send it again with a caption describing the edit.');
              continue;
            }
            await store.saveJob({ id: msg.id, projectId: 'whatsapp', source: 'whatsapp', prompt, user, status: 'queued', createdAt: new Date().toISOString() });
            const job = await queue.add('edit', { source: 'whatsapp', projectId: 'whatsapp', from, user, mediaId: msg.image.id, prompt, msgId: msg.id },
              { jobId: msg.id, removeOnComplete: 200, removeOnFail: 200, attempts: 1 });
            const waiting = await queue.getWaitingCount();
            await wa.sendText(from, `🎨 Got it, editing now${waiting > 1 ? ` (${waiting - 1} ahead of you)` : ''}. Usually 2–10 min.\nJob ${String(job.id).slice(-6)}`);
          } else if (msg.type === 'text') {
            const body = (msg.text?.body || '').trim();
            const t = body.toLowerCase();
            // Which edit is this about? A reply to one of our result messages, or "refine …" = last edit.
            const ctxDir = msg.context?.id ? await redis().get(`editbot:wamsg:${msg.context.id}`) : null;
            const lastDir = await redis().get(`editbot:lastjob:${from}`);
            const rating = /^(👍|👎|good\b|bad\b|nice\b|perfect\b|wrong\b)/i.exec(body);
            if (t === 'status') {
              const [a, w] = await Promise.all([queue.getActiveCount(), queue.getWaitingCount()]);
              await wa.sendText(from, `⚙️ Editing: ${a} · Waiting: ${w}`);
            } else if ((ctxDir || (rating && lastDir)) && rating) {
              const dir = ctxDir || lastDir; const j = await store.getJob(dir);
              if (!j) { await wa.sendText(from, 'I could not find that edit any more.'); continue; }
              const value = /^(👍|good|nice|perfect)/i.test(body) ? 'up' : 'down';
              const reason = body.replace(/^(👍|👎|good|bad|nice|perfect|wrong)[\s:,.!-]*/i, '').trim();
              await store.saveJob({ id: j.id, rating: { value, reason, at: new Date().toISOString(), by: user } });
              await store.addPref(user, { rating: value, reason, prompt: j.prompt, jobId: j.dir });
              await wa.sendText(from, value === 'up'
                ? `👍 Thanks — noted${reason ? ': I will keep doing that' : ''}.`
                : `👎 Noted${reason ? ' — I will avoid that in future edits' : ''}. Reply to the photo with what to change if you want me to redo it.`);
            } else if (ctxDir || /^refine\b/i.test(body)) {
              const dir = ctxDir || lastDir; const parent = dir && await store.getJob(dir);
              const instr = ctxDir ? body : body.replace(/^refine[\s:,-]*/i, '');
              if (!parent || !fs.existsSync(path.join(store.jobDir(parent.dir), 'output.jpg'))) { await wa.sendText(from, 'I could not find a finished edit to refine. Reply directly to an edited photo.'); continue; }
              if (!instr.trim()) { await wa.sendText(from, 'Tell me what to change, e.g. "move the text higher".'); continue; }
              const id = store.newId('wa');
              const ndir = store.jobDir(id); fs.mkdirSync(ndir, { recursive: true });
              const localInput = path.join(ndir, 'input.jpg');
              fs.copyFileSync(path.join(store.jobDir(parent.dir), 'output.jpg'), localInput);
              await store.saveJob({ id, projectId: parent.projectId || 'whatsapp', source: 'whatsapp', prompt: instr.trim(), user, status: 'queued', createdAt: new Date().toISOString(), parentJobId: parent.dir });
              await queue.add('edit', { source: 'whatsapp', projectId: parent.projectId || 'whatsapp', from, user, msgId: id, prompt: instr.trim(), localInput },
                { jobId: id, removeOnComplete: 200, removeOnFail: 200, attempts: 1 });
              await wa.sendText(from, '🔁 Refining that edit now. Usually 2–8 min.');
            } else {
              await wa.sendText(from, '👋 Send a photo with a caption describing the edit.\n↩️ Reply to an edited photo to refine it (or start a message with "refine …" for your last edit).\n👍 / 👎 + why — rate an edit so I learn your taste.\n"status" — see the queue.');
            }
          }
        } catch (e) { console.error('[webhook] handling failed:', e.message); }
      }
    }
  }
});

app.listen(cfg.port, '127.0.0.1', () => console.log(`[server] listening on 127.0.0.1:${cfg.port}, owners=${cfg.owners.length}`));
