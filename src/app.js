// app.js - the whole web server lives here, organized into sections:
// 1) Login/logout/register   2) Student routes   3) Teacher (admin) routes
// Kept as one file on purpose - easy to read top to bottom, like a real
// student project, instead of splitting into many small framework layers.
//
// NOTE ON ASYNC: the database is Postgres (see src/db.js), so every query is
// asynchronous. Every route handler below is `async` and awaits its queries;
// they're wrapped with the small `ah()` helper further down so a rejected
// promise (e.g. a dropped DB connection) reaches Express's error handler
// instead of silently hanging the request.

require('dotenv').config({ quiet: true });

const express = require('express');
const session = require('express-session');
const bcrypt = require('bcryptjs');
const multer = require('multer');
const db = require('./db');
const { requireStudent, requireTeacher, blockIfPasswordResetPending } = require('./auth');

const app = express();
const PORT = process.env.PORT || 3000;

// Render (and most hosts) sit behind a reverse proxy - this makes
// req.secure / req.ip reflect the real client, not the proxy hop.
app.set('trust proxy', 1);

// CSV uploads are kept in memory (small files - a few thousand rows at most)
// rather than written to disk, since we only need to read them once.
const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 2 * 1024 * 1024 } });

// Wraps an async route handler so a rejected promise (e.g. the DB connection
// drops mid-query) is passed to next(err) instead of crashing the process or
// leaving the request hanging with no response.
const ah = (fn) => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);

// Minimal CSV reader: splits on commas, skips blank lines. Doesn't support
// quoted fields with embedded commas - keep names/manifestos comma-free.
// Row 0 is expected to be the header and is skipped by callers.
function parseCsv(buffer) {
  const text = buffer.toString('utf-8').replace(/^\uFEFF/, '');
  const rows = [];
  let row = [], field = '', quoted = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (ch === '"') {
      if (quoted && text[i + 1] === '"') { field += '"'; i++; }
      else quoted = !quoted;
    } else if (ch === ',' && !quoted) {
      row.push(field.trim()); field = '';
    } else if ((ch === '\n' || ch === '\r') && !quoted) {
      if (ch === '\r' && text[i + 1] === '\n') i++;
      row.push(field.trim()); field = '';
      if (row.some(v => v !== '')) rows.push(row);
      row = [];
    } else field += ch;
  }
  row.push(field.trim());
  if (row.some(v => v !== '')) rows.push(row);
  return rows;
}

// Every student's default password, generated from their own ID, so no
// teacher ever has to invent or type one. Students are ALWAYS required to
// change it on first login (see must_reset_password), so this being
// predictable is not a security problem - it's a one-time bootstrap value.

function normalizeStudentId(value) {
  let id = String(value == null ? '' : value).trim();
  // Excel may export a numeric ID as 22104177.0; preserve the intended ID.
  if (/^\d+\.0+$/.test(id)) id = id.replace(/\.0+$/, '');
  return id;
}

function defaultPasswordFor(studentId) {
  return `${normalizeStudentId(studentId)}@apsit`;
}

// <input type="datetime-local"> submits values like "2026-07-21T09:00" with
// NO timezone information. Handing that raw string to `new Date(...)` is a
// classic source of bugs: depending on the JS engine/environment, a string
// like that can be parsed as either local time or UTC, and if the machine
// running the server has its timezone set differently than the person who
// typed the date, "the election started" and "the server thinks it hasn't
// started yet" can disagree by hours.
//
// The fix is NOT to assume the server's own timezone matches the teacher's -
// on a WSL/cloud/CI box the server is very often UTC while the person using
// the browser is not, and those can silently differ by hours. Instead, the
// browser tells us its real UTC offset (via a hidden field populated by
// `new Date().getTimezoneOffset()` - see the election form), and we use
// THAT offset to convert the naive "YYYY-MM-DDTHH:mm" input into a true UTC
// instant, regardless of what timezone the server process itself runs in.
//
// Date.prototype.getTimezoneOffset() returns (UTC - local) in minutes, so:
//   trueUTCInstant = (the input digits read as if they were UTC) + offsetMinutes
function localDateTimeInputToISOString(value, tzOffsetMinutes) {
  const [datePart, timePart] = value.split('T');
  const [year, month, day] = datePart.split('-').map(Number);
  const [hour, minute] = timePart.split(':').map(Number);
  const offset = Number.isFinite(tzOffsetMinutes) ? tzOffsetMinutes : new Date().getTimezoneOffset();
  const asIfUTC = Date.UTC(year, month - 1, day, hour, minute, 0, 0);
  return new Date(asIfUTC + offset * 60000).toISOString();
}

app.set('view engine', 'ejs');
app.set('views', require('path').join(__dirname, '..', 'views'));
app.use(express.urlencoded({ extended: true }));
app.use(express.static(require('path').join(__dirname, '..', 'public')));

