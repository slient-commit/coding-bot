import assert from 'node:assert/strict';
import { adfToText } from '../src/jira.js';
import { createLogger, clip } from '../src/logger.js';
import { branchName, slugify, normalizeType, nextFreeBranch } from '../src/branch.js';
import { parseReview } from '../src/workspace.js';

// adfToText flattens an Atlassian doc to plain text (the ticket description Claude reads).
const adf = {
  type: 'doc',
  content: [
    { type: 'paragraph', content: [{ type: 'text', text: 'Fix the login error.' }] },
    { type: 'paragraph', content: [{ type: 'text', text: 'Affects the admin page.' }] },
  ],
};
assert.equal(adfToText(adf), 'Fix the login error.\nAffects the admin page.\n');
assert.equal(adfToText(null), '');
assert.equal(adfToText('plain'), 'plain');

// clip truncates long strings, keeps the tail, leaves short ones alone.
assert.equal(JSON.parse(clip({ s: 'x'.repeat(5000) })).s.length, 2048);
assert.deepEqual(JSON.parse(clip({ a: 'hi', n: 3 })), { a: 'hi', n: 3 });

// logger round-trip: events are stored and filterable by ref/repo.
const { db, startRun } = createLogger(':memory:');
const run = startRun({ source: 'jira', ref: 'DEV-1' });
run.log('clone', 'cloned', null, 'info', 'api');
run.log('test', 'passed', { testTail: 'ok' }, 'info', 'api');
run.error('test', new Error('boom'), 'web');
startRun({ source: 'jira', ref: 'DEV-2' }).log('done', 'other ticket');

const byRef = db.prepare('SELECT phase FROM events WHERE ref=? ORDER BY id').all('DEV-1');
assert.deepEqual(byRef.map(r => r.phase), ['clone', 'test', 'test']);
const errs = db.prepare("SELECT repo FROM events WHERE level='error'").all();
assert.deepEqual(errs.map(r => r.repo), ['web']);
assert.equal(db.prepare('SELECT COUNT(*) c FROM events WHERE ref=?').get('DEV-2').c, 1);

// hasCompleted: true only once a 'done' phase is logged for that ticket (dedupe for WIP tickets).
const { startRun: startRun2, hasCompleted } = createLogger(':memory:');
assert.equal(hasCompleted('T-1'), false);
const r2 = startRun2({ source: 'jira', ref: 'T-1' });
r2.log('pr', 'opened', null, 'info', 'api');
assert.equal(hasCompleted('T-1'), false, 'pr alone is not completion');
r2.log('done', 'opened 1 PR');
assert.equal(hasCompleted('T-1'), true, 'done marks completion');
assert.equal(hasCompleted('T-2'), false);

// branch naming — the canonical example, plus sanitization and fallbacks.
assert.equal(
  branchName('fix', 'OMNISSIUM-1532', 'Fixing login error message'),
  'fix/OMNISSIUM-1532_fixing_login_error_message',
);
assert.equal(slugify('  Hello, World!!  '), 'hello_world');
assert.equal(slugify('a'.repeat(60)).length, 40);
assert.equal(branchName('bogus', 'X-1', 'y'), 'chore/X-1_y'); // invalid type → chore
assert.equal(branchName('feat', 'X-1', ''), 'feat/X-1');       // empty slug → no trailing _

// normalizeType: known passes through, unknown → chore.
assert.equal(normalizeType('Fix'), 'fix');
assert.equal(normalizeType('wat'), 'chore');

// nextFreeBranch: appends -2, -3 … until free (exists may be async).
assert.equal(await nextFreeBranch('fix/X_a', () => false), 'fix/X_a');
assert.equal(await nextFreeBranch('fix/X_a', n => n === 'fix/X_a'), 'fix/X_a-2');
assert.equal(await nextFreeBranch('fix/X_a', async n => n === 'fix/X_a' || n === 'fix/X_a-2'), 'fix/X_a-3');

// parseReview: LGTM or empty items → approved; any item → not approved.
assert.deepEqual(parseReview({ verdict: 'LGTM' }), { approved: true, items: [] });
assert.equal(parseReview({ items: [] }).approved, true);
assert.equal(parseReview({ items: [{ level: 'error', message: 'x' }] }).approved, false);
assert.equal(parseReview(null).approved, true); // no file/garbage → treated as empty

// raven CLI guards: refuses non-read commands, and requires a database.
import('node:child_process').then(async ({ spawnSync }) => {
  const env = { ...process.env, SKIP_ENV_CHECK: '1' };
  delete env.RAVENDB_URL; delete env.RAVENDB_DATABASE; // isolate from a real .env

  const refused = spawnSync(process.execPath, ['src/raven.js', 'delete', 'users/1', '--db', 'X'],
    { env, encoding: 'utf8' });
  assert.equal(refused.status, 2, 'raven must refuse non-read commands');
  assert.match(refused.stderr, /refused/);

  // query with no --db and no RAVENDB_DATABASE → clear error, non-zero exit.
  const noDb = spawnSync(process.execPath, ['src/raven.js', 'query', 'from Users'],
    { env, encoding: 'utf8' });
  assert.notEqual(noDb.status, 0, 'raven must require a database');
  assert.match(noDb.stderr, /no database/);

  console.log('selfcheck ok');
});
