// Task Management Application - zero-dependency Node.js server
// Features: auth (signup/login/logout), per-user authorization, task CRUD,
// real-time updates over WebSockets (hand-rolled RFC 6455), static frontend.

const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { DatabaseSync } = require('node:sqlite');

const PORT = process.env.PORT || 3000;
const DB_FILE = process.env.DB_FILE || path.join(__dirname, 'data.db');
const PUBLIC_DIR = path.join(__dirname, 'public');
const SESSION_TTL_MS = 7 * 24 * 60 * 60 * 1000;

// ---------- Database ----------
const db = new DatabaseSync(DB_FILE);
db.exec(`
  PRAGMA journal_mode = WAL;
  PRAGMA foreign_keys = ON;
  CREATE TABLE IF NOT EXISTS users (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    name TEXT NOT NULL,
    email TEXT NOT NULL UNIQUE,
    password_hash TEXT NOT NULL,
    created_at TEXT NOT NULL DEFAULT (datetime('now'))
  );
  CREATE TABLE IF NOT EXISTS sessions (
    token TEXT PRIMARY KEY,
    user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    expires_at INTEGER NOT NULL
  );
  CREATE TABLE IF NOT EXISTS categories (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    name TEXT NOT NULL,
    color TEXT NOT NULL DEFAULT '#367D8A',
    created_at TEXT NOT NULL DEFAULT (datetime('now')),
    UNIQUE(user_id, name)
  );
  CREATE TABLE IF NOT EXISTS tasks (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    title TEXT NOT NULL,
    description TEXT NOT NULL DEFAULT '',
    status TEXT NOT NULL DEFAULT 'todo',
    priority TEXT NOT NULL DEFAULT 'medium',
    due_date TEXT,
    category_id INTEGER,
    reminder_at TEXT,
    created_at TEXT NOT NULL DEFAULT (datetime('now')),
    updated_at TEXT NOT NULL DEFAULT (datetime('now'))
  );
  CREATE TABLE IF NOT EXISTS subtasks (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    task_id INTEGER NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
    user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    title TEXT NOT NULL,
    done INTEGER NOT NULL DEFAULT 0,
    created_at TEXT NOT NULL DEFAULT (datetime('now'))
  );
  CREATE TABLE IF NOT EXISTS activity_log (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    task_id INTEGER,
    action TEXT NOT NULL,
    details TEXT NOT NULL DEFAULT '',
    created_at TEXT NOT NULL DEFAULT (datetime('now'))
  );
  CREATE TABLE IF NOT EXISTS password_resets (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    token_hash TEXT NOT NULL,
    expires_at INTEGER NOT NULL,
    used INTEGER NOT NULL DEFAULT 0
  );
  CREATE INDEX IF NOT EXISTS idx_tasks_user ON tasks(user_id);
  CREATE INDEX IF NOT EXISTS idx_tasks_due ON tasks(user_id, due_date);
  CREATE INDEX IF NOT EXISTS idx_subtasks_task ON subtasks(task_id);
  CREATE INDEX IF NOT EXISTS idx_activity_user ON activity_log(user_id, id DESC);
`);
// Upgrade databases created by earlier TaskFlow versions without deleting user data.
for (const [column, type] of [['category_id', 'INTEGER'], ['reminder_at', 'TEXT']]) {
  try { db.exec(`ALTER TABLE tasks ADD COLUMN ${column} ${type}`); } catch (e) { if (!String(e.message).includes('duplicate column')) throw e; }
}

const STATUSES = ['todo', 'in_progress', 'done'];
const PRIORITIES = ['low', 'medium', 'high'];

// ---------- Password hashing (scrypt) ----------
function hashPassword(password) {
  const salt = crypto.randomBytes(16);
  const hash = crypto.scryptSync(password, salt, 64);
  return `${salt.toString('hex')}:${hash.toString('hex')}`;
}
function verifyPassword(password, stored) {
  const [saltHex, hashHex] = stored.split(':');
  const expected = Buffer.from(hashHex, 'hex');
  const actual = crypto.scryptSync(password, Buffer.from(saltHex, 'hex'), 64);
  return expected.length === actual.length && crypto.timingSafeEqual(expected, actual);
}

