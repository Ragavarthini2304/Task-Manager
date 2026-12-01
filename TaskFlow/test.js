// End-to-end test: run with `npm test` (uses a temporary database)
const os = require('node:os');
const path = require('node:path');
const fs = require('node:fs');
const assert = require('node:assert/strict');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'tm-test-'));
process.env.DB_FILE = path.join(tmp, 'test.db');
const { server } = require('./server');

let base, wsBase, passed = 0;
const ok = (name) => { passed++; console.log('  ✓ ' + name); };

async function call(p, { method = 'GET', body, token, clientId } = {}) {
  const headers = {};
  if (body) headers['Content-Type'] = 'application/json';
  if (token) headers['Authorization'] = 'Bearer ' + token;
  if (clientId) headers['X-Client-Id'] = clientId;
  const res = await fetch(base + p, { method, headers, body: body && JSON.stringify(body) });
  return { status: res.status, data: await res.json().catch(() => ({})) };
}

function openWs(token) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(`${wsBase}/ws?token=${token}`);
    const events = [];
    const waiters = [];
    ws.onmessage = (e) => {
      const m = JSON.parse(e.data);
      events.push(m);
      waiters.splice(0).forEach((w) => w());
    };
    ws.onerror = reject;
    ws.onopen = () => resolve({
      ws, events,
      next: async (type) => {
        const deadline = Date.now() + 3000;
        for (;;) {
          const i = events.findIndex((m) => m.type === type);
          if (i >= 0) return events.splice(i, 1)[0];
          if (Date.now() > deadline) throw new Error('Timed out waiting for ' + type);
          await new Promise((r) => { waiters.push(r); setTimeout(r, 100); });
        }
      },
    });
  });
}

