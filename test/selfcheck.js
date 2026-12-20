import assert from 'node:assert/strict';
import { adfToText, resolveRepos } from '../src/jira.js';
import { createLogger, clip } from '../src/logger.js';
import { branchName, slugify } from '../src/branch.js';

// adfToText flattens an Atlassian doc to plain text.
const adf = {
  type: 'doc',
  content: [
    { type: 'paragraph', content: [{ type: 'text', text: 'Fix the thing.' }] },
    { type: 'paragraph', content: [{ type: 'text', text: 'repos: api, web' }] },
  ],
};
assert.equal(adfToText(adf), 'Fix the thing.\nrepos: api, web\n');
assert.equal(adfToText(null), '');
assert.equal(adfToText('plain'), 'plain');

// resolveRepos prefers repo-* labels.
assert.deepEqual(resolveRepos({ labels: ['repo-api', 'repo-web', 'bug'] }), ['api', 'web']);

// Falls back to a `repos:` line in the description when no labels.
assert.deepEqual(resolveRepos({ labels: ['bug'], description: adf }), ['api', 'web']);

// Nothing declared → empty (bot will flag Needs Attention).
assert.deepEqual(resolveRepos({ labels: [], description: null }), []);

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

// branch naming — the canonical example, plus sanitization and fallbacks.
assert.equal(
  branchName('fix', 'OMNISSIUM-1532', 'Fixing login error message'),
  'fix/OMNISSIUM-1532_fixing_login_error_message',
);
assert.equal(slugify('  Hello, World!!  '), 'hello_world');
assert.equal(slugify('a'.repeat(60)).length, 40);
assert.equal(branchName('bogus', 'X-1', 'y'), 'chore/X-1_y'); // invalid type → chore
assert.equal(branchName('feat', 'X-1', ''), 'feat/X-1');       // empty slug → no trailing _

// raven CLI refuses anything outside the read-only allowlist (exit code 2).
import('node:child_process').then(async ({ spawnSync }) => {
  const r = spawnSync(process.execPath, ['src/raven.js', 'delete', 'users/1'],
    { env: { ...process.env, SKIP_ENV_CHECK: '1' }, encoding: 'utf8' });
  assert.equal(r.status, 2, 'raven must refuse non-read commands');
  assert.match(r.stderr, /refused/);
  console.log('selfcheck ok');
});