// ---------- Sessions ----------
function createSession(userId) {
  const token = crypto.randomBytes(32).toString('hex');
  db.prepare('INSERT INTO sessions (token, user_id, expires_at) VALUES (?, ?, ?)')
    .run(token, userId, Date.now() + SESSION_TTL_MS);
  return token;
}
function userFromToken(token) {
  if (!token) return null;
  const row = db.prepare(
    `SELECT u.id, u.name, u.email, s.expires_at FROM sessions s
     JOIN users u ON u.id = s.user_id WHERE s.token = ?`
  ).get(token);
  if (!row) return null;
  if (row.expires_at < Date.now()) {
    db.prepare('DELETE FROM sessions WHERE token = ?').run(token);
    return null;
  }
  return { id: row.id, name: row.name, email: row.email };
}
function bearer(req) {
  const h = req.headers['authorization'] || '';
  return h.startsWith('Bearer ') ? h.slice(7) : null;
}

// ---------- Helpers ----------
function send(res, status, body) {
  const data = JSON.stringify(body);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(data),
    'Cache-Control': 'no-store',
  });
  res.end(data);
}
function readJson(req) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (c) => {
      size += c.length;
      if (size > 100_000) { reject(Object.assign(new Error('Payload too large'), { status: 413 })); req.destroy(); return; }
      chunks.push(c);
    });
    req.on('end', () => {
      if (!chunks.length) return resolve({});
      try { resolve(JSON.parse(Buffer.concat(chunks).toString('utf8'))); }
      catch { reject(Object.assign(new Error('Invalid JSON'), { status: 400 })); }
    });
    req.on('error', reject);
  });
}
const httpError = (status, message) => Object.assign(new Error(message), { status });

function validateTask(input, { partial = false } = {}) {
  const out = {};
  if (!partial || input.title !== undefined) {
    const title = String(input.title ?? '').trim();
    if (!title) throw httpError(400, 'Title is required');
    if (title.length > 200) throw httpError(400, 'Title must be 200 characters or fewer');
    out.title = title;
  }
  if (input.description !== undefined) {
    const d = String(input.description);
    if (d.length > 2000) throw httpError(400, 'Description must be 2000 characters or fewer');
    out.description = d.trim();
  }
  if (input.status !== undefined) {
    if (!STATUSES.includes(input.status)) throw httpError(400, 'Invalid status');
    out.status = input.status;
  }
  if (input.priority !== undefined) {
    if (!PRIORITIES.includes(input.priority)) throw httpError(400, 'Invalid priority');
    out.priority = input.priority;
  }
  if (input.due_date !== undefined) {
    if (input.due_date === null || input.due_date === '') out.due_date = null;
    else if (/^\d{4}-\d{2}-\d{2}$/.test(input.due_date) && !isNaN(Date.parse(input.due_date))) out.due_date = input.due_date;
    else throw httpError(400, 'Invalid due date (use YYYY-MM-DD)');
  }
  if (input.category_id !== undefined) out.category_id = input.category_id === null || input.category_id === '' ? null : Number(input.category_id);
  if (input.reminder_at !== undefined) {
    if (input.reminder_at === null || input.reminder_at === '') out.reminder_at = null;
    else if (!Number.isNaN(Date.parse(input.reminder_at))) out.reminder_at = new Date(input.reminder_at).toISOString();
    else throw httpError(400, 'Invalid reminder date/time');
  }
  return out;
}

// ---------- WebSocket (RFC 6455, server side, text frames only) ----------
const WS_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';
const sockets = new Map(); // userId -> Set<socket>

