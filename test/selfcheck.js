import assert from 'node:assert/strict';
import { adfToText, ticketKeys } from '../src/jira.js';
import { createLogger, clip } from '../src/logger.js';
import { branchName, slugify, normalizeType, nextFreeBranch, branchMatchesKey, isActionableReview } from '../src/branch.js';
import { parseReview } from '../src/workspace.js';
import { filterBuildWarnings } from '../src/filter.js';
import { isHandled } from '../src/config.js';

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

// ticketKeys: extract PROJECT-123 keys from prose, de-duped, order-preserving; ignore non-keys.
assert.deepEqual(
  ticketKeys('Dépendances: OMNISSIUM-1768; OMNISSIUM-1779 and OMNISSIUM-1768 again. see AI-12'),
  ['OMNISSIUM-1768', 'OMNISSIUM-1779', 'AI-12'],
);
assert.deepEqual(ticketKeys('no keys here, lower-1 or FOO bar'), []);
assert.deepEqual(ticketKeys(''), []);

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

// branchMatchesKey: KEY must sit on a boundary (so OMNISSIUM-167 ≠ OMNISSIUM-1672).
assert.ok(branchMatchesKey('fix/OMNISSIUM-1672_crawler', 'OMNISSIUM-1672'));
assert.ok(branchMatchesKey('chore/OMNISSIUM-1672', 'OMNISSIUM-1672'));
assert.ok(branchMatchesKey('fix/OMNISSIUM-1672_x-2', 'OMNISSIUM-1672'));
assert.ok(!branchMatchesKey('fix/OMNISSIUM-16720_x', 'OMNISSIUM-1672'));
assert.ok(!branchMatchesKey('fix/OMNISSIUM-1673_x', 'OMNISSIUM-1672'));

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

// filterBuildWarnings: drop NuGet-audit noise, keep real errors + other warnings; collapse blank runs.
{
  const raw = [
    "App.csproj : warning NU1903: Package 'AutoMapper' has a known high severity vulnerability",
    'Foo.cs(12,5): error CS1002: ; expected',
    'Bar.cs(3,1): warning CS8602: Dereference of a possibly null reference.',
    "App.csproj : warning NU1902: Package 'SixLabors.ImageSharp' moderate",
  ].join('\n');
  const out = filterBuildWarnings(raw);
  assert.ok(!/NU1903|NU1902/.test(out), 'NuGet audit lines removed');
  assert.ok(out.includes('error CS1002'), 'real errors kept');
  assert.ok(out.includes('CS8602'), 'other warnings kept');
  // custom pattern can drop CS warnings too
  assert.ok(!/CS8602/.test(filterBuildWarnings(raw, [/warning CS\d+/])));
}

// isActionableReview: request-changes/comment with content triggers a rework; approvals/dismissed/empty don't.
assert.equal(isActionableReview({ state: 'REQUEST_CHANGES', body: 'fix X' }), true);
assert.equal(isActionableReview({ state: 'COMMENT', body: '', comments_count: 2 }), true);
assert.equal(isActionableReview({ state: 'APPROVED', body: 'lgtm' }), false);
assert.equal(isActionableReview({ state: 'REQUEST_CHANGES', body: 'x', dismissed: true }), false);
assert.equal(isActionableReview({ state: 'COMMENT', body: '  ', comments_count: 0 }), false);

// isHandled: skip tickets carrying in_pr (PR open) or bot_hold (parked); process others.
assert.equal(isHandled(['in_pr']), true);
assert.equal(isHandled(['bot_hold']), true);
assert.equal(isHandled(['bug', 'repo-api']), false);
assert.equal(isHandled([]), false);

// hasResults: a RavenDB response is a "hit" only with a non-empty Results array.
const { hasResults } = await import('../src/raven.js');
assert.equal(hasResults({ Results: [{ a: 1 }] }), true);
assert.equal(hasResults({ Results: [] }), false);
assert.equal(hasResults({}), false);
assert.equal(hasResults(null), false);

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

  // verbosity gating: step() stored only at activityLevel>=2; error() always stored.
const lo = createLogger(':memory:', { consoleLevel: 1, activityLevel: 1 });
const rl = lo.startRun({ source: 'jira', ref: 'V-1' });
rl.step('x', 'step msg');          // verbosity 2 > activityLevel 1 → dropped
rl.error('x', new Error('boom'));  // severity bypass → stored
assert.equal(lo.db.prepare("SELECT COUNT(*) c FROM events WHERE ref='V-1'").get().c, 1);
assert.equal(lo.db.prepare("SELECT phase FROM events WHERE ref='V-1'").get().phase, 'x');

const hi = createLogger(':memory:', { consoleLevel: 1, activityLevel: 2 });
hi.startRun({ source: 'jira', ref: 'V-2' }).step('x', 'step msg'); // verbosity 2 <= 2 → stored
assert.equal(hi.db.prepare("SELECT COUNT(*) c FROM events WHERE ref='V-2'").get().c, 1);

console.log('selfcheck ok');
});
