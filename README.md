# TaskFlow – Task Management Application

A full-stack task manager with user authentication, per-user authorization, task CRUD, real-time updates over WebSockets, and a responsive UI for web and mobile.

**No dependencies and no `npm install`.** It needs only Node.js 22.5 or newer (it uses Node's built-in `node:sqlite`, `http`, and `crypto`).

## Run it

```bash
npm start
# open http://localhost:3000
```

Set `PORT` or `DB_FILE` as environment variables to change the port or the database location. Run `npm test` for the end-to-end test suite (24 checks, uses a temporary database).

## Features (mapped to the task requirements)

| Requirement | Implementation |
|---|---|
| User authentication & authorization | Signup/login/logout. Passwords are hashed with scrypt and a per-user salt. Sessions use random 256-bit tokens that expire after 7 days. Every task belongs to one user, and other users get 404 for anything that isn't theirs. |
| CRUD operations for tasks | Create, read, update and delete tasks with title, description, status (To do / In progress / Done), priority and due date. All input is validated server-side. |
| Real-time updates (optional) | WebSocket server (RFC 6455, written by hand) at `/ws`. Changes made in one tab or device appear instantly in your others. The "Live" indicator shows the connection state, and the client reconnects automatically. |
| Responsive design | Mobile-first CSS grid layout, light and dark mode, touch-friendly controls. |

Extras: search, status filter tabs, sort (newest / due date / priority), overdue highlighting, and a stats bar.

## API

All routes except signup and login need the header `Authorization: Bearer <token>`.

| Method | Route | Purpose |
|---|---|---|
| POST | `/api/signup` | `{name, email, password}` → `{token, user}` |
| POST | `/api/login` | `{email, password}` → `{token, user}` |
| POST | `/api/logout` | Invalidate the current token |
| GET | `/api/me` | Current user |
| GET | `/api/tasks` | List your tasks |
| POST | `/api/tasks` | Create a task |
| GET/PUT/DELETE | `/api/tasks/:id` | Read, update (partial updates OK) or delete |

WebSocket: `ws://host/ws?token=<token>` pushes `task_created`, `task_updated` and `task_deleted` events for your own tasks only.

## Project structure

```
server.js        HTTP server, REST API, auth, WebSocket, SQLite
public/          index.html, style.css, app.js (frontend)
test.js          End-to-end tests
data.db          Created on first run
```

## Deploying

Any host that runs Node 22.5+ and keeps a writable disk works (Render, Railway, Fly.io, a VPS). Put it behind HTTPS in production. The client automatically switches to `wss://` when served over HTTPS.