function wsFrame(opcode, payload) {
  const len = payload.length;
  let header;
  if (len < 126) header = Buffer.from([0x80 | opcode, len]);
  else if (len < 65536) { header = Buffer.alloc(4); header[0] = 0x80 | opcode; header[1] = 126; header.writeUInt16BE(len, 2); }
  else { header = Buffer.alloc(10); header[0] = 0x80 | opcode; header[1] = 127; header.writeBigUInt64BE(BigInt(len), 2); }
  return Buffer.concat([header, payload]);
}
function wsSend(socket, obj) {
  if (socket.destroyed) return;
  socket.write(wsFrame(0x1, Buffer.from(JSON.stringify(obj))));
}
function broadcast(userId, event, exceptClientId) {
  const set = sockets.get(userId);
  if (!set) return;
  for (const s of set) wsSend(s, { ...event, origin: exceptClientId || null });
}
function addSocket(userId, socket) {
  if (!sockets.has(userId)) sockets.set(userId, new Set());
  sockets.get(userId).add(socket);
}
function removeSocket(userId, socket) {
  const set = sockets.get(userId);
  if (!set) return;
  set.delete(socket);
  if (!set.size) sockets.delete(userId);
}

function handleUpgrade(req, socket) {
  const url = new URL(req.url, 'http://localhost');
  const key = req.headers['sec-websocket-key'];
  const origin = req.headers.origin;
  let originAllowed = true;
  try { if (origin && new URL(origin).host !== req.headers.host) originAllowed = false; } catch { originAllowed = false; }
  if (url.pathname !== '/ws' || !key || !originAllowed || (req.headers.upgrade || '').toLowerCase() !== 'websocket') {
    socket.end('HTTP/1.1 400 Bad Request\r\n\r\n');
    return;
  }
  const user = userFromToken(url.searchParams.get('token'));
  if (!user) {
    socket.end('HTTP/1.1 401 Unauthorized\r\n\r\n');
    return;
  }
  const accept = crypto.createHash('sha1').update(key + WS_GUID).digest('base64');
  socket.write(
    'HTTP/1.1 101 Switching Protocols\r\n' +
    'Upgrade: websocket\r\nConnection: Upgrade\r\n' +
    `Sec-WebSocket-Accept: ${accept}\r\n\r\n`
  );
  addSocket(user.id, socket);
  wsSend(socket, { type: 'hello', user });

  let buffer = Buffer.alloc(0);
  let fragments = [];
  const cleanup = () => removeSocket(user.id, socket);
  socket.on('close', cleanup);
  socket.on('error', () => { cleanup(); socket.destroy(); });
  socket.on('data', (chunk) => {
    buffer = Buffer.concat([buffer, chunk]);
    while (buffer.length >= 2) {
      const fin = (buffer[0] & 0x80) !== 0;
      const opcode = buffer[0] & 0x0f;
      const masked = (buffer[1] & 0x80) !== 0;
      if (!masked) { socket.destroy(); return; } // RFC 6455: client frames must be masked
      let len = buffer[1] & 0x7f;
      let offset = 2;
      if (len === 126) { if (buffer.length < 4) return; len = buffer.readUInt16BE(2); offset = 4; }
      else if (len === 127) { if (buffer.length < 10) return; len = Number(buffer.readBigUInt64BE(2)); offset = 10; }
      if (len > 1_000_000) { socket.destroy(); return; }
      const maskLen = masked ? 4 : 0;
      if (buffer.length < offset + maskLen + len) return;
      let payload = buffer.subarray(offset + maskLen, offset + maskLen + len);
      if (masked) {
        const mask = buffer.subarray(offset, offset + 4);
        const unmasked = Buffer.alloc(len);
        for (let i = 0; i < len; i++) unmasked[i] = payload[i] ^ mask[i % 4];
        payload = unmasked;
      }
      buffer = buffer.subarray(offset + maskLen + len);

      if (opcode === 0x8) { socket.end(wsFrame(0x8, Buffer.alloc(0))); return; }          // close
      if (opcode === 0x9) { socket.write(wsFrame(0xA, payload)); continue; }              // ping -> pong
      if (opcode === 0xA) continue;                                                        // pong
      if (opcode === 0x1 || opcode === 0x0) {                                              // text / continuation
        fragments.push(payload);
        if (fin) {
          const text = Buffer.concat(fragments).toString('utf8');
          fragments = [];
          try {
            const msg = JSON.parse(text);
            if (msg.type === 'ping') wsSend(socket, { type: 'pong' });
          } catch { /* ignore malformed client messages */ }
        }
      }
    }
  });
}

