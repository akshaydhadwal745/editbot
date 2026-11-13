// Edit Studio console (vanilla JS, no build step).
const $ = (s, el = document) => el.querySelector(s);
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const STATUS = { queued: 'Queued', running: 'Editing…', done: 'Done', failed: 'Failed' };
let pollTimer = null;

async function api(path, opts = {}) {
  const isForm = opts.body instanceof FormData;
  const headers = { 'x-editbot': '1', ...(opts.body && !isForm ? { 'content-type': 'application/json' } : {}) };
  const res = await fetch(path, { credentials: 'same-origin', ...opts, headers: { ...headers, ...(opts.headers || {}) },
    body: opts.body && !isForm ? JSON.stringify(opts.body) : opts.body });
  if (res.status === 401 && path !== '/api/login') { showLogin(); throw new Error('login required'); }
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || `Request failed (${res.status})`);
  return data;
}
const fileUrl = (jobId, name, dl) => `/api/jobs/${encodeURIComponent(jobId)}/file/${name}${dl ? '?download=1' : ''}`;
const ago = (iso) => {
  if (!iso) return ''; const s = Math.round((Date.now() - new Date(iso)) / 1000);
  if (s < 60) return 'just now'; if (s < 3600) return `${Math.round(s / 60)} min ago`;
  if (s < 86400) return `${Math.round(s / 3600)} h ago`; return new Date(iso).toLocaleDateString();
};
const dur = (a, b) => (a && b ? `${Math.round((new Date(b) - new Date(a)) / 1000)} s` : '');

// ---------- auth
function showLogin() {
  clearInterval(pollTimer);
  $('#app').classList.add('hidden'); $('#modal').classList.add('hidden'); $('#login').classList.remove('hidden');
  $('#u').focus();
}
$('#loginForm').addEventListener('submit', async (e) => {
  e.preventDefault(); $('#loginErr').textContent = '';
  try {
    await api('/api/login', { method: 'POST', body: { username: $('#u').value.trim(), password: $('#p').value } });
    $('#p').value = ''; $('#login').classList.add('hidden'); start();
  } catch (err) { $('#loginErr').textContent = err.message; }
});
$('#logout').addEventListener('click', async () => { await api('/api/logout', { method: 'POST' }).catch(() => {}); showLogin(); });
$('#home').addEventListener('click', () => { location.hash = '#/'; });
$('#settingsBtn').addEventListener('click', () => { location.hash = '#/settings'; });

