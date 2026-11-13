// Edit worker: one job at a time. Runs Claude Code headless with the GIMP MCP.
// WhatsApp jobs get the result sent back; web-console jobs just update job.json.
const fs = require('fs');
const path = require('path');
const { spawn, execFileSync } = require('child_process');
const { Worker } = require('bullmq');
const { cfg, ssmGet, redis } = require('./config');
const { ensureGimp } = require('./gimp');
const { notifyOwner } = require('./alerts');
const wa = require('./whatsapp');
const store = require('./store');
const { loadTokens } = require('./settings');

const INSTRUCTIONS = fs.readFileSync(path.join(__dirname, 'editor-instructions.md'), 'utf8');
const TOKEN_ERRORS = /(revoked|invalid.*token|authenticat|usage limit|rate.?limit|quota|limit reached|401|403)/i;

const ALLOWED_TOOLS = [
  'mcp__gimp-mcp', 'Read', 'Write', 'Edit', 'Glob', 'Grep',
  'Bash(python3:*)', 'Bash(uvx:*)', 'Bash(ls:*)', 'Bash(file:*)', 'Bash(cp:*)', 'Bash(mv:*)', 'Bash(mkdir:*)', 'Bash(rm:*)',
];

function runClaude(prompt, cwd, token) {
  return new Promise((resolve) => {
    const args = ['-p', prompt, '--output-format', 'json', '--max-turns', '80',
      '--allowedTools', ALLOWED_TOOLS.join(' '), '--disallowedTools', 'Bash(sudo:*) WebFetch WebSearch'];
    if (cfg.claudeModel) args.push('--model', cfg.claudeModel);
    const child = spawn(cfg.claudeBin, args, {
      cwd,
      env: { ...process.env, CLAUDE_CODE_OAUTH_TOKEN: token, PATH: `${path.dirname(cfg.claudeBin)}:/home/github-runner/.local/bin:/usr/bin:/bin` },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let out = '', err = '';
    child.stdout.on('data', d => { out += d; });
    child.stderr.on('data', d => { err += d; });
    const timer = setTimeout(() => child.kill('SIGTERM'), cfg.jobTimeoutMs);
    child.on('close', (code) => {
      clearTimeout(timer);
      let parsed = null; try { parsed = JSON.parse(out); } catch { /* not json */ }
      resolve({ code, out, err, parsed });
    });
  });
}

function pil(script) { execFileSync('python3', ['-c', script], { timeout: 90000 }); }

function waVersion(src, dst) {
  // WhatsApp images must be < 5 MB; send a 2560px preview + full-res as a document.
  pil(`
import os
from PIL import Image
im=Image.open(${JSON.stringify(src)}).convert('RGB'); im.thumbnail((2560,2560)); q=90
while True:
    im.save(${JSON.stringify(dst)}, quality=q)
    if os.path.getsize(${JSON.stringify(dst)}) < 4_800_000 or q<=60: break
    q-=10`);
}
function thumb(src, dst, size = 640, q = 82) {
  try { pil(`
from PIL import Image, ImageOps
im=ImageOps.exif_transpose(Image.open(${JSON.stringify(src)})).convert('RGB'); im.thumbnail((${size},${size})); im.save(${JSON.stringify(dst)}, quality=${q})`); }
  catch (e) { console.warn('[worker] thumbnail failed:', e.message); }
}
const viewCopy = (src, dst) => thumb(src, dst, 1800, 86);

async function processJob(job) {
  const { from, mediaId, prompt, msgId, source = 'whatsapp', projectId = 'whatsapp' } = job.data;
  const user = job.data.user || cfg.whatsappUser;
  const dir = store.jobDir(msgId);
  fs.mkdirSync(dir, { recursive: true });
  const isWeb = source === 'web';
  await store.saveJob({ id: msgId, projectId, source, prompt, user, status: 'running', startedAt: new Date().toISOString() });

  try {
    const input = job.data.localInput || (await wa.downloadMedia(mediaId, path.join(dir, 'input'))).path;
    thumb(input, path.join(dir, 'thumb-input.jpg'));
    viewCopy(input, path.join(dir, 'view-input.jpg'));
    const project = await store.getProject(projectId);
    let request = prompt;
    if (project?.notes?.trim()) request += `\n\n## Project notes (apply when relevant)\n${project.notes.trim()}`;
    const learned = await store.prefsText(user);
    if (learned) request += `\n\n## What this owner liked / disliked in past edits (learned from their ratings — respect it unless the request says otherwise)\n${learned}`;

    const g = await ensureGimp();
    if (g.restarted && g.ok) notifyOwner('GIMP was stuck before an edit and has been restarted automatically ✅').catch(() => {});
    if (!g.ok) { notifyOwner(`🔴 GIMP is down, an edit could not start (${g.why})`).catch(() => {}); throw new Error('The editing engine (GIMP) is not responding right now. It has been restarted; please try again in a few minutes.'); }
    const task = INSTRUCTIONS.replace('INPUT_PATH', input).replace('REQUEST_TEXT', request);

    // The job owner's Claude tokens (Settings), tried in order.
    const tokens = loadTokens(user).map(t => ({ label: t.label, token: t.token }));
    if (!tokens.length) throw new Error(`No Claude token saved for user "${user}". Add one in Settings.`);
    let result = null; let tokenLabel = null;
    for (const t of tokens) {
      result = await runClaude(task, dir, t.token);
      const text = `${result.err}\n${result.parsed?.result || ''}`;
      tokenLabel = t.label;
      if (result.code === 0 && !result.parsed?.is_error) { console.log(`[worker] used token "${t.label}"`); break; }
      console.warn(`[worker] token "${t.label}" failed (code ${result.code}): ${text.slice(0, 200)}`);
      if (!TOKEN_ERRORS.test(text)) break; // real failure, not a token problem
    }
    fs.writeFileSync(path.join(dir, 'claude-result.json'), result.out || result.err || '');

    const output = path.join(dir, 'output.jpg');
    const summary = fs.existsSync(path.join(dir, 'summary.txt'))
      ? fs.readFileSync(path.join(dir, 'summary.txt'), 'utf8').trim() : 'Done.';
    const costUsd = result.parsed?.total_cost_usd || null;
    if (!fs.existsSync(output)) {
      const reason = (result.parsed?.result || result.err || 'no output image').slice(0, 500);
      throw new Error(reason);
    }
    thumb(output, path.join(dir, 'thumb-output.jpg'));
    viewCopy(output, path.join(dir, 'view-output.jpg'));
    await store.saveJob({ id: msgId, status: 'done', finishedAt: new Date().toISOString(), summary, costUsd, tokenLabel, error: null });

    if (job.data.dryRun || isWeb) {
      console.log(`[worker] ${isWeb ? 'web' : 'dry'} job ${job.id} done in ${Math.round((Date.now() - job.timestamp) / 1000)}s`);
      return;
    }
    const preview = path.join(dir, 'output-whatsapp.jpg');
    waVersion(output, preview);
    const sentImg = await wa.sendImage(from, preview, `✅ ${summary}\n\n↩️ Reply to this photo to refine it, or reply 👍 / 👎 + why to rate it.`);
    const sentDoc = await wa.sendDocument(from, output, 'edited-full-resolution.jpg', 'Full resolution (no WhatsApp compression)');
    // Remember which WhatsApp messages belong to this edit (for reply-to-refine / ratings).
    const dirName = store.jobDirName(msgId);
    for (const m of [sentImg, sentDoc]) {
      const mid = m?.messages?.[0]?.id; if (mid) await redis().set(`editbot:wamsg:${mid}`, dirName, 'EX', 30 * 86400);
    }
    await redis().set(`editbot:lastjob:${from}`, dirName, 'EX', 7 * 86400);
    console.log(`[worker] job ${job.id} done in ${Math.round((Date.now() - job.timestamp) / 1000)}s${costUsd ? `, ~$${costUsd.toFixed(2)} equivalent` : ''}`);
  } catch (e) {
    await store.saveJob({ id: msgId, status: 'failed', finishedAt: new Date().toISOString(), error: String(e.message).slice(0, 500) });
    if (/no claude token|usage limit|5-hour limit|weekly limit/i.test(e.message)) notifyOwner(`An edit failed: ${String(e.message).slice(0, 200)}`).catch(() => {});
    if (!isWeb && !job.data.dryRun && from) await wa.sendText(from, `❌ Sorry, the edit failed: ${String(e.message).slice(0, 300)}`).catch(() => {});
    throw e;
  }
}

const worker = new Worker('editbot', processJob, { connection: cfg.redis, concurrency: 1, lockDuration: cfg.jobTimeoutMs + 120000 });
worker.on('failed', (job, err) => console.error(`[worker] job ${job?.id} failed: ${err.message}`));
// Heartbeat for the health check.
const beat = () => redis().set('editbot:worker:heartbeat', String(Date.now())).catch(() => {});
beat(); setInterval(beat, 20000);
console.log('[worker] ready');
