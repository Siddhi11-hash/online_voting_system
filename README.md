# CR Online Voting System (Web Version)

A simple, fully functional web application for running Class Representative (CR)
elections — built for students and teachers.

## Tech Stack
- Node.js + Express (backend & routing)
- PostgreSQL via `pg` (works with any Postgres host - built and tested against [Neon](https://neon.tech)'s free tier)
- EJS (server-rendered HTML templates)
- Plain CSS (no frontend framework, no build step)
- bcryptjs (password hashing)
- express-session (login sessions)

This is intentionally a classic multi-page web app (forms + page reloads),
not a single-page React app — easier to read, run, and explain.

## Running It Locally

### 1. Install Node.js
You need Node.js 18+ installed. Check with:
```bash
node -v
```

### 2. Get a Postgres database
The app needs a Postgres connection string. The free way to get one:
1. Create a free account at [neon.tech](https://neon.tech) and a new project.
2. On the project dashboard, click **Connect** and copy the connection
   string (starts with `postgresql://...?sslmode=require`).

(Any other Postgres - a local install, Supabase, Railway, etc. - also works;
just put its connection string in the next step.)

### 3. Install dependencies & configure
From the project folder:
```bash
npm install
cp .env.example .env
```
Open `.env` and paste your connection string into `DATABASE_URL`. Also set
`SESSION_SECRET` to any long random string (the command to generate one is
in the comment right above it in `.env.example`).

### 4. Start the server
```bash
npm start
```
You'll see:
```
Created default admin login -> username: admin | password: admin123
CR Voting web app running at http://localhost:3000
```
(The default admin account and all tables are created automatically the
very first time you run it against a fresh database — nothing to configure
by hand beyond the connection string above.)

### 5. Open it in your browser
Go to **http://localhost:3000**

## Deploying for Free (Neon + Render)

This app is a single, ordinary Express server (server-rendered pages, not a
separate frontend/backend split), so it deploys as **one service**.

**1. Database - Neon**
Same as local setup above: create a free Neon project and copy its
connection string. This is your persistent database; nothing else needs
to store data, so this is the only place your students/elections/votes
data actually lives.

**2. App - Render**
1. Push this project to a GitHub repo.
2. On [render.com](https://render.com), **New +** → **Web Service** → connect
   your repo.
3. Settings:
   - **Build Command**: `npm install`
   - **Start Command**: `npm start`
   - **Instance Type**: Free
4. Under **Environment**, add:
   - `DATABASE_URL` = your Neon connection string
   - `SESSION_SECRET` = a long random string (don't reuse the local one)
5. Deploy. Render gives you a URL like `https://your-app.onrender.com` -
   that's the whole site, admin and student pages both.

**Free-tier things worth knowing:**
- Render's free web services spin down after ~15 minutes with no traffic,
  and the next request wakes it back up (takes maybe 30-60 seconds). That's
  fine for a class election tool - it just means the first visitor after a
  quiet period waits a bit.
- Because the server restarts on that wake-up (and on every redeploy),
  logged-in sessions are lost when it does - people just log in again. Votes,
  students, and elections aren't affected; only sessions are in-memory.
- Neon's free tier is a proper persistent database, so your data is safe
  across Render restarts/redeploys.

## How to Use It

**Register as an admin** (optional): click "New admin? Create an account"
on the login page, or use the built-in default account — **`admin` /
`admin123`** — which always stays available regardless of who else
registers.

**As Teacher**:
1. **Classes** tab → add a class (e.g. "BSc Computer Science - Year 3", Section "A")
2. **Students** tab → add students one at a time, *or* upload a CSV of many
   at once, possibly spanning several classes in one file (template link is
   right on the page). CSV format:
   ```
   studentId,fullName,email,className,section
   CS3A001,Aarav Sharma,aarav@example.com,BSc Computer Science - Year 3,A
   CS3B001,Sneha Iyer,sneha@example.com,BSc Computer Science - Year 3,B
   ```
   Each row is assigned to **the class named in that row**, not a single
   class picked for the whole file — and if that class doesn't exist yet,
   it's **created automatically** from the row, so you can bulk-upload
   students across many classes in one go without pre-creating each class
   by hand first. There's no password column and no password field to fill
   in anywhere — **every student's password is generated automatically as
   their Student ID + `@apsit`** (e.g. `CS3A001@apsit`), and every student
   is **required to set their own password the first time they log in**,
   so the auto-generated one is never used beyond that first login.
3. Select any number of students with the checkboxes and click **Delete
   Selected** to remove several at once, or delete one row at a time.
4. **Elections** tab → create an election for a class, then click **Activate**
   (the current time must fall between the start and end time you set —
   this is now computed the same way your browser shows it, so "the
   election has started" and "the server thinks it's open" always agree)
5. **Candidates** tab → register students as candidates one at a time, *or*
   upload a CSV. CSV format:
   ```
   studentId,manifesto
   CS3A001,I will organize weekly doubt sessions
   ```
   Every uploaded candidate must already exist as a student **in the same
   class the election was created for** — rows that don't match are skipped
   and reported back to you; the rest still go through.
6. Log out and log back in as one of those students to vote
7. Back as teacher: **Close** the election, then **Publish Result**
8. **Results** tab → view vote counts and who participated
9. **Profile** tab → view your account, and change your own password anytime

**As Student**: log in with your ID and `<yourId>@apsit` as the password.
The very first time you log in, you'll be required to set your own password
before you can do anything else — the auto-generated one only ever works
once. After that, you'll only ever see an election if one is currently
active for **your class**, and you can cast exactly one vote in it — every
student in your class can vote, whether or not they're one of the
candidates; only candidacy determines who appears *on* the ballot, never
who's allowed to vote. Both class membership and the one-vote rule are
checked server-side (never trusting the session alone) and the one-vote
rule is additionally backed by a `UNIQUE(student_id, election_id)`
constraint in the database, so it holds even if two requests race each
other. Use **Profile** to see your details, or **Change Password** anytime
after your first login.

## Project Structure
```
cr-voting-web/
├── package.json
├── .env.example         copy to .env for local dev (DATABASE_URL, SESSION_SECRET)
├── src/
│   ├── app.js        all routes (login, student, teacher)
│   ├── db.js          Postgres connection + table creation
│   └── auth.js        login-check middleware
├── views/              EJS page templates
└── public/style.css    styling
```

## Key Design Points (useful for explaining this project)

**Duplicate-vote prevention** happens at two levels:
- In code: before inserting a vote, the server checks if that student already
  has a row in `votes` for this election.
- In the database: the `votes` table has `UNIQUE(student_id, election_id)`,
  so even if two requests race each other, the second insert is rejected
  by Postgres itself, not just by application logic.

**Transactions**: bulk operations that touch multiple rows - CSV student
import and bulk delete - run inside `db.transaction(async (trx) => { ... })`,
so each either fully succeeds or leaves no trace (single-row actions like
casting one vote don't need an explicit transaction; a single INSERT is
already atomic).

**Vote privacy**: the teacher can see *who participated* (a plain list of
student IDs) and *how many votes each candidate got* (an aggregated
`GROUP BY` count) — but no query anywhere in this codebase joins an
individual student to the candidate they picked.

**Password security**: passwords are hashed with bcrypt before being stored;
the app never stores or compares plain-text passwords.

**Class-scoped elections, never candidate-scoped**: every student route
(`/student`, `/student/vote`, `/student/results`) re-reads the logged-in
student's row fresh from the database and uses *that* row's `class_id` to
find "their" election — it is never cached on the session, and it is never
compared against candidacy. Voting eligibility is 100% about which class a
student belongs to; being listed as a candidate only controls who appears
*on* the ballot, never who is allowed to cast a vote.

**Timezone-safe voting windows**: `<input type="datetime-local">` submits a
string with no timezone info (e.g. `2026-07-22T10:47`). Earlier versions of
this app assumed the server's own system timezone matched the person typing
the date - which broke in exactly the way you'd expect on environments like
WSL, where the Node process often runs in UTC while the person using the
browser is in IST or another zone, silently shifting every election's
window by hours. The fix doesn't guess the server's timezone at all: the
election form captures the browser's real offset with
`new Date().getTimezoneOffset()` into a hidden field, and
`localDateTimeInputToISOString()` in `src/app.js` uses *that* value to
convert the typed date into a true UTC instant. Every stored time is then
an unambiguous absolute instant, so "is voting open right now" is always
consistent with what the teacher actually scheduled, regardless of what
timezone the server itself happens to run in.

**Timezone-safe display, too**: dates are never formatted on the server
(`toLocaleString()` there would render in the *server's* timezone, which
can be wrong or even behave inconsistently depending on how Node was
built). Instead, every date is sent to the browser as a raw ISO string in a
`data-iso` attribute, and a small shared script in `views/partials/footer.ejs`
formats it client-side with the viewer's own browser - so a teacher in one
timezone and a student in another each see election times correctly
converted to their own local time.

**Auto-generated student passwords**: every student's initial password is
`<their Student ID>@apsit` — computed the same way for both the one-at-a-time
form and CSV bulk upload (`defaultPasswordFor()`), so there's nothing for a
teacher to type, remember, or mistype. Combined with the forced reset below,
that starting password is only ever usable for exactly one login.

**Forced password reset**: every student account starts with
`must_reset_password = 1`, whether created one-at-a-time or via CSV. The
`blockIfPasswordResetPending` middleware redirects a student with that flag
set to `/student/reset-password` before they can reach the dashboard, vote,
or view results — it's the only student page reachable until they set their
own password, at which point the flag flips to `0`. Both students and
teachers can also change their password anytime afterward from their
**Profile** page.

**Per-row class assignment with auto-creation in bulk upload**: the student
CSV includes `className,section` per row, looked up against the existing
`classes` table independently for each row — so one file can onboard
students across many classes at once. If a row's class doesn't exist yet,
it's created automatically rather than skipping the row, since requiring
every class to be pre-created by hand would defeat the point of a bulk
upload. A row is only skipped for a real data problem (duplicate student ID,
missing required field) — never for referencing a not-yet-existing class.

**Bulk upload reuses single-row validation**: `addStudentRow()` and
`registerCandidateRow()` in `src/app.js` are the single source of truth for
"what makes a valid student/candidate" — both the one-at-a-time form and the
CSV bulk upload call the exact same function per row, so bulk upload can't
skip a rule the manual form enforces. Bad rows (duplicate ID, wrong class,
missing field) are skipped and reported individually; valid rows in the
same file still go through.

**Bulk delete**: the Students page has a checkbox per row plus "select all",
posting a list of IDs to `/admin/students/bulk-delete`, which deletes every
selected student (and their votes/candidacy records) inside a single
transaction rather than one request per student.

**Access control**: `requireStudent` / `requireTeacher` middleware in
`src/auth.js` blocks a logged-in student from reaching any `/admin/*` route,
and vice versa.

## Notes
- The database lives in Postgres (Neon or otherwise) at whatever
  `DATABASE_URL` points to - there's no local database file anymore. To
  reset everything, drop and recreate the tables (or just use a fresh Neon
  project/database) and restart the server; it recreates the schema and
  default admin automatically.
- **If you're upgrading from an older, SQLite-based copy of this project**,
  this version doesn't read `database/database.sqlite` at all anymore - set
  `DATABASE_URL` to a Postgres connection string and start fresh; old SQLite
  data isn't migrated automatically.
- Sessions are stored in memory. That's fine for this app's scale (a single
  Render instance, not multiple servers sharing load) - the only downside is
  that a server restart (e.g. Render's free tier spinning down after
  inactivity) logs everyone out, which just means logging back in.