app.use(session({
  secret: process.env.SESSION_SECRET || 'cr-voting-system-secret-key', // set SESSION_SECRET in production (Render env vars)
  resave: false,
  saveUninitialized: false,
  cookie: { maxAge: 1000 * 60 * 60 * 4 } // 4 hour session
}));

// Makes the logged-in user's name/role available in every view without passing it manually every time
app.use((req, res, next) => {
  res.locals.sessionRole = req.session.role || null;
  res.locals.sessionName = req.session.name || null;
  next();
});

// ===========================================================
// 1) LOGIN / LOGOUT / REGISTER
// ===========================================================

app.get('/', (req, res) => {
  if (req.session.role === 'student') {
    return res.redirect('/student');
  }
  if (req.session.role === 'teacher') return res.redirect('/admin');
  res.render('login', { error: req.query.error || null, success: req.query.success || null });
});

app.post('/login/student', ah(async (req, res) => {
  const { studentId, password } = req.body;
  const normalizedId = normalizeStudentId(studentId);
  // lower(id) = lower(...): student IDs are usually numeric, but some are
  // alphanumeric (e.g. "CO1A01"). A student shouldn't get locked out just
  // because they typed it in a different case than it was imported with.
  const student = await db.prepare('SELECT * FROM students WHERE lower(id) = lower(?)').get(normalizedId);

  // Same generic error whether the ID doesn't exist or the password is wrong,
  // so a wrong guess can't be used to find out which student IDs are real.
  if (!student || !bcrypt.compareSync(String(password || '').trim(), student.password_hash)) {
    return res.redirect('/?error=Invalid student ID or password');
  }

  req.session.role = 'student';
  req.session.userId = student.id;
  req.session.name = student.full_name;
  req.session.mustReset = !!student.must_reset_password;
  // NOTE: we deliberately do NOT cache class_id on the session. Every student
  // route below re-reads the student's current class fresh from the database
  // instead, so a stale session can never grant (or deny) voting rights.

  res.redirect('/student');
}));

app.post('/login/teacher', ah(async (req, res) => {
  const { username, password } = req.body;
  const teacher = await db.prepare('SELECT * FROM teachers WHERE lower(username) = lower(?)').get(String(username || '').trim());

  if (!teacher || !bcrypt.compareSync(String(password || '').trim(), teacher.password_hash)) {
    return res.redirect('/?error=Invalid teacher username or password');
  }

  req.session.role = 'teacher';
  req.session.userId = teacher.id;
  req.session.name = teacher.full_name;
  res.redirect('/admin');
}));

app.get('/register', (req, res) => {
  res.render('register', { error: req.query.error || null });
});

app.post('/register/teacher', ah(async (req, res) => {
  const username = String(req.body.username || '').trim();
  const password = String(req.body.password || '').trim();
  const fullName = String(req.body.fullName || '').trim();
  if (!username || !password || !fullName) {
    return res.redirect('/register?error=' + encodeURIComponent('All fields are required'));
  }
  if (password.length < 4) {
    return res.redirect('/register?error=' + encodeURIComponent('Password must be at least 4 characters'));
  }
  if (await db.prepare('SELECT 1 FROM teachers WHERE lower(username) = lower(?)').get(username)) {
    return res.redirect('/register?error=' + encodeURIComponent('That username is already taken'));
  }
  const hash = bcrypt.hashSync(password, 10);
  await db.prepare('INSERT INTO teachers (username, password_hash, full_name) VALUES (?, ?, ?)')
    .run(username, hash, fullName);
  res.redirect('/?success=' + encodeURIComponent('Account created. You can log in now.'));
}));

// Student self-service password recovery.
// The student confirms the ID and email imported by the teacher. The account
// is reset to the standard temporary password (StudentID@apsit), then the
// existing first-login flow forces a private password change.
app.get('/forgot-password', (req, res) => {
  res.render('forgot_password', { error: req.query.error || null, success: req.query.success || null });
});

app.post('/forgot-password', ah(async (req, res) => {
  const studentId = normalizeStudentId(req.body.studentId);
  const email = String(req.body.email || '').trim().toLowerCase();
  if (!studentId || !email) {
    return res.redirect('/forgot-password?error=' + encodeURIComponent('Student ID and registered email are required.'));
  }
  const student = await db.prepare('SELECT * FROM students WHERE lower(id) = lower(?)').get(studentId);
  if (!student || !student.email || student.email.trim().toLowerCase() !== email) {
    return res.redirect('/forgot-password?error=' + encodeURIComponent('The Student ID and email do not match our records.'));
  }
  // Use student.id (the ID's real stored casing), not the typed studentId,
  // so a case-insensitive match still updates the correct row.
  const temporaryPassword = defaultPasswordFor(student.id);
  const hash = bcrypt.hashSync(temporaryPassword, 10);
  await db.prepare('UPDATE students SET password_hash = ?, must_reset_password = 1 WHERE id = ?').run(hash, student.id);
  res.redirect('/forgot-password?success=' + encodeURIComponent(
    `Password reset successfully. Your temporary password is ${temporaryPassword}. Sign in and create a new password.`
  ));
}));

