/* TaskFlow – all front-end JavaScript in one file.
   Used by both pages; each section only runs on the page it belongs to.
     1. Theme toggle   (home page + app page)
     2. Home page      (menu, "Open dashboard" buttons)
     3. App page       (login/signup, tasks, live updates)  */

/* ===== 1. Light / dark theme toggle =====
   The starting theme is set by a tiny inline script in each page's <head> so there is no flash. */
(function () {
  var root = document.documentElement;

  function apply(theme) {
    root.dataset.theme = theme;
    document.querySelectorAll('[data-theme-toggle]').forEach(function (btn) {
      var next = theme === 'dark' ? 'light' : 'dark';
      btn.setAttribute('aria-label', 'Switch to ' + next + ' theme');
      btn.setAttribute('title', 'Switch to ' + next + ' theme');
    });
  }

  document.addEventListener('click', function (e) {
    var btn = e.target.closest('[data-theme-toggle]');
    if (!btn) return;
    var next = root.dataset.theme === 'dark' ? 'light' : 'dark';
    try { localStorage.setItem('tm_theme', next); } catch (err) { /* private mode */ }
    apply(next);
  });

  apply(root.dataset.theme || 'light');
})();

/* ===== 2. Home page ===== */
(function () {
  if (!document.getElementById('nav-links')) return; // not the home page
  // If the visitor is already logged in, point the buttons at the dashboard.
  var loggedIn = false;
  try { loggedIn = !!localStorage.getItem('tm_token'); } catch (e) { /* ignore */ }
  if (loggedIn) {
    document.querySelectorAll('[data-guest]').forEach(function (el) { el.classList.add('hidden'); });
    document.querySelectorAll('[data-member]').forEach(function (el) { el.classList.remove('hidden'); });
  }

  // Highlight the nav link of the section in view and close the mobile menu on click.
  var links = document.querySelectorAll('.nav-links a');
  links.forEach(function (a) {
    a.addEventListener('click', function () { document.getElementById('nav-links').classList.remove('open'); });
  });
  var toggle = document.getElementById('menu-toggle');
  if (toggle) toggle.addEventListener('click', function () {
    document.getElementById('nav-links').classList.toggle('open');
  });
  document.getElementById('year').textContent = new Date().getFullYear();
})();

