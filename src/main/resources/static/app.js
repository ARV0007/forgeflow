/* ForgeFlow workbench.
   Plain JS on purpose: ForgeFlow generates static sites, and its own UI is one.
   No build step, no bundler, one jar that serves both the API and this page.

   Layout: chats on the left (sessions + the conversation), the artifact on
   the right (preview, code, live logs, search). Everything here is a client
   of the documented API - /docs.html lists every call this file makes. */

const state = {
  token: localStorage.getItem('ff_token'),
  email: localStorage.getItem('ff_email'),
  projectId: null,
  role: null,           // OWNER | EDITOR | VIEWER | PUBLIC
  sessionId: null,
  busy: false,
  logs: null,           // AbortController for the live log stream
  lastLogSeq: 0,
  checkpoint: null,     // the version open in the History tab
  images: [],           // screenshots waiting to be sent: { mimeType, data (base64), url }
  shots: {},            // reply id -> the preview screenshot its visual check saw (this page load only)
  previewReload: null,  // resolves when the preview has reloaded after the latest reply
};

const $ = (id) => document.getElementById(id);
const canWrite = () => state.role === 'OWNER' || state.role === 'EDITOR';

function esc(s) {
  return String(s ?? '').replace(/[&<>"']/g, (c) =>
    ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

// ── http ────────────────────────────────────────────────

class ApiError extends Error {
  constructor(status, body) {
    super(body?.detail || body?.message || `Request failed (${status})`);
    this.status = status;
    this.body = body || {};
  }
}

async function api(path, { method = 'GET', body } = {}) {
  const res = await fetch(path, {
    method,
    headers: {
      ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
      ...(state.token ? { Authorization: 'Bearer ' + state.token } : {}),
    },
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  adoptRenewedToken(res);
  if (res.status === 401 && state.token) {
    signOut();
    throw new ApiError(401, { detail: 'Your session expired. Sign in again.' });
  }
  const text = await res.text();
  let data = null;
  try { data = text ? JSON.parse(text) : null; } catch { data = { detail: text }; }
  if (!res.ok) throw explain(new ApiError(res.status, data));
  return data;
}

/** Turn the two "it's not you, it's your limits" statuses into something actionable. */
function explain(err) {
  if (err.status === 402) {
    err.message = (err.body.detail || 'Plan limit reached.');
    err.upgrade = true;
  } else if (err.status === 429) {
    const s = err.body.retryAfterSeconds;
    err.message = `Slow down a little${s ? ` - try again in ${s}s` : ''}.`;
  }
  return err;
}

/**
 * Read a Server-Sent Events response off fetch(). EventSource can't send an
 * Authorization header, so frames are parsed by hand: "event:", "id:" and
 * "data:" lines, separated by a blank line.
 */
async function sse(path, { method = 'POST', body, signal, headers = {}, onOpen }, onEvent) {
  const res = await fetch(path, {
    method,
    signal,
    headers: {
      ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
      Authorization: 'Bearer ' + state.token,
      ...headers,
    },
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  adoptRenewedToken(res);
  if (!res.ok) {
    let data = null;
    try { data = await res.json(); } catch { /* not JSON */ }
    throw explain(new ApiError(res.status, data));
  }
  if (onOpen) onOpen();
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });
    const frames = buffer.split('\n\n');
    buffer = frames.pop();
    for (const frame of frames) {
      let event = 'message', id = null, data = '';
      for (const l of frame.split('\n')) {
        if (l.startsWith('event:')) event = l.slice(6).trim();
        else if (l.startsWith('id:')) id = l.slice(3).trim();
        else if (l.startsWith('data:')) data += l.slice(5);
      }
      if (!data) continue;
      try { onEvent(event, JSON.parse(data), id); } catch (e) { console.warn('bad SSE frame', e); }
    }
  }
}

/** Sliding session: the server hands back a fresh token as ours ages. */
function adoptRenewedToken(res) {
  const fresh = res.headers.get('X-Auth-Token');
  if (fresh && state.token) {
    state.token = fresh;
    localStorage.setItem('ff_token', fresh);
  }
}

function toast(text, { upgrade = false } = {}) {
  const t = $('toast');
  t.innerHTML = esc(text) + (upgrade ? ' <button class="linklike" id="toast-upgrade">See plans</button>' : '');
  t.hidden = false;
  if (upgrade) $('toast-upgrade').onclick = () => { t.hidden = true; openPlans(); };
  clearTimeout(toast.timer);
  toast.timer = setTimeout(() => { t.hidden = true; }, upgrade ? 9000 : 4500);
}

// ── sign in ─────────────────────────────────────────────

$('btn-login').addEventListener('click', () => authenticate('/api/v1/auth/login'));
$('btn-signup').addEventListener('click', () => authenticate('/api/v1/auth/signup'));
$('password').addEventListener('keydown', (e) => { if (e.key === 'Enter') authenticate('/api/v1/auth/login'); });

async function authenticate(path) {
  const msg = $('gate-msg');
  const mail = $('email').value.trim();
  const pass = $('password').value;
  if (!mail || !pass) { msg.textContent = 'Enter an email and a password.'; return; }
  msg.textContent = 'Signing in…';
  try {
    const out = await api(path, { method: 'POST', body: { email: mail, password: pass } });
    state.token = out.token;
    state.email = out.email;
    localStorage.setItem('ff_token', state.token);
    localStorage.setItem('ff_email', state.email);
    msg.textContent = '';
    await openWorkbench();
  } catch (err) {
    msg.textContent = err.message;
  }
}

function signOut() {
  stopLogs();
  Object.assign(state, { token: null, email: null, projectId: null, sessionId: null, role: null });
  localStorage.removeItem('ff_token');
  localStorage.removeItem('ff_email');
  $('shell').hidden = true;
  $('gate').hidden = false;
}
$('btn-signout').addEventListener('click', signOut);

async function openWorkbench() {
  $('gate').hidden = true;
  $('shell').hidden = false;
  $('whoami').textContent = state.email || '';
  handleBillingReturn();
  refreshPlanPill();
  await loadProjects();
}

// ── projects ────────────────────────────────────────────

async function loadProjects(selectId) {
  const projects = await api('/api/v1/projects');
  const select = $('project-select');
  select.innerHTML = '';
  if (projects.length === 0) {
    try { await createProject('My first app'); } catch (err) { toast(err.message, { upgrade: err.upgrade }); }
    return;
  }
  for (const p of projects) {
    const opt = document.createElement('option');
    opt.value = p.id;
    opt.textContent = p.name + (p.role !== 'OWNER' ? `  (${p.role.toLowerCase()})` : '');
    opt.dataset.role = p.role;
    opt.dataset.stack = p.stack || 'STATIC';
    select.appendChild(opt);
  }
  const pick = projects.find((p) => p.id === selectId) || projects.find((p) => p.id === state.projectId) || projects[0];
  select.value = pick.id;
  await openProject(pick.id, pick.role, pick.stack);
}

$('project-select').addEventListener('change', (e) => {
  const opt = e.target.selectedOptions[0];
  openProject(Number(opt.value), opt.dataset.role, opt.dataset.stack);
});

async function openProject(id, role, stack = 'STATIC') {
  state.projectId = id;
  state.role = role;
  state.stack = stack;
  $('stack-badge').hidden = stack !== 'REACT';
  $('btn-node').hidden = stack !== 'REACT';
  $('btn-node').href = `/run.html#project=${id}`;
  state.sessionId = null;
  $('role-badge').textContent = role ? role.toLowerCase() : '';
  $('role-badge').hidden = role === 'OWNER';
  applyRole();
  resetThread();
  $('code-name').textContent = 'Pick a file';
  $('code-body').textContent = '';
  $('search-results').innerHTML = '';
  resetHistory();
  startLogs();
  await Promise.all([loadSessions(), loadFiles(), loadPreview()]);
}

function applyRole() {
  const w = canWrite();
  $('prompt').disabled = !w;
  $('prompt').placeholder = w ? 'Describe what to build or change… or paste a screenshot' : 'You can view this project but not change it.';
  $('btn-attach').disabled = !w;
  $('vcheck-toggle').disabled = !w;
  $('btn-send').disabled = !w || state.busy;
  $('btn-new-chat').disabled = !w;
  $('btn-build').disabled = !w;
  $('btn-import').disabled = !w;
  $('btn-preview').disabled = !w;
  $('btn-preview-stop').disabled = !w;
}

$('btn-new-project').addEventListener('click', () => {
  $('new-name').value = '';
  $('new-stack').value = 'STATIC';
  $('new-msg').textContent = '';
  $('dlg-new').showModal();
  $('new-name').focus();
});
$('btn-create').addEventListener('click', async () => {
  const name = $('new-name').value.trim();
  if (!name) { $('new-msg').textContent = 'Give it a name.'; return; }
  try {
    await createProject(name, $('new-stack').value);
    $('dlg-new').close();
  } catch (err) {
    $('new-msg').innerHTML = esc(err.message) +
      (err.upgrade ? ' <button class="linklike" onclick="openPlans()">See plans</button>' : '');
  }
});
$('new-name').addEventListener('keydown', (e) => { if (e.key === 'Enter') $('btn-create').click(); });

async function createProject(name, stack = 'STATIC') {
  const p = await api('/api/v1/projects', { method: 'POST', body: { name, stack } });
  refreshPlanPill();
  await loadProjects(p.id);
}

// ── chat sessions ───────────────────────────────────────

async function loadSessions(selectId) {
  if (state.role === 'PUBLIC') {
    $('session-list').innerHTML = '<li class="session-empty">Chats are only for the project\'s members</li>';
    state.sessionId = null;
    return;
  }
  const sessions = await api(`/api/v1/projects/${state.projectId}/chat/sessions`);
  const list = $('session-list');
  list.innerHTML = '';
  if (sessions.length === 0) {
    list.innerHTML = '<li class="session-empty">No chats yet</li>';
    state.sessionId = null;
    return;
  }
  for (const s of sessions) {
    const li = document.createElement('li');
    li.className = 'session';
    li.dataset.id = s.id;
    li.innerHTML = `<span class="session-title"></span>`;
    li.querySelector('.session-title').textContent = s.title || 'New chat';
    li.addEventListener('click', () => openSession(s.id));
    list.appendChild(li);
  }
  const target = selectId || state.sessionId || sessions[0].id;
  await openSession(target);
}

function markActiveSession() {
  document.querySelectorAll('.session').forEach((li) =>
    li.classList.toggle('is-on', Number(li.dataset.id) === state.sessionId));
}

async function openSession(id) {
  state.sessionId = id;
  markActiveSession();
  const messages = await api(`/api/v1/projects/${state.projectId}/chat/sessions/${id}/messages`);
  resetThread(messages.length > 0);
  messages.forEach((m, i) => {
    // A "needs fixes" verdict whose issues were already sent back shows that, not a button.
    const next = messages[i + 1];
    if (m.review && next && next.role === 'user' && next.content.startsWith(FIX_PREFIX)) m.fixSent = true;
    appendMessage(m);
  });
  updateRetry(messages);
}

$('btn-new-chat').addEventListener('click', async () => {
  try {
    const s = await api(`/api/v1/projects/${state.projectId}/chat/sessions`, { method: 'POST', body: {} });
    await loadSessions(s.id);
    $('prompt').focus();
  } catch (err) { toast(err.message); }
});

// ── the thread ──────────────────────────────────────────

const thread = $('thread');

function resetThread(hasMessages = false) {
  if (hasMessages) { thread.innerHTML = ''; return; }
  thread.innerHTML = `
    <div class="empty">
      <p>${canWrite() ? 'What should we build?'
        : state.role === 'PUBLIC' ? 'You can look at the code and the preview.' : 'Nothing in this chat yet.'}</p>
      <p class="empty-sub">Describe it in a sentence. The agent writes the files, runs a build,
         and fixes what fails before it says it's done.</p>
      ${canWrite() ? `<div class="chips">
        <button class="chip" type="button">A recipe page with three cards</button>
        <button class="chip" type="button">A countdown timer to new year</button>
        <button class="chip" type="button">A tip calculator</button></div>` : ''}
    </div>`;
  thread.querySelectorAll('.chip').forEach((chip) =>
    chip.addEventListener('click', () => { $('prompt').value = chip.textContent; send(); }));
  $('btn-retry').hidden = true;
}

function scrollThread() { thread.scrollTop = thread.scrollHeight; }

function appendMessage(m) {
  if (thread.querySelector('.empty')) thread.innerHTML = '';
  const el = document.createElement('div');
  if (m.role === 'user') {
    el.className = 'msg-user';
    el.textContent = m.content;
    const imgs = m.localImages || m.images || [];
    if (imgs.length) {
      const strip = document.createElement('div');
      strip.className = 'msg-images';
      for (const img of imgs) {
        const tag = document.createElement('img');
        tag.alt = 'Attached image';
        if (img.url) tag.src = img.url;                    // just sent: we still have it
        else loadAttachment(m, img).then((url) => { tag.src = url; }).catch(() => tag.remove());
        tag.addEventListener('click', () => window.open(tag.src, '_blank'));
        strip.appendChild(tag);
      }
      const wrap = document.createElement('div');
      wrap.className = 'msg-user-wrap';
      wrap.append(el, strip);
      if (thread.querySelector('.empty')) thread.innerHTML = '';
      thread.appendChild(wrap);
      scrollThread();
      return;
    }
  } else {
    const asking = m.status === 'NEEDS_INPUT';
    const failed = m.status && m.status !== 'SUCCEEDED' && !asking;
    el.className = 'msg-bot' + (failed ? ' is-failed' : '') + (asking ? ' is-asking' : '');
    el.innerHTML = planBlock(m.agent?.plan || [], false) + `<div class="bot-text"></div>` + optionChips(m) + approvalSlot(m.agent?.approvals) + reviewBlock(m.agent?.review) + guardBlock(m.agent?.guards) +
      (m.toolCalls?.length
        ? `<div class="bot-files">${m.toolCalls.map((t) =>
            `<button class="file-chip" data-path="${esc(t.path)}">${esc(t.path)}</button>`).join('')}</div>` : '') +
      `<div class="bot-meta">${failed ? '<b>failed</b> · ' : ''}${esc((m.tokensUsed || 0).toLocaleString())} tokens${
        m.costUsd > 0 ? ` · <span title="At the model's list price">$${esc(Number(m.costUsd).toFixed(4))}</span>` : ''}</div>`;
    el.querySelector('.bot-text').textContent = m.content;
    el.querySelectorAll('.file-chip').forEach((b) => b.addEventListener('click', () => showCode(b.dataset.path)));
    if (m.id) el.dataset.messageId = m.id;
    if (m.review) el.appendChild(reviewCard(m.review, state.shots[m.id], { fixSent: m.fixSent }));
    el.querySelectorAll('.answer-chip').forEach((b) => b.addEventListener('click', () => {
      if (!canWrite() || state.busy) return;
      $('prompt').value = b.textContent;
      send();
    }));
    fillApprovals(el);
  }
  thread.appendChild(el);
  scrollThread();
  return el;
}

const PLAN_MARK = { pending: '\u25CB', in_progress: '\u25D0', done: '\u25CF', skipped: '\u2298' };

/** The agent's step plan as a checklist; open while it works, folded on the saved reply. */
function planBlock(steps, live) {
  if (!steps.length) return '';
  const done = steps.filter((p) => p.status === 'done' || p.status === 'skipped').length;
  const items = steps.map((p) =>
    `<li class="plan-${esc(p.status)}"><span class="plan-mark">${PLAN_MARK[p.status] || ''}</span>${esc(p.title)}</li>`).join('');
  return `<details class="agent-plan"${live ? ' open' : ''}><summary>Plan &middot; ${done} of ${steps.length} done</summary><ol>${items}</ol></details>`;
}

/** The reviewer agent's verdict on a saved reply. */
function reviewBlock(r) {
  if (!r || r.verdict === 'skipped') return '';
  const label = r.verdict === 'approve' ? 'Reviewer approved' : 'Reviewer still has concerns';
  const issues = (r.issues || []).map((i) =>
    `<li class="rv-${esc(i.severity)}"><b>${esc(i.severity)}</b> ${i.file ? `<code>${esc(i.file)}</code> ` : ''}${esc(i.problem)}</li>`).join('');
  return `<details class="code-review rv-${esc(r.verdict)}"><summary>${label}${r.rounds > 1 ? ' after a fix round' : ''}</summary>` +
    `${r.summary ? `<p>${esc(r.summary)}</p>` : ''}${issues ? `<ul>${issues}</ul>` : ''}</details>`;
}

/** A question the agent stopped to ask: its suggested answers, one click each (only on the latest reply). */
function optionChips(m) {
  const opts = m.agent?.options || [];
  if (m.status !== 'NEEDS_INPUT' || !opts.length) return '';
  return `<div class="chips answer-chips">${opts.map((o) => `<button class="chip answer-chip" type="button">${esc(o)}</button>`).join('')}</div>`;
}

/** Where the deletion requests of a reply go; filled in from the approvals API. */
function approvalSlot(ids) {
  return ids && ids.length ? `<div class="approvals" data-ids="${ids.map(Number).join(',')}"></div>` : '';
}

async function fillApprovals(el) {
  const slot = el.querySelector('.approvals');
  if (!slot) return;
  const ids = slot.dataset.ids.split(',').map(Number);
  let all = [];
  try { all = await api(`/api/v1/projects/${state.projectId}/approvals`); } catch { return; }
  const mine = all.filter((r) => ids.includes(r.id));
  slot.innerHTML = mine.map((r) => `<div class="approval st-${esc(r.status.toLowerCase())}" data-id="${r.id}">
      <span>Delete <code>${esc(r.path)}</code>${r.reason ? ` &mdash; ${esc(r.reason)}` : ''}</span>
      ${r.status === 'PENDING' && canWrite()
        ? `<button class="btn btn-primary btn-xs ap-yes">Approve</button><button class="btn btn-quiet btn-xs ap-no">Keep it</button>`
        : `<b>${r.status === 'PENDING' ? 'waiting for an editor' : r.status === 'APPROVED' ? 'deleted' : 'kept'}</b>`}</div>`).join('');
  slot.querySelectorAll('.approval').forEach((card) => {
    const decide = async (what) => {
      try {
        await api(`/api/v1/projects/${state.projectId}/approvals/${card.dataset.id}/${what}`, { method: 'POST' });
        await fillApprovals(el);
        if (what === 'approve') await loadFiles();
      } catch (err) { toast(err.message); }
    };
    card.querySelector('.ap-yes')?.addEventListener('click', () => decide('approve'));
    card.querySelector('.ap-no')?.addEventListener('click', () => decide('reject'));
  });
}

/** Guardrail notices on a saved reply - what the agent refused, ignored or ran out of. */
function guardBlock(guards) {
  if (!guards || !guards.length) return '';
  return `<ul class="guards">${guards.map((g) => `<li>${esc(g)}</li>`).join('')}</ul>`;
}

/** The reply being built right now: a live list of what the agent is doing. */
function pendingReply() {
  const el = document.createElement('div');
  el.className = 'msg-bot is-working';
  el.innerHTML = `<div class="work-head"><span class="spinner"></span><span class="work-now">Planning</span></div>
                  <ol class="work-steps"></ol>`;
  thread.appendChild(el);
  scrollThread();
  const steps = el.querySelector('.work-steps');
  const step = (cls, html) => {
    const li = document.createElement('li');
    li.className = cls;
    li.innerHTML = html;
    steps.appendChild(li);
    scrollThread();
  };
  return {
    el,
    event(ev) {
      switch (ev.type) {
        case 'status': el.querySelector('.work-now').textContent = ev.message; break;
        case 'thinking': el.querySelector('.work-now').textContent = 'Thinking'; break;
        case 'retrieved': {
          // RAG made visible: the request went out with these excerpts attached.
          const files = Array.isArray(ev.data) ? ev.data : [];
          const shown = files.slice(0, 4).map(f => `<code>${esc(f)}</code>`).join(', ');
          step('st st-rag', `${esc(ev.message.split(' from ')[0].toLowerCase())} from ${shown}${files.length > 4 ? ` +${files.length - 4} more` : ''}`);
          break;
        }
        case 'recalled': step('st st-rag', esc(ev.message.toLowerCase())); break;
        case 'notes': {
          // RAG over the knowledge base: which reference notes went with the request.
          const notes = Array.isArray(ev.data) ? ev.data : [];
          step('st st-rag', `read notes: ${notes.slice(0, 3).map(n => `<code>${esc(n)}</code>`).join(', ')}`);
          break;
        }
        case 'tool':
          if (ev.message !== 'write_file') step('st', `${esc(ev.message.replace('_', ' '))} <code>${esc(ev.path || '')}</code>`);
          break;
        case 'file': step('st st-file', `${String(ev.message).startsWith('Edited') ? 'edited' : 'wrote'} <code>${esc(ev.path)}</code>`); break;
        case 'tool_failed': step('st st-bad', `rejected: ${esc(ev.message)}`); break;
        case 'build':
          step(ev.message === 'Build passed' ? 'st st-pass' : 'st st-bad',
            ev.message === 'Build passed' ? 'build passed' : `build failed &mdash; <span class="why">${esc(String(ev.data || '').split('\n')[0])}</span>`);
          break;
        case 'repair': step('st st-repair', `${esc(ev.message.toLowerCase())} &mdash; fixing before it can finish`); break;
        case 'plan': {
          // Plan, then build: one live checklist, replaced each time the agent revises it.
          let box = el.querySelector('.agent-plan');
          if (!box) {
            box = document.createElement('div');
            el.querySelector('.work-head').after(box);
          }
          box.outerHTML = planBlock(Array.isArray(ev.data) ? ev.data : [], true);
          scrollThread();
          break;
        }
        case 'review': {
          // The reviewer agent: a second model read the request and the diff.
          const issues = Array.isArray(ev.data) ? ev.data : [];
          const major = issues.filter((i) => i.severity === 'major').length;
          if (ev.path === 'changes') step('st st-repair', `reviewer found ${major} problem${major === 1 ? '' : 's'} &mdash; sending back to fix`);
          else if (ev.path === 'approve') step('st st-pass', `reviewer approved${issues.length ? ` (${issues.length} note${issues.length === 1 ? '' : 's'})` : ''}`);
          else step('st', 'review skipped');
          break;
        }
        case 'searched': {
          // Agentic retrieval: the search rewrote the query and graded what it found.
          const rounds = Array.isArray(ev.data) ? ev.data : [];
          step('st st-rag', `thorough search: ${rounds.map((r) => esc(r)).join(' &rarr; ')}`);
          break;
        }
        case 'remembered': step('st st-rag', `remembered: <span class="why">${esc(ev.message)}</span>`); break;
        case 'asked': step('st st-repair', `asked you: <span class="why">${esc(ev.message)}</span>`); break;
        case 'approval': step('st st-repair', `asked to delete <code>${esc(ev.path || '')}</code> &mdash; needs your approval`); break;
        case 'model': if (ev.data) step('st st-model', esc(ev.message.toLowerCase())); break;
        case 'guard': step('st st-guard', esc(ev.message)); break;
        case 'error': step('st st-bad', esc(ev.message)); break;
      }
    },
  };
}

function updateRetry(messages) {
  const last = messages[messages.length - 1];
  $('btn-retry').hidden = !(canWrite() && last && last.role === 'assistant' && last.status !== 'SUCCEEDED'
    && last.status !== 'NEEDS_INPUT');
}

// ── sending ─────────────────────────────────────────────

$('btn-send').addEventListener('click', () => send());
$('prompt').addEventListener('keydown', (e) => {
  if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); send(); }
});
$('btn-retry').addEventListener('click', () => send({ retry: true }));

async function send({ retry = false } = {}) {
  const content = $('prompt').value.trim();
  if (state.busy || !canWrite() || (!retry && !content)) return;
  setBusy(true);
  let sentImages = [];
  let toReview = null;

  try {
    if (!state.sessionId) {
      const s = await api(`/api/v1/projects/${state.projectId}/chat/sessions`, { method: 'POST', body: {} });
      state.sessionId = s.id;
    }
    const base = `/api/v1/projects/${state.projectId}/chat/sessions/${state.sessionId}`;
    const images = retry ? [] : state.images.map(({ mimeType, data }) => ({ mimeType, data }));
    if (!retry) {
      sentImages = state.images;
      appendMessage({ role: 'user', content, localImages: sentImages });
      $('prompt').value = '';
      state.images = [];
      renderAttachments();
    }
    $('btn-retry').hidden = true;
    const pending = pendingReply();
    let turn = null;
    try {
      await sse(retry ? `${base}/retry/stream` : `${base}/messages/stream`,
        { body: retry ? undefined : (images.length ? { content, images } : { content }) },
        (event, data) => { if (event === 'message') turn = data; else pending.event(data); });
    } finally {
      pending.el.remove();
    }
    if (turn) {
      appendMessage(turn.assistantMessage);
      updateRetry([turn.assistantMessage]);
      const reply = turn.assistantMessage;
      if (reply.status === 'SUCCEEDED' && reply.toolCalls?.length && visualCheckOn()) {
        toReview = { reply, isFix: content.startsWith(FIX_PREFIX) };
      }
    }
    await Promise.all([loadSessions(state.sessionId), loadFiles(), refreshPlanPill()]);
    if ($('tab-history').classList.contains('is-on')) loadHistory();
    state.previewReload = reloadPreviewFrame();
  } catch (err) {
    // A refusal before the stream opened (402, 409, 429): the server saved
    // nothing, so put the text back where the user typed it.
    const bubbles = thread.querySelectorAll('.msg-user');
    if (!retry && err.status && bubbles.length) {
      const last = bubbles[bubbles.length - 1];
      (last.closest('.msg-user-wrap') || last).remove();
      $('prompt').value = content;
      state.images = sentImages;                     // and the pictures back in the tray
      renderAttachments();
    }
    toast(err.message, { upgrade: err.upgrade });
    // A stream that broke mid-way (network, proxy) may still have finished
    // on the server: show what was actually saved rather than a gap.
    if (!err.status && state.sessionId) {
      try { await Promise.all([loadSessions(state.sessionId), loadFiles()]); } catch { /* keep the toast */ }
    }
  } finally {
    setBusy(false);
  }
  if (toReview) visualCheck(toReview.reply, toReview);
}

function setBusy(on) {
  state.busy = on;
  $('btn-send').disabled = on || !canWrite();
  $('btn-send').textContent = on ? 'Working…' : 'Send';
}

// ── files ───────────────────────────────────────────────

async function loadFiles() {
  const files = await api(`/api/v1/projects/${state.projectId}/files`);
  const list = $('file-list');
  list.innerHTML = '';
  $('btn-download').disabled = files.length === 0;
  if (files.length === 0) {
    list.innerHTML = '<li class="file-empty">No files yet</li>';
    return;
  }
  for (const f of files) {
    const li = document.createElement('li');
    li.className = 'file';
    li.dataset.path = f.path;
    li.innerHTML = `<span class="fname"></span><span class="fmeta"></span>`;
    li.querySelector('.fname').textContent = f.path;
    li.querySelector('.fmeta').textContent = `${f.sizeBytes} B · v${f.version}`;
    li.addEventListener('click', () => showCode(f.path));
    list.appendChild(li);
  }
}

async function showCode(path, line) {
  switchTab('code');
  document.querySelectorAll('.file').forEach((li) => li.classList.toggle('is-on', li.dataset.path === path));
  try {
    const file = await api(`/api/v1/projects/${state.projectId}/files/content?path=${encodeURIComponent(path)}`);
    $('code-name').textContent = file.path;
    const body = $('code-body');
    body.innerHTML = file.content.split('\n')
      .map((l, i) => `<span class="ln${line && i + 1 >= line[0] && i + 1 <= line[1] ? ' hl' : ''}">${esc(l) || ' '}</span>`)
      .join('');      // each line is display:block - a newline between them would double-space
    const first = body.querySelector('.hl');
    if (first) first.scrollIntoView({ block: 'center' });
  } catch (err) {
    toast(err.message);
  }
}

$('btn-download').addEventListener('click', async () => {
  // A plain link can't carry the Authorization header, so fetch the zip and
  // hand the browser a blob URL to save.
  try {
    const res = await fetch(`/api/v1/projects/${state.projectId}/files/download`,
      { headers: { Authorization: 'Bearer ' + state.token } });
    if (!res.ok) throw new Error(`Download failed (${res.status})`);
    const name = /filename="?([^";]+)"?/.exec(res.headers.get('Content-Disposition') || '')?.[1] || 'project.zip';
    const url = URL.createObjectURL(await res.blob());
    const a = Object.assign(document.createElement('a'), { href: url, download: name });
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  } catch (err) { toast(err.message); }
});