app.get('/logout', (req, res) => {
  req.session.destroy(() => res.redirect('/'));
});

// ===========================================================
// 2) STUDENT ROUTES
// ===========================================================
//
// IMPORTANT: voting eligibility is scoped to CLASS MEMBERSHIP, never to
// candidacy. Every route below fetches the logged-in student's row fresh
// from the database (not from the session) and uses THAT student's
// class_id to find "their" election. Any student who belongs to the class
// an election was created for can view it and vote in it, whether or not
// they are also a candidate. Nothing in this file ever checks "is this
// student also a candidate" as a condition for voting - only for being
// listed as someone to vote FOR.

function getCurrentStudent(req) {
  return db.prepare('SELECT * FROM students WHERE id = ?').get(req.session.userId);
}

// Only requireStudent here (not blockIfPasswordResetPending) - this is the
// one page a student with a pending reset is allowed to reach.
app.get('/student/reset-password', requireStudent, (req, res) => {
  res.render('student_reset_password', { error: req.query.error || null, forced: !!req.session.mustReset });
});

app.post('/student/reset-password', requireStudent, ah(async (req, res) => {
  const newPassword = String(req.body.newPassword || '').trim();
  const confirmPassword = String(req.body.confirmPassword || '').trim();
  if (!newPassword || newPassword.length < 4) {
    return res.redirect('/student/reset-password?error=' + encodeURIComponent('Password must be at least 4 characters'));
  }
  if (newPassword !== confirmPassword) {
    return res.redirect('/student/reset-password?error=' + encodeURIComponent('Passwords do not match'));
  }
  const hash = bcrypt.hashSync(newPassword, 10);
  await db.prepare('UPDATE students SET password_hash = ?, must_reset_password = 0 WHERE id = ?')
    .run(hash, req.session.userId);
  req.session.mustReset = false;
  res.redirect('/student?success=' + encodeURIComponent('Password updated.'));
}));

app.get('/student/profile', requireStudent, blockIfPasswordResetPending, ah(async (req, res) => {
  const student = await db.prepare(
    `SELECT s.*, c.name AS class_name, c.section FROM students s JOIN classes c ON s.class_id = c.id WHERE s.id = ?`
  ).get(req.session.userId);
  res.render('student_profile', { student });
}));

app.get('/student', requireStudent, blockIfPasswordResetPending, ah(async (req, res) => {
  const student = await getCurrentStudent(req);

  const election = await db.prepare(
    `SELECT * FROM elections WHERE class_id = ? AND status = 'ACTIVE' ORDER BY id DESC LIMIT 1`
  ).get(student.class_id);

  // Also check for a closed election with a published result, so students still see it
  const publishedElection = await db.prepare(
    `SELECT * FROM elections WHERE class_id = ? AND result_published = 1 ORDER BY id DESC LIMIT 1`
  ).get(student.class_id);

  let hasVoted = false;
  if (election) {
    hasVoted = !!(await db.prepare('SELECT 1 FROM votes WHERE student_id = ? AND election_id = ?')
      .get(student.id, election.id));
  }

  res.render('student_dashboard', {
    election, publishedElection, hasVoted,
    now: new Date().toISOString(),
    error: req.query.error || null,
    success: req.query.success || null
  });
}));

app.get('/student/vote', requireStudent, blockIfPasswordResetPending, ah(async (req, res) => {
  const student = await getCurrentStudent(req);

  const election = await db.prepare(
    `SELECT * FROM elections WHERE class_id = ? AND status = 'ACTIVE' ORDER BY id DESC LIMIT 1`
  ).get(student.class_id);

  if (!election) return res.redirect('/student');

  const hasVoted = !!(await db.prepare('SELECT 1 FROM votes WHERE student_id = ? AND election_id = ?')
    .get(student.id, election.id));
  if (hasVoted) return res.redirect('/student');

  const withinWindow = new Date() >= new Date(election.start_time) && new Date() <= new Date(election.end_time);
  if (!withinWindow) {
    const now = new Date();
    const notYetStarted = now < new Date(election.start_time);
    const reason = notYetStarted ? "hasn't started yet" : 'has already ended';
    // Deliberately not formatting the start/end time here - doing that on the
    // server would render it in the SERVER's timezone (which may not match
    // the student's own), producing a confusing/wrong-looking time. The
    // dashboard shows the exact window formatted by the student's own
    // browser instead (see student_dashboard.ejs).
    return res.redirect('/student?error=' + encodeURIComponent(
      `Voting window ${reason}. Check the dashboard for the exact start and end time.`
    ));
  }

  // Every student in the class is shown the SAME candidate list and can vote
  // for any of them - there is no filter here based on the viewer's own
  // candidacy status.
  const candidates = await db.prepare(
    `SELECT c.*, s.full_name FROM candidates c JOIN students s ON c.student_id = s.id WHERE c.election_id = ?`
  ).all(election.id);

  res.render('student_vote', { election, candidates });
}));

