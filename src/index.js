import { join } from 'node:path';
import { config, isHandled } from './config.js';
import * as jira from './jira.js';
import * as gitea from './gitea.js';
import * as workspace from './workspace.js';
import * as docker from './docker.js';
import { code } from './coder.js';
import { branchName, normalizeType, nextFreeBranch } from './branch.js';
import { notify } from './slack.js';
import { createLogger } from './logger.js';

const sleep = ms => new Promise(r => setTimeout(r, ms));
const { startRun, getHandledReview, setHandledReview } = createLogger(config.logDbPath,
  { consoleLevel: config.consoleLevel, activityLevel: config.activityLevel });

// Scan the bot's open PRs for new human reviews (request-changes/comment). Returns the first ticket
// with an unhandled review to rework, or null. Dedup by review id (monotonic) per ticket.
async function findReviewRework() {
  if (!config.prReviewPoll) return null;
  const byKey = new Map(); // key -> [{ repo, number, ...review }]
  for (const repo of await workspace.listRepos()) {
    let prs;
    try { prs = await gitea.listOpenPrs(repo); } catch { continue; }
    for (const pr of prs) {
      const key = jira.ticketKeys(pr.branch)[0];
      if (!key) continue; // not a ticket branch
      let reviews;
      try { reviews = await gitea.prReviews(repo, pr.number); } catch { continue; }
      if (!reviews.length) continue;
      if (!byKey.has(key)) byKey.set(key, []);
      for (const r of reviews) byKey.get(key).push({ repo, number: pr.number, ...r });
    }
  }
  for (const [key, reviews] of byKey) {
    const handled = getHandledReview(key);
    const fresh = reviews.filter(r => r.id > handled);
    if (!fresh.length) continue;
    const maxId = Math.max(...reviews.map(r => r.id));
    const feedback = await formatReviewFeedback(fresh);
    return { key, maxId, feedback };
  }
  return null;
}

async function formatReviewFeedback(fresh) {
  const parts = [];
  for (const r of fresh) {
    let block = `- ${r.user} (${r.state}) on ${r.repo} PR #${r.number}: ${r.body || '(see inline comments)'}`;
    if (r.commentsCount) {
      const cs = await gitea.prReviewComments(r.repo, r.number, r.id).catch(() => []);
      for (const c of cs) block += `\n    • ${c.path}${c.line ? ':' + c.line : ''} — ${c.body}`;
    }
    parts.push(block);
  }
  return parts.join('\n');
}

// Show a periodic "still running" line during long steps so the bot never looks frozen.
async function withHeartbeat(log, phase, repo, promise) {
  const t0 = Date.now();
  const iv = config.heartbeatMs > 0 && setInterval(
    () => log.log(phase, `still running… ${Math.round((Date.now() - t0) / 1000)}s`, null, 'info', repo),
    config.heartbeatMs);
  try { return await promise; }
  finally { if (iv) clearInterval(iv); }
}

// Run each changed repo's tests (every round). Failures are collected, not thrown — they feed the loop.
async function runTests(changed, log) {
  const results = [], failures = [];
  for (const repo of changed) {
    try {
      log.log('test', 'running…', null, 'info', repo);
      const r = await withHeartbeat(log, 'test', repo, docker.test(repo));
      if (r.skipped) { log.log('test', 'skipped (docs)', null, 'info', repo); results.push(`:page_facing_up: ${repo} (docs)`); }
      else { log.log('test', 'passed', { testTail: r.out }, 'info', repo); results.push(`:white_check_mark: ${repo}`); }
    } catch (err) {
      log.error('test', err, repo);
      results.push(`:x: ${repo}`);
      failures.push({ repo, msg: err.message });
    }
  }
  return { allPass: failures.length === 0, line: results.join(', '), failures };
}

const countLevels = items => {
  const c = { info: 0, warning: 0, error: 0, fatal: 0 };
  for (const i of items) if (c[i.level] != null) c[i.level]++;
  return c;
};