// ── screenshot to app ───────────────────────────────────
// Attach, paste or drop an image; it rides with the next message and the
// model builds from it. Big screenshots are scaled down in the browser first
// (the server takes 4 MB per image, and the model doesn't need retina pixels).

const MAX_SIDE = 1600;
const MAX_BYTES = 3.5 * 1024 * 1024;

async function addImage(file) {
  if (!/^image\/(png|jpeg|webp)$/.test(file.type)) { toast('Images must be PNG, JPEG or WebP'); return; }
  if (state.images.length >= 3) { toast('Up to 3 images per message'); return; }
  let blob = file;
  const bitmap = await createImageBitmap(file);
  if (file.size > MAX_BYTES || bitmap.width > MAX_SIDE || bitmap.height > MAX_SIDE) {
    const scale = Math.min(1, MAX_SIDE / Math.max(bitmap.width, bitmap.height));
    const canvas = document.createElement('canvas');
    canvas.width = Math.round(bitmap.width * scale);
    canvas.height = Math.round(bitmap.height * scale);
    canvas.getContext('2d').drawImage(bitmap, 0, 0, canvas.width, canvas.height);
    blob = await new Promise((resolve) => canvas.toBlob(resolve, 'image/jpeg', 0.85));
  }
  const data = await new Promise((resolve) => {
    const r = new FileReader();
    r.onload = () => resolve(String(r.result).split(',')[1]);
    r.readAsDataURL(blob);
  });
  state.images.push({ mimeType: blob.type, data, url: URL.createObjectURL(blob) });
  renderAttachments();
}