app.post('/student/vote', requireStudent, blockIfPasswordResetPending, ah(async (req, res) => {
  const student = await getCurrentStudent(req);
  const { electionId, candidateId } = req.body;

  const election = await db.prepare('SELECT * FROM elections WHERE id = ?').get(electionId);
  if (!election) return res.redirect('/student?error=Election not found');

  // Re-check every rule server-side - never trust that the form already validated this.
  // This check is CLASS membership, not candidacy - any student in this class may vote.
  if (election.class_id !== student.class_id) {
    return res.redirect('/student?error=You are not eligible to vote in this election');
  }
  if (election.status !== 'ACTIVE' ||
      new Date() < new Date(election.start_time) ||
      new Date() > new Date(election.end_time)) {
    return res.redirect('/student?error=This election is not currently open for voting');
  }
  const candidate = await db.prepare('SELECT * FROM candidates WHERE id = ? AND election_id = ?')
    .get(candidateId, electionId);
  if (!candidate) {
    return res.redirect('/student?error=Invalid candidate selection');
  }

  try {
    await db.prepare('INSERT INTO votes (election_id, student_id, candidate_id, voted_at) VALUES (?, ?, ?, ?)')
      .run(electionId, student.id, candidateId, new Date().toISOString());
  } catch (err) {
    // UNIQUE(student_id, election_id) tripped -> this is the database's own
    // final safeguard against double voting, even if the checks above were bypassed.
    return res.redirect('/student?error=You have already voted in this election');
  }

  res.redirect('/student?success=Your vote has been recorded. Thank you!');
}));

app.get('/student/results', requireStudent, blockIfPasswordResetPending, ah(async (req, res) => {
  const student = await getCurrentStudent(req);

  const election = await db.prepare(
    `SELECT * FROM elections WHERE class_id = ? AND result_published = 1 ORDER BY id DESC LIMIT 1`
  ).get(student.class_id);

  if (!election) return res.redirect('/student');

  const results = await getVoteCounts(election.id);
  res.render('student_results', { election, results });
}));

// ===========================================================
// 3) TEACHER (ADMIN) ROUTES
// ===========================================================

app.get('/admin', requireTeacher, ah(async (req, res) => {
  const classCount = (await db.prepare('SELECT COUNT(*) AS c FROM classes').get()).c;
  const studentCount = (await db.prepare('SELECT COUNT(*) AS c FROM students').get()).c;
  const electionCount = (await db.prepare('SELECT COUNT(*) AS c FROM elections').get()).c;
  const activeCount = (await db.prepare(`SELECT COUNT(*) AS c FROM elections WHERE status = 'ACTIVE'`).get()).c;
  res.render('admin_dashboard', { classCount, studentCount, electionCount, activeCount });
}));

app.get('/admin/profile', requireTeacher, ah(async (req, res) => {
  const teacher = await db.prepare('SELECT * FROM teachers WHERE id = ?').get(req.session.userId);
  res.render('admin_profile', { teacher, error: req.query.error || null, success: req.query.success || null });
}));

app.post('/admin/change-password', requireTeacher, ah(async (req, res) => {
  const currentPassword = String(req.body.currentPassword || '').trim();
  const newPassword = String(req.body.newPassword || '').trim();
  const confirmPassword = String(req.body.confirmPassword || '').trim();
  const teacher = await db.prepare('SELECT * FROM teachers WHERE id = ?').get(req.session.userId);

  if (!bcrypt.compareSync(currentPassword, teacher.password_hash)) {
    return res.redirect('/admin/profile?error=' + encodeURIComponent('Current password is incorrect'));
  }
  if (!newPassword || newPassword.length < 4) {
    return res.redirect('/admin/profile?error=' + encodeURIComponent('New password must be at least 4 characters'));
  }
  if (newPassword !== confirmPassword) {
    return res.redirect('/admin/profile?error=' + encodeURIComponent('New passwords do not match'));
  }
  const hash = bcrypt.hashSync(newPassword, 10);
  await db.prepare('UPDATE teachers SET password_hash = ? WHERE id = ?').run(hash, req.session.userId);
  res.redirect('/admin/profile?success=' + encodeURIComponent('Password updated.'));
}));

// ---------- Classes ----------

