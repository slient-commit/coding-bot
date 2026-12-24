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
    CREATE TABLE IF NOT EXISTS handled_reviews (ref TEXT PRIMARY KEY, last_review_id INTEGER);
  `);
  return db;
}

// verbosity tiers: 1 low, 2 medium, 3 high.
export function createLogger(dbPath, { consoleLevel = 1, activityLevel = 1 } = {}) {
  const db = openDb(dbPath);
  const insert = db.prepare(
    `INSERT INTO events (ts, run_id, source, ref, repo, phase, level, message, detail)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  );

  // One logger per processing cycle; groups all its rows under a shared run_id.
  function startRun({ source, ref }) {
    const runId = randomUUID();

    // Emit an event to each sink it clears: warn/error/fatal always pass (bypass verbosity).
    function emit(verbosity, phase, message, detail = null, level = 'info', repo = null) {
      const important = level !== 'info';
      const toDb = verbosity <= activityLevel || important;
      const toConsole = verbosity <= consoleLevel || important;
      if (!toDb && !toConsole) return;
      const ts = new Date().toISOString();
      if (toDb) insert.run(ts, runId, source, ref, repo, phase, level, message, clip(detail));
      if (toConsole) {
        const tag = repo ? `${ref}/${repo}` : ref;
        let line = `${ts} ${level.toUpperCase()} ${tag} ${phase}: ${message}`;
        if (consoleLevel >= 3 && detail) line += ` ${clip(detail)}`;
        console.log(line);
      }
    }

    const log = (phase, message, detail, level = 'info', repo = null) =>
      emit(1, phase, message, detail, level, repo);

    return {
      runId,
      log, // low verbosity (phase boundaries) — unchanged signature
      step: (phase, message, detail = null, repo = null) => emit(2, phase, message, detail, 'info', repo),
      trace: (phase, message, detail = null, repo = null) => emit(3, phase, message, detail, 'info', repo),
      warn: (phase, message, detail, repo) => emit(1, phase, message, detail, 'warn', repo),
      error: (phase, err, repo) =>
        emit(1, phase, err?.message || String(err), { error: err?.stack || String(err) }, 'error', repo),
    };
  }

  // Highest PR-review id already reworked for a ticket (0 if none) — dedup for the review trigger.
  const getReviewStmt = db.prepare('SELECT last_review_id AS id FROM handled_reviews WHERE ref = ?');
  const setReviewStmt = db.prepare(
    'INSERT INTO handled_reviews (ref, last_review_id) VALUES (?, ?) ' +
    'ON CONFLICT(ref) DO UPDATE SET last_review_id = excluded.last_review_id');
  const getHandledReview = ref => getReviewStmt.get(ref)?.id ?? 0;
  const setHandledReview = (ref, id) => setReviewStmt.run(ref, id);

  return { db, startRun, getHandledReview, setHandledReview };
}

export { clip };