function renderAttachments() {
  const list = $('attach-list');
  list.hidden = state.images.length === 0;
  list.innerHTML = '';
  state.images.forEach((img, i) => {
    const div = document.createElement('div');
    div.className = 'attach';
    div.innerHTML = `<img alt="Image to send"><button type="button" aria-label="Remove image">&times;</button>`;
    div.querySelector('img').src = img.url;
    div.querySelector('button').addEventListener('click', () => { state.images.splice(i, 1); renderAttachments(); });
    list.appendChild(div);
  });
}

async function loadAttachment(m, img) {
  const res = await fetch(`/api/v1/projects/${state.projectId}/chat/sessions/${m.sessionId}/messages/${m.id}/attachments/${img.id}`,
    { headers: { Authorization: 'Bearer ' + state.token } });
  if (!res.ok) throw new Error('image ' + res.status);
  return URL.createObjectURL(await res.blob());
}

$('btn-attach').addEventListener('click', () => $('attach-input').click());
$('attach-input').addEventListener('change', async (e) => {
  for (const f of e.target.files) await addImage(f);
  e.target.value = '';
});
$('prompt').addEventListener('paste', async (e) => {
  const files = [...(e.clipboardData?.files || [])].filter((f) => f.type.startsWith('image/'));
  if (files.length) {
    e.preventDefault();
    for (const f of files) await addImage(f);
  }
});
const composer = $('composer');
composer.addEventListener('dragover', (e) => { e.preventDefault(); composer.classList.add('is-drop'); });
composer.addEventListener('dragleave', () => composer.classList.remove('is-drop'));
composer.addEventListener('drop', async (e) => {
  e.preventDefault();
  composer.classList.remove('is-drop');
  for (const f of e.dataTransfer.files) await addImage(f);
});

