import { openDb } from './logger.js';

// Read-only tool: only needs the DB path, not the bot's secrets.
const dbPath = process.env.LOG_DB_PATH || './data/coding-bot.db';

// --- tiny flag parser: --key value, and bare --detail/--json ---
const BOOL = new Set(['detail', 'json']);
const args = {};
for (let i = 2; i < process.argv.length; i++) {
  const a = process.argv[i];
  if (!a.startsWith('--')) continue;
  const key = a.slice(2);
  if (BOOL.has(key)) { args[key] = true; continue; }
  args[key] = process.argv[++i];
}

// --since accepts 30m / 2h / 1d relative, or a raw ISO string.
function sinceToIso(s) {
  if (!s) return null;
  const m = s.match(/^(\d+)([mhd])$/);
  if (!m) return s; // assume ISO
  const ms = { m: 60_000, h: 3_600_000, d: 86_400_000 }[m[2]] * Number(m[1]);
  return new Date(Date.now() - ms).toISOString();
}

const where = [];
const params = [];
const ref = args.ticket || args.ref;
if (ref) { where.push('ref = ?'); params.push(ref); }
if (args.repo) { where.push('repo = ?'); params.push(args.repo); }
if (args.level) { where.push('level = ?'); params.push(args.level); }
if (args.phase) { where.push('phase = ?'); params.push(args.phase); }
if (args.run) { where.push('run_id = ?'); params.push(args.run); }
const since = sinceToIso(args.since);
if (since) { where.push('ts >= ?'); params.push(since); }

const limit = Number(args.limit || 50);
const sql =
  `SELECT ts, level, ref, repo, phase, message, detail FROM events` +
  (where.length ? ` WHERE ${where.join(' AND ')}` : '') +
  ` ORDER BY id DESC LIMIT ${limit}`;

const db = openDb(dbPath);
const rows = db.prepare(sql).all(...params).reverse(); // oldest-first for reading

if (args.json) {
  console.log(JSON.stringify(rows, null, 2));
} else if (!rows.length) {
  console.log('no matching events');
} else {
  for (const r of rows) {
    console.log(
      `${r.ts}  ${r.level.toUpperCase().padEnd(5)}  ${(r.ref || '-').padEnd(10)}  ` +
      `${(r.repo || '-').padEnd(12)}  ${(r.phase || '').padEnd(8)}  ${r.message}`,
    );
    if (args.detail && r.detail && r.detail !== '{}') console.log(`    ${r.detail}`);
  }
}
