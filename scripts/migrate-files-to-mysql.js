// One-time copy of file-based data (data/projects, jobs/*/job.json, data/prefs) into MySQL.
// Safe to re-run: rows are upserted. Files are left in place as a backup.
const fs = require('fs');
const path = require('path');
const store = require('../src/store');
const { cfg } = require('../src/config');

const readJson = (f) => { try { return JSON.parse(fs.readFileSync(f, 'utf8')); } catch { return null; } };

(async () => {
  await store.db();
  let projects = 0, jobs = 0, prefs = 0;
  const pdir = path.join(store.DATA_DIR, 'projects');
  for (const f of fs.existsSync(pdir) ? fs.readdirSync(pdir).filter(x => x.endsWith('.json')) : []) {
    const p = readJson(path.join(pdir, f)); if (!p) continue;
    await store.saveProject({ ...p, owner: p.owner || cfg.whatsappUser }); projects++;
  }
  for (const d of fs.readdirSync(cfg.jobsDir)) {
    const j = readJson(path.join(cfg.jobsDir, d, 'job.json')); if (!j || !j.id) continue;
    await store.saveJob({ ...j, user: j.user || cfg.whatsappUser }); jobs++;
  }
  const prefDir = path.join(store.DATA_DIR, 'prefs');
  for (const f of fs.existsSync(prefDir) ? fs.readdirSync(prefDir).filter(x => x.endsWith('.json')) : []) {
    const user = f.replace(/\.json$/, '');
    for (const p of readJson(path.join(prefDir, f)) || []) { await store.addPref(user, p); prefs++; }
  }
  console.log(`migrated: ${projects} projects, ${jobs} jobs, ${prefs} prefs`);
  process.exit(0);
})().catch(e => { console.error('migration failed:', e.message); process.exit(1); });