// ---------- router
function start() {
  $('#app').classList.remove('hidden');
  window.onhashchange = route; route();
  clearInterval(pollTimer); pollTimer = setInterval(tick, 5000); tick();
}
async function tick() {
  try {
    const q = await api('/api/queue');
    $('#queue').textContent = q.active ? `Editing ${q.active} · ${q.waiting} waiting` : (q.waiting ? `${q.waiting} waiting` : 'Queue idle');
  } catch { /* ignore */ }
  if (window.__refresh) window.__refresh().catch(() => {});
}
function route() {
  window.__refresh = null;
  if (typeof closeModal === 'function') closeModal();
  if (location.hash === '#/settings') return settingsView();
  const m = location.hash.match(/^#\/p\/([A-Za-z0-9_-]+)/);
  if (m) return projectView(m[1]);
  return projectsView();
}

// ---------- projects list
async function projectsView() {
  $('#crumb').textContent = '';
  const view = $('#view');
  view.innerHTML = `<div class="row"><div><h1>Projects</h1><div class="muted">Group your edits. Project notes are given to the editor on every edit.</div></div>
    <button class="btn" id="newProj">New project</button></div>
    <div class="panel hidden" id="projForm"><div class="two"><div><label>Project name</label><input type="text" id="pName" maxlength="120" placeholder="e.g. Classic 350 shoot"></div>
    <div><label>Project notes (optional): style, brand rules, fonts, colours</label><textarea id="pNotes" placeholder="e.g. Keep colours natural. Use bold sans-serif text in sand colour."></textarea></div></div>
    <div style="margin-top:12px;display:flex;gap:8px"><button class="btn" id="pSave">Create</button><button class="btn ghost" id="pCancel">Cancel</button></div><div class="err" id="pErr"></div></div>
    <div class="grid" id="plist"><div class="empty"><div class="spinner"></div>Loading…</div></div>`;
  $('#newProj').onclick = () => { $('#projForm').classList.remove('hidden'); $('#pName').focus(); };
  $('#pCancel').onclick = () => $('#projForm').classList.add('hidden');
  $('#pSave').onclick = async () => {
    try { const p = await api('/api/projects', { method: 'POST', body: { name: $('#pName').value, notes: $('#pNotes').value } }); location.hash = `#/p/${p.id}`; }
    catch (e) { $('#pErr').textContent = e.message; }
  };
  let lastSig = '';
  const render = async () => {
    const ps = await api('/api/projects');
    const sig = JSON.stringify(ps); if (sig === lastSig) return; lastSig = sig;
    $('#plist').innerHTML = ps.map(p => `<div class="card" data-id="${esc(p.id)}">
      <div class="img" style="${p.coverJobId ? `background-image:url('${fileUrl(p.coverJobId, 'thumb-output')}')` : ''}">${p.coverJobId ? '' : (p.jobCount ? 'No finished edits yet' : 'No edits yet')}</div>
      <div class="body"><div class="title">${esc(p.name)}</div>
      <div class="meta"><span>${p.jobCount} edit${p.jobCount === 1 ? '' : 's'}</span>${p.active ? `<span class="pill running">${p.active} in progress</span>` : `<span>${ago(p.createdAt)}</span>`}</div></div></div>`).join('')
      || '<div class="empty">No projects yet.</div>';
    document.querySelectorAll('#plist .card').forEach(c => { c.onclick = () => { location.hash = `#/p/${c.dataset.id}`; }; });
  };
  await render(); window.__refresh = render;
}

// ---------- project
async function projectView(pid) {
  const view = $('#view');
  view.innerHTML = '<div class="empty"><div class="spinner"></div>Loading…</div>';
  let project;
  try { project = (await api('/api/projects')).find(p => p.id === pid); } catch { return; }
  if (!project) { view.innerHTML = '<div class="empty">Project not found.</div>'; return; }
  $('#crumb').textContent = `/ ${project.name}`;
  view.innerHTML = `<div class="row"><div><h1>${esc(project.name)}</h1>
      ${project.notes ? `<div class="notes">${esc(project.notes)}</div>` : '<div class="muted">No project notes.</div>'}</div>
      <div style="display:flex;gap:8px"><button class="btn ghost small" id="editNotes">Edit notes</button>${project.system ? '' : '<button class="btn ghost small" id="delProj">Delete project</button>'}</div></div>
    <div class="panel hidden" id="notesForm"><label>Project notes</label><textarea id="notesInput">${esc(project.notes || '')}</textarea>
      <div style="margin-top:10px;display:flex;gap:8px"><button class="btn small" id="notesSave">Save</button><button class="btn ghost small" id="notesCancel">Cancel</button></div></div>
    <div class="panel"><h2>New edit</h2><div class="two" style="margin-top:12px">
      <div class="drop" id="drop"><div id="dropInner">Drop a photo here<br><span class="muted">or click to choose (JPEG, PNG, WebP · max 40 MB)</span></div>
        <input type="file" id="file" accept="image/jpeg,image/png,image/webp" class="hidden"></div>
      <div><label for="prompt" style="margin-top:0">What should change?</label>
        <textarea id="prompt" rows="5" placeholder="e.g. Add big white text CLASSIC behind the mountains, with 350 above the I and C. Nothing else."></textarea>
        <div style="margin-top:10px;display:flex;gap:10px;align-items:center"><button class="btn" id="submit">Start edit</button><span class="muted" id="submitMsg"></span></div>
        <div class="err" id="submitErr"></div></div></div></div>
    <div class="row" style="margin-bottom:12px"><h2>Edits</h2></div>
    <div class="grid" id="jlist"></div>`;

  $('#editNotes').onclick = () => $('#notesForm').classList.toggle('hidden');
  $('#notesCancel').onclick = () => $('#notesForm').classList.add('hidden');
  $('#notesSave').onclick = async () => { await api(`/api/projects/${pid}`, { method: 'PUT', body: { notes: $('#notesInput').value } }); projectView(pid); };
  if ($('#delProj')) $('#delProj').onclick = async () => {
    if (!confirm(`Delete project "${project.name}"? Its edits stay on the server but are hidden.`)) return;
    await api(`/api/projects/${pid}`, { method: 'DELETE' }); location.hash = '#/';
  };

  let chosen = null;
  const drop = $('#drop'), fileInput = $('#file');
  const resetDrop = () => { $('#dropInner').innerHTML = 'Drop a photo here<br><span class="muted">or click to choose (JPEG, PNG, WebP · max 40 MB)</span>'; };
  const choose = (f) => {
    if (!f) return;
    if (!/^image\/(jpeg|png|webp)$/.test(f.type)) { $('#submitErr').textContent = 'Only JPEG, PNG or WebP photos'; return; }
    chosen = f; $('#submitErr').textContent = '';
    $('#dropInner').innerHTML = `<img src="${URL.createObjectURL(f)}" alt=""><span>${esc(f.name)} · ${(f.size / 1048576).toFixed(1)} MB</span>`;
  };
  drop.onclick = () => fileInput.click();
  fileInput.onclick = (e) => e.stopPropagation();
  fileInput.onchange = () => choose(fileInput.files[0]);
  drop.ondragover = (e) => { e.preventDefault(); drop.classList.add('over'); };
  drop.ondragleave = () => drop.classList.remove('over');
  drop.ondrop = (e) => { e.preventDefault(); drop.classList.remove('over'); choose(e.dataTransfer.files[0]); };

  $('#submit').onclick = async () => {
    $('#submitErr').textContent = '';
    if (!chosen) { $('#submitErr').textContent = 'Choose a photo first'; return; }
    if (!$('#prompt').value.trim()) { $('#submitErr').textContent = 'Describe the edit you want'; return; }
    const fd = new FormData(); fd.append('projectId', pid); fd.append('prompt', $('#prompt').value.trim()); fd.append('photo', chosen);
    $('#submit').disabled = true; $('#submitMsg').textContent = 'Uploading…';
    try {
      await api('/api/jobs', { method: 'POST', body: fd });
      chosen = null; fileInput.value = ''; $('#prompt').value = ''; resetDrop();
      $('#submitMsg').textContent = 'Queued ✓'; setTimeout(() => { $('#submitMsg').textContent = ''; }, 3000);
      render();
    } catch (e) { $('#submitErr').textContent = e.message; $('#submitMsg').textContent = ''; }
    finally { $('#submit').disabled = false; }
  };

  let lastSig = '';
  const render = async () => {
    const jobs = await api(`/api/projects/${pid}/jobs`);
    const sig = JSON.stringify(jobs); if (sig === lastSig) return; lastSig = sig;
    $('#jlist').innerHTML = jobs.map(j => {
      const img = j.files.thumbOutput ? fileUrl(j.id, 'thumb-output') : (j.files.thumbInput ? fileUrl(j.id, 'thumb-input') : '');
      return `<div class="card" data-id="${esc(j.id)}"><div class="img" style="${img ? `background-image:url('${img}')` : ''}">${img ? '' : (j.status === 'running' ? 'Editing…' : '')}</div>
        <div class="body"><div class="clamp">${esc(j.prompt)}</div>
        <div class="meta"><span class="pill ${esc(j.status)}">${STATUS[j.status] || esc(j.status)}</span><span>${j.parentJobId ? '↻ refine · ' : ''}${j.source === 'whatsapp' ? 'WhatsApp · ' : ''}${ago(j.createdAt)}</span></div></div></div>`;
    }).join('') || '<div class="empty">No edits yet. Upload a photo above.</div>';
    document.querySelectorAll('#jlist .card').forEach(c => { c.onclick = () => openJob(c.dataset.id); });
  };
  await render(); window.__refresh = render;
}

// ---------- job modal
let modalTimer = null;
function closeModal() { $('#modal').classList.add('hidden'); clearInterval(modalTimer); }
$('#modal').addEventListener('click', (e) => { if (e.target.id === 'modal') closeModal(); });
document.addEventListener('keydown', (e) => { if (e.key === 'Escape') closeModal(); });

async function openJob(id) {
  clearInterval(modalTimer);
  const sheet = $('#sheet');
  $('#modal').classList.remove('hidden');
  sheet.innerHTML = '<div class="empty"><div class="spinner"></div>Loading…</div>';
  let last = '';
  const draw = async () => {
    let j; try { j = await api(`/api/jobs/${id}`); } catch { return; }
    const sig = `${j.status}|${j.files.output}`; if (sig === last) return; last = sig;
    const compare = j.files.output && j.files.input
      ? `<div class="compare"><img src="${fileUrl(id, j.files.viewInput ? 'view-input' : 'input')}" alt="before">
          <div class="after" id="after"><img src="${fileUrl(id, j.files.viewOutput ? 'view-output' : 'output')}" alt="after"></div>
          <div class="handle" id="handle"></div><span class="lbl" style="left:10px">Before</span><span class="lbl" style="right:10px">After</span>
          <input type="range" min="0" max="100" value="50" id="slider" aria-label="Compare before and after"></div>`
      : `<div class="compare" style="display:grid;place-items:center;padding:40px">${j.files.input ? `<img src="${fileUrl(id, j.files.viewInput ? 'view-input' : (j.files.thumbInput ? 'thumb-input' : 'input'))}" alt="original" style="opacity:.45">` : ''}
          <div style="position:absolute;text-align:center">${j.status === 'failed' ? '<b style="color:var(--bad)">Edit failed</b>' : `<div class="spinner"></div>${j.status === 'queued' ? 'Waiting in queue…' : 'Claude is editing in GIMP…'}`}</div></div>`;
    sheet.innerHTML = `<div class="top"><span class="pill ${esc(j.status)}">${STATUS[j.status] || esc(j.status)}</span>
        <div class="muted" style="flex:1">${j.source === 'whatsapp' ? 'From WhatsApp · ' : ''}${j.createdAt ? new Date(j.createdAt).toLocaleString() : ''}</div>
        <button class="btn ghost small" id="close">Close</button></div>
      <div class="content"><div>${compare}</div>
        <div class="side"><div><div class="kv">Request</div><div style="white-space:pre-wrap">${esc(j.prompt)}</div></div>
          ${j.summary ? `<div><div class="kv">What the editor did</div><div style="white-space:pre-wrap">${esc(j.summary)}</div></div>` : ''}
          ${j.error ? `<div><div class="kv">Error</div><div style="color:var(--bad);white-space:pre-wrap">${esc(j.error)}</div></div>` : ''}
          <div class="kv">${j.startedAt && j.finishedAt ? `Took <b>${dur(j.startedAt, j.finishedAt)}</b>` : ''}${j.costUsd ? ` · plan usage ≈ <b>$${Number(j.costUsd).toFixed(2)}</b>` : ''}</div>
          ${j.files.output ? `<div class="links"><a class="btn small" href="${fileUrl(id, 'output', 1)}">Download JPEG</a>${j.files.xcf ? `<a class="btn ghost small" href="${fileUrl(id, 'xcf', 1)}">GIMP file (.xcf)</a>` : ''}<a class="btn ghost small" href="${fileUrl(id, 'input', 1)}">Original</a></div>
          <div><label style="margin-top:6px">Refine this result</label><textarea id="refine" rows="3" placeholder="e.g. Move the text a bit higher"></textarea>
          <button class="btn small" id="refineBtn" style="margin-top:8px">Refine</button><div class="err" id="refineErr"></div></div>` : ''}
        </div></div>`;
    $('#close').onclick = closeModal;
    const slider = $('#slider');
    if (slider) {
      const set = () => { const v = slider.value; $('#after').style.clipPath = `inset(0 0 0 ${v}%)`; $('#handle').style.left = `${v}%`; };
      slider.oninput = set; set();
    }
    if ($('#refineBtn')) $('#refineBtn').onclick = async () => {
      const prompt = $('#refine').value.trim(); if (!prompt) return;
      $('#refineBtn').disabled = true;
      try { const nj = await api(`/api/jobs/${id}/refine`, { method: 'POST', body: { prompt } }); if (window.__refresh) window.__refresh(); openJob(nj.id); }
      catch (e) { $('#refineErr').textContent = e.message; $('#refineBtn').disabled = false; }
    };
  };
  await draw();
  modalTimer = setInterval(draw, 4000);
}

// ---------- settings
const TEST_LABEL = { ok: ['done', 'Working'], limited: ['queued', 'Valid · usage limit reached'], invalid: ['failed', 'Invalid / revoked'], error: ['failed', 'Test error'] };
async function settingsView() {
  $('#crumb').textContent = '/ Settings';
  const view = $('#view');
  view.innerHTML = `<div class="row"><div><h1>Settings</h1><div class="muted">Add as many Claude accounts as you like. For every edit the editor tries them top to bottom and uses the first one that works — if one is out of usage or revoked, it moves to the next automatically.</div></div></div>
    <div class="panel"><h2>Claude tokens <span class="muted" id="tokCount" style="font-weight:400;font-size:14px"></span></h2><div id="tokList" style="margin-top:12px"><div class="spinner"></div></div></div>
    <div class="panel"><h2>Add another token</h2>
      <div class="muted" style="margin-top:6px">On any computer logged in to the Claude account, run <code>claude setup-token</code> and paste the <code>sk-ant-oat…</code> token here. It is added to the list (saving the same label again replaces just that one). It is tested with a real one-line Claude call before saving, stored encrypted in AWS SSM, and never shown again.</div>
      <div class="two" style="margin-top:6px"><div><label>Label (account email)</label><input type="text" id="tLabel" maxlength="120" placeholder="name@example.com"></div>
      <div><label>Token</label><input type="password" id="tToken" autocomplete="off" placeholder="sk-ant-oat…"></div></div>
      <div style="margin-top:12px;display:flex;gap:10px;align-items:center"><button class="btn" id="tSave">Test &amp; save</button><span class="muted" id="tMsg"></span></div>
      <div class="err" id="tErr"></div></div>`;
  const draw = (list) => {
    $('#tokCount').textContent = list.length ? `· ${list.length} saved · tried in this order` : '';
    $('#tokList').innerHTML = list.length ? list.map(t => {
      const lt = t.lastTest ? TEST_LABEL[t.lastTest.status] || ['', t.lastTest.status] : null;
      return `<div style="display:flex;gap:12px;align-items:center;flex-wrap:wrap;padding:12px 0;border-top:1px solid var(--line)">
        <div style="flex:1;min-width:220px"><div><span class="muted">${t.index + 1}.</span> <b>${esc(t.label)}</b> ${t.primary ? '<span class="pill done">Tried first</span>' : ''}</div>
        <div class="kv"><code>${esc(t.masked)}</code> · added ${ago(t.addedAt)}${lt ? ` · last test: <span class="pill ${lt[0]}">${esc(lt[1])}</span> ${ago(t.lastTest.at)}` : ''}</div></div>
        <button class="btn ghost small" data-act="test" data-i="${t.index}">Test</button>
        ${t.primary ? '' : `<button class="btn ghost small" data-act="primary" data-i="${t.index}">Move to top</button>`}
        <button class="btn ghost small" data-act="del" data-i="${t.index}">Remove</button></div>`;
    }).join('') : '<div class="muted">No tokens saved in the console yet — the editor is using the token stored earlier in AWS. Add one below.</div>';
    document.querySelectorAll('#tokList [data-act]').forEach(b => {
      b.onclick = async () => {
        const i = b.dataset.i, act = b.dataset.act;
        if (act === 'del' && !confirm('Remove this token?')) return;
        b.disabled = true; if (act === 'test') b.textContent = 'Testing…';
        try {
          const r = act === 'test' ? await api(`/api/settings/claude/${i}/test`, { method: 'POST' })
            : act === 'primary' ? await api(`/api/settings/claude/${i}/primary`, { method: 'POST' })
            : await api(`/api/settings/claude/${i}`, { method: 'DELETE' });
          draw(r.tokens);
        } catch (e) { alert(e.message); b.disabled = false; }
      };
    });
  };
  try { draw(await api('/api/settings/claude')); } catch (e) { $('#tokList').textContent = e.message; }
  $('#tSave').onclick = async () => {
    $('#tErr').textContent = ''; $('#tMsg').textContent = 'Testing the token with Claude… (up to a minute)'; $('#tSave').disabled = true;
    try {
      const r = await api('/api/settings/claude', { method: 'POST', body: { label: $('#tLabel').value, token: $('#tToken').value } });
      $('#tToken').value = ''; $('#tLabel').value = '';
      $('#tMsg').textContent = r.test.status === 'ok' ? 'Saved ✓ token works' : 'Saved ✓ (valid, but that account is at its usage limit right now)';
      draw(r.tokens);
    } catch (e) { $('#tErr').textContent = e.message; $('#tMsg').textContent = ''; }
    finally { $('#tSave').disabled = false; }
  };
}

// ---------- boot
api('/api/me').then(r => (r.user ? start() : showLogin())).catch(showLogin);
