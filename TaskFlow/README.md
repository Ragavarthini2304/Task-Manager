# TaskFlow — Full-stack Task Management Application

TaskFlow is an enhanced, responsive task manager built on the original project architecture. It uses Node.js built-in HTTP, SQLite (`node:sqlite`), the built-in crypto module and a small WebSocket implementation. It does not require Express or third-party runtime packages.

## Requirements
- Node.js 22.5 or newer (Node 24 LTS/current is suitable)
- npm (bundled with Node)

## Run locally
```bash
npm install
npm run dev
```
Open `http://localhost:3000`. The SQLite database `data.db` is created automatically. No XAMPP or MySQL is required.

For production:
```bash
npm start
```
Set `PORT` and `DB_FILE` environment variables as required. Use a persistent disk for SQLite and serve the app behind HTTPS. Set `NODE_ENV=production` in production.

## Features
### Accounts and security
- Signup, login and logout
- Passwords hashed with per-user salts using Node.js scrypt
- Random 256-bit session tokens with a seven-day expiry
- Per-user task/category/subtask authorization; other users receive 404 for records they do not own
- Input validation and parameterized SQLite queries
- Authentication endpoint rate limiting
- Change password and password reset token workflow

### Task productivity
- Create, read, update and delete tasks
- Description, status, priority, category, due date and reminder time
- Search, status/priority filters and sorting
- Dashboard totals, weekly completion visualization, focus list and upcoming deadlines
- Monthly calendar with tasks shown on due dates
- Subtasks with completion tracking
- Activity timeline
- Browser deadline notifications (permission required)
- CSV export and print-to-PDF report
- Profile name/email update and password change
- Light/dark theme and responsive mobile layout
- WebSocket live updates across authenticated sessions

## Password reset note
The app intentionally does not pretend to send email. In development (`NODE_ENV` is not `production`), the server prints a one-time reset URL to the terminal after a matching email is submitted. The URL expires after 30 minutes. For a public deployment, connect a trusted email delivery provider before enabling password reset; do not expose reset tokens in production logs.

## Database and migration
`data.db` is created automatically. On startup, the server creates categories, subtasks, activity and password-reset tables, and safely adds the `category_id` and `reminder_at` columns to an older TaskFlow `tasks` table. Existing users and tasks are retained. Default categories are created when a user first loads categories.

## API summary
Public:
- `POST /api/signup` — `{name,email,password}`
- `POST /api/login` — `{email,password}`
- `POST /api/forgot-password` — `{email}`
- `POST /api/reset-password` — `{token,password}`

Authenticated (`Authorization: Bearer <token>`):
- `POST /api/logout`, `GET /api/me`, `PUT /api/profile`, `POST /api/change-password`
- `GET/POST /api/categories`
- `GET/POST /api/tasks`, `GET/PUT/PATCH/DELETE /api/tasks/:id`
- `GET/POST /api/tasks/:id/subtasks`, `PATCH/DELETE /api/subtasks/:id`
- `GET /api/activity`

WebSocket: `/ws?token=<session-token>` broadcasts task changes only to that user's connected sessions.

## Project structure
```
server.js          Node HTTP server, REST API, SQLite schema/migrations, auth, WebSocket
public/index.html  Landing page
public/app.html    Auth and workspace UI
public/style.css   Responsive design and themes
public/script.js   Frontend logic
 test.js           Existing end-to-end regression suite
 data.db           Created automatically at first run
```

## Tests
```bash
npm test
```
The included regression tests cover static files, signup/login, authorization, CRUD and WebSocket isolation. Additional manual checks are recommended for calendar, categories, subtasks, profile, reset flow, reminders and exports.