// A second Claude reviews the uncommitted diff (read-only) and writes .bot-review.json.
async function runReview(key, summary, description, changed, testResults, log, round) {
  log.step('review', `starting reviewer (round ${round})…`);
  await workspace.clearReview(); // never read a prior round's verdict
  const testCtx = testResults.allPass
    ? 'All tests passed.'
    : 'FAILING TESTS:\n' + testResults.failures.map(f => `- ${f.repo}: ${f.msg.slice(0, 500)}`).join('\n');
  const prompt =
    `You are REVIEWING the uncommitted changes for Jira ${key}: ${summary}. ` +
    `Read CLAUDE.md for the full ticket, discussion, and related (parent/dependency) tickets.\n\n` +
    `Changed projects: ${changed.join(', ')}.\n${testCtx}\n\n` +
    `Inspect the current diff (\`git diff\` is fine — read only) and the code via the index. ` +
    `Do NOT modify any files. Judge correctness, scope creep, missing/weak tests, and real bugs. ` +
    `**Ignore pre-existing build warnings and dependency-vulnerability notices (e.g. NuGet NU19xx) and ` +
    `anything your change didn't introduce — review only this ticket's diff.** ` +
    `Write .bot-review.json at this folder's root: {"verdict":"LGTM"} if it is ready to merge, else ` +
    `{"items":[{"level":"info|warning|error|fatal","message":"specific, actionable"}]}. List only real issues.`;
  const out = await withHeartbeat(log, 'review', null, code(prompt));
  const review = await workspace.readBotReview();
  if (!review) {
    log.warn('review', `round ${round}: reviewer produced no parseable output`, { outputTail: out });
    return { approved: false, items: [{ level: 'error', message: 'reviewer produced no parseable .bot-review.json' }] };
  }
  log.log('review', `round ${round}: ${review.approved ? 'LGTM' : review.items.length + ' item(s)'}`,
    { round, approved: review.approved, counts: countLevels(review.items), items: review.items.slice(0, 20) });
  return review;
}

const revisePrompt = (items, failures) => {
  const fb = items.map(i => `- [${i.level}] ${i.message}`).join('\n') || '(address the reviewer feedback)';
  const tf = failures.length
    ? '\n\nAlso fix these failing tests:\n' + failures.map(f => `- ${f.repo}: ${f.msg.slice(0, 500)}`).join('\n')
    : '';
  return `A reviewer returned feedback on your changes. Address ALL of it by editing the code (and tests). ` +
    `Update .bot-pr.md if the description changed. Do not run git.\n\nReview items:\n${fb}${tf}`;
};

// Move a ticket to Ready (needs human input) and report. Used for needs-info + technical failures.
// Transition a ticket out of Work in Progress. If the workflow has no such transition, PARK it with the
// hold label so polling never re-picks it (prevents the infinite 30-min retry loop). Best-effort.
async function moveOut(key, status, log, phase) {
  try {
    await jira.transition(key, status);
  } catch (err) {
    log.warn(phase, `couldn't transition to ${status} (${err.message.split('\n')[0]}); parking with ${config.holdLabel}`);
    await jira.addLabel(key, config.holdLabel).catch(() => {});
  }
}

// Move a ticket to Ready + Slack. Jira is commented ONLY for human-meaningful messages (a question),
// never for operational/technical failures — the team watches these tickets, keep them quiet.
async function toReady(key, summary, message, log, { phase = 'skip', comment = false } = {}) {
  log.warn(phase, message);
  await moveOut(key, config.statuses.ready, log, phase);
  if (comment) await jira.comment(key, message);
  await notify(`:warning: ${key} *${summary}* — ${message}`);
}

async function processIssue(issue, opts = {}) {
  const log = startRun({ source: 'jira', ref: issue.key });
  try {
    await runIssue(issue, log, opts);
  } catch (err) {
    // Technical failure the bot can't resolve (git/config/etc.) → Ready for a human.
    log.error('error', err);
    await toReady(issue.key, issue.summary, `bot error: ${err.message.slice(0, 400)}`, log, { phase: 'error' })
      .catch(e => console.error(`could not move ${issue.key} to Ready:`, e.message));
  }
}

