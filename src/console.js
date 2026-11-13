// Web console API: projects, photo uploads -> edit jobs, job status/files, refine.
const fs = require('fs');
const path = require('path');
const busboy = require('busboy');
const { requireAuth } = require('./auth');
const store = require('./store');

const ALLOWED_TYPES = { 'image/jpeg': 'jpg', 'image/png': 'png', 'image/webp': 'webp' };
const FILES = { // public name -> file in job dir
  input: 'input', output: 'output.jpg', preview: 'output-whatsapp.jpg', xcf: 'output.xcf',
  'thumb-input': 'thumb-input.jpg', 'thumb-output': 'thumb-output.jpg',
  'view-input': 'view-input.jpg', 'view-output': 'view-output.jpg',
};

function findInput(dir) {
  try { return fs.readdirSync(dir).find(f => /^input\.(jpg|png|webp)$/.test(f)); } catch { return null; }
}

function publicJob(j) {
  const dir = store.jobDir(j.dir || j.id);
  const has = (f) => fs.existsSync(path.join(dir, f));
  return {
    id: j.dir || store.jobDirName(j.id), projectId: j.projectId, source: j.source, prompt: j.prompt, status: j.status,
    createdAt: j.createdAt, startedAt: j.startedAt, finishedAt: j.finishedAt, summary: j.summary, error: j.error,
    costUsd: j.costUsd, parentJobId: j.parentJobId,
    files: { input: !!findInput(dir), output: has('output.jpg'), xcf: has('output.xcf'),
      thumbInput: has('thumb-input.jpg'), thumbOutput: has('thumb-output.jpg'),
      viewInput: has('view-input.jpg'), viewOutput: has('view-output.jpg') },
  };
}