(async () => {
  await new Promise((r) => server.listen(0, r));
  const port = server.address().port;
  base = `http://localhost:${port}`;
  wsBase = `ws://localhost:${port}`;
  console.log('Running tests on port ' + port);

  // --- Static frontend
  const page = await fetch(base + '/');
  assert.equal(page.status, 200);
  assert.match(await page.text(), /TaskFlow/);
  ok('serves frontend');
  const appPage = await fetch(base + '/app');
  assert.equal(appPage.status, 200);
  assert.match(await appPage.text(), /auth-view/);
  ok('serves login/dashboard page at /app');
  for (const f of ['/script.js', '/style.css']) assert.equal((await fetch(base + f)).status, 200);
  ok('serves theme, landing and app assets');
  const trav = await fetch(base + '/%2e%2e/server.js');
  assert.notEqual(trav.status, 200);
  ok('blocks path traversal');

  // --- Auth
  let r = await call('/api/tasks');
  assert.equal(r.status, 401);
  ok('tasks require authentication (401)');

  r = await call('/api/signup', { method: 'POST', body: { name: 'Alice', email: 'alice@example.com', password: 'short' } });
  assert.equal(r.status, 400);
  ok('rejects short password');

  r = await call('/api/signup', { method: 'POST', body: { name: 'Alice', email: 'alice@example.com', password: 'password123' } });
  assert.equal(r.status, 201);
  const alice = r.data.token;
  assert.ok(alice && r.data.user.email === 'alice@example.com');
  ok('signup works');

  r = await call('/api/signup', { method: 'POST', body: { name: 'Alice 2', email: 'ALICE@example.com', password: 'password123' } });
  assert.equal(r.status, 409);
  ok('duplicate email rejected (case-insensitive)');

  r = await call('/api/login', { method: 'POST', body: { email: 'alice@example.com', password: 'wrong-password' } });
  assert.equal(r.status, 401);
  ok('wrong password rejected');

  r = await call('/api/login', { method: 'POST', body: { email: 'alice@example.com', password: 'password123' } });
  assert.equal(r.status, 200);
  const aliceLogin = r.data.token;
  ok('login works');

  r = await call('/api/me', { token: aliceLogin });
  assert.equal(r.data.user.name, 'Alice');
  ok('/api/me returns current user');

  r = await call('/api/signup', { method: 'POST', body: { name: 'Bob', email: 'bob@example.com', password: 'password456' } });
  const bob = r.data.token;

  // --- CRUD
  r = await call('/api/tasks', { method: 'POST', token: alice, body: { title: '   ' } });
  assert.equal(r.status, 400);
  ok('empty title rejected');

  r = await call('/api/tasks', { method: 'POST', token: alice, body: { title: 'Bad', priority: 'urgent' } });
  assert.equal(r.status, 400);
  ok('invalid priority rejected');

  r = await call('/api/tasks', { method: 'POST', token: alice, body: { title: 'Write report', description: 'Q4 numbers', priority: 'high', due_date: '2026-12-05' } });
  assert.equal(r.status, 201);
  const task = r.data.task;
  assert.equal(task.status, 'todo');
  assert.equal(task.priority, 'high');
  ok('create task');

  r = await call('/api/tasks', { token: alice });
  assert.equal(r.data.tasks.length, 1);
  ok('list tasks');

  // --- Authorization
  r = await call('/api/tasks', { token: bob });
  assert.equal(r.data.tasks.length, 0);
  ok("other users don't see Alice's tasks");
  r = await call(`/api/tasks/${task.id}`, { token: bob });
  assert.equal(r.status, 404);
  r = await call(`/api/tasks/${task.id}`, { method: 'PUT', token: bob, body: { title: 'hacked' } });
  assert.equal(r.status, 404);
  r = await call(`/api/tasks/${task.id}`, { method: 'DELETE', token: bob });
  assert.equal(r.status, 404);
  ok("other users can't read, edit or delete Alice's task");

  // --- Real-time
  const a1 = await openWs(alice);
  const a2 = await openWs(aliceLogin);
  const b1 = await openWs(bob);
  await a1.next('hello'); await a2.next('hello'); await b1.next('hello');
  ok('websocket connects with valid token');

  const bad = await new Promise((resolve) => {
    const ws = new WebSocket(`${wsBase}/ws?token=nope`);
    ws.onerror = () => resolve('rejected');
    ws.onopen = () => resolve('accepted');
  });
  assert.equal(bad, 'rejected');
  ok('websocket rejects invalid token');

  r = await call(`/api/tasks/${task.id}`, { method: 'PUT', token: alice, clientId: 'tab-1', body: { status: 'in_progress' } });
  assert.equal(r.status, 200);
  assert.equal(r.data.task.status, 'in_progress');
  assert.equal(r.data.task.title, 'Write report'); // partial update keeps other fields
  ok('update task (partial)');

  const ev = await a2.next('task_updated');
  assert.equal(ev.task.status, 'in_progress');
  assert.equal(ev.origin, 'tab-1');
  ok("live update reaches Alice's other connection");
  await new Promise((r) => setTimeout(r, 200));
  assert.equal(b1.events.filter((m) => m.type !== 'hello').length, 0);
  ok("live update does NOT leak to Bob");

  r = await call('/api/tasks', { method: 'POST', token: alice, body: { title: 'Second task' } });
  const ev2 = await a1.next('task_created');
  assert.equal(ev2.task.title, 'Second task');
  ok('live create event');

  r = await call(`/api/tasks/${task.id}`, { method: 'DELETE', token: alice });
  assert.equal(r.status, 200);
  const ev3 = await a2.next('task_deleted');
  assert.equal(ev3.id, task.id);
  ok('delete task + live delete event');

  r = await call(`/api/tasks/${task.id}`, { token: alice });
  assert.equal(r.status, 404);
  ok('deleted task is gone');

  // --- Logout invalidates token
  r = await call('/api/logout', { method: 'POST', token: aliceLogin });
  assert.equal(r.status, 200);
  r = await call('/api/me', { token: aliceLogin });
  assert.equal(r.status, 401);
  ok('logout invalidates the token');

  [a1, a2, b1].forEach((c) => c.ws.close());
  console.log(`\nAll ${passed} checks passed.`);
  server.close();
  fs.rmSync(tmp, { recursive: true, force: true });
  process.exit(0);
})().catch((e) => {
  console.error('\nFAILED:', e);
  process.exit(1);
});