async function runIssue(issue, log, opts = {}) {
  const { key, summary, description } = issue;
  const prReview = opts.prReview?.feedback || null;

  // Tickets don't name repos — the bot works over every project cloned in projects/.
  const repos = await workspace.listRepos();
  if (!repos.length) {
    await toReady(key, summary, `No projects found in ${config.projectsDir} — clone your repos there first.`, log);
    return;
  }

  // Reset every project to a clean base (develop). Resilient: a repo that can't reset (no develop,
  // fetch error) is skipped with a warning, never blocking the ticket. `ready` = the usable set.
  // Open-PR reuse is decided later, at push time, only for the repos Claude actually changes.
  const bases = {};
  const ready = [];
  const failed = [];
  for (const repo of repos) {
    const base = await workspace.baseBranchFor(repo);
    try {
      log.step('clone', `prepping ${repo} (reset to ${base})…`, null, repo);
      await workspace.ensureAndReset(repo, base);
      bases[repo] = base;
      ready.push(repo);
    } catch (err) {
      failed.push(repo);
      log.warn('clone', `skipped ${repo}: ${err.message.slice(0, 200)}`, null, repo);
    }
  }
  if (failed.length) await notify(`:warning: ${key} — skipped repos that wouldn't reset to base: ${failed.join(', ')}`);
  if (!ready.length) {
    await toReady(key, summary, 'No projects could be reset to their base branch — check develop branches / access.', log);
    return;
  }
  log.log('resolve', `${ready.length} project(s) ready; Claude will locate the target(s)`);

  // Gather context: discussion (QA feedback) + parent/dependency tickets (so a brief ticket still has scope).
  await workspace.clearHandoffs();
  const discussion = await jira.comments(key).catch(() => []);
  const related = await jira.relatedContext(key, {
    descriptionText: description,
    commentsText: discussion.map(c => c.body).join('\n'),
  }).catch(() => []);
  log.step('resolve', `related: ${related.length} ticket(s)`);

  if (prReview) log.step('resolve', 'reworking from a PR review');

  // All of it goes into CLAUDE.md so every worker/reviewer/revise round reads the same full context.
  await workspace.writeContextFiles(key, summary, ready, { description, comments: discussion, related, prReview });

  const prReviewLine = prReview
    ? `A human REVIEWED the open PR — see CLAUDE.md "PR review feedback" and address every point.\n\n`
    : '';
  const initialPrompt =
    `Jira ${key}: ${summary}. **Read CLAUDE.md** for the full ticket description, the discussion, and the ` +
    `related (parent/dependency) tickets — use them for scope; don't guess beyond what they say.\n\n` +
    prReviewLine +
    `If this ticket already has an open PR, treat this as a REWORK: reproduce the COMPLETE change (from ` +
    `the develop baseline) incorporating the discussion${prReview ? ' and the PR review feedback' : ''} — do not assume prior work exists.\n\n` +
    `The ticket does not name a project. All projects are checked out as subfolders here — use the ` +
    `code-index to find where this belongs and edit the right files (across projects/sub-projects as ` +
    `needed). Every project you change must have a passing automated test for your change — create the ` +
    `test setup if it has none (see CLAUDE.md "How your work is tested"). Do not run git. Write ` +
    `.bot-meta.json (outcome done|blocked|needs-info|clarify) and, for done, .bot-pr.md (PR description). See CLAUDE.md.`;

  // Worker ↔ reviewer loop: code → test → review → revise, until LGTM (or rounds exhausted).
  let changed = [], testResults = { allPass: false, line: '', failures: [] }, review = { items: [] };
  let approved = false;
  for (let round = 1; round <= config.reviewMaxRounds; round++) {
    const phase = round === 1 ? 'code' : 'revise';
    log.step(phase, `starting Claude (round ${round})…`);
    const out = await withHeartbeat(log, phase, null,
      code(round === 1 ? initialPrompt : revisePrompt(review.items, testResults.failures)));
    log.log(phase, `round ${round} finished`, { outputTail: out });

    const meta = await workspace.readBotMeta();
    const outcome = meta?.outcome || 'done';
    if (outcome === 'blocked') {
      const msg = meta.message || 'Blocked on another ticket.';
      log.log('blocked', msg);
      await moveOut(key, config.statuses.blocked, log, 'blocked');
      await jira.comment(key, msg);
      await notify(`:no_entry: ${key} *${summary}* — BLOCKED: ${msg}`);
      return;
    }
    if (outcome === 'needs-info') {
      // A question for the team → comment it on Jira.
      await toReady(key, summary, meta.message || 'Needs more specification.', log, { phase: 'needs-info', comment: true });
      return;
    }
    if (outcome === 'clarify') {
      // A clarification/answer (e.g. "it's env config, not code") → comment + Ready.
      const msg = meta.message || 'Clarification.';
      log.log('clarify', msg);
      await moveOut(key, config.statuses.ready, log, 'clarify');
      await jira.comment(key, msg);
      await notify(`:information_source: ${key} *${summary}* — ${msg}`);
      return;
    }

    changed = await workspace.changedRepos(ready);
    if (!changed.length) {
      await toReady(key, summary, 'No changes produced — Claude could not confidently locate the target; needs clearer spec.', log);
      return;
    }
    log.log('changed', `round ${round}: ${changed.join(', ')}`);

    testResults = await runTests(changed, log);
    review = await runReview(key, summary, description, changed, testResults, log, round);

    approved = review.approved && testResults.allPass;
    if (approved) break;
  }

  // Exhausted the loop with tests still red → don't ship broken code.
  if (!approved && !testResults.allPass) {
    const failing = testResults.failures.map(f => f.repo).join(', ');
    await toReady(key, summary,
      `Review/tests did not converge in ${config.reviewMaxRounds} rounds (tests failing: ${failing}).`,
      log, { phase: 'review' });
    return;
  }

  // Approved, or exhausted with tests green → open the PR(s). Ticket stays in WIP.
  const meta = await workspace.readBotMeta();
  const type = normalizeType(meta?.type);
  const title = `${key}: ${type}: ${summary}`;
  let body = (await workspace.readBotPr()) || summary;
  if (!approved && review.items.length) {
    body += '\n\n## Unresolved reviewer notes\n' + review.items.map(i => `- **${i.level}**: ${i.message}`).join('\n');
    log.warn('review', `opened with ${review.items.length} unresolved item(s) after ${config.reviewMaxRounds} rounds`);
  }
  // Strip the configured marker substring from the PR body before publishing.
  if (config.prStripString) body = body.split(config.prStripString).join('').trim();

  // Reuse an open PR per changed repo (rework), else a fresh branch. Only the repos Claude touched.
  const existing = {}; // repo -> { branch, number, url }
  for (const repo of changed) {
    const pr = await gitea.listOpenPrForKey(repo, key).catch(() => null);
    if (pr) existing[repo] = pr;
  }
  // One branch name for the ticket: the open PR's if any, else a collision-free new one.
  const reusedBranch = Object.values(existing)[0]?.branch;
  let branch = reusedBranch;
  if (!branch) {
    const wanted = branchName(meta?.type, key, meta?.slug || summary);
    branch = await nextFreeBranch(wanted, async name => {
      for (const repo of changed) {
        if (await gitea.remoteBranchExists(join(config.projectsDir, repo), name)) return true;
      }
      return false;
    });
    if (branch !== wanted) log.warn('pr', `branch ${wanted} existed; using ${branch}`);
  }

  const prs = [];
  for (const repo of changed) {
    const dir = join(config.projectsDir, repo);
    if (existing[repo]) {
      log.step('pr', `force-pushing to existing PR branch ${branch}…`, null, repo);
      await gitea.forcePush(dir, branch, title);          // update the existing PR's branch
      await gitea.updatePR(repo, existing[repo].number, body);
      log.log('pr', `updated ${existing[repo].url}`, { prUrl: existing[repo].url, branch }, 'info', repo);
      prs.push({ repo, url: existing[repo].url, number: existing[repo].number });
    } else {
      log.step('pr', `creating PR on new branch ${branch}…`, null, repo);
      await gitea.createBranchCommitPush(dir, branch, title);
      const pr = await gitea.createPR(repo, branch, bases[repo], title, body);
      log.log('pr', `opened ${pr.url}`, { prUrl: pr.url, branch }, 'info', repo);
      prs.push({ repo, ...pr });
    }
    await gitea.cleanupBranch(dir, bases[repo], branch);
  }

  if (prs.length > 1) {
    const links = prs.map(p => `- ${p.repo}: ${p.url}`).join('\n');
    for (const p of prs) await gitea.commentOnPR(p.repo, p.number, `Part of Jira ${key}. Related PRs:\n${links}`);
  }

  // If this was a rework from a PR review, nudge the reviewer on each updated PR (don't auto-dismiss).
  if (prReview) {
    for (const p of prs) await gitea.commentOnPR(p.repo, p.number, 'Addressed the review feedback — please re-review.').catch(() => {});
  }

  // Mark as handled so polling skips it until a human removes the label to request a rework.
  // No Jira comment on success — the PR links go to Slack; the in_pr label signals a PR exists.
  log.step('done', `adding ${config.inPrLabel} label + notifying…`);
  await jira.addLabel(key, config.inPrLabel);
  log.log('done', `opened ${prs.length} PR(s) on ${branch}`, { branch, prUrls: prs.map(p => p.url) });
  await notify(
    `:rocket: ${key} *${summary}*\nBranch: \`${branch}\`\nTests: ${testResults.line}\nPRs:\n` +
    prs.map(p => `• ${p.repo}: ${p.url}`).join('\n'),
  );
}