function mountConsole(app, queue) {
  const api = (method, route, fn) => app[method](route, requireAuth, (req, res) =>
    Promise.resolve(fn(req, res)).catch(e => { console.error(`[console] ${route}:`, e.message); res.status(500).json({ error: 'server error' }); }));

  async function enqueue({ projectId, prompt, inputPath, parentJobId, user }) {
    const id = store.newId('web');
    const dir = store.jobDir(id);
    fs.mkdirSync(dir, { recursive: true });
    const ext = path.extname(inputPath) || '.jpg';
    const localInput = path.join(dir, `input${ext}`);
    fs.copyFileSync(inputPath, localInput);
    store.saveJob({ id, projectId, source: 'web', prompt, status: 'queued', createdAt: new Date().toISOString(), parentJobId: parentJobId || null, user });
    await queue.add('edit', { source: 'web', msgId: id, projectId, prompt, localInput }, { jobId: id, removeOnComplete: 500, removeOnFail: 500, attempts: 1 });
    return store.getJob(store.jobDirName(id));
  }

  // projects
  api('get', '/api/projects', (_req, res) => {
    const jobs = store.listJobs();
    res.json(store.listProjects().map(p => {
      const pj = jobs.filter(j => j.projectId === p.id);
      const last = pj.find(j => j.status === 'done');
      return { ...p, jobCount: pj.length, active: pj.filter(j => ['queued', 'running'].includes(j.status)).length,
        coverJobId: last ? last.dir : null };
    }));
  });
  api('post', '/api/projects', (req, res) => {
    const name = String(req.body?.name || '').trim();
    if (!name) return res.status(400).json({ error: 'Project name is required' });
    res.json(store.createProject({ name, notes: req.body?.notes }));
  });
  api('put', '/api/projects/:id', (req, res) => {
    const p = store.getProject(req.params.id);
    if (!p) return res.status(404).json({ error: 'not found' });
    if (typeof req.body?.name === 'string' && req.body.name.trim() && !p.system) p.name = req.body.name.trim().slice(0, 120);
    if (typeof req.body?.notes === 'string') p.notes = req.body.notes.slice(0, 4000);
    res.json(store.saveProject(p));
  });
  api('delete', '/api/projects/:id', (req, res) => res.json({ ok: store.deleteProject(req.params.id) }));

  // jobs
  api('get', '/api/projects/:id/jobs', (req, res) => {
    if (!store.getProject(req.params.id)) return res.status(404).json({ error: 'not found' });
    res.json(store.listJobs(req.params.id).map(publicJob));
  });
  api('get', '/api/jobs/:id', (req, res) => {
    const j = store.getJob(req.params.id);
    if (!j) return res.status(404).json({ error: 'not found' });
    res.json(publicJob(j));
  });
  app.get('/api/jobs/:id/file/:name', requireAuth, (req, res) => {
    const j = store.getJob(req.params.id);
    const fname = FILES[req.params.name];
    if (!j || !fname) return res.sendStatus(404);
    const dir = store.jobDir(j.dir);
    const file = fname === 'input' ? findInput(dir) : fname;
    if (!file || !fs.existsSync(path.join(dir, file))) return res.sendStatus(404);
    if (req.query.download) res.attachment(`${req.params.name === 'xcf' ? 'edit' : req.params.name}-${j.dir.slice(-8)}${path.extname(file)}`);
    res.set('Cache-Control', 'private, max-age=300');
    res.sendFile(path.join(dir, file));
  });

  // upload: multipart (projectId, prompt, photo)
  app.post('/api/jobs', requireAuth, (req, res) => {
    const fields = {}; let tmpFile = null; let tooBig = false; let badType = false; let writeDone = Promise.resolve();
    let bb;
    try { bb = busboy({ headers: req.headers, limits: { fileSize: 40 * 1024 * 1024, files: 1, fields: 5 } }); }
    catch { return res.status(400).json({ error: 'expected multipart upload' }); }
    bb.on('field', (k, v) => { fields[k] = v; });
    bb.on('file', (_name, stream, info) => {
      const ext = ALLOWED_TYPES[info.mimeType];
      if (!ext) { badType = true; stream.resume(); return; }
      tmpFile = path.join(store.DATA_DIR, `upload-${Date.now()}-${process.pid}.${ext}`);
      stream.on('limit', () => { tooBig = true; });
      const ws = fs.createWriteStream(tmpFile);
      writeDone = new Promise(r => ws.on('close', r));
      stream.pipe(ws);
    });
    bb.on('close', async () => {
      try {
        await writeDone;
        if (badType) return res.status(400).json({ error: 'Only JPEG, PNG or WebP photos' });
        if (tooBig) return res.status(400).json({ error: 'Photo is larger than 40 MB' });
        if (!tmpFile) return res.status(400).json({ error: 'No photo uploaded' });
        const prompt = String(fields.prompt || '').trim();
        if (!prompt) return res.status(400).json({ error: 'Describe the edit you want' });
        if (!store.getProject(fields.projectId)) return res.status(400).json({ error: 'Unknown project' });
        const j = await enqueue({ projectId: fields.projectId, prompt: prompt.slice(0, 4000), inputPath: tmpFile, user: req.user });
        res.json(publicJob(j));
      } catch (e) { console.error('[console] upload:', e.message); res.status(500).json({ error: 'server error' }); }
      finally { if (tmpFile) fs.rm(tmpFile, { force: true }, () => {}); }
    });
    req.pipe(bb);
  });

  // refine: new job that edits the previous result
  api('post', '/api/jobs/:id/refine', async (req, res) => {
    const parent = store.getJob(req.params.id);
    if (!parent) return res.status(404).json({ error: 'not found' });
    const out = path.join(store.jobDir(parent.dir), 'output.jpg');
    if (!fs.existsSync(out)) return res.status(400).json({ error: 'That edit has no result yet' });
    const prompt = String(req.body?.prompt || '').trim();
    if (!prompt) return res.status(400).json({ error: 'Describe the change you want' });
    const j = await enqueue({ projectId: parent.projectId || 'whatsapp', prompt: prompt.slice(0, 4000), inputPath: out, parentJobId: parent.dir, user: req.user });
    res.json(publicJob(j));
  });

  api('get', '/api/queue', async (_req, res) => {
    const [active, waiting] = await Promise.all([queue.getActiveCount(), queue.getWaitingCount()]);
    res.json({ active, waiting });
  });
}

module.exports = { mountConsole, publicJob };
