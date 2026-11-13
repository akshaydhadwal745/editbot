// File-based storage for projects and job metadata (single owner, small scale).
//   data/projects/<projectId>.json  -> { id, name, notes, createdAt }
//   jobs/<jobDirName>/job.json       -> { id, projectId, source, prompt, status, createdAt, startedAt, finishedAt, summary, costUsd, error, parentJobId }
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { cfg } = require('./config');

const DATA_DIR = process.env.DATA_DIR || path.join(__dirname, '..', 'data');
const PROJECTS_DIR = path.join(DATA_DIR, 'projects');
fs.mkdirSync(PROJECTS_DIR, { recursive: true });
fs.mkdirSync(cfg.jobsDir, { recursive: true });

const SAFE_ID = /^[A-Za-z0-9_-]{1,80}$/;
const isSafeId = (id) => typeof id === 'string' && SAFE_ID.test(id);
const newId = (prefix) => `${prefix}-${Date.now().toString(36)}-${crypto.randomBytes(4).toString('hex')}`;

function writeJson(file, obj) {
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(obj, null, 2));
  fs.renameSync(tmp, file);
}
function readJson(file) { try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return null; } }

// ---- projects
const WHATSAPP_PROJECT = { id: 'whatsapp', name: 'WhatsApp inbox', notes: '', createdAt: '2026-11-13T00:00:00.000Z', system: true, owner: cfg.whatsappUser };

function listProjects() {
  const out = fs.readdirSync(PROJECTS_DIR).filter(f => f.endsWith('.json')).map(f => readJson(path.join(PROJECTS_DIR, f))).filter(Boolean);
  if (!out.find(p => p.id === 'whatsapp')) out.push(WHATSAPP_PROJECT);
  out.forEach(p => { if (!p.owner) p.owner = cfg.whatsappUser; });
  return out.sort((a, b) => (b.createdAt || '').localeCompare(a.createdAt || ''));
}
function getProject(id) {
  if (!isSafeId(id)) return null;
  const p = id === 'whatsapp' ? (readJson(path.join(PROJECTS_DIR, 'whatsapp.json')) || WHATSAPP_PROJECT) : readJson(path.join(PROJECTS_DIR, `${id}.json`));
  return p ? { ...p, owner: p.owner || cfg.whatsappUser } : null; // projects created before users existed belong to the admin
}
// Admins see everything; users see their own projects.
const canAccess = (project, user, role) => !!project && (role === 'admin' || project.owner === user);
function saveProject(p) { writeJson(path.join(PROJECTS_DIR, `${p.id}.json`), p); return p; }
function createProject({ name, notes, owner }) {
  return saveProject({ id: newId('p'), name: String(name).slice(0, 120), notes: String(notes || '').slice(0, 4000), createdAt: new Date().toISOString(), owner });
}
function deleteProject(id) {
  if (!isSafeId(id) || id === 'whatsapp') return false;
  const f = path.join(PROJECTS_DIR, `${id}.json`);
  if (!fs.existsSync(f)) return false;
  fs.unlinkSync(f); // jobs stay on disk (not deleted) for safety
  return true;
}

// ---- jobs
// Job directory name is derived from the job id (WhatsApp ids are long wamid strings).
const jobDirName = (jobId) => String(jobId).replace(/[^A-Za-z0-9_-]/g, '').slice(-40);
const jobDir = (jobId) => path.join(cfg.jobsDir, jobDirName(jobId));

function saveJob(meta) {
  const dir = jobDir(meta.id);
  fs.mkdirSync(dir, { recursive: true });
  const cur = readJson(path.join(dir, 'job.json')) || {};
  const next = { ...cur, ...meta };
  writeJson(path.join(dir, 'job.json'), next);
  return next;
}
function getJob(dirName) {
  if (!isSafeId(dirName)) return null;
  const j = readJson(path.join(cfg.jobsDir, dirName, 'job.json'));
  return j ? { ...j, dir: dirName } : null;
}
function listJobs(projectId) {
  return fs.readdirSync(cfg.jobsDir)
    .map(d => getJob(d)).filter(Boolean)
    .filter(j => !projectId || j.projectId === projectId)
    .sort((a, b) => (b.createdAt || '').localeCompare(a.createdAt || ''));
}

// ---- learned preferences (from ratings), per user: data/prefs/<user>.json = [{ at, rating, reason, prompt, jobId }]
const PREFS_DIR = path.join(DATA_DIR, 'prefs');
fs.mkdirSync(PREFS_DIR, { recursive: true });
const prefsFile = (user) => path.join(PREFS_DIR, `${String(user).replace(/[^a-z0-9._-]/g, '')}.json`);
const listPrefs = (user) => readJson(prefsFile(user)) || [];
function addPref(user, entry) {
  const list = listPrefs(user).filter(p => !(entry.jobId && p.jobId === entry.jobId)); // one rating per edit
  list.push({ at: new Date().toISOString(), ...entry });
  writeJson(prefsFile(user), list.slice(-60));
}
function deletePref(user, index) { const list = listPrefs(user); list.splice(index, 1); writeJson(prefsFile(user), list); }
// Text block given to the editor: newest 25 entries that carry a reason.
function prefsText(user) {
  const list = listPrefs(user).filter(p => (p.reason || '').trim()).slice(-25);
  if (!list.length) return '';
  return list.map(p => `- ${p.rating === 'up' ? 'LIKED' : p.rating === 'down' ? 'DISLIKED' : 'NOTE'}: ${p.reason.trim()}${p.prompt ? ` (request was: "${p.prompt.slice(0, 120)}")` : ''}`).join('\n');
}

module.exports = { canAccess, listPrefs, addPref, deletePref, prefsText, isSafeId, newId, listProjects, getProject, saveProject, createProject, deleteProject, jobDir, jobDirName, saveJob, getJob, listJobs, DATA_DIR };