app.get('/admin/classes', requireTeacher, ah(async (req, res) => {
  const classes = await db.prepare('SELECT * FROM classes ORDER BY name, section').all();
  res.render('admin_classes', { classes, error: req.query.error || null });
}));

app.post('/admin/classes/add', requireTeacher, ah(async (req, res) => {
  const { name, section } = req.body;
  if (!name || !section) return res.redirect('/admin/classes?error=Class name and section are required');
  try {
    await db.prepare('INSERT INTO classes (name, section) VALUES (?, ?)').run(name.trim(), section.trim());
  } catch (err) {
    return res.redirect('/admin/classes?error=That class/section already exists');
  }
  res.redirect('/admin/classes');
}));

app.post('/admin/classes/delete/:id', requireTeacher, ah(async (req, res) => {
  try {
    await db.prepare('DELETE FROM classes WHERE id = ?').run(req.params.id);
  } catch (err) {
    return res.redirect('/admin/classes?error=Cannot delete: students or elections still reference this class');
  }
  res.redirect('/admin/classes');
}));

// ---------- Students ----------

app.get('/admin/students', requireTeacher, ah(async (req, res) => {
  const search = req.query.q ? req.query.q.trim() : '';
  let students;
  if (search) {
    students = await db.prepare(
      `SELECT s.*, c.name AS class_name, c.section FROM students s JOIN classes c ON s.class_id = c.id
       WHERE s.id ILIKE ? OR s.full_name ILIKE ? ORDER BY s.id`
    ).all(`%${search}%`, `%${search}%`);
  } else {
    students = await db.prepare(
      `SELECT s.*, c.name AS class_name, c.section FROM students s JOIN classes c ON s.class_id = c.id ORDER BY s.id`
    ).all();
  }
  const classes = await db.prepare('SELECT * FROM classes ORDER BY name, section').all();
  res.render('admin_students', { students, classes, search, error: req.query.error || null, success: req.query.success || null });
}));

// Single place that defines "what makes a valid student row" - used by the
// one-at-a-time form AND both bulk paths below, so nothing can silently
// skip a rule the manual form enforces. Password is always auto-generated
// from the student's own ID (see defaultPasswordFor) - teachers never type
// or choose a student's password.
// `executor` defaults to the plain pooled `db`, but the CSV bulk-upload path
// passes in a transaction handle (`trx`) so every row in one file commits or
// rolls back together.
async function addStudentRow(classId, { studentId, fullName, email }, resetExisting = false, executor = db) {
  studentId = normalizeStudentId(studentId);
  if (!studentId || !fullName) return { ok: false, reason: 'missing required field(s)' };

  const hash = bcrypt.hashSync(defaultPasswordFor(studentId), 10);
  const existing = await executor.prepare('SELECT 1 FROM students WHERE id = ?').get(studentId);

  if (existing) {
    if (!resetExisting) return { ok: false, reason: 'Student ID already exists' };
    await executor.prepare(`UPDATE students
                SET full_name = ?, email = ?, password_hash = ?, class_id = ?, must_reset_password = 1
                WHERE id = ?`)
      .run(fullName.trim(), email ? email.trim() : null, hash, classId, studentId);
    return { ok: true, updated: true };
  }

  await executor.prepare(`INSERT INTO students
              (id, full_name, email, password_hash, class_id, must_reset_password)
              VALUES (?, ?, ?, ?, ?, 1)`)
    .run(studentId, fullName.trim(), email ? email.trim() : null, hash, classId);
  return { ok: true, updated: false };
}

app.post('/admin/students/add', requireTeacher, ah(async (req, res) => {
  const { studentId, fullName, email, classId } = req.body;
  const result = await addStudentRow(classId, { studentId, fullName, email });
  if (!result.ok) return res.redirect('/admin/students?error=' + encodeURIComponent('Could not add student: ' + result.reason));
  res.redirect('/admin/students?success=' + encodeURIComponent(
    `Student added. Default password: ${defaultPasswordFor((studentId || '').trim())}`
  ));
}));