// ── history ─────────────────────────────────────────────
// Every AI run that changed files is a version. Pick one to see its diff
// against the version before it; restore puts the project back to it (and
// is itself a version, so it can be undone).

function resetHistory() {
  state.checkpoint = null;
  $('cp-list').innerHTML = '';
  $('cp-title').textContent = 'Pick a version to see what changed';
  $('cp-diff').innerHTML = '';
  $('btn-restore').hidden = true;
  $('btn-cp-publish').hidden = true;
}

function ago(iso) {
  const s = Math.max(0, (Date.now() - new Date(iso).getTime()) / 1000);
  if (s < 60) return 'just now';
  if (s < 3600) return `${Math.floor(s / 60)} min ago`;
  if (s < 86400) return `${Math.floor(s / 3600)} h ago`;
  return new Date(iso).toLocaleDateString();
}

async function loadHistory() {
  if (!state.projectId) return;
  let list;
  try {
    list = await api(`/api/v1/projects/${state.projectId}/checkpoints`);
  } catch (err) { toast(err.message); return; }
  const ol = $('cp-list');
  ol.innerHTML = '';
  if (list.length === 0) {
    ol.innerHTML = '<li class="file-empty">No versions yet. Each AI change makes one.</li>';
    return;
  }
  for (const cp of list) {
    const li = document.createElement('li');
    li.className = 'cp' + (state.checkpoint === cp.id ? ' is-on' : '');
    li.dataset.id = cp.id;
    const stats = [cp.added && `<span class="cp-plus">+${cp.added}</span>`,
      cp.changed && `~${cp.changed}`, cp.removed && `<span class="cp-minus">−${cp.removed}</span>`]
      .filter(Boolean).join(' ');
    li.innerHTML = `<div class="cp-label"></div>
      <div class="cp-meta">#${cp.id} · <span class="cp-kind">${esc(cp.kind)}</span> · ${ago(cp.createdAt)}${stats ? ' · ' + stats : ''}</div>`;
    li.querySelector('.cp-label').textContent = cp.label;
    li.title = cp.label;
    li.addEventListener('click', () => showCheckpoint(cp));
    ol.appendChild(li);
  }
}

async function showCheckpoint(cp) {
  state.checkpoint = cp.id;
  document.querySelectorAll('.cp').forEach((li) => li.classList.toggle('is-on', Number(li.dataset.id) === cp.id));
  $('cp-title').textContent = `#${cp.id} · ${cp.label}`;
  disarmRestore();
  $('btn-restore').hidden = !canWrite();
  $('btn-cp-publish').hidden = !canWrite();
  const box = $('cp-diff');
  box.innerHTML = '';
  let changes;
  try {
    changes = await api(`/api/v1/projects/${state.projectId}/checkpoints/${cp.id}/diff`);
  } catch (err) { toast(err.message); return; }
  if (changes.length === 0) {
    box.innerHTML = '<p class="empty-sub" style="padding:12px 16px">No file changes in this version.</p>';
    return;
  }
  for (const f of changes) {
    const div = document.createElement('div');
    div.className = 'df';
    div.innerHTML = `<div class="df-head"><span class="df-status ${esc(f.status)}">${esc(f.status)}</span>
      <span class="df-path"></span><span class="spacer"></span>
      <span class="cp-plus">+${f.additions}</span><span class="cp-minus">−${f.deletions}</span></div>
      <pre class="df-body"></pre>`;
    div.querySelector('.df-path').textContent = f.path;
    div.querySelector('.df-body').innerHTML = (f.diff || '').split('\n').filter((l, i, a) => i < a.length - 1 || l)
      .map((l) => `<span class="${l.startsWith('@@') ? 'd-hunk' : l[0] === '+' ? 'd-add' : l[0] === '-' ? 'd-del' : ''}">${esc(l) || ' '}</span>`)
      .join('') + (f.truncated ? '<span class="d-hunk">(file too large to diff line by line - shown as replaced)</span>' : '');
    box.appendChild(div);
  }
}

// Two clicks to restore: the first arms the button, the second does it. No
// modal, and nothing happens by accident.
let restoreTimer = null;
function disarmRestore() {
  clearTimeout(restoreTimer);
  $('btn-restore').classList.remove('btn-restore-armed');
  $('btn-restore').textContent = 'Restore this version';
}
$('btn-restore').addEventListener('click', async () => {
  const btn = $('btn-restore');
  if (!btn.classList.contains('btn-restore-armed')) {
    btn.classList.add('btn-restore-armed');
    btn.textContent = 'Click again to restore';
    restoreTimer = setTimeout(disarmRestore, 4000);
    return;
  }
  disarmRestore();
  btn.disabled = true;
  try {
    const made = await api(`/api/v1/projects/${state.projectId}/checkpoints/${state.checkpoint}/restore`, { method: 'POST' });
    toast(`Restored. That's version #${made.id} - restore an earlier one to undo.`);
    await Promise.all([loadHistory(), loadFiles()]);
    showCheckpoint(made);                                  // the new version, and what the restore changed
    reloadPreviewFrame();
  } catch (err) { toast(err.message); }
  finally { btn.disabled = false; }
});

// ── tabs ────────────────────────────────────────────────

document.querySelectorAll('.tab').forEach((tab) =>
  tab.addEventListener('click', () => switchTab(tab.dataset.tab)));

function switchTab(name) {
  document.querySelectorAll('.tab').forEach((t) => t.classList.toggle('is-on', t.dataset.tab === name));
  document.querySelectorAll('.tabpanel').forEach((p) => p.classList.toggle('is-on', p.id === 'tab-' + name));
  if (name === 'logs') $('log-dot').hidden = true;
  if (name === 'search') $('search-q').focus();
  if (name === 'history') loadHistory();
}

// ── build and preview ───────────────────────────────────

$('btn-build').addEventListener('click', async () => {
  $('btn-build').disabled = true;
  try {
    const r = await api(`/api/v1/projects/${state.projectId}/build`, { method: 'POST' });
    toast(r.passed ? 'Build passed.' : 'Build failed - details in Logs.');
    if (!r.passed) switchTab('logs');
  } catch (err) {
    toast(err.message, { upgrade: err.upgrade });
  } finally {
    $('btn-build').disabled = !canWrite();
  }
});

async function loadPreview() {
  try {
    showPreview(await api(`/api/v1/projects/${state.projectId}/preview`));
  } catch (err) {
    if (err.status === 404) showPreview(null); else toast(err.message);
  }
}

function showPreview(p) {
  const frame = $('preview-frame');
  if (p) {
    if (frame.getAttribute('src') !== p.url) frame.src = p.url;
    frame.hidden = false;
    $('preview-empty').hidden = true;
    const mins = Math.max(0, Math.round((new Date(p.expiresAt) - Date.now()) / 60000));
    $('preview-status').textContent = `Live · expires in ${mins} min`;
    $('preview-open').href = p.url;
    $('preview-open').hidden = false;
    $('btn-preview-stop').hidden = false;
    $('btn-preview').textContent = 'Restart';
  } else {
    frame.removeAttribute('src');
    frame.hidden = true;
    $('preview-empty').hidden = false;
    $('preview-status').textContent = 'No preview running';
    $('preview-open').hidden = true;
    $('btn-preview-stop').hidden = true;
    $('btn-preview').textContent = 'Start preview';
  }
}

