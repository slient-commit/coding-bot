import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

// Bot install root (one level up from src/). Used to reference CLI tools by absolute
// path from the model's cwd (which is PROJECTS_DIR, not the bot).
const botRoot = join(dirname(fileURLToPath(import.meta.url)), '..');

const logLevel = v => ({ low: 1, medium: 2, high: 3 }[String(v || '').toLowerCase()] || 1);

// Validate env once at startup — fail fast and loud if anything is missing.
const REQUIRED = [
  'JIRA_BASE_URL', 'JIRA_EMAIL', 'JIRA_TOKEN', 'JIRA_BOT_JQL',
  'GITEA_BASE_URL', 'GITEA_TOKEN', 'GITEA_OWNER',
  'SLACK_WEBHOOK_URL', 'ANTHROPIC_API_KEY',
];

const missing = REQUIRED.filter(k => !process.env[k]);
if (missing.length && !process.env.SKIP_ENV_CHECK) {
  console.error(`Missing required env vars: ${missing.join(', ')}`);
  process.exit(1);
}

// RavenDB is optional; if the URL is set, we need the cert path. The password is optional —
// RavenDB client certs are usually exported without one.
if (process.env.RAVENDB_URL && !process.env.RAVENDB_CERT_PATH && !process.env.SKIP_ENV_CHECK) {
  console.error('RAVENDB_URL is set but RAVENDB_CERT_PATH is missing');
  process.exit(1);
}

// Has the bot already handled this ticket? (open PR → in_pr; parked after a failed transition → hold.)
export function isHandled(labels = []) {
  return labels.includes(config.inPrLabel) || labels.includes(config.holdLabel);
}

export const config = {
  jira: {
    baseUrl: (process.env.JIRA_BASE_URL || '').replace(/\/$/, ''),
    email: process.env.JIRA_EMAIL,
    token: process.env.JIRA_TOKEN,
    jql: process.env.JIRA_BOT_JQL,
  },
  gitea: {
    baseUrl: (process.env.GITEA_BASE_URL || '').replace(/\/$/, ''),
    token: process.env.GITEA_TOKEN,
    owner: process.env.GITEA_OWNER,
    baseBranch: process.env.GITEA_BASE_BRANCH || 'develop',
  },
  slackWebhook: process.env.SLACK_WEBHOOK_URL,
  anthropicKey: process.env.ANTHROPIC_API_KEY,
  botRoot,
  // Persistent working copies of all projects — sibling of the bot by default.
  projectsDir: process.env.PROJECTS_DIR || join(botRoot, '..', 'projects'),
  // Command that launches the Serena code-index MCP server (stdio).
  serenaCmd: process.env.SERENA_CMD ||
    'uvx --from git+https://github.com/oraios/serena serena start-mcp-server --context ide-assistant',
  // One-time pre-index (npm run index) so per-ticket runs reuse the .serena cache instead of cold-indexing.
  serenaIndexCmd: process.env.SERENA_INDEX_CMD ||
    'uvx --from git+https://github.com/oraios/serena serena project index',
  ravendb: process.env.RAVENDB_URL ? {
    url: process.env.RAVENDB_URL.replace(/\/$/, ''),
    certPath: process.env.RAVENDB_CERT_PATH,
    keyPath: process.env.RAVENDB_KEY_PATH || '',           // set this (+ a .crt certPath) for PEM auth
    certPassword: process.env.RAVENDB_CERT_PASSWORD || '', // only for .pfx; RavenDB certs usually have none
    caPath: process.env.RAVENDB_CA_PATH || '',             // PEM CA to trust the server cert
    insecure: process.env.RAVENDB_INSECURE === 'true',     // skip server verification (trusted net)
    // Ordered list; get/query try each until one has data. --db overrides to a single one.
    databases: (process.env.RAVENDB_DATABASE || '').split(',').map(s => s.trim()).filter(Boolean),
  } : null,
  // Verbosity knobs: low (1) = current, medium (2) = step messages + live subprocess output,
  // high (3) = + git substeps + full detail. Console and activity log are independent.
  consoleLevel: logLevel(process.env.CONSOLE_LOG_LEVEL),
  activityLevel: logLevel(process.env.ACTIVITY_LOG_LEVEL),
  // Persisted outside the projects/ working copies.
  logDbPath: process.env.LOG_DB_PATH || './data/coding-bot.db',
  logWeb: {
    host: process.env.LOG_WEB_HOST || '127.0.0.1',
    port: Number(process.env.LOG_WEB_PORT || 8787),
  },
  pollIntervalMs: Number(process.env.POLL_INTERVAL_MS || 30_000),
  coderTimeoutMs: Number(process.env.CODER_TIMEOUT_MS || 1_800_000),
  // Separate from the coder: a non-terminating test fails on its own (shorter) clock.
  testTimeoutMs: Number(process.env.TEST_TIMEOUT_MS || 1_200_000),
  // Max worker↔reviewer rounds before opening the PR with unresolved notes (anti-infinite-loop).
  reviewMaxRounds: Number(process.env.REVIEW_MAX_ROUNDS || 4),
  // Poll open PRs for human reviews and auto-rework the branch to address them.
  prReviewPoll: (process.env.PR_REVIEW_POLL || 'true') !== 'false',
  // Regexes (|||-separated) whose matching lines are stripped from test output before logging/review.
  // Default strips the NuGet audit warning family so pre-existing vulns don't stall the review loop.
  testFilterPatterns: (process.env.TEST_FILTER_PATTERNS || '')
    .split('|||').map(s => s.trim()).filter(Boolean).map(s => new RegExp(s)),
  // Periodic "still running" heartbeat during long code/test steps (ms; 0 disables).
  heartbeatMs: Number(process.env.HEARTBEAT_MS ?? 60_000),
  // Substring removed from the PR description before the PR is created/updated (e.g. an internal marker).
  prStripString: process.env.PR_STRIP_STRING || '',
  // Headless Claude Code needs unattended permissions. Override via env if you sandbox differently.
  claudeExtraArgs: (process.env.CLAUDE_EXTRA_ARGS || '--dangerously-skip-permissions')
    .split(' ').filter(Boolean),
  // Transition targets. Pickup is by JQL (Work in Progress); success stays in WIP, so no "done"
  // transition. Test Dev is moved by a human after reviewing the PR.
  statuses: {
    blocked: process.env.JIRA_STATUS_BLOCKED || 'Blocked',
    ready: process.env.JIRA_STATUS_READY || 'Ready',
  },
  // Label the bot adds once a PR is open; a WIP ticket carrying it is skipped. Remove it to rework.
  inPrLabel: process.env.JIRA_IN_PR_LABEL || 'in_pr',
  // Parked here when the bot can't transition a ticket out of Work in Progress (e.g. no WIP→Ready
  // transition), so polling doesn't re-pick it forever. Remove it (after fixing the cause) to retry.
  holdLabel: process.env.JIRA_HOLD_LABEL || 'bot_hold',
};