// CSV columns: studentId,fullName,email,className,section
// The class comes from each row itself (so one file can cover several
// classes at once). Every student's password is auto-generated from their
// own ID (studentId@apsit) - there is no password column in the CSV.
app.post('/admin/students/upload', requireTeacher, upload.single('csvFile'), ah(async (req, res) => {
  if (!req.file) return res.redirect('/admin/students?error=' + encodeURIComponent('Please choose a CSV file to upload'));

  const rows = parseCsv(req.file.buffer);
  if (rows.length < 2) return res.redirect('/admin/students?error=' + encodeURIComponent('CSV file has no data rows'));

  // Accept common header variations and any column order.
  const normalize = v => String(v || '').toLowerCase().replace(/[^a-z0-9]/g, '');
  const headers = rows[0].map(normalize);
  const aliases = {
    studentId: ['studentid', 'id', 'studentrollno', 'rollno', 'rollnumber'],
    fullName: ['fullname', 'name', 'studentname'],
    email: ['email', 'emailid', 'studentemail'],
    className: ['classname', 'class', 'course'],
    section: ['section', 'division', 'div']
  };
  const indexOf = key => headers.findIndex(h => aliases[key].includes(h));
  const idx = Object.fromEntries(Object.keys(aliases).map(k => [k, indexOf(k)]));

  if (idx.studentId < 0 || idx.fullName < 0 || idx.className < 0 || idx.section < 0) {
    return res.redirect('/admin/students?error=' + encodeURIComponent(
      'CSV must contain studentId, fullName, className and section columns. Email is optional.'
    ));
  }

  let successCount = 0, classesCreated = 0;
  const skipped = [];

  try {
    await db.transaction(async (trx) => {
      for (let i = 1; i < rows.length; i++) {
        const value = key => idx[key] >= 0 ? String(rows[i][idx[key]] || '').trim() : '';
        const studentId = value('studentId');
        const fullName = value('fullName');
        const email = value('email');
        const className = value('className');
        const section = value('section');

        if (!studentId || !fullName || !className || !section) {
          skipped.push(`Row ${i + 1} (${studentId || '?'}): missing required field(s)`);
          continue;
        }

        let classRow = await trx.prepare(
          'SELECT id FROM classes WHERE lower(trim(name)) = lower(?) AND lower(trim(section)) = lower(?)'
        ).get(className, section);
        if (!classRow) {
          const info = await trx.prepare('INSERT INTO classes (name, section) VALUES (?, ?) RETURNING id').run(className, section);
          classRow = { id: info.lastInsertRowid };
          classesCreated++;
        }

        const result = await addStudentRow(classRow.id, { studentId, fullName, email }, true, trx);
        if (result.ok) successCount++;
        else skipped.push(`Row ${i + 1} (${studentId}): ${result.reason}`);
      }
    });
  } catch (err) {
    console.error('CSV import error:', err);
    return res.redirect('/admin/students?error=' + encodeURIComponent('CSV import failed: ' + err.message));
  }

  const summary = `${successCount} student account${successCount === 1 ? '' : 's'} created. ` +
    `Default password: StudentID@apsit (example: 22104177@apsit). Students must change it after first login.` +
    (classesCreated ? ` ${classesCreated} class${classesCreated === 1 ? '' : 'es'} created.` : '') +
    (skipped.length ? ` ${skipped.length} row${skipped.length === 1 ? '' : 's'} skipped: ${skipped.slice(0, 8).join('; ')}${skipped.length > 8 ? '; ...' : ''}` : '');
  res.redirect('/admin/students?' + (successCount ? 'success=' : 'error=') + encodeURIComponent(summary));
}));

async function deleteStudentById(id, executor = db) {
  await executor.prepare('DELETE FROM votes WHERE student_id = ?').run(id);
  await executor.prepare('DELETE FROM candidates WHERE student_id = ?').run(id);
  await executor.prepare('DELETE FROM students WHERE id = ?').run(id);
}

app.post('/admin/students/reset-password/:id', requireTeacher, ah(async (req, res) => {
  const studentId = normalizeStudentId(req.params.id);
  const student = await db.prepare('SELECT id, full_name FROM students WHERE id = ?').get(studentId);
  if (!student) return res.redirect('/admin/students?error=' + encodeURIComponent('Student not found'));
  const temporaryPassword = defaultPasswordFor(studentId);
  const hash = bcrypt.hashSync(temporaryPassword, 10);
  await db.prepare('UPDATE students SET password_hash = ?, must_reset_password = 1 WHERE id = ?')
    .run(hash, studentId);
  res.redirect('/admin/students?success=' + encodeURIComponent(
    `Password reset for ${student.full_name}. Temporary password: ${temporaryPassword}`
  ));
}));

app.post('/admin/students/delete/:id', requireTeacher, ah(async (req, res) => {
  await deleteStudentById(req.params.id);
  res.redirect('/admin/students');
}));

// Bulk removal: accepts a list of checked student IDs from the students
// table (checkbox per row + "select all"), deletes every one of them in a
// single request instead of clicking delete one at a time.
app.post('/admin/students/bulk-delete', requireTeacher, ah(async (req, res) => {
  let ids = req.body.studentIds;
  if (!ids) return res.redirect('/admin/students?error=No students were selected');
  if (!Array.isArray(ids)) ids = [ids]; // a single checkbox submits as a plain string, not an array

  await db.transaction(async (trx) => {
    for (const id of ids) await deleteStudentById(id, trx);
  });

  res.redirect('/admin/students?success=' + encodeURIComponent(`${ids.length} student${ids.length === 1 ? '' : 's'} deleted.`));
}));

