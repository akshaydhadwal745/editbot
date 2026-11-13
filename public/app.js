// Edit Studio console (vanilla JS, no build step).
const $ = (s, el = document) => el.querySelector(s);
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const STATUS = { queued: 'Queued', running: 'Editing…', done: 'Done', failed: 'Failed' };
let pollTimer = null;
let ME = { user: null, role: 'user' };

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
    const r = await api('/api/login', { method: 'POST', body: { username: $('#u').value.trim(), password: $('#p').value } });
    ME = { user: r.user, role: r.role }; $('#p').value = ''; $('#login').classList.add('hidden'); start();
  } catch (err) { $('#loginErr').textContent = err.message; }
});
$('#logout').addEventListener('click', async () => { await api('/api/logout', { method: 'POST' }).catch(() => {}); showLogin(); });
$('#home').addEventListener('click', () => { location.hash = '#/'; });
$('#settingsBtn').addEventListener('click', () => { location.hash = '#/settings'; });
$('#usageBtn').addEventListener('click', () => { location.hash = '#/usage'; });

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
  if (location.hash === '#/usage') return usageView();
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
      <div class="body"><div class="title">${esc(p.name)}${ME.role === 'admin' && p.owner && p.owner !== ME.user ? ` <span class="pill">${esc(p.owner)}</span>` : ''}</div>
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
          <div class="kv">${j.startedAt && j.finishedAt ? `Took <b>${dur(j.startedAt, j.finishedAt)}</b>` : ''}${j.costUsd ? ` · plan usage ≈ <b>$${Number(j.costUsd).toFixed(2)}</b>` : ''}${j.tokenLabel ? ` · account <b>${esc(j.tokenLabel)}</b>` : ''}</div>
          ${j.status === 'done' ? `<div><div class="kv">Rate this edit (teaches the editor your taste)</div>
            <div class="rate" style="margin-top:6px"><button class="btn ghost small ${j.rating?.value === 'up' ? 'on' : ''}" data-rate="up">👍</button><button class="btn ghost small ${j.rating?.value === 'down' ? 'on' : ''}" data-rate="down">👎</button><span class="muted" id="rateMsg">${j.rating ? 'Rated' : ''}</span></div>
            <input type="text" id="rateReason" style="margin-top:8px" maxlength="500" placeholder="Why? e.g. text too small / love the colour match" value="${esc(j.rating?.reason || '')}"></div>` : ''}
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
    sheet.querySelectorAll('[data-rate]').forEach(b => {
      b.onclick = async () => {
        try {
          const r = await api(`/api/jobs/${id}/rating`, { method: 'POST', body: { value: b.dataset.rate, reason: $('#rateReason').value } });
          sheet.querySelectorAll('[data-rate]').forEach(x => x.classList.toggle('on', x.dataset.rate === r.rating.value));
          $('#rateMsg').textContent = r.rating.reason ? 'Saved — the editor will remember this' : 'Saved (add a reason so it can learn from it)';
        } catch (e) { $('#rateMsg').textContent = e.message; }
      };
    });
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
      <div class="err" id="tErr"></div></div>
    <div class="panel"><h2>Learned preferences</h2><div class="muted" style="margin-top:6px">From your 👍/👎 ratings (console or WhatsApp). The newest 25 with a reason are given to the editor on every one of your edits. Remove anything that is wrong, or add your own rule.</div>
      <div id="prefList" style="margin-top:10px"></div>
      <div style="display:flex;gap:8px;margin-top:10px"><input type="text" id="prefNew" maxlength="500" placeholder="e.g. Never change the colours unless I ask"><button class="btn small" id="prefAdd">Add</button></div></div>
    <div class="panel"><h2>Your account</h2><div class="muted" style="margin-top:6px">Signed in as <b>${esc(ME.user)}</b> (${esc(ME.role)}).</div>
      <div class="two" style="margin-top:6px"><div><label>Current password</label><input type="password" id="pwCur" autocomplete="current-password"></div>
      <div><label>New password (min 10 characters)</label><input type="password" id="pwNew" autocomplete="new-password"></div></div>
      <div style="margin-top:12px;display:flex;gap:10px;align-items:center"><button class="btn small" id="pwSave">Change password</button><span class="muted" id="pwMsg"></span></div></div>
    ${ME.role === 'admin' ? `<div class="panel"><h2>Users</h2><div class="muted" style="margin-top:6px">Each user has their own projects and their own Claude tokens. Admins see every project.</div>
      <div id="userList" style="margin-top:10px"></div>
      <div class="two" style="margin-top:10px"><div><label>New username</label><input type="text" id="nuName" maxlength="32" placeholder="e.g. riya"></div>
      <div><label>Password (min 10 characters)</label><input type="password" id="nuPw" autocomplete="new-password"></div></div>
      <div style="margin-top:10px;display:flex;gap:10px;align-items:center"><label style="margin:0;display:flex;gap:6px;align-items:center;color:var(--text)"><input type="checkbox" id="nuAdmin"> Admin</label><button class="btn small" id="nuAdd">Add user</button><span class="muted" id="nuMsg"></span></div></div>` : ''}`;
  settingsExtras();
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

async function settingsExtras() {
  const drawPrefs = async () => {
    const list = await api('/api/prefs');
    $('#prefList').innerHTML = list.length ? list.slice().reverse().map(p => `<div style="display:flex;gap:10px;align-items:center;padding:8px 0;border-top:1px solid var(--line)">
      <span>${p.rating === 'up' ? '👍' : p.rating === 'down' ? '👎' : '📝'}</span><div style="flex:1">${p.reason ? esc(p.reason) : '<span class="muted">(no reason given — not used by the editor)</span>'}<div class="kv">${ago(p.at)}${p.prompt ? ` · on “${esc(p.prompt.slice(0, 80))}”` : ''}</div></div>
      <button class="btn ghost small" data-pdel="${p.index}">Remove</button></div>`).join('') : '<div class="muted">Nothing learned yet. Rate edits with 👍/👎 and say why.</div>';
    document.querySelectorAll('[data-pdel]').forEach(b => { b.onclick = async () => { await api(`/api/prefs/${b.dataset.pdel}`, { method: 'DELETE' }); drawPrefs(); }; });
  };
  drawPrefs().catch(() => {});
  $('#prefAdd').onclick = async () => { const t = $('#prefNew').value.trim(); if (!t) return; await api('/api/prefs', { method: 'POST', body: { text: t } }); $('#prefNew').value = ''; drawPrefs(); };
  $('#pwSave').onclick = async () => {
    $('#pwMsg').textContent = '';
    try { await api('/api/account/password', { method: 'POST', body: { current: $('#pwCur').value, next: $('#pwNew').value } }); $('#pwCur').value = ''; $('#pwNew').value = ''; $('#pwMsg').textContent = 'Password changed ✓'; }
    catch (e) { $('#pwMsg').textContent = e.message; }
  };
  if (ME.role !== 'admin') return;
  const drawUsers = async () => {
    const list = await api('/api/users');
    $('#userList').innerHTML = list.map(u => `<div style="display:flex;gap:10px;align-items:center;padding:8px 0;border-top:1px solid var(--line)">
      <div style="flex:1"><b>${esc(u.username)}</b> <span class="pill ${u.role === 'admin' ? 'done' : ''}">${esc(u.role)}</span>${u.username === ME.user ? ' <span class="muted">(you)</span>' : ''}</div>
      <button class="btn ghost small" data-ureset="${esc(u.username)}">Reset password</button>
      ${u.username === ME.user ? '' : `<button class="btn ghost small" data-udel="${esc(u.username)}">Remove</button>`}</div>`).join('');
    document.querySelectorAll('[data-ureset]').forEach(b => { b.onclick = async () => {
      const pw = prompt(`New password for ${b.dataset.ureset} (min 10 characters):`); if (!pw) return;
      try { await api(`/api/users/${encodeURIComponent(b.dataset.ureset)}/password`, { method: 'POST', body: { password: pw } }); alert('Password reset ✓'); } catch (e) { alert(e.message); }
    }; });
    document.querySelectorAll('[data-udel]').forEach(b => { b.onclick = async () => {
      if (!confirm(`Remove user ${b.dataset.udel}? Their projects stay on the server.`)) return;
      try { await api(`/api/users/${encodeURIComponent(b.dataset.udel)}`, { method: 'DELETE' }); drawUsers(); } catch (e) { alert(e.message); }
    }; });
  };
  drawUsers().catch(() => {});
  $('#nuAdd').onclick = async () => {
    $('#nuMsg').textContent = '';
    try { await api('/api/users', { method: 'POST', body: { username: $('#nuName').value, password: $('#nuPw').value, role: $('#nuAdmin').checked ? 'admin' : 'user' } });
      $('#nuName').value = ''; $('#nuPw').value = ''; $('#nuAdmin').checked = false; $('#nuMsg').textContent = 'User added ✓ — they add their own Claude token in Settings'; drawUsers(); }
    catch (e) { $('#nuMsg').textContent = e.message; }
  };
}

// ---------- usage
async function usageView() {
  $('#crumb').textContent = '/ Usage';
  const view = $('#view');
  view.innerHTML = `<div class="row"><div><h1>Usage</h1><div class="muted">${ME.role === 'admin' ? 'All users' : 'Your edits'} · plan usage is what the edit would cost on the API; on a Claude plan it counts toward that account's limits.</div></div>
    <div style="display:flex;gap:8px">${[7, 30, 90].map(d => `<button class="btn ghost small" data-days="${d}">${d} days</button>`).join('')}</div></div><div id="usage"><div class="spinner"></div></div>`;
  const draw = async (days) => {
    const u = await api(`/api/usage?days=${days}`);
    const max = Math.max(1, ...u.byDay.map(d => d.total));
    const t = u.totals;
    $('#usage').innerHTML = `<div class="stats">
        <div class="stat"><span class="kv">Edits (${days} d)</span><b>${t.edits}</b></div>
        <div class="stat"><span class="kv">Succeeded</span><b style="color:var(--ok)">${t.done}</b></div>
        <div class="stat"><span class="kv">Failed</span><b style="color:${t.failed ? 'var(--bad)' : 'inherit'}">${t.failed}</b></div>
        <div class="stat"><span class="kv">Plan usage ≈</span><b>$${t.cost.toFixed(2)}</b></div>
        <div class="stat"><span class="kv">Ratings</span><b>👍 ${t.ratings.up} · 👎 ${t.ratings.down}</b></div></div>
      <div class="panel"><h2>Per day</h2><table style="margin-top:8px"><tr><th>Date</th><th style="width:40%"></th><th>Edits</th><th>Done</th><th>Failed</th><th>Avg time</th><th>Plan usage</th></tr>
        ${u.byDay.slice().reverse().map(d => `<tr><td>${d.date}</td><td><div class="bar" style="width:${(d.total / max * 100).toFixed(0)}%"></div></td><td>${d.total}</td><td>${d.done}</td><td>${d.failed}</td>
          <td>${d.done ? Math.round(d.secs / Math.max(1, d.done + d.failed)) + ' s' : '—'}</td><td>$${d.cost.toFixed(2)}</td></tr>`).join('') || '<tr><td colspan="7" class="muted">No edits in this period.</td></tr>'}</table></div>
      <div class="panel"><h2>Per Claude account</h2><table style="margin-top:8px"><tr><th>Account</th><th>Edits</th><th>Plan usage</th></tr>
        ${u.byToken.map(k => `<tr><td>${esc(k.label)}</td><td>${k.edits}</td><td>$${k.cost.toFixed(2)}</td></tr>`).join('') || '<tr><td colspan="3" class="muted">—</td></tr>'}</table></div>
      ${u.byUser.length ? `<div class="panel"><h2>Per user</h2><table style="margin-top:8px"><tr><th>User</th><th>Edits</th><th>Plan usage</th></tr>
        ${u.byUser.map(k => `<tr><td>${esc(k.user)}</td><td>${k.edits}</td><td>$${k.cost.toFixed(2)}</td></tr>`).join('')}</table></div>` : ''}`;
  };
  view.querySelectorAll('[data-days]').forEach(b => { b.onclick = () => draw(Number(b.dataset.days)); });
  await draw(30);
}

// ---------- boot
api('/api/me').then(r => { if (r.user) { ME = r; start(); } else showLogin(); }).catch(showLogin);