/** Reload to pick up new files; resolves once the page has loaded (or after 10 s, whichever is first). */
function reloadPreviewFrame() {
  const frame = $('preview-frame');
  if (frame.hidden || !frame.getAttribute('src')) return Promise.resolve(false);
  return new Promise((resolve) => {
    const done = () => { clearTimeout(timer); frame.removeEventListener('load', done); resolve(true); };
    const timer = setTimeout(done, 10000);
    frame.addEventListener('load', done);
    frame.src = frame.src;
  });
}

$('btn-preview').addEventListener('click', async () => {
  switchTab('preview');
  try {
    showPreview(await api(`/api/v1/projects/${state.projectId}/preview`, { method: 'POST' }));
    refreshPlanPill();
  } catch (err) {
    toast(err.message, { upgrade: err.upgrade });
  }
});

$('btn-preview-stop').addEventListener('click', async () => {
  try {
    await api(`/api/v1/projects/${state.projectId}/preview`, { method: 'DELETE' });
    showPreview(null);
    refreshPlanPill();
  } catch (err) { toast(err.message); }
});

// ── AI checks its own app ───────────────────────────────
// After a reply changes the files, photograph the live preview (the bridge
// script inside it renders the page with html-to-image and posts back a JPEG),
// have a vision model judge it against the request, and - once - send the
// major issues back to the agent as the next turn. The build gate proves the
// code parses, the console bridge catches what throws; this catches what
// merely LOOKS wrong.

const FIX_PREFIX = 'Visual check (';

function visualCheckOn() {
  return $('vcheck-toggle').checked && !$('vcheck-toggle').disabled;
}
try {
  if (localStorage.getItem('ff_visual_check') === 'off') $('vcheck-toggle').checked = false;
} catch { /* storage unavailable: keep the default */ }
$('vcheck-toggle').addEventListener('change', (e) => {
  try { localStorage.setItem('ff_visual_check', e.target.checked ? 'on' : 'off'); } catch { /* fine */ }
});

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** Ask the bridge inside the preview for a picture of the page. Resolves to a JPEG data URL. */
function snapshotPreview(timeoutMs = 20000) {
  const frame = $('preview-frame');
  if (frame.hidden || !frame.getAttribute('src') || !frame.contentWindow) {
    return Promise.reject(new Error('no preview running'));
  }
  const id = Math.random().toString(36).slice(2);
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => { removeEventListener('message', onMessage); reject(new Error('the preview did not answer')); }, timeoutMs);
    function onMessage(e) {
      // Only the frame we asked, only the answer to this question.
      if (e.source !== frame.contentWindow || !e.data || e.data.type !== 'ff:snapshot' || e.data.id !== id) return;
      clearTimeout(timer);
      removeEventListener('message', onMessage);
      const url = e.data.data;
      if (typeof url === 'string' && url.startsWith('data:image/jpeg;base64,') && url.length < 5_500_000) resolve(url);
      else reject(new Error(e.data.error || 'the snapshot came back empty'));
    }
    addEventListener('message', onMessage);
    frame.contentWindow.postMessage({ type: 'ff:snapshot', id }, '*');
  });
}

/** True when every sampled pixel is the same colour: nothing on the page yet (or a page that is truly empty). */
function looksBlank(dataUrl) {
  return new Promise((resolve) => {
    const img = new Image();
    img.onload = () => {
      const c = document.createElement('canvas');
      c.width = 48; c.height = 48;
      const g = c.getContext('2d');
      g.drawImage(img, 0, 0, 48, 48);
      const d = g.getImageData(0, 0, 48, 48).data;
      for (let k = 4; k < d.length; k += 4) {
        if (Math.abs(d[k] - d[0]) + Math.abs(d[k + 1] - d[1]) + Math.abs(d[k + 2] - d[2]) > 24) { resolve(false); return; }
      }
      resolve(true);
    };
    img.onerror = () => resolve(false);
    img.src = dataUrl;
  });
}

function fixPrompt(review) {
  const lines = review.issues.map((i) => `- ${i.severity === 'major' ? '' : '(minor, if quick) '}${i.text}`);
  return `${FIX_PREFIX}${review.score}/10) found problems in the preview. Fix these:\n${lines.join('\n')}`;
}

/** The verdict, as a block inside the reply it judged. */
function reviewCard(review, shot, { fixSent = false } = {}) {
  const card = document.createElement('div');
  const bad = review.verdict === 'NEEDS_FIXES';
  card.className = 'vcheck ' + (bad ? 'vcheck-bad' : 'vcheck-ok');
  card.innerHTML = `<div class="vcheck-head"><b>Visual check</b><span class="vcheck-score">${esc(review.score)}/10</span>
      <span class="vcheck-verdict">${bad ? 'needs fixes' : 'looks right'}</span></div>
    <p class="vcheck-summary"></p><ul class="vcheck-issues"></ul>`;
  card.querySelector('.vcheck-summary').textContent = review.summary;
  const list = card.querySelector('.vcheck-issues');
  for (const i of review.issues) {
    const li = document.createElement('li');
    li.className = 'vi-' + i.severity;
    li.textContent = i.text;
    list.appendChild(li);
  }
  if (!review.issues.length) list.remove();
  if (shot) {
    const img = document.createElement('img');
    img.className = 'vcheck-shot';
    img.alt = 'What the reviewer saw';
    img.title = 'What the reviewer saw (click to enlarge)';
    img.src = shot;
    img.addEventListener('click', () => img.classList.toggle('is-big'));
    card.appendChild(img);
  }
  if (bad && fixSent) {
    const note = document.createElement('div');
    note.className = 'vcheck-note';
    note.textContent = 'Sent back to the agent to fix.';
    card.appendChild(note);
  } else if (bad && canWrite()) {
    const fix = document.createElement('button');
    fix.type = 'button';
    fix.className = 'btn btn-quiet btn-sm vcheck-fix';
    fix.textContent = 'Fix these';
    fix.addEventListener('click', () => {
      if (state.busy) return;
      fix.remove();
      $('prompt').value = fixPrompt(review);
      send();
    });
    card.appendChild(fix);
  }
  return card;
}

async function visualCheck(reply, { isFix = false } = {}) {
  const host = thread.querySelector(`.msg-bot[data-message-id="${reply.id}"]`);
  const frame = $('preview-frame');
  if (!host || frame.hidden || !frame.getAttribute('src')) return;   // no preview running: nothing to look at
  const card = document.createElement('div');
  card.className = 'vcheck vcheck-working';
  card.innerHTML = '<div class="vcheck-head"><span class="spinner"></span><span>Looking at the preview…</span></div>';
  host.appendChild(card);
  scrollThread();
  try {
    // The page has to be on screen to be laid out - and photographed.
    if (!$('tab-preview').classList.contains('is-on')) switchTab('preview');
    await (state.previewReload || Promise.resolve());
    await sleep(900);                                   // fonts, transitions, first paint of scripts
    // A page that is still starting photographs as a blank sheet - and a
    // blank sheet gets a 1/10 and a pointless "fix". Look again before asking.
    let shot = await snapshotPreview();
    for (let tries = 0; tries < 2 && await looksBlank(shot); tries++) {
      await sleep(1500);
      shot = await snapshotPreview();
    }
    const review = await api(`/api/v1/projects/${state.projectId}/chat/sessions/${reply.sessionId}/messages/${reply.id}/visual-review`,
      { method: 'POST', body: { screenshot: { mimeType: 'image/jpeg', data: shot.slice(shot.indexOf(',') + 1) } } });
    state.shots[reply.id] = shot;                       // so a re-render of the thread keeps the picture
    const done = reviewCard(review, shot);
    card.replaceWith(done);
    scrollThread();
    refreshPlanPill();
    // One round only: a fix that is itself judged "needs fixes" is shown, not chased.
    const majors = review.issues.some((i) => i.severity === 'major');
    if (review.verdict === 'NEEDS_FIXES' && majors && !isFix && canWrite() && !state.busy
        && state.sessionId === reply.sessionId && !$('prompt').value.trim() && !state.images.length) {
      done.querySelector('.vcheck-fix')?.remove();
      const note = document.createElement('div');
      note.className = 'vcheck-note';
      note.textContent = 'Sent back to the agent to fix.';
      done.appendChild(note);
      $('prompt').value = fixPrompt(review);
      send();
    }
  } catch (err) {
    card.className = 'vcheck vcheck-skip';
    card.textContent = `Visual check skipped: ${err.message}`;
    if (err.upgrade) toast(err.message, { upgrade: true });
  }
}

// ── live logs ───────────────────────────────────────────

function stopLogs() {
  if (state.logs) state.logs.abort();
  state.logs = null;
}

function startLogs() {
  stopLogs();
  $('log-list').innerHTML = '';
  runtimeErrors.clear();
  state.runtimeDismissed = 0;
  $('runtime-bar').hidden = true;
  state.lastLogSeq = 0;
  const controller = new AbortController();
  state.logs = controller;
  const project = state.projectId;
  let delay = 1000;

  const connect = async () => {
    $('log-conn').textContent = 'connecting…';
    try {
      // Last-Event-ID: after a drop, resume where we were instead of replaying the buffer.
      await sse(`/api/v1/projects/${project}/preview/logs/stream`, {
        method: 'GET', signal: controller.signal,
        headers: state.lastLogSeq ? { 'Last-Event-ID': String(state.lastLogSeq) } : {},
        // Connected is "live", whether or not anything has happened yet.
        onOpen: () => { $('log-conn').textContent = 'live'; delay = 1000; },
      }, (event, line) => addLogLine(line));
    } catch (err) {
      if (controller.signal.aborted) return;
      if (err.status === 401 || err.status === 404) { $('log-conn').textContent = 'unavailable'; return; }
    }
    if (controller.signal.aborted) return;
    $('log-conn').textContent = 'reconnecting…';
    setTimeout(connect, delay);
    delay = Math.min(delay * 2, 15000);
  };
  connect();
}