// ---------- Elections ----------

app.get('/admin/elections', requireTeacher, ah(async (req, res) => {
  const elections = await db.prepare(
    `SELECT e.*, c.name AS class_name, c.section FROM elections e JOIN classes c ON e.class_id = c.id ORDER BY e.id DESC`
  ).all();
  const classes = await db.prepare('SELECT * FROM classes ORDER BY name, section').all();
  res.render('admin_elections', { elections, classes, error: req.query.error || null, success: req.query.success || null });
}));

app.post('/admin/elections/add', requireTeacher, ah(async (req, res) => {
  const { classId, title, startTime, endTime, tzOffsetMinutes } = req.body;
  if (!classId || !title || !startTime || !endTime) {
    return res.redirect('/admin/elections?error=All fields are required');
  }

  const offset = Number.parseInt(tzOffsetMinutes, 10); // may be NaN if JS was disabled - the helper falls back safely

  let startISO, endISO;
  try {
    startISO = localDateTimeInputToISOString(startTime, offset);
    endISO = localDateTimeInputToISOString(endTime, offset);
  } catch (e) {
    return res.redirect('/admin/elections?error=Invalid date/time format');
  }

  if (new Date(endISO) <= new Date(startISO)) {
    return res.redirect('/admin/elections?error=End time must be after start time');
  }
  const openElection = await db.prepare(
    `SELECT 1 FROM elections WHERE class_id = ? AND status IN ('PENDING','ACTIVE')`
  ).get(classId);
  if (openElection) {
    return res.redirect('/admin/elections?error=This class already has a pending or active election');
  }
  await db.prepare('INSERT INTO elections (class_id, title, start_time, end_time) VALUES (?, ?, ?, ?)')
    .run(classId, title.trim(), startISO, endISO);
  res.redirect('/admin/elections');
}));

app.post('/admin/elections/activate/:id', requireTeacher, ah(async (req, res) => {
  await db.prepare(`UPDATE elections SET status = 'ACTIVE' WHERE id = ?`).run(req.params.id);
  res.redirect('/admin/elections');
}));

app.post('/admin/elections/close/:id', requireTeacher, ah(async (req, res) => {
  await db.prepare(`UPDATE elections SET status = 'CLOSED' WHERE id = ?`).run(req.params.id);
  res.redirect('/admin/elections');
}));

app.post('/admin/elections/publish/:id', requireTeacher, ah(async (req, res) => {
  const election = await db.prepare('SELECT * FROM elections WHERE id = ?').get(req.params.id);
  if (!election || election.status !== 'CLOSED') {
    return res.redirect('/admin/elections?error=Only a closed election can have its result published');
  }
  await db.prepare('UPDATE elections SET result_published = 1 WHERE id = ?').run(req.params.id);
  res.redirect('/admin/elections?success=Result published - students can now view it');
}));

// ---------- Candidates ----------

app.get('/admin/candidates', requireTeacher, ah(async (req, res) => {
  const elections = await db.prepare(
    `SELECT e.*, c.name AS class_name, c.section FROM elections e JOIN classes c ON e.class_id = c.id ORDER BY e.id DESC`
  ).all();

  let selectedElectionId = req.query.electionId ? Number(req.query.electionId) : (elections[0] ? elections[0].id : null);
  let candidates = [];
  let selectedElection = null;
  if (selectedElectionId) {
    selectedElection = await db.prepare('SELECT * FROM elections WHERE id = ?').get(selectedElectionId);
    candidates = await db.prepare(
      `SELECT c.*, s.full_name FROM candidates c JOIN students s ON c.student_id = s.id WHERE c.election_id = ?`
    ).all(selectedElectionId);
  }

  res.render('admin_candidates', { elections, selectedElectionId, selectedElection, candidates, error: req.query.error || null, success: req.query.success || null });
}));

// Same idea as addStudentRow() above - one function defines "what makes a
// valid candidate row", reused by the single form and the bulk CSV upload.
async function registerCandidateRow(electionId, { studentId, manifesto }) {
  const election = await db.prepare('SELECT * FROM elections WHERE id = ?').get(electionId);
  if (!election) return { ok: false, reason: 'election not found' };
  if (!studentId) return { ok: false, reason: 'missing student ID' };

  const student = await db.prepare('SELECT * FROM students WHERE id = ?').get(studentId);
  if (!student) return { ok: false, reason: 'student not found' };
  if (student.class_id !== election.class_id) {
    return { ok: false, reason: 'student does not belong to this election\'s class' };
  }
  if (await db.prepare('SELECT 1 FROM candidates WHERE election_id = ? AND student_id = ?').get(electionId, studentId)) {
    return { ok: false, reason: 'already registered as a candidate in this election' };
  }

  await db.prepare('INSERT INTO candidates (election_id, student_id, manifesto) VALUES (?, ?, ?)')
    .run(electionId, studentId, manifesto ? manifesto.trim() : null);
  return { ok: true };
}