async function main() {
  console.log(`coding-bot up. polling every ${config.pollIntervalMs}ms. projects: ${config.projectsDir}`);
  for (;;) {
    try {
      // 1. A new human review on an open PR → rework it (bypasses the in_pr gate). Priority over new work.
      const rework = await findReviewRework().catch(e => (console.error('pr-review scan:', e.message), null));
      if (rework) {
        console.log(`rework ${rework.key} from PR review`);
        await notify(`:speech_balloon: ${rework.key} — new PR review, reworking`);
        const issue = await jira.issueByKey(rework.key);
        await processIssue(issue, { prReview: rework });
        setHandledReview(rework.key, rework.maxId); // mark handled regardless of outcome (no re-trigger loop)
        continue;
      }

      // 2. New work: the oldest Work-in-Progress ticket the bot hasn't handled.
      const issues = await jira.nextIssues();
      const issue = issues.find(i => !isHandled(i.labels));
      if (!issue) { await sleep(config.pollIntervalMs); continue; }

      console.log(`picked ${issue.key}: ${issue.summary}`);
      await notify(`:arrow_forward: ${issue.key} *${issue.summary}* — picked up`);
      await processIssue(issue);
    } catch (err) {
      console.error('poll error:', err.message);
      await sleep(config.pollIntervalMs);
    }
  }
}

main();