// Errors the generated app threw in the preview since the last build. The
// server attaches the same list to the next request, so "fix it" needs no
// copy-pasting - the agent already sees them.
const runtimeErrors = new Set();

function trackRuntime(l) {
  if (l.source === 'build' && l.message.startsWith('Build started')) {
    runtimeErrors.clear();
  } else if (l.source === 'console' && l.level === 'error') {
    runtimeErrors.add(l.message);
  } else {
    return;
  }
  showRuntimeBar();
}

function showRuntimeBar() {
  const n = runtimeErrors.size;
  if (n === 0 || state.runtimeDismissed === n) { $('runtime-bar').hidden = true; return; }
  const first = [...runtimeErrors][0];
  $('runtime-text').innerHTML = `<b>${n === 1 ? 'Preview error' : `${n} preview errors`}</b><code></code>`;
  $('runtime-text').querySelector('code').textContent = first;
  $('btn-fix').hidden = !canWrite();
  $('runtime-bar').hidden = false;
}

$('btn-fix').addEventListener('click', () => {
  $('runtime-bar').hidden = true;
  $('prompt').value = runtimeErrors.size === 1
    ? 'Fix the error the preview reported.'
    : 'Fix the errors the preview reported.';
  send();
});
$('btn-runtime-dismiss').addEventListener('click', () => {
  state.runtimeDismissed = runtimeErrors.size;
  $('runtime-bar').hidden = true;
});

function addLogLine(l) {
  state.lastLogSeq = Math.max(state.lastLogSeq, l.seq);
  trackRuntime(l);
  const li = document.createElement('li');
  li.className = `log log-${l.level}`;
  const t = new Date(l.at);
  li.innerHTML = `<time>${t.toLocaleTimeString([], { hour12: false })}</time><span class="src src-${esc(l.source)}">${esc(l.source)}</span><span class="txt"></span>`;
  li.querySelector('.txt').textContent = l.message;
  const list = $('log-list');
  const atBottom = list.scrollHeight - list.scrollTop - list.clientHeight < 40;
  list.appendChild(li);
  while (list.children.length > 600) list.firstChild.remove();
  if (atBottom) list.scrollTop = list.scrollHeight;
  if (!$('tab-logs').classList.contains('is-on') && l.level === 'error') $('log-dot').hidden = false;
}

$('btn-log-clear').addEventListener('click', () => { $('log-list').innerHTML = ''; });

// ── search ──────────────────────────────────────────────

$('btn-search').addEventListener('click', search);
$('search-q').addEventListener('keydown', (e) => { if (e.key === 'Enter') search(); });

async function search() {
  const q = $('search-q').value.trim();
  const out = $('search-results');
  if (!q) return;
  out.innerHTML = '<li class="search-none">Searching…</li>';
  try {
    const hits = await api(`/api/v1/projects/${state.projectId}/search?q=${encodeURIComponent(q)}&k=10`);
    out.innerHTML = hits.length ? '' : '<li class="search-none">No matches.</li>';
    for (const h of hits) {
      const li = document.createElement('li');
      li.className = 'hit';
      li.innerHTML = `<div class="hit-head"><code></code><span class="hit-lines"></span></div><pre class="hit-body"></pre>`;
      li.querySelector('code').textContent = h.path;
      li.querySelector('.hit-lines').textContent = `lines ${h.startLine}–${h.endLine}`;
      li.querySelector('.hit-body').textContent = h.content.split('\n').slice(0, 8).join('\n');
      li.addEventListener('click', () => showCode(h.path, [h.startLine, h.endLine]));
      out.appendChild(li);
    }
  } catch (err) {
    out.innerHTML = `<li class="search-none">${esc(err.message)}</li>`;
  }
}

// ── import: a GitHub repo or a zip replaces the files ────

$('btn-import').addEventListener('click', () => {
  $('import-msg').textContent = '';
  $('dlg-import').showModal();
  $('import-url').focus();
});
$('btn-import-github').addEventListener('click', () => {
  const url = $('import-url').value.trim();
  if (url) runImport(() => api(`/api/v1/projects/${state.projectId}/import/github`, { method: 'POST', body: { url } }));
});
$('import-url').addEventListener('keydown', (e) => { if (e.key === 'Enter') $('btn-import-github').click(); });
$('btn-import-zip').addEventListener('click', () => {
  const file = $('import-file').files[0];
  if (!file) { $('import-msg').textContent = 'Choose a .zip first.'; return; }
  runImport(async () => {
    // The zip is the raw body - api() sends JSON, so this one is a plain fetch.
    const res = await fetch(`/api/v1/projects/${state.projectId}/import/zip?name=${encodeURIComponent(file.name)}`, {
      method: 'POST', headers: { 'Content-Type': 'application/zip', Authorization: 'Bearer ' + state.token }, body: file });
    adoptRenewedToken(res);
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw explain(new ApiError(res.status, data));
    return data;
  });
});

const SKIP_WORDS = { IGNORED_FOLDER: 'in folders like node_modules', BINARY: 'binary', TOO_LARGE: 'over 200 KB',
  UNSAFE_PATH: 'with unsafe paths', OVER_FILE_LIMIT: 'past the 1,500-file limit' };

async function runImport(go) {
  const msg = $('import-msg');
  msg.className = 'msg is-busy';
  msg.textContent = 'Importing… big repos take a few seconds.';
  ['btn-import-github', 'btn-import-zip'].forEach((id) => { $(id).disabled = true; });
  try {
    const r = await go();
    const skipped = Object.entries(r.skipped || {}).map(([k, n]) => `${n} ${SKIP_WORDS[k] || k}`).join(', ');
    msg.className = 'msg is-ok';
    msg.textContent = `${r.imported} file${r.imported === 1 ? '' : 's'} imported` + (skipped ? ` · skipped ${skipped}` : '')
      + '. Search and Ask are indexing it now.';
    await loadFiles();
    if (typeof loadHistory === 'function') loadHistory();
    toast(r.source);
  } catch (err) {
    msg.className = 'msg';
    msg.textContent = err.message;
  } finally {
    ['btn-import-github', 'btn-import-zip'].forEach((id) => { $(id).disabled = false; });
  }
}

// ── audit: a read-only agent files findings ─────────────

let auditPoll = null;
$('btn-audit').addEventListener('click', async () => {
  $('dlg-audit').showModal();
  $('btn-audit-run').disabled = $('audit-nightly').disabled = !canWrite();
  try { $('audit-nightly').checked = (await api(`/api/v1/projects/${state.projectId}/audit-settings`)).nightly; } catch { /* leave it */ }
  await showAudit();
});
$('dlg-audit').addEventListener('close', () => { clearTimeout(auditPoll); });
$('audit-nightly').addEventListener('change', async (e) => {
  try {
    await api(`/api/v1/projects/${state.projectId}/audit-settings`, { method: 'PUT', body: { nightly: e.target.checked } });
    toast(e.target.checked ? 'Nightly audits on' : 'Nightly audits off');
  } catch (err) { e.target.checked = !e.target.checked; toast(err.message); }
});
$('btn-audit-run').addEventListener('click', async () => {
  try {
    await api(`/api/v1/projects/${state.projectId}/audits`, { method: 'POST' });
    await showAudit();
  } catch (err) { toast(err.message, { upgrade: err.upgrade }); }
});

const SEV = { high: 'High', medium: 'Medium', low: 'Low' };

async function showAudit() {
  clearTimeout(auditPoll);
  const status = $('audit-status');
  const list = $('audit-findings');
  let a = null;
  try { a = await api(`/api/v1/projects/${state.projectId}/audits/latest`); } catch (err) { status.textContent = err.message; return; }
  if (!a) { status.className = 'msg'; status.textContent = 'No audit yet.'; list.innerHTML = ''; return; }
  if (a.status === 'RUNNING') {
    status.className = 'msg is-busy';
    status.textContent = 'Auditing… the agent is reading the project.';
    list.innerHTML = '';
    if ($('dlg-audit').open) auditPoll = setTimeout(showAudit, 2000);
    return;
  }
  status.className = a.status === 'FAILED' ? 'msg' : 'msg is-ok';
  status.textContent = a.status === 'FAILED' ? `The audit failed: ${a.error || 'unknown error'}`
    : `${a.trigger === 'NIGHTLY' ? 'Nightly audit' : 'Audit'} · ${new Date(a.finishedAt).toLocaleString()} · ${a.summary || ''}`;
  list.innerHTML = a.findings.length ? a.findings.map((f) => `<li class="finding sev-${esc(f.severity)} is-${esc(f.status.toLowerCase())}" data-id="${f.id}">
      <div class="finding-head"><b>${SEV[f.severity] || esc(f.severity)}</b> <span class="finding-cat">${esc(f.category)}</span>
        ${f.file ? `<code>${esc(f.file)}</code>` : ''}</div>
      <div>${esc(f.problem)}</div>${f.suggestion ? `<div class="finding-fix">${esc(f.suggestion)}</div>` : ''}
      ${f.status === 'OPEN' && canWrite() ? `<div class="finding-actions"><button class="btn btn-primary btn-xs f-fix">Fix it</button>
        <button class="btn btn-quiet btn-xs f-dismiss">Dismiss</button></div>` : `<div class="finding-done">${f.status === 'FIXED' ? 'fixed' : f.status === 'DISMISSED' ? 'dismissed' : ''}</div>`}
    </li>`).join('') : '<li class="mem-empty">No problems found.</li>';
  list.querySelectorAll('.finding').forEach((li) => {
    li.querySelector('.f-fix')?.addEventListener('click', async (e) => {
      e.target.disabled = true;
      e.target.textContent = 'Fixing…';
      try {
        const r = await api(`/api/v1/projects/${state.projectId}/audits/findings/${li.dataset.id}/fix`, { method: 'POST' });
        toast(r.run.status === 'SUCCEEDED' ? 'Fixed - see History for the change' : `The fix run ended ${r.run.status.toLowerCase()}`);
        await Promise.all([showAudit(), loadFiles()]);
        state.previewReload = reloadPreviewFrame();
      } catch (err) { toast(err.message, { upgrade: err.upgrade }); e.target.disabled = false; e.target.textContent = 'Fix it'; }
    });
    li.querySelector('.f-dismiss')?.addEventListener('click', async () => {
      try {
        await api(`/api/v1/projects/${state.projectId}/audits/findings/${li.dataset.id}/dismiss`, { method: 'POST' });
        await showAudit();
      } catch (err) { toast(err.message); }
    });
  });
}

