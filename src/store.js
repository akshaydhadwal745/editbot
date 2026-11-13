// Storage for projects, job metadata and learned preferences in MySQL (database `editbot`
// in the docker mysql_db container; least-privilege user `editbot`, password in SSM).
// Photos and GIMP files stay on disk in cfg.jobsDir/<job dir>/.
//
//   projects(id PK, owner, created_at, meta JSON {id,name,notes,createdAt,owner,system})
//   jobs(dir PK, id, project_id, source, user, status, created_at, meta JSON {id,projectId,source,prompt,status,user,
//        createdAt,startedAt,finishedAt,summary,costUsd,tokenLabel,error,parentJobId,rating})
//   prefs(id PK auto, user, at, rating, reason, prompt, job_id)
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const mysql = require('mysql2/promise');
const { cfg, ssmGet } = require('./config');

const DATA_DIR = process.env.DATA_DIR || path.join(__dirname, '..', 'data');
fs.mkdirSync(DATA_DIR, { recursive: true });
fs.mkdirSync(cfg.jobsDir, { recursive: true });

const SAFE_ID = /^[A-Za-z0-9_-]{1,80}$/;
const isSafeId = (id) => typeof id === 'string' && SAFE_ID.test(id);
const newId = (prefix) => `${prefix}-${Date.now().toString(36)}-${crypto.randomBytes(4).toString('hex')}`;
const jobDirName = (jobId) => String(jobId).replace(/[^A-Za-z0-9_-]/g, '').slice(-40);
const jobDir = (jobId) => path.join(cfg.jobsDir, jobDirName(jobId));
const toDate = (iso) => (iso ? new Date(iso) : new Date());

let pool = null; let ready = null;
function db() {
  if (!pool) {
    pool = mysql.createPool({
      host: process.env.MYSQL_HOST || '127.0.0.1', port: Number(process.env.MYSQL_PORT || 9998),
      user: process.env.MYSQL_USER || 'editbot', password: ssmGet(cfg.ssm.mysqlPassword), database: process.env.MYSQL_DATABASE || 'editbot',
      connectionLimit: 5, charset: 'utf8mb4', timezone: 'Z',
    });
    ready = (async () => {
      await pool.query(`CREATE TABLE IF NOT EXISTS projects (
        id VARCHAR(80) PRIMARY KEY, owner VARCHAR(32) NOT NULL, created_at DATETIME(3) NOT NULL, meta JSON NOT NULL,
        INDEX (owner)) ENGINE=InnoDB`);
      await pool.query(`CREATE TABLE IF NOT EXISTS jobs (
        dir VARCHAR(40) PRIMARY KEY, id VARCHAR(160) NOT NULL, project_id VARCHAR(80) NOT NULL, source VARCHAR(16) NOT NULL,
        user VARCHAR(32) NULL, status VARCHAR(16) NOT NULL, created_at DATETIME(3) NOT NULL, meta JSON NOT NULL,
        INDEX (project_id, created_at), INDEX (created_at), INDEX (user)) ENGINE=InnoDB`);
      await pool.query(`CREATE TABLE IF NOT EXISTS prefs (
        id INT AUTO_INCREMENT PRIMARY KEY, user VARCHAR(32) NOT NULL, at DATETIME(3) NOT NULL, rating VARCHAR(8) NOT NULL,
        reason TEXT NULL, prompt TEXT NULL, job_id VARCHAR(40) NULL, INDEX (user, id), UNIQUE KEY user_job (user, job_id)) ENGINE=InnoDB`);
    })();
  }
  return ready.then(() => pool);
}
const q = async (sql, params) => (await (await db()).query(sql, params))[0];
const parse = (v) => (typeof v === 'string' ? JSON.parse(v) : v);

// ---- projects
const WHATSAPP_PROJECT = { id: 'whatsapp', name: 'WhatsApp inbox', notes: '', createdAt: '2026-11-13T00:00:00.000Z', system: true, owner: cfg.whatsappUser };

