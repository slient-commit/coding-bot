import { join } from 'node:path';
import { config } from './config.js';
import * as jira from './jira.js';
import * as gitea from './gitea.js';
import * as workspace from './workspace.js';
import * as docker from './docker.js';
import { code } from './coder.js';
import { branchName } from './branch.js';
import { notify } from './slack.js';
import { createLogger } from './logger.js';

const sleep = ms => new Promise(r => setTimeout(r, ms));
const { startRun, hasCompleted } = createLogger(config.logDbPath);

// Move a ticket to Ready (needs human input) and report. Used for needs-info + technical failures.
async function toReady(key, summary, message, log, { phase = 'skip' } = {}) {
  log.warn(phase, message);
  await jira.transition(key, config.statuses.ready);
  await jira.comment(key, message);
  await notify(`:warning: ${key} *${summary}* — ${message}`);
}

async function processIssue(issue) {
  const log = startRun({ source: 'jira', ref: issue.key });
  try {
    await runIssue(issue, log);
  } catch (err) {
    // Technical failure the bot can't resolve (git/config/etc.) → Ready for a human.
    log.error('error', err);
    await toReady(issue.key, issue.summary, `bot error: ${err.message.slice(0, 400)}`, log, { phase: 'error' })
      .catch(e => console.error(`could not move ${issue.key} to Ready:`, e.message));
  }
}

async function runIssue(issue, log) {
  const { key, summary, description } = issue;

  // Tickets don't name repos — the bot works over every project cloned in projects/.
  const repos = await workspace.listRepos();
  if (!repos.length) {
    await toReady(key, summary, `No projects found in ${config.projectsDir} — clone your repos there first.`, log);
    return;
  }

  // Reset every project to a clean base (develop). Resilient: a repo that can't reset (no develop,
  // fetch error) is skipped with a warning, never blocking the ticket. `ready` = the usable set.
  const bases = {};
  const ready = [];
  const failed = [];
  for (const repo of repos) {
    const base = await workspace.baseBranchFor(repo);
    try {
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

  // Generate the Serena MCP config + workspace CLAUDE.md, then let Claude locate + make the change.
  await workspace.writeContextFiles(key, summary, ready);
  const prompt =
    `Jira ${key}: ${summary}\n\n${description}\n\n` +
    `The ticket does not name a project. All projects are checked out as subfolders here — use the ` +
    `code-index to find where this belongs and edit the right files (across projects/sub-projects as ` +
    `needed). Every project you change must have a passing automated test for your change — create the ` +
    `test setup if it has none (see CLAUDE.md "How your work is tested"). Do not run git. When done, ` +
    `write .bot-meta.json with your outcome (done | blocked | needs-info). See CLAUDE.md.`;
  const coderOut = await code(prompt);
  log.log('code', 'claude code finished', { outputTail: coderOut });

  const meta = await workspace.readBotMeta();
  const outcome = meta?.outcome || 'done';

  // Claude judged it can't proceed → route the ticket and stop (no PRs).
  if (outcome === 'blocked') {
    const msg = meta.message || 'Blocked on another ticket.';
    log.log('blocked', msg);
    await jira.transition(key, config.statuses.blocked);
    await jira.comment(key, msg);
    await notify(`:no_entry: ${key} *${summary}* — BLOCKED: ${msg}`);
    return;
  }
  if (outcome === 'needs-info') {
    await toReady(key, summary, meta.message || 'Needs more specification.', log, { phase: 'needs-info' });
    return;
  }

  // outcome === 'done' → which projects did Claude actually change?
  const changed = await workspace.changedRepos(ready);
  if (!changed.length) {
    await toReady(key, summary, 'No changes produced — Claude could not confidently locate the target; needs clearer spec.', log);
    return;
  }
  log.log('changed', changed.join(', '));

  // All-or-nothing: every changed code repo must pass tests before any PR is opened.
  const testResults = [];
  for (const repo of changed) {
    try {
      log.log('test', 'running…', null, 'info', repo); // long/hung tests are now pinned to a named repo
      const r = await docker.test(repo);
      if (r.skipped) { log.log('test', 'skipped (docs)', null, 'info', repo); testResults.push(`:page_facing_up: ${repo} (docs)`); }
      else { log.log('test', 'passed', { testTail: r.out }, 'info', repo); testResults.push(`:white_check_mark: ${repo}`); }
    } catch (err) {
      log.error('test', err, repo);
      await toReady(key, summary, `Tests failed in ${repo}. ${err.message.slice(0, 300)}`, log, { phase: 'test' });
      return; // no PRs opened
    }
  }

  // All green → one conventional branch across the changed repos; push + PR each. Ticket stays in WIP.
  const branch = branchName(meta?.type, key, meta?.slug || summary);
  const prs = [];
  for (const repo of changed) {
    const dir = join(config.projectsDir, repo);
    await gitea.createBranchCommitPush(dir, branch, `${key} ${summary}`);
    const pr = await gitea.createPR(repo, branch, bases[repo], `${key} ${summary}`, `Automated change for Jira ${key}.`);
    log.log('pr', `opened ${pr.url}`, { prUrl: pr.url, branch }, 'info', repo);
    prs.push({ repo, ...pr });
    await gitea.cleanupBranch(dir, bases[repo], branch);
  }

  if (prs.length > 1) {
    const links = prs.map(p => `- ${p.repo}: ${p.url}`).join('\n');
    for (const p of prs) await gitea.commentOnPR(p.repo, p.number, `Part of Jira ${key}. Related PRs:\n${links}`);
  }

  // Minimal Jira comment (team-visible); stay in Work in Progress for human review → Test Dev.
  await jira.comment(key, `Branch \`${branch}\`\nPRs:\n${prs.map(p => `${p.repo}: ${p.url}`).join('\n')}`);
  log.log('done', `opened ${prs.length} PR(s) on ${branch}`, { branch, prUrls: prs.map(p => p.url) });
  await notify(
    `:rocket: ${key} *${summary}*\nBranch: \`${branch}\`\nTests: ${testResults.join(', ')}\nPRs:\n` +
    prs.map(p => `• ${p.repo}: ${p.url}`).join('\n'),
  );
}

async function main() {
  console.log(`coding-bot up. polling every ${config.pollIntervalMs}ms. projects: ${config.projectsDir}`);
  for (;;) {
    try {
      const issues = await jira.nextIssues();
      // Success leaves tickets in Work in Progress — skip ones already completed.
      const issue = issues.find(i => !hasCompleted(i.key));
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