// ── project memory: facts every run starts with ─────────

$('btn-memory').addEventListener('click', async () => {
  $('memory-msg').textContent = '';
  $('dlg-memory').showModal();
  $('memory-new').disabled = $('btn-memory-add').disabled = !canWrite();
  await loadMemory();
});

async function loadMemory() {
  const list = $('memory-list');
  try {
    const facts = await api(`/api/v1/projects/${state.projectId}/memories`);
    list.innerHTML = facts.length ? facts.map((f) => `<li data-id="${f.id}"><span class="mem-id">#${f.id}</span>
        <span class="mem-text">${esc(f.content)}</span><span class="mem-src">${f.source === 'agent' ? 'saved by the agent' : 'added by you'}</span>
        ${canWrite() ? `<button class="btn btn-quiet btn-xs mem-del" title="Forget this">Forget</button>` : ''}</li>`).join('')
      : '<li class="mem-empty">Nothing yet. Tell the agent something lasting, or add a fact below.</li>';
    list.querySelectorAll('.mem-del').forEach((b) => b.addEventListener('click', async () => {
      const id = b.closest('li').dataset.id;
      try {
        await api(`/api/v1/projects/${state.projectId}/memories/${id}`, { method: 'DELETE' });
        await loadMemory();
      } catch (err) { $('memory-msg').textContent = err.message; }
    }));
  } catch (err) {
    list.innerHTML = '';
    $('memory-msg').textContent = err.message;
  }
}

$('btn-memory-add').addEventListener('click', async () => {
  const content = $('memory-new').value.trim();
  if (!content) return;
  try {
    await api(`/api/v1/projects/${state.projectId}/memories`, { method: 'POST', body: { content } });
    $('memory-new').value = '';
    $('memory-msg').textContent = '';
    await loadMemory();
  } catch (err) { $('memory-msg').textContent = err.message; }
});
$('memory-new').addEventListener('keydown', (e) => { if (e.key === 'Enter') $('btn-memory-add').click(); });

// ── ask: an answer from the code, with its sources ──────

$('btn-ask').addEventListener('click', askProject);

async function askProject() {
  const q = $('search-q').value.trim();
  const out = $('search-results');
  if (!q) return;
  out.innerHTML = '<li class="search-none">Reading the code…</li>';
  try {
    const r = await api(`/api/v1/projects/${state.projectId}/ask`, { method: 'POST', body: { question: q, verify: true } });
    out.innerHTML = '';
    const li = document.createElement('li');
    li.className = 'answer' + (r.found ? '' : ' answer-none');
    const body = document.createElement('div');
    body.className = 'answer-body';
    // [2] or [1, 3] become chips that open those lines; everything else is text.
    const bySource = new Map(r.citations.map((c) => [c.n, c]));
    let last = 0;
    for (const m of r.answer.matchAll(/\[(\d+(?:\s*,\s*\d+)*)\]/g)) {
      body.append(document.createTextNode(r.answer.slice(last, m.index)));
      for (const n of m[1].split(',').map((x) => Number(x.trim()))) {
        const c = bySource.get(n);
        if (!c) continue;
        const chip = document.createElement('button');
        chip.className = 'cite';
        chip.textContent = n;
        chip.title = `${c.path}, lines ${c.startLine}–${c.endLine}`;
        chip.addEventListener('click', () => showCode(c.path, [c.startLine, c.endLine]));
        body.append(chip);
      }
      last = m.index + m[0].length;
    }
    body.append(document.createTextNode(r.answer.slice(last)));
    li.append(body);
    if (r.citations.length) {
      const src = document.createElement('ol');
      src.className = 'answer-sources';
      for (const c of r.citations) {
        const s = document.createElement('li');
        s.innerHTML = '<span class="cite"></span><code></code><span class="hit-lines"></span>';
        s.querySelector('.cite').textContent = c.n;
        s.querySelector('code').textContent = c.path;
        s.querySelector('.hit-lines').textContent = `lines ${c.startLine}–${c.endLine}`;
        s.addEventListener('click', () => showCode(c.path, [c.startLine, c.endLine]));
        src.append(s);
      }
      li.append(src);
    } else if (r.found) {
      const warn = document.createElement('p');
      warn.className = 'answer-meta';
      warn.textContent = 'No sources cited - treat this answer with care.';
      li.append(warn);
    }
    if (r.check) {
      // The faithfulness check: a second model read each cited sentence against only its sources.
      const v = document.createElement('p');
      const all = r.check.supported === r.check.claims;
      v.className = 'answer-check' + (all ? ' is-ok' : ' is-warn');
      v.textContent = all ? `Checked: all ${r.check.claims} cited claim${r.check.claims === 1 ? ' is' : 's are'} backed by their sources`
        : `Checked: ${r.check.claims - r.check.supported} of ${r.check.claims} cited claims aren't backed by their sources - `
          + r.check.unsupported.map((u) => `"${u}"`).join('; ');
      li.append(v);
    }
    if (r.searches?.length) {
      const t = document.createElement('p');
      t.className = 'answer-meta';
      t.textContent = 'Searched: ' + r.searches.join(' → ');
      li.append(t);
    }
    const meta = document.createElement('p');
    meta.className = 'answer-meta';
    meta.textContent = `From ${r.sources} source${r.sources === 1 ? '' : 's'} in this project · ${r.tokens.toLocaleString()} tokens`
      + (r.costUsd > 0 ? ` · $${Number(r.costUsd).toFixed(4)}` : '');
    li.append(meta);
    out.append(li);
  } catch (err) {
    out.innerHTML = `<li class="search-none">${esc(err.message)}</li>`;
  }
}

// ── sharing ─────────────────────────────────────────────

document.querySelectorAll('[data-close]').forEach((b) => b.addEventListener('click', () => b.closest('dialog').close()));

$('btn-share').addEventListener('click', openShare);

// ── publish ─────────────────────────────────────────────
// A site serves a checkpoint, so it is frozen until published again; any
// release can be put back (rollback) from the list or from History.

const siteUrl = (s) => location.origin + s.url;

async function openPublish() {
  $('publish-msg').textContent = '';
  $('dlg-publish').showModal();
  await renderSite();
}

async function renderSite() {
  let site = null;
  try {
    site = await api(`/api/v1/projects/${state.projectId}/site`);
  } catch (err) {
    if (err.status !== 404) { $('publish-msg').textContent = err.message; return; }
  }
  const box = $('site-box');
  const list = $('site-releases');
  list.innerHTML = '';
  $('btn-do-publish').hidden = !canWrite();
  $('btn-unpublish').hidden = !canWrite() || !site || !site.live;
  if (!site) {
    box.innerHTML = '<p class="site-state">Not published yet.</p>';
    $('btn-do-publish').textContent = 'Publish';
    return;
  }
  box.innerHTML = `<p class="site-state">${site.live ? '<span class="site-live">Live</span>' : 'Unpublished - the address is kept for next time'}</p>
    <div class="site-url"><a target="_blank" rel="noopener"></a><button class="btn btn-quiet btn-xs" type="button">Copy</button></div>
    <p class="site-version">Showing <b></b> · ${esc(ago(site.publishedAt))}</p>`;
  const a = box.querySelector('a');
  a.href = siteUrl(site);
  a.textContent = siteUrl(site);
  box.querySelector('.site-version b').textContent = `#${site.checkpointId} ${site.label}`;
  box.querySelector('.site-url button').addEventListener('click', async () => {
    try { await navigator.clipboard.writeText(siteUrl(site)); toast('Address copied.'); } catch { toast(siteUrl(site)); }
  });
  $('btn-do-publish').textContent = site.live ? 'Publish latest changes' : 'Publish again';
  for (const r of site.releases) {
    const li = document.createElement('li');
    const current = site.live && r.checkpointId === site.checkpointId;
    li.innerHTML = `<span class="rel-label"></span><span class="rel-when">${esc(ago(r.publishedAt))}</span>`;
    li.querySelector('.rel-label').textContent = `#${r.checkpointId} ${r.label}`;
    if (current) {
      li.classList.add('is-current');
    } else if (canWrite()) {
      const b = document.createElement('button');
      b.className = 'btn btn-quiet btn-xs';
      b.textContent = 'Put back';
      b.title = 'Publish this version again (a rollback)';
      b.addEventListener('click', () => publish(r.checkpointId));
      li.appendChild(b);
    }
    list.appendChild(li);
  }
}

async function publish(checkpointId) {
  $('publish-msg').textContent = '';
  try {
    const site = await api(`/api/v1/projects/${state.projectId}/site`, {
      method: 'POST', body: checkpointId ? { checkpointId } : {},
    });
    toast(`Published #${site.checkpointId} at ${siteUrl(site)}`);
    if ($('dlg-publish').open) await renderSite();
    if ($('tab-history').classList.contains('is-on')) loadHistory();
  } catch (err) {
    $('publish-msg').textContent = err.message;
    if (!$('dlg-publish').open) toast(err.message);
  }
}