async function listProjects() {
  const rows = await q('SELECT meta FROM projects ORDER BY created_at DESC');
  const out = rows.map(r => parse(r.meta));
  if (!out.find(p => p.id === 'whatsapp')) out.push(WHATSAPP_PROJECT);
  return out;
}
async function getProject(id) {
  if (!isSafeId(id)) return null;
  const [r] = await q('SELECT meta FROM projects WHERE id = ?', [id]);
  if (r) return parse(r.meta);
  return id === 'whatsapp' ? WHATSAPP_PROJECT : null;
}
// Admins see everything; users see their own projects.
const canAccess = (project, user, role) => !!project && (role === 'admin' || project.owner === user);
async function saveProject(p) {
  const meta = { ...p, owner: p.owner || cfg.whatsappUser };
  await q('INSERT INTO projects (id, owner, created_at, meta) VALUES (?, ?, ?, ?) ON DUPLICATE KEY UPDATE owner = VALUES(owner), meta = VALUES(meta)',
    [meta.id, meta.owner, toDate(meta.createdAt), JSON.stringify(meta)]);
  return meta;
}
async function createProject({ name, notes, owner }) {
  return saveProject({ id: newId('p'), name: String(name).slice(0, 120), notes: String(notes || '').slice(0, 4000), createdAt: new Date().toISOString(), owner });
}
async function deleteProject(id) {
  if (!isSafeId(id) || id === 'whatsapp') return false;
  const r = await q('DELETE FROM projects WHERE id = ?', [id]); // jobs + files stay (not deleted) for safety
  return r.affectedRows > 0;
}

// ---- jobs
async function saveJob(meta) {
  const dir = jobDirName(meta.id);
  fs.mkdirSync(path.join(cfg.jobsDir, dir), { recursive: true });
  const [cur] = await q('SELECT meta FROM jobs WHERE dir = ?', [dir]);
  const next = { ...(cur ? parse(cur.meta) : {}), ...meta };
  await q(`INSERT INTO jobs (dir, id, project_id, source, user, status, created_at, meta) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    ON DUPLICATE KEY UPDATE project_id = VALUES(project_id), source = VALUES(source), user = VALUES(user), status = VALUES(status), meta = VALUES(meta)`,
  [dir, next.id, next.projectId || 'whatsapp', next.source || 'web', next.user || null, next.status || 'queued', toDate(next.createdAt), JSON.stringify(next)]);
  return next;
}
async function getJob(dirName) {
  if (!isSafeId(dirName)) return null;
  const [r] = await q('SELECT meta FROM jobs WHERE dir = ?', [dirName]);
  return r ? { ...parse(r.meta), dir: dirName } : null;
}
async function listJobs(projectId, { since } = {}) {
  const where = []; const params = [];
  if (projectId) { where.push('project_id = ?'); params.push(projectId); }
  if (since) { where.push('created_at >= ?'); params.push(new Date(since)); }
  const rows = await q(`SELECT dir, meta FROM jobs ${where.length ? `WHERE ${where.join(' AND ')}` : ''} ORDER BY created_at DESC LIMIT 2000`, params);
  return rows.map(r => ({ ...parse(r.meta), dir: r.dir }));
}

// ---- learned preferences (from ratings), per user
async function listPrefs(user) {
  const rows = await q('SELECT id, at, rating, reason, prompt, job_id FROM prefs WHERE user = ? ORDER BY id DESC LIMIT 60', [user]);
  return rows.reverse().map(r => ({ id: r.id, at: new Date(r.at).toISOString(), rating: r.rating, reason: r.reason || '', prompt: r.prompt || '', jobId: r.job_id }));
}
async function addPref(user, entry) {
  await q(`INSERT INTO prefs (user, at, rating, reason, prompt, job_id) VALUES (?, ?, ?, ?, ?, ?)
    ON DUPLICATE KEY UPDATE at = VALUES(at), rating = VALUES(rating), reason = VALUES(reason), prompt = VALUES(prompt)`,
  [user, toDate(entry.at), entry.rating, entry.reason || '', entry.prompt || '', entry.jobId || null]); // one rating per edit
}
async function deletePref(user, id) { await q('DELETE FROM prefs WHERE user = ? AND id = ?', [user, Number(id)]); }
// Text block given to the editor: newest 25 entries that carry a reason.
async function prefsText(user) {
  const list = (await listPrefs(user)).filter(p => (p.reason || '').trim()).slice(-25);
  if (!list.length) return '';
  return list.map(p => `- ${p.rating === 'up' ? 'LIKED' : p.rating === 'down' ? 'DISLIKED' : 'NOTE'}: ${p.reason.trim()}${p.prompt ? ` (request was: "${p.prompt.slice(0, 120)}")` : ''}`).join('\n');
}

module.exports = { db, canAccess, listPrefs, addPref, deletePref, prefsText, isSafeId, newId, listProjects, getProject, saveProject, createProject, deleteProject, jobDir, jobDirName, saveJob, getJob, listJobs, DATA_DIR };