// ---------- API routes ----------
async function handleApi(req, res, url) {
  const { pathname } = url;
  const method = req.method;
  const clientId = req.headers['x-client-id'] || null;

  // Public health endpoint for local checks and deployment health probes.
  if (pathname === '/api/health' && method === 'GET') {
    db.prepare('SELECT 1').get();
    return send(res, 200, { status: 'ok', database: 'connected' });
  }

  // Public auth routes
  if (pathname === '/api/signup' && method === 'POST') {
    const body = await readJson(req);
    const name = String(body.name ?? '').trim();
    const email = String(body.email ?? '').trim().toLowerCase();
    const password = String(body.password ?? '');
    if (!name || name.length > 80) throw httpError(400, 'Name is required (max 80 characters)');
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) throw httpError(400, 'Enter a valid email address');
    if (password.length < 8) throw httpError(400, 'Password must be at least 8 characters');
    if (db.prepare('SELECT 1 FROM users WHERE email = ?').get(email)) throw httpError(409, 'An account with this email already exists');
    const info = db.prepare('INSERT INTO users (name, email, password_hash) VALUES (?, ?, ?)')
      .run(name, email, hashPassword(password));
    const userId = Number(info.lastInsertRowid);
    const addCategory = db.prepare('INSERT INTO categories (user_id, name, color) VALUES (?, ?, ?)');
    [['Personal','#6C8CF5'],['Work','#D98B42'],['College','#2CA58D'],['Projects','#9A70D6']].forEach(c => addCategory.run(userId, ...c));
    const token = createSession(userId);
    return send(res, 201, { token, user: { id: userId, name, email } });
  }

  if (pathname === '/api/login' && method === 'POST') {
    const body = await readJson(req);
    const email = String(body.email ?? '').trim().toLowerCase();
    const password = String(body.password ?? '');
    const row = db.prepare('SELECT * FROM users WHERE email = ?').get(email);
    // Always run a hash to keep timing similar whether or not the user exists
    const ok = row ? verifyPassword(password, row.password_hash)
                   : (verifyPassword(password, hashPassword('dummy-password')), false);
    if (!ok) throw httpError(401, 'Invalid email or password');
    const token = createSession(row.id);
    return send(res, 200, { token, user: { id: row.id, name: row.name, email: row.email } });
  }

  if (pathname === '/api/forgot-password' && method === 'POST') {
    const body = await readJson(req);
    const email = String(body.email ?? '').trim().toLowerCase();
    const row = db.prepare('SELECT id FROM users WHERE email = ?').get(email);
    // Never reveal whether an email exists. In development, print a one-time reset URL.
    if (row) {
      const raw = crypto.randomBytes(32).toString('hex');
      const tokenHash = crypto.createHash('sha256').update(raw).digest('hex');
      db.prepare('INSERT INTO password_resets (user_id, token_hash, expires_at) VALUES (?, ?, ?)').run(row.id, tokenHash, Date.now() + 30 * 60 * 1000);
      if (process.env.NODE_ENV !== 'production') console.log(`Password reset (development only): http://localhost:${PORT}/app?reset=${raw}`);
    }
    return send(res, 200, { message: 'If the account exists, password reset instructions will be sent.' });
  }
  if (pathname === '/api/reset-password' && method === 'POST') {
    const body = await readJson(req);
    const raw = String(body.token ?? '');
    const password = String(body.password ?? '');
    if (password.length < 8) throw httpError(400, 'Password must be at least 8 characters');
    const hash = crypto.createHash('sha256').update(raw).digest('hex');
    const reset = db.prepare('SELECT * FROM password_resets WHERE token_hash = ? AND used = 0 AND expires_at > ?').get(hash, Date.now());
    if (!reset) throw httpError(400, 'This reset link is invalid or expired');
    db.prepare('UPDATE users SET password_hash = ? WHERE id = ?').run(hashPassword(password), reset.user_id);
    db.prepare('UPDATE password_resets SET used = 1 WHERE user_id = ?').run(reset.user_id);
    db.prepare('DELETE FROM sessions WHERE user_id = ?').run(reset.user_id);
    return send(res, 200, { message: 'Password changed. Please log in again.' });
  }

  // Everything below requires authentication
  const token = bearer(req);
  const user = userFromToken(token);
  if (!user) throw httpError(401, 'Authentication required');

  if (pathname === '/api/logout' && method === 'POST') {
    db.prepare('DELETE FROM sessions WHERE token = ?').run(token);
    return send(res, 200, { ok: true });
  }
  if (pathname === '/api/me' && method === 'GET') return send(res, 200, { user });
  if (pathname === '/api/profile' && method === 'PUT') {
    const body = await readJson(req);
    const name = String(body.name ?? '').trim();
    const email = String(body.email ?? '').trim().toLowerCase();
    if (!name || name.length > 80) throw httpError(400, 'Name is required (max 80 characters)');
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) throw httpError(400, 'Enter a valid email address');
    const clash = db.prepare('SELECT id FROM users WHERE email = ? AND id <> ?').get(email, user.id);
    if (clash) throw httpError(409, 'That email is already in use');
    db.prepare('UPDATE users SET name = ?, email = ? WHERE id = ?').run(name, email, user.id);
    return send(res, 200, { user: { ...user, name, email } });
  }
  if (pathname === '/api/change-password' && method === 'POST') {
    const body = await readJson(req);
    const current = String(body.current_password ?? '');
    const next = String(body.new_password ?? '');
    const row = db.prepare('SELECT password_hash FROM users WHERE id = ?').get(user.id);
    if (!verifyPassword(current, row.password_hash)) throw httpError(400, 'Current password is incorrect');
    if (next.length < 8) throw httpError(400, 'New password must be at least 8 characters');
    db.prepare('UPDATE users SET password_hash = ? WHERE id = ?').run(hashPassword(next), user.id);
    db.prepare('DELETE FROM sessions WHERE user_id = ? AND token <> ?').run(user.id, token);
    return send(res, 200, { message: 'Password updated successfully' });
  }
  if (pathname === '/api/categories' && method === 'GET') {
    let categories = db.prepare('SELECT * FROM categories WHERE user_id = ? ORDER BY name').all(user.id);
    if (!categories.length) {
      const add = db.prepare('INSERT OR IGNORE INTO categories (user_id, name, color) VALUES (?, ?, ?)');
      [['Personal','#6C8CF5'],['Work','#D98B42'],['College','#2CA58D'],['Projects','#9A70D6']].forEach(c => add.run(user.id, ...c));
      categories = db.prepare('SELECT * FROM categories WHERE user_id = ? ORDER BY name').all(user.id);
    }
    return send(res, 200, { categories });
  }
  if (pathname === '/api/categories' && method === 'POST') {
    const body = await readJson(req); const name = String(body.name ?? '').trim();
    const color = /^#[0-9a-fA-F]{6}$/.test(body.color || '') ? body.color : '#367D8A';
    if (!name || name.length > 40) throw httpError(400, 'Category name is required (max 40 characters)');
    try { const info = db.prepare('INSERT INTO categories (user_id, name, color) VALUES (?, ?, ?)').run(user.id, name, color); return send(res, 201, { category: db.prepare('SELECT * FROM categories WHERE id = ?').get(info.lastInsertRowid) }); }
    catch (e) { if (String(e.message).includes('UNIQUE')) throw httpError(409, 'Category already exists'); throw e; }
  }
  if (pathname === '/api/activity' && method === 'GET') return send(res, 200, { activities: db.prepare('SELECT * FROM activity_log WHERE user_id = ? ORDER BY id DESC LIMIT 100').all(user.id) });

  if (pathname === '/api/tasks' && method === 'GET') {
    const tasks = db.prepare(`SELECT t.*, c.name AS category_name, c.color AS category_color,
      (SELECT COUNT(*) FROM subtasks s WHERE s.task_id = t.id) AS subtask_total,
      (SELECT COUNT(*) FROM subtasks s WHERE s.task_id = t.id AND s.done = 1) AS subtask_done
      FROM tasks t LEFT JOIN categories c ON c.id = t.category_id AND c.user_id = t.user_id
      WHERE t.user_id = ? ORDER BY t.id DESC`).all(user.id);
    return send(res, 200, { tasks });
  }

  if (pathname === '/api/tasks' && method === 'POST') {
    const t = validateTask(await readJson(req));
    if (t.category_id && !db.prepare('SELECT id FROM categories WHERE id = ? AND user_id = ?').get(t.category_id, user.id)) throw httpError(400, 'Invalid category');
    const info = db.prepare('INSERT INTO tasks (user_id, title, description, status, priority, due_date, category_id, reminder_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
      .run(user.id, t.title, t.description ?? '', t.status ?? 'todo', t.priority ?? 'medium', t.due_date ?? null, t.category_id ?? null, t.reminder_at ?? null);
    const task = db.prepare('SELECT * FROM tasks WHERE id = ?').get(info.lastInsertRowid);
    db.prepare('INSERT INTO activity_log (user_id, task_id, action, details) VALUES (?, ?, ?, ?)').run(user.id, task.id, 'created', task.title);
    broadcast(user.id, { type: 'task_created', task }, clientId);
    return send(res, 201, { task });
  }

  const m = pathname.match(/^\/api\/tasks\/(\d+)$/);
  if (m) {
    const id = Number(m[1]);
    // Authorization: a task is only visible/modifiable by its owner. Other users get 404.
    const existing = db.prepare('SELECT * FROM tasks WHERE id = ? AND user_id = ?').get(id, user.id);
    if (!existing) throw httpError(404, 'Task not found');

    if (method === 'GET') return send(res, 200, { task: existing });

    if (method === 'PUT' || method === 'PATCH') {
      const t = validateTask(await readJson(req), { partial: true });
      const merged = { ...existing, ...t };
      if (merged.category_id && !db.prepare('SELECT id FROM categories WHERE id = ? AND user_id = ?').get(merged.category_id, user.id)) throw httpError(400, 'Invalid category');
      db.prepare(`UPDATE tasks SET title = ?, description = ?, status = ?, priority = ?, due_date = ?, category_id = ?, reminder_at = ?, updated_at = datetime('now') WHERE id = ? AND user_id = ?`)
        .run(merged.title, merged.description, merged.status, merged.priority, merged.due_date, merged.category_id ?? null, merged.reminder_at ?? null, id, user.id);
      const task = db.prepare('SELECT * FROM tasks WHERE id = ?').get(id);
      db.prepare('INSERT INTO activity_log (user_id, task_id, action, details) VALUES (?, ?, ?, ?)').run(user.id, id, 'updated', task.title);
      broadcast(user.id, { type: 'task_updated', task }, clientId);
      return send(res, 200, { task });
    }

    if (method === 'DELETE') {
      db.prepare('INSERT INTO activity_log (user_id, task_id, action, details) VALUES (?, ?, ?, ?)').run(user.id, id, 'deleted', existing.title);
      db.prepare('DELETE FROM tasks WHERE id = ? AND user_id = ?').run(id, user.id);
      broadcast(user.id, { type: 'task_deleted', id }, clientId);
      return send(res, 200, { ok: true, id });
    }
  }

  const subtaskMatch = pathname.match(/^\/api\/tasks\/(\d+)\/subtasks$/);
  if (subtaskMatch) {
    const taskId = Number(subtaskMatch[1]);
    if (!db.prepare('SELECT id FROM tasks WHERE id = ? AND user_id = ?').get(taskId, user.id)) throw httpError(404, 'Task not found');
    if (method === 'GET') return send(res, 200, { subtasks: db.prepare('SELECT * FROM subtasks WHERE task_id = ? AND user_id = ? ORDER BY id').all(taskId, user.id) });
    if (method !== 'POST') throw httpError(405, 'Method not allowed');
    const body = await readJson(req); const title = String(body.title ?? '').trim();
    if (!title || title.length > 160) throw httpError(400, 'Subtask title is required (max 160 characters)');
    const info = db.prepare('INSERT INTO subtasks (task_id, user_id, title) VALUES (?, ?, ?)').run(taskId, user.id, title);
    db.prepare('INSERT INTO activity_log (user_id, task_id, action, details) VALUES (?, ?, ?, ?)').run(user.id, taskId, 'subtask added', title);
    return send(res, 201, { subtask: db.prepare('SELECT * FROM subtasks WHERE id = ?').get(info.lastInsertRowid) });
  }
  const subtaskMatch2 = pathname.match(/^\/api\/subtasks\/(\d+)$/);
  if (subtaskMatch2) {
    const sid = Number(subtaskMatch2[1]);
    const sub = db.prepare('SELECT * FROM subtasks WHERE id = ? AND user_id = ?').get(sid, user.id);
    if (!sub) throw httpError(404, 'Subtask not found');
    if (method === 'PATCH') {
      const body = await readJson(req);
      const done = body.done === true || body.done === 1 ? 1 : 0;
      const title = body.title === undefined ? sub.title : String(body.title).trim();
      if (!title || title.length > 160) throw httpError(400, 'Invalid subtask title');
      db.prepare('UPDATE subtasks SET title = ?, done = ? WHERE id = ? AND user_id = ?').run(title, done, sid, user.id);
      return send(res, 200, { subtask: db.prepare('SELECT * FROM subtasks WHERE id = ?').get(sid) });
    }
    if (method === 'DELETE') { db.prepare('DELETE FROM subtasks WHERE id = ? AND user_id = ?').run(sid, user.id); return send(res, 200, { ok: true }); }
  }

  throw httpError(404, 'Not found');
}