$('btn-publish').addEventListener('click', openPublish);

// ── personal access tokens (MCP and scripts) ────────────

async function openAgents() {
  $('token-msg').textContent = '';
  $('token-new').hidden = true;
  $('token-name').value = '';
  $('dlg-agents').showModal();
  await loadTokens();
}

async function loadTokens() {
  const list = $('token-list');
  list.innerHTML = '';
  let tokens = [];
  try { tokens = await api('/api/v1/me/tokens'); } catch (err) { $('token-msg').textContent = err.message; return; }
  if (!tokens.length) {
    list.innerHTML = '<li class="member"><span class="m-who"><small>No tokens yet.</small></span></li>';
    return;
  }
  for (const t of tokens) {
    const li = document.createElement('li');
    li.className = 'member';
    li.innerHTML = `<span class="m-who"><b></b><small></small></span>
      <button class="btn btn-quiet btn-xs" type="button">Revoke</button>`;
    li.querySelector('b').textContent = t.name;
    li.querySelector('small').textContent = `${t.prefix}… · created ${ago(t.createdAt)} · `
      + (t.lastUsedAt ? `last used ${ago(t.lastUsedAt)}` : 'never used');
    li.querySelector('button').addEventListener('click', async () => {
      try { await api(`/api/v1/me/tokens/${t.id}`, { method: 'DELETE' }); await loadTokens(); }
      catch (err) { $('token-msg').textContent = err.message; }
    });
    list.appendChild(li);
  }
}

$('btn-agents').addEventListener('click', openAgents);
$('btn-token-create').addEventListener('click', async () => {
  const name = $('token-name').value.trim();
  if (!name) { $('token-msg').textContent = 'Name it after what will use it.'; return; }
  try {
    const t = await api('/api/v1/me/tokens', { method: 'POST', body: { name } });
    const url = location.origin + '/mcp';
    $('token-value').textContent = t.token;
    $('token-cli').textContent = `claude mcp add --transport http forgeflow ${url} --header "Authorization: Bearer ${t.token}"`;
    $('token-json').textContent = JSON.stringify({ mcpServers: { forgeflow: {
      type: 'http', url, headers: { Authorization: `Bearer ${t.token}` } } } }, null, 2);
    $('token-new').hidden = false;
    $('token-name').value = '';
    await loadTokens();
  } catch (err) { $('token-msg').textContent = err.message; }
});
$('btn-token-copy').addEventListener('click', async () => {
  try { await navigator.clipboard.writeText($('token-value').textContent); toast('Token copied.'); } catch { /* select it by hand */ }
});
$('btn-do-publish').addEventListener('click', () => publish(null));
$('btn-unpublish').addEventListener('click', async () => {
  try {
    await api(`/api/v1/projects/${state.projectId}/site`, { method: 'DELETE' });
    await renderSite();
  } catch (err) { $('publish-msg').textContent = err.message; }
});
$('btn-cp-publish').addEventListener('click', () => { if (state.checkpoint) publish(state.checkpoint); });

async function openShare() {
  $('share-msg').textContent = '';
  $('invite-row').hidden = state.role !== 'OWNER';
  $('dlg-share').showModal();
  await loadMembers();
}

async function loadMembers() {
  const list = $('member-list');
  list.innerHTML = '';
  try {
    const members = await api(`/api/v1/projects/${state.projectId}/members`);
    for (const m of members) {
      const li = document.createElement('li');
      li.className = 'member';
      li.innerHTML = `<span class="m-who"><b></b><small></small></span><span class="m-role"></span>`;
      li.querySelector('b').textContent = m.name || m.email;
      li.querySelector('small').textContent = m.email;
      const role = li.querySelector('.m-role');
      if (m.role === 'OWNER' || state.role !== 'OWNER') {
        role.textContent = m.role.toLowerCase();
      } else {
        role.innerHTML = `<select class="select select-sm">
            <option value="EDITOR"${m.role === 'EDITOR' ? ' selected' : ''}>editor</option>
            <option value="VIEWER"${m.role === 'VIEWER' ? ' selected' : ''}>viewer</option></select>
          <button class="btn btn-quiet btn-xs">Remove</button>`;
        role.querySelector('select').addEventListener('change', async (e) => {
          try {
            await api(`/api/v1/projects/${state.projectId}/members/${m.userId}`, { method: 'PATCH', body: { role: e.target.value } });
            $('share-msg').textContent = 'Role updated.';
          } catch (err) { $('share-msg').textContent = err.message; }
        });
        role.querySelector('button').addEventListener('click', async () => {
          try {
            await api(`/api/v1/projects/${state.projectId}/members/${m.userId}`, { method: 'DELETE' });
            await loadMembers();
          } catch (err) { $('share-msg').textContent = err.message; }
        });
      }
      list.appendChild(li);
    }
  } catch (err) { $('share-msg').textContent = err.message; }
}

$('btn-invite').addEventListener('click', async () => {
  const mail = $('invite-email').value.trim();
  if (!mail) return;
  try {
    await api(`/api/v1/projects/${state.projectId}/members`, { method: 'POST', body: { email: mail, role: $('invite-role').value } });
    $('invite-email').value = '';
    $('share-msg').textContent = `Added ${mail}.`;
    await loadMembers();
  } catch (err) { $('share-msg').textContent = err.message; }
});

// ── plan and billing ────────────────────────────────────

const QUOTA_NAMES = { PROJECTS: 'Projects', PREVIEWS: 'Live previews', AI_TOKENS_PER_DAY: 'AI tokens today' };

async function refreshPlanPill() {
  try {
    const me = await api('/api/v1/billing/me');
    const tokens = me.usage.find((u) => u.quota === 'AI_TOKENS_PER_DAY');
    const pct = tokens && tokens.limit > 0 ? Math.min(100, Math.round(100 * tokens.used / tokens.limit)) : 0;
    $('btn-plan').innerHTML = `<b>${esc(me.plan.name)}</b><span class="pill-bar"><i style="width:${pct}%"></i></span>`;
    $('btn-plan').hidden = false;
    $('btn-plan').title = tokens ? `${tokens.used.toLocaleString()} of ${tokens.limit.toLocaleString()} AI tokens used today` : '';
    return me;
  } catch { return null; }
}

$('btn-plan').addEventListener('click', openPlans);

async function openPlans() {
  $('plan-msg').textContent = '';
  $('dlg-plan').showModal();
  const [me, plans] = await Promise.all([api('/api/v1/billing/me'), api('/api/v1/billing/plans')]);

  $('usage').innerHTML = me.usage.map((u) => {
    const pct = u.limit > 0 ? Math.min(100, Math.round(100 * u.used / u.limit)) : 0;
    return `<div class="usage-row"><span>${esc(QUOTA_NAMES[u.quota] || u.quota)}</span>
      <span class="bar${pct >= 90 ? ' is-hot' : ''}"><i style="width:${pct}%"></i></span>
      <span class="num">${u.used.toLocaleString()} / ${u.limit < 0 ? '∞' : u.limit.toLocaleString()}</span></div>`;
  }).join('') + (me.subscriptionStatus
    ? `<p class="dlg-sub">${esc(me.plan.name)} · ${esc(me.subscriptionStatus.toLowerCase().replace('_', ' '))}` +
      (me.currentPeriodEnd ? ` · ${me.cancelAtPeriodEnd ? 'ends' : 'renews'} ${new Date(me.currentPeriodEnd).toLocaleDateString()}` : '') + '</p>'
    : '');

  $('plans').innerHTML = plans.map((p) => `
    <div class="plan${p.code === me.plan.code ? ' is-current' : ''}">
      <h3>${esc(p.name)}</h3>
      <div class="price">${p.priceCents ? '$' + (p.priceCents / 100).toFixed(0) + '<small>/mo</small>' : 'Free'}</div>
      <ul>${(p.features?.highlights || []).map((h) => `<li>${esc(h)}</li>`).join('')}</ul>
      ${p.code === me.plan.code ? '<span class="current">Current plan</span>'
        : p.priceCents ? `<button class="btn btn-primary btn-sm" data-plan="${esc(p.code)}">Upgrade</button>` : ''}
    </div>`).join('');
  $('plans').querySelectorAll('[data-plan]').forEach((b) => b.addEventListener('click', () => checkout(b.dataset.plan)));

  $('btn-cancel-plan').hidden = !(me.subscriptionStatus && !me.cancelAtPeriodEnd && me.plan.code !== 'FREE');
  if (me.paymentProvider === 'none') {
    $('plan-msg').textContent = 'Payments are not switched on for this server.';
  }
}

async function checkout(plan) {
  $('plan-msg').textContent = 'Opening checkout…';
  try {
    const c = await api('/api/v1/billing/checkout', { method: 'POST', body: { plan } });
    window.location.href = c.url;
  } catch (err) { $('plan-msg').textContent = err.message; }
}

$('btn-cancel-plan').addEventListener('click', async () => {
  try {
    await api('/api/v1/billing/cancel', { method: 'POST' });
    await openPlans();
    $('plan-msg').textContent = 'Cancelled. You keep the plan until the end of the period you paid for.';
  } catch (err) { $('plan-msg').textContent = err.message; }
});

/** Back from checkout: ?billing=success|cancelled. The webhook, not this, grants the plan. */
function handleBillingReturn() {
  const p = new URLSearchParams(location.search).get('billing');
  if (!p) return;
  history.replaceState(null, '', location.pathname);
  toast(p === 'success' ? 'Payment received - your plan updates in a moment.' : 'Checkout cancelled. Nothing was charged.');
  if (p === 'success') setTimeout(refreshPlanPill, 2500);
}

// ── boot ────────────────────────────────────────────────

if (state.token) {
  openWorkbench().catch(() => signOut());
}
