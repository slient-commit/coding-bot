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
const { startRun } = createLogger(config.logDbPath);

async function processIssue(issue) {
  const log = startRun({ source: 'jira', ref: issue.key });
  try {
    await runIssue(issue, log);
  } catch (err) {
    log.error('error', err); // every failure leaves a queryable row under this run
    throw err; // main() handles Jira transition + Slack
  }
}

async function runIssue(issue, log) {
  const { key, summary, description, repos } = issue;

  if (!repos.length) {
    log.warn('skip', 'no repos declared (need a repo-<name> label or a repos: line)');
    await jira.transition(key, config.statuses.needsAttention);
    await notify(`:warning: ${key} *${summary}* — no repos declared. Skipped.`);
    return;
  }

  log.log('resolve', `repos: ${repos.join(', ')}`);
  await jira.transition(key, config.statuses.inProgress);

  // Bring every affected repo to a clean base (develop) at origin's latest. Bot owns git.
  const bases = {};
  for (const repo of repos) {
    const base = await workspace.baseBranchFor(repo);
    bases[repo] = base;
    await workspace.ensureAndReset(repo, base); // throws if base branch missing → Needs Attention
    log.log('clone', `reset to ${base}`, null, 'info', repo);
  }

  // Generate the Serena MCP config + workspace CLAUDE.md, then let Claude edit.
  await workspace.writeContextFiles(key, summary, repos);
  const prompt =
    `Jira ${key}: ${summary}\n\n${description}\n\n` +
    `In-scope repos (edit only these): ${repos.join(', ')}. ` +
    `Do not run git. When done, write .bot-meta.json with {"type","slug"}. See CLAUDE.md.`;
  const coderOut = await code(prompt);
  log.log('code', 'claude code finished', { outputTail: coderOut });

  const meta = await workspace.readBotMeta();
  const changed = await workspace.changedRepos(repos);
  if (!changed.length) {
    log.warn('skip', 'coder produced no changes');
    await jira.transition(key, config.statuses.needsAttention);
    await notify(`:warning: ${key} *${summary}* — coder produced no changes. Skipped.`);
    return;
  }

  // All-or-nothing: every changed code repo must pass tests before any PR is opened.
  const testResults = [];
  for (const repo of changed) {
    try {
      const r = await docker.test(repo);
      if (r.skipped) { log.log('test', 'skipped (docs)', null, 'info', repo); testResults.push(`:page_facing_up: ${repo} (docs)`); }
      else { log.log('test', 'passed', { testTail: r.out }, 'info', repo); testResults.push(`:white_check_mark: ${repo}`); }
    } catch (err) {
      log.error('test', err, repo); // detail carries the failing output tail
      throw err; // bubble up → Needs Attention, no PRs opened
    }
  }

  // All green → one conventional branch across the changed repos; push + PR each.
  const branch = branchName(meta?.type, key, meta?.slug || summary);
  const prs = [];
  for (const repo of changed) {
    const dir = join(config.projectsDir, repo);
    await gitea.createBranchCommitPush(dir, branch, `${key} ${summary}`);
    const pr = await gitea.createPR(repo, branch, bases[repo], `${key} ${summary}`, `Automated change for Jira ${key}.`);
    log.log('pr', `opened ${pr.url}`, { prUrl: pr.url, branch }, 'info', repo);
    prs.push({ repo, ...pr });
    await gitea.cleanupBranch(dir, bases[repo], branch); // back to base, drop local branch
  }

  // Cross-link siblings so a reviewer merges the set together.
  if (prs.length > 1) {
    const links = prs.map(p => `- ${p.repo}: ${p.url}`).join('\n');
    for (const p of prs) await gitea.commentOnPR(p.repo, p.number, `Part of Jira ${key}. Related PRs:\n${links}`);
  }

  await jira.comment(key, `Branch \`${branch}\`\nOpened PRs:\n${prs.map(p => `${p.repo}: ${p.url}`).join('\n')}`);
  await jira.transition(key, config.statuses.inReview);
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
      const issue = await jira.nextIssue();
      if (!issue) { await sleep(config.pollIntervalMs); continue; }

      console.log(`picked ${issue.key} (${issue.repos.join(', ') || 'no repos'})`);
      try {
        await processIssue(issue);
      } catch (err) {
        console.error(`failed ${issue.key}:`, err.message);
        await jira.transition(issue.key, config.statuses.needsAttention).catch(() => {});
        await notify(`:x: ${issue.key} failed: ${err.message.slice(0, 800)}`).catch(() => {});
      }
    } catch (err) {
      console.error('poll error:', err.message);
      await sleep(config.pollIntervalMs);
    }
  }
}

main();
