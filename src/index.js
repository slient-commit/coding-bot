import { join } from 'node:path';
import { config } from './config.js';
import * as jira from './jira.js';
import * as gitea from './gitea.js';
import * as workspace from './workspace.js';
import * as docker from './docker.js';
import { code } from './coder.js';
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

  const { root, branch } = await workspace.prepare(key, repos);
  log.log('clone', `cloned ${repos.length} repo(s) on ${branch}`);

  const prompt =
    `Jira ${key}: ${summary}\n\n${description}\n\n` +
    `The affected repos are checked out as sibling subfolders: ${repos.join(', ')}. ` +
    `Make the change coherently across them. Do not commit or push — just edit files.`;
  const coderOut = await code(root, prompt);
  log.log('code', 'claude code finished', { outputTail: coderOut });

  const changed = await workspace.changedRepos(root, repos);
  if (!changed.length) {
    log.warn('skip', 'coder produced no changes');
    await jira.transition(key, config.statuses.needsAttention);
    await notify(`:warning: ${key} *${summary}* — coder produced no changes. Skipped.`);
    return;
  }

  // All-or-nothing: every changed repo must pass tests before any PR is opened.
  const testResults = [];
  for (const repo of changed) {
    try {
      const out = await docker.test(root, repo);
      log.log('test', 'passed', { testTail: out }, 'info', repo);
      testResults.push(`:white_check_mark: ${repo}`);
    } catch (err) {
      log.error('test', err, repo); // detail carries the failing output tail
      throw err; // bubble to caller → Needs Attention, no PRs opened
    }
  }

  // All green → push each branch and open one PR per changed repo.
  const prs = [];
  for (const repo of changed) {
    await gitea.commitAndPush(join(root, repo), branch, `${key} ${summary}`);
    const pr = await gitea.createPR(repo, branch, `${key} ${summary}`, `Automated change for Jira ${key}.`);
    log.log('pr', `opened ${pr.url}`, { prUrl: pr.url }, 'info', repo);
    prs.push({ repo, ...pr });
  }

  // Cross-link siblings so a reviewer merges the set together.
  if (prs.length > 1) {
    const links = prs.map(p => `- ${p.repo}: ${p.url}`).join('\n');
    for (const p of prs) await gitea.commentOnPR(p.repo, p.number, `Part of Jira ${key}. Related PRs:\n${links}`);
  }

  await jira.comment(key, `Opened PRs:\n${prs.map(p => `${p.repo}: ${p.url}`).join('\n')}`);
  await jira.transition(key, config.statuses.inReview);
  log.log('done', `opened ${prs.length} PR(s)`, { prUrls: prs.map(p => p.url) });
  await notify(
    `:rocket: ${key} *${summary}*\nTests: ${testResults.join(', ')}\nPRs:\n` +
    prs.map(p => `• ${p.repo}: ${p.url}`).join('\n'),
  );
}

async function main() {
  console.log(`coding-bot up. polling every ${config.pollIntervalMs}ms. logs → ${config.logDbPath}`);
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
