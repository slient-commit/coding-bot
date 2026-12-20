import { DatabaseSync } from 'node:sqlite';
import { randomUUID } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';

const CLIP = 2048; // keep output tails small; full transcripts are out of scope

// Truncate any string in a detail blob so one bad test log can't bloat the DB.
function clip(detail) {
  if (!detail) return null;
  const out = {};
  for (const [k, v] of Object.entries(detail)) {
    out[k] = typeof v === 'string' && v.length > CLIP ? v.slice(-CLIP) : v;
  }
  return JSON.stringify(out);
}

// Open (and create) the events DB. WAL so the read-only web view never blocks the writer.
export function openDb(path) {
  if (path !== ':memory:') mkdirSync(dirname(path), { recursive: true });
  const db = new DatabaseSync(path);
  db.exec('PRAGMA journal_mode=WAL');
  db.exec(`
    CREATE TABLE IF NOT EXISTS events (
      id      INTEGER PRIMARY KEY,
      ts      TEXT NOT NULL,
      run_id  TEXT,
      source  TEXT,
      ref     TEXT,
      repo    TEXT,
      phase   TEXT,
      level   TEXT,
      message TEXT,
      detail  TEXT
    );
    CREATE INDEX IF NOT EXISTS idx_events_ref  ON events(ref);
    CREATE INDEX IF NOT EXISTS idx_events_repo ON events(repo);
    CREATE INDEX IF NOT EXISTS idx_events_ts   ON events(ts);
  `);
  return db;
}

export function createLogger(dbPath) {
  const db = openDb(dbPath);
  const insert = db.prepare(
    `INSERT INTO events (ts, run_id, source, ref, repo, phase, level, message, detail)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  );

  // One logger per processing cycle; groups all its rows under a shared run_id.
  function startRun({ source, ref }) {
    const runId = randomUUID();

    function log(phase, message, detail = null, level = 'info', repo = null) {
      const ts = new Date().toISOString();
      insert.run(ts, runId, source, ref, repo, phase, level, message, clip(detail));
      // Mirror to stdout so journald stays useful for live tailing.
      const tag = repo ? `${ref}/${repo}` : ref;
      console.log(`${ts} ${level.toUpperCase()} ${tag} ${phase}: ${message}`);
    }

    return {
      runId,
      log,
      warn: (phase, message, detail, repo) => log(phase, message, detail, 'warn', repo),
      error: (phase, err, repo) =>
        log(phase, err?.message || String(err), { error: err?.stack || String(err) }, 'error', repo),
    };
  }

  // Has this ticket already been completed? (success logs a 'done' phase and leaves it in WIP).
  const completedStmt = db.prepare("SELECT 1 FROM events WHERE ref = ? AND phase = 'done' LIMIT 1");
  const hasCompleted = ref => completedStmt.get(ref) !== undefined;

  return { db, startRun, hasCompleted };
}

export { clip };
