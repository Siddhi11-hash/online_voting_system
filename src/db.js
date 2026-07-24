// db.js - connects to Postgres (designed for Neon's free tier, but works with
// any standard Postgres connection string) and creates tables the first time
// the app runs.
//
// This exposes the SAME shape of API the app used to get from better-sqlite3
// (db.prepare(sql).get/.all/.run(...params)) so the rest of the codebase
// didn't need a line-by-line query rewrite - just `await` added in front of
// each call, since Postgres access is inherently asynchronous.

const { Pool } = require('pg');
const bcrypt = require('bcryptjs');

const connectionString = process.env.DATABASE_URL;
if (!connectionString) {
  console.error('Missing DATABASE_URL environment variable. Set it to your Neon/Postgres connection string.');
  process.exit(1);
}

const pool = new Pool({
  connectionString,
  // Neon (and most hosted Postgres) require SSL; a plain local Postgres for
  // testing usually doesn't present a cert, so skip SSL only for localhost.
  ssl: /localhost|127\.0\.0\.1/.test(connectionString) ? false : { rejectUnauthorized: false }
});

// ---------- ?-placeholder compatibility shim ----------
// The app's SQL strings were written for SQLite's "?" placeholders. Postgres
// wants "$1, $2, ...". This converts on the fly so query strings elsewhere
// in the app didn't all need to be rewritten by hand.
function toPgSql(sql) {
  let i = 0;
  return sql.replace(/\?/g, () => `$${++i}`);
}

function makeExecutor(queryFn) {
  return {
    prepare(sql) {
      const pgSql = toPgSql(sql);
      return {
        async get(...params) {
          const res = await queryFn(pgSql, params);
          return res.rows[0];
        },
        async all(...params) {
          const res = await queryFn(pgSql, params);
          return res.rows;
        },
        async run(...params) {
          const res = await queryFn(pgSql, params);
          // Mirrors better-sqlite3's RunResult shape closely enough for this
          // app's needs. lastInsertRowid only works for INSERTs that end in
          // "RETURNING id" - see the classes insert in app.js.
          return { changes: res.rowCount, lastInsertRowid: res.rows[0] ? res.rows[0].id : undefined };
        }
      };
    }
  };
}

const db = makeExecutor((sql, params) => pool.query(sql, params));

// Run a group of queries atomically. Pass an async function that receives a
// `trx` object with the same .prepare(sql).get/.all/.run(...) shape as `db`,
// but bound to a single reserved connection wrapped in BEGIN/COMMIT. If the
// function throws, everything it did is rolled back.
db.transaction = async function transaction(fn) {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const trx = makeExecutor((sql, params) => client.query(sql, params));
    const result = await fn(trx);
    await client.query('COMMIT');
    return result;
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  } finally {
    client.release();
  }
};

// Runs raw, unparameterized SQL (used only for the schema setup below).
// node-postgres executes multi-statement strings like this one via its
// "simple query" protocol, same as a single db.exec() call in the old
// better-sqlite3 version.
db.exec = (sql) => pool.query(sql);

// ---------- Create tables (only runs if they don't already exist) ----------
const schemaReady = (async () => {
  await db.exec(`
    CREATE TABLE IF NOT EXISTS classes (
      id SERIAL PRIMARY KEY,
      name TEXT NOT NULL,
      section TEXT NOT NULL,
      UNIQUE(name, section)
    );

    CREATE TABLE IF NOT EXISTS teachers (
      id SERIAL PRIMARY KEY,
      username TEXT NOT NULL UNIQUE,
      password_hash TEXT NOT NULL,
      full_name TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS students (
      id TEXT PRIMARY KEY,            -- student roll number, used as login id
      full_name TEXT NOT NULL,
      email TEXT,
      password_hash TEXT NOT NULL,
      class_id INTEGER NOT NULL REFERENCES classes(id),
      must_reset_password INTEGER NOT NULL DEFAULT 1 -- forces a password change on first login,
                                                        -- since the initial password was set by a teacher, not the student
    );

    CREATE TABLE IF NOT EXISTS elections (
      id SERIAL PRIMARY KEY,
      class_id INTEGER NOT NULL REFERENCES classes(id),
      title TEXT NOT NULL,
      start_time TEXT NOT NULL,
      end_time TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'PENDING',   -- PENDING, ACTIVE, CLOSED
      result_published INTEGER NOT NULL DEFAULT 0
    );

    CREATE TABLE IF NOT EXISTS candidates (
      id SERIAL PRIMARY KEY,
      election_id INTEGER NOT NULL REFERENCES elections(id),
      student_id TEXT NOT NULL REFERENCES students(id),
      manifesto TEXT,
      UNIQUE(election_id, student_id)
    );

    -- The UNIQUE(student_id, election_id) constraint below is what guarantees,
    -- at the database level, that a student can never vote twice in the same
    -- election - even if a bug in the server code let a duplicate request through.
    CREATE TABLE IF NOT EXISTS votes (
      id SERIAL PRIMARY KEY,
      election_id INTEGER NOT NULL REFERENCES elections(id),
      student_id TEXT NOT NULL REFERENCES students(id),
      candidate_id INTEGER NOT NULL REFERENCES candidates(id),
      voted_at TEXT NOT NULL,
      UNIQUE(student_id, election_id)
    );

    -- Lightweight migration for databases created by an older version -
    -- safe to run every startup, it's a no-op once the column already exists.
    ALTER TABLE students ADD COLUMN IF NOT EXISTS must_reset_password INTEGER NOT NULL DEFAULT 1;
  `);

  // ---------- Seed a default admin (teacher) account the very first time ----------
  const teacherCount = (await db.prepare('SELECT COUNT(*) AS c FROM teachers').get()).c;
  if (Number(teacherCount) === 0) {
    const hash = bcrypt.hashSync('admin123', 10);
    await db.prepare('INSERT INTO teachers (username, password_hash, full_name) VALUES (?, ?, ?)')
      .run('admin', hash, 'Administrator');
    console.log('Created default admin login -> username: admin | password: admin123');
    console.log('(Please change this password or create your own account after first login.)');
  }
})();

// app.js awaits this once before calling app.listen(), so the server never
// starts accepting requests before the tables/seed data exist.
db.ready = schemaReady;

module.exports = db;