// ---------- Static files ----------
const MIME = {
  '.html': 'text/html; charset=utf-8', '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8', '.json': 'application/json',
  '.svg': 'image/svg+xml', '.png': 'image/png', '.ico': 'image/x-icon', '.webp': 'image/webp',
};
function serveStatic(req, res, url) {
  let rel = decodeURIComponent(url.pathname);
  if (rel === '/') rel = '/index.html';
  if (rel === '/app' || rel === '/login') rel = '/app.html';
  const file = path.normalize(path.join(PUBLIC_DIR, rel));
  if (!file.startsWith(PUBLIC_DIR + path.sep)) { res.writeHead(403); return res.end('Forbidden'); }
  fs.readFile(file, (err, data) => {
    if (err) { res.writeHead(404, { 'Content-Type': 'text/plain' }); return res.end('Not found'); }
    res.writeHead(200, { 'Content-Type': MIME[path.extname(file)] || 'application/octet-stream' });
    res.end(data);
  });
}

// ---------- Server ----------
const authAttempts = new Map();
const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://localhost');
  if (req.method === 'POST' && ['/api/login','/api/signup','/api/forgot-password','/api/reset-password'].includes(url.pathname)) {
    const ip = req.socket.remoteAddress || 'unknown'; const now = Date.now();
    const entry = authAttempts.get(ip) || { count: 0, start: now };
    if (now - entry.start > 10 * 60 * 1000) { entry.count = 0; entry.start = now; }
    entry.count++; authAttempts.set(ip, entry);
    if (entry.count > 30) return send(res, 429, { error: 'Too many authentication attempts. Try again in 10 minutes.' });
  }
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
  res.setHeader('Permissions-Policy', 'camera=(), microphone=(), geolocation=()');
  try {
    if (url.pathname.startsWith('/api/')) await handleApi(req, res, url);
    else if (req.method === 'GET' || req.method === 'HEAD') serveStatic(req, res, url);
    else { res.writeHead(405); res.end(); }
  } catch (err) {
    const status = err.status || 500;
    if (status === 500) console.error(err);
    if (!res.headersSent) send(res, status, { error: status === 500 ? 'Internal server error' : err.message });
  }
});
server.on('upgrade', handleUpgrade);

// Clean expired sessions hourly
setInterval(() => db.prepare('DELETE FROM sessions WHERE expires_at < ?').run(Date.now()), 3600_000).unref();
// Keep WebSocket connections alive through proxies
setInterval(() => { for (const set of sockets.values()) for (const s of set) if (!s.destroyed) s.write(wsFrame(0x9, Buffer.alloc(0))); }, 30_000).unref();

if (require.main === module) {
  server.listen(PORT, () => console.log(`Task Manager running at http://localhost:${PORT}`));
}
module.exports = { server };