/* ===== 3. App page: login, tasks, real-time ===== */
(() => {
  'use strict';
  if (!document.getElementById('app-view')) return; // not the app page

  const $ = (id) => document.getElementById(id);
  const CLIENT_ID = Math.random().toString(36).slice(2);
  const LABELS = { todo: 'To do', in_progress: 'In progress', done: 'Done' };
  const PRIORITY_RANK = { high: 0, medium: 1, low: 2 };

  const state = {
    token: localStorage.getItem('tm_token'),
    user: null,
    tasks: [],
    filter: 'all',
    search: '',
    sort: 'newest',
    mode: 'login',
    editingId: null,
    ws: null,
    wsRetry: 0,
    wsTimer: null,
  };

  // ---------- API ----------
  async function api(path, { method = 'GET', body } = {}) {
    const headers = { 'X-Client-Id': CLIENT_ID };
    if (body) headers['Content-Type'] = 'application/json';
    if (state.token) headers['Authorization'] = 'Bearer ' + state.token;
    const res = await fetch(path, { method, headers, body: body ? JSON.stringify(body) : undefined });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      if (res.status === 401 && state.token && !path.startsWith('/api/login') && !path.startsWith('/api/signup')) {
        clearSession();
        showAuth();
      }
      throw new Error(data.error || 'Something went wrong');
    }
    return data;
  }

  // ---------- Toasts ----------
  function toast(msg, isError = false) {
    const el = document.createElement('div');
    el.className = 'toast' + (isError ? ' error' : '');
    el.textContent = msg;
    $('toasts').appendChild(el);
    setTimeout(() => el.remove(), 3200);
  }

  // ---------- Session / views ----------
  function clearSession() {
    state.token = null; state.user = null; state.tasks = [];
    localStorage.removeItem('tm_token');
    closeSocket();
  }
  function showAuth() {
    $('app-view').classList.add('hidden');
    $('auth-view').classList.remove('hidden');
  }
  function showApp() {
    $('auth-view').classList.add('hidden');
    $('app-view').classList.remove('hidden');
    $('user-name').textContent = state.user.name;
    $('hero-name').textContent = state.user.name.split(' ')[0];
  }
  function setMode(mode) {
    state.mode = mode;
    const signup = mode === 'signup';
    $('name-field').classList.toggle('hidden', !signup);
    $('auth-title').textContent = signup ? 'Create your account' : 'Welcome back';
    $('auth-sub').textContent = signup ? 'Sign up to start tracking tasks.' : 'Log in to manage your tasks.';
    $('auth-submit').textContent = signup ? 'Sign up' : 'Log in';
    $('auth-switch-text').textContent = signup ? 'Already have an account?' : 'New here?';
    $('auth-switch').textContent = signup ? 'Log in' : 'Create an account';
    $('password').autocomplete = signup ? 'new-password' : 'current-password';
    $('auth-error').textContent = '';
  }

  $('auth-switch').addEventListener('click', (e) => { e.preventDefault(); setMode(state.mode === 'login' ? 'signup' : 'login'); });

  $('auth-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    const btn = $('auth-submit');
    $('auth-error').textContent = '';
    const email = $('email').value.trim();
    const password = $('password').value;
    if (!email || !password) { $('auth-error').textContent = 'Email and password are required'; return; }
    btn.disabled = true;
    try {
      const body = { email, password };
      if (state.mode === 'signup') body.name = $('name').value;
      const data = await api(state.mode === 'signup' ? '/api/signup' : '/api/login', { method: 'POST', body });
      state.token = data.token; state.user = data.user;
      localStorage.setItem('tm_token', data.token);
      $('auth-form').reset();
      await enterApp();
    } catch (err) {
      $('auth-error').textContent = err.message;
    } finally {
      btn.disabled = false;
    }
  });

  $('logout').addEventListener('click', async () => {
    try { await api('/api/logout', { method: 'POST' }); } catch { /* ignore */ }
    clearSession();
    setMode('login');
    showAuth();
  });

  async function enterApp() {
    showApp();
    await loadTasks();
    connectSocket();
  }

  // ---------- Tasks ----------
  async function loadTasks() {
    const { tasks } = await api('/api/tasks');
    state.tasks = tasks;
    render();
  }

  function upsert(task) {
    const i = state.tasks.findIndex((t) => t.id === task.id);
    if (i >= 0) state.tasks[i] = task; else state.tasks.unshift(task);
  }

  const todayStr = () => {
    const d = new Date();
    return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
  };
  const isOverdue = (t) => t.due_date && t.status !== 'done' && t.due_date < todayStr();
  const fmtDate = (s) => new Date(s + 'T00:00:00').toLocaleDateString(undefined, { day: 'numeric', month: 'short', year: 'numeric' });

  function visibleTasks() {
    const q = state.search.trim().toLowerCase();
    let list = state.tasks.filter((t) =>
      (state.filter === 'all' || t.status === state.filter) &&
      (!q || t.title.toLowerCase().includes(q) || t.description.toLowerCase().includes(q)));
    if (state.sort === 'due') {
      list.sort((a, b) => (a.due_date || '9999') .localeCompare(b.due_date || '9999') || b.id - a.id);
    } else if (state.sort === 'priority') {
      list.sort((a, b) => PRIORITY_RANK[a.priority] - PRIORITY_RANK[b.priority] || b.id - a.id);
    } else list.sort((a, b) => b.id - a.id);
    return list;
  }

  function el(tag, props = {}, ...children) {
    const node = document.createElement(tag);
    for (const [k, v] of Object.entries(props)) {
      if (k === 'class') node.className = v;
      else if (k.startsWith('on')) node.addEventListener(k.slice(2), v);
      else node.setAttribute(k, v);
    }
    for (const c of children) if (c != null) node.append(c);
    return node;
  }

  function renderStats() {
    const count = (s) => state.tasks.filter((t) => t.status === s).length;
    const overdue = state.tasks.filter(isOverdue).length;
    const stats = [
      ['Total', state.tasks.length, ''], ['In progress', count('in_progress'), ''],
      ['Done', count('done'), ''], ['Overdue', overdue, 'overdue'],
    ];
    $('stats').replaceChildren(...stats.map(([label, n, cls]) =>
      el('div', { class: 'stat ' + cls }, el('b', {}, String(n)), el('span', {}, label))));
  }

  function taskCard(t) {
    const statusSelect = el('select', { 'aria-label': 'Change status', onchange: (e) => patchTask(t.id, { status: e.target.value }) },
      ...Object.entries(LABELS).map(([v, l]) => {
        const o = el('option', { value: v }, l);
        if (v === t.status) o.selected = true;
        return o;
      }));
    const meta = el('div', { class: 'meta' },
      el('span', { class: 'badge ' + t.priority }, t.priority[0].toUpperCase() + t.priority.slice(1) + ' priority'),
      t.due_date
        ? el('span', { class: 'due' + (isOverdue(t) ? ' overdue' : '') }, (isOverdue(t) ? 'Overdue · ' : 'Due ') + fmtDate(t.due_date))
        : null);
    return el('article', { class: 'task ' + t.status },
      el('div', { class: 'task-head' }, el('h3', { class: 'task-title' }, t.title)),
      t.description ? el('p', { class: 'task-desc' }, t.description) : null,
      meta,
      el('div', { class: 'actions' },
        statusSelect,
        el('span', { class: 'spacer' }),
        el('button', { class: 'btn ghost small', onclick: () => openDialog(t) }, 'Edit'),
        el('button', { class: 'btn ghost small danger', onclick: () => removeTask(t) }, 'Delete')));
  }

  function render() {
    renderStats();
    const list = visibleTasks();
    $('task-list').replaceChildren(...list.map(taskCard));
    const empty = $('empty');
    empty.classList.toggle('hidden', list.length > 0);
    if (!list.length) {
      empty.textContent = state.tasks.length ? 'No tasks match your filters.' : 'No tasks yet. Click “+ New task” to add your first one.';
    }
  }

  async function patchTask(id, changes) {
    try {
      const { task } = await api('/api/tasks/' + id, { method: 'PUT', body: changes });
      upsert(task); render();
    } catch (err) { toast(err.message, true); render(); }
  }

  async function removeTask(t) {
    if (!confirm(`Delete “${t.title}”? This cannot be undone.`)) return;
    try {
      await api('/api/tasks/' + t.id, { method: 'DELETE' });
      state.tasks = state.tasks.filter((x) => x.id !== t.id);
      render(); toast('Task deleted');
    } catch (err) { toast(err.message, true); }
  }

  // ---------- Dialog ----------
  const dialog = $('task-dialog');
  function openDialog(task) {
    state.editingId = task ? task.id : null;
    $('dialog-title').textContent = task ? 'Edit task' : 'New task';
    $('t-title').value = task ? task.title : '';
    $('t-desc').value = task ? task.description : '';
    $('t-status').value = task ? task.status : 'todo';
    $('t-priority').value = task ? task.priority : 'medium';
    $('t-due').value = task && task.due_date ? task.due_date : '';
    $('task-error').textContent = '';
    dialog.showModal();
    $('t-title').focus();
  }
  $('new-task').addEventListener('click', () => openDialog(null));
  $('cancel-task').addEventListener('click', () => dialog.close());

  $('task-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    const title = $('t-title').value.trim();
    if (!title) { $('task-error').textContent = 'Title is required'; return; }
    const body = {
      title, description: $('t-desc').value, status: $('t-status').value,
      priority: $('t-priority').value, due_date: $('t-due').value || null,
    };
    const btn = $('save-task');
    btn.disabled = true;
    try {
      const editing = state.editingId != null;
      const { task } = await api(editing ? '/api/tasks/' + state.editingId : '/api/tasks', { method: editing ? 'PUT' : 'POST', body });
      upsert(task); render(); dialog.close();
      toast(editing ? 'Task updated' : 'Task created');
    } catch (err) {
      $('task-error').textContent = err.message;
    } finally { btn.disabled = false; }
  });

  // ---------- Filters ----------
  $('tabs').addEventListener('click', (e) => {
    const tab = e.target.closest('.tab');
    if (!tab) return;
    state.filter = tab.dataset.filter;
    document.querySelectorAll('.tab').forEach((t) => t.classList.toggle('active', t === tab));
    render();
  });
  $('search').addEventListener('input', (e) => { state.search = e.target.value; render(); });
  $('sort').addEventListener('change', (e) => { state.sort = e.target.value; render(); });

  // ---------- WebSocket (real-time sync across tabs/devices) ----------
  function setLive(on) {
    $('live').classList.toggle('on', on);
    $('live').querySelector('span').textContent = on ? 'Live' : 'Offline';
  }
  function closeSocket() {
    clearTimeout(state.wsTimer);
    if (state.ws) { state.ws.onclose = null; state.ws.close(); state.ws = null; }
    setLive(false);
  }
  function connectSocket() {
    if (!state.token) return;
    closeSocket();
    const proto = location.protocol === 'https:' ? 'wss' : 'ws';
    const ws = new WebSocket(`${proto}://${location.host}/ws?token=${encodeURIComponent(state.token)}`);
    state.ws = ws;
    ws.onopen = () => { state.wsRetry = 0; setLive(true); };
    ws.onmessage = (ev) => {
      let msg; try { msg = JSON.parse(ev.data); } catch { return; }
      if (msg.origin === CLIENT_ID) return; // we already applied our own change
      if (msg.type === 'task_created' || msg.type === 'task_updated') { upsert(msg.task); render(); toast('Tasks updated from another device'); }
      else if (msg.type === 'task_deleted') { state.tasks = state.tasks.filter((t) => t.id !== msg.id); render(); toast('Tasks updated from another device'); }
    };
    ws.onclose = () => {
      setLive(false);
      if (!state.token) return;
      const delay = Math.min(1000 * 2 ** state.wsRetry++, 15000);
      state.wsTimer = setTimeout(async () => {
        try { await loadTasks(); } catch { /* auth failure handled in api() */ }
        connectSocket();
      }, delay);
    };
  }
  setInterval(() => { if (state.ws && state.ws.readyState === 1) state.ws.send(JSON.stringify({ type: 'ping' })); }, 25000);

  // ---------- Boot ----------
  (async function init() {
    setMode(new URLSearchParams(location.search).get('mode') === 'signup' ? 'signup' : 'login');
    if (!state.token) return showAuth();
    try {
      const { user } = await api('/api/me');
      state.user = user;
      await enterApp();
    } catch { clearSession(); showAuth(); }
  })();
})();