app.post('/admin/candidates/add', requireTeacher, ah(async (req, res) => {
  const { electionId, studentId, manifesto } = req.body;
  const result = await registerCandidateRow(electionId, { studentId, manifesto });
  if (!result.ok) return res.redirect(`/admin/candidates?electionId=${electionId}&error=${encodeURIComponent('Could not register candidate: ' + result.reason)}`);
  res.redirect(`/admin/candidates?electionId=${electionId}`);
}));

app.post('/admin/candidates/upload', requireTeacher, upload.single('csvFile'), ah(async (req, res) => {
  const electionId = req.body.electionId;
  if (!req.file) return res.redirect(`/admin/candidates?electionId=${electionId}&error=Please choose a CSV file to upload`);

  const rows = parseCsv(req.file.buffer);
  if (rows.length < 2) return res.redirect(`/admin/candidates?electionId=${electionId}&error=CSV file has no data rows`);

  let successCount = 0;
  const skipped = [];
  for (let i = 1; i < rows.length; i++) {
    const [studentId, manifesto] = rows[i];
    const result = await registerCandidateRow(electionId, { studentId, manifesto });
    if (result.ok) successCount++;
    else skipped.push(`Row ${i + 1} (${studentId || '?'}): ${result.reason}`);
  }

  const summary = `${successCount} row${successCount === 1 ? '' : 's'} added.` +
    (skipped.length ? ` ${skipped.length} skipped - ${skipped.join('; ')}` : '');
  const param = successCount > 0 ? 'success' : 'error';
  res.redirect(`/admin/candidates?electionId=${electionId}&${param}=${encodeURIComponent(summary)}`);
}));

app.post('/admin/candidates/delete/:id', requireTeacher, ah(async (req, res) => {
  const candidate = await db.prepare('SELECT * FROM candidates WHERE id = ?').get(req.params.id);
  await db.prepare('DELETE FROM votes WHERE candidate_id = ?').run(req.params.id);
  await db.prepare('DELETE FROM candidates WHERE id = ?').run(req.params.id);
  res.redirect(`/admin/candidates?electionId=${candidate ? candidate.election_id : ''}`);
}));

// ---------- Results & Participation ----------

app.get('/admin/results', requireTeacher, ah(async (req, res) => {
  const elections = await db.prepare(
    `SELECT e.*, c.name AS class_name, c.section FROM elections e JOIN classes c ON e.class_id = c.id ORDER BY e.id DESC`
  ).all();

  let selectedElectionId = req.query.electionId ? Number(req.query.electionId) : (elections[0] ? elections[0].id : null);
  let results = [];
  let participation = 0;
  let votedStudentIds = [];
  let selectedElection = null;

  if (selectedElectionId) {
    selectedElection = await db.prepare('SELECT * FROM elections WHERE id = ?').get(selectedElectionId);
    results = await getVoteCounts(selectedElectionId);
    participation = (await db.prepare('SELECT COUNT(*) AS c FROM votes WHERE election_id = ?').get(selectedElectionId)).c;
    // Participation only ever exposes WHO voted - never joined to WHICH candidate they chose.
    votedStudentIds = (await db.prepare('SELECT student_id FROM votes WHERE election_id = ?').all(selectedElectionId)).map(r => r.student_id);
  }

  res.render('admin_results', { elections, selectedElectionId, selectedElection, results, participation, votedStudentIds });
}));

async function getVoteCounts(electionId) {
  const rows = await db.prepare(`
    SELECT c.id AS candidate_id, c.student_id, s.full_name, c.manifesto,
           COUNT(v.id) AS vote_count
    FROM candidates c
    JOIN students s ON c.student_id = s.id
    LEFT JOIN votes v ON v.candidate_id = c.id
    WHERE c.election_id = ?
    GROUP BY c.id, c.student_id, s.full_name, c.manifesto
    ORDER BY vote_count DESC
  `).all(electionId);
  // Postgres returns COUNT() as a string (it's technically a bigint, to avoid
  // precision loss on huge counts) - convert it to a real number so the
  // views can safely use === comparisons (winner badge, singular "vote").
  return rows.map(r => ({ ...r, vote_count: Number(r.vote_count) }));
}

// ---------- Error handler ----------
// Catches anything ah() forwarded via next(err) - a DB hiccup shows a plain
// error page instead of the request hanging with no response.
app.use((err, req, res, next) => {
  console.error('Unhandled error:', err);
  res.status(500).send('Something went wrong on our end. Please try again in a moment.');
});

(async () => {
  await db.ready;
  app.listen(PORT, () => {
    console.log(`CR Voting web app running at http://localhost:${PORT}`);
  });
})();
