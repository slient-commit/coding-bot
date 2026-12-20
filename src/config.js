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
    baseBranch: process.env.GITEA_BASE_BRANCH || 'main',
  },
  slackWebhook: process.env.SLACK_WEBHOOK_URL,
  anthropicKey: process.env.ANTHROPIC_API_KEY,
  // Persisted outside tickets/ (which is wiped each run).
  logDbPath: process.env.LOG_DB_PATH || './data/coding-bot.db',
  logWeb: {
    host: process.env.LOG_WEB_HOST || '127.0.0.1',
    port: Number(process.env.LOG_WEB_PORT || 8787),
  },
  workdir: process.env.WORKDIR || './tickets',
  pollIntervalMs: Number(process.env.POLL_INTERVAL_MS || 30_000),
  coderTimeoutMs: Number(process.env.CODER_TIMEOUT_MS || 1_800_000),
  // Headless Claude Code needs unattended permissions. Override via env if you sandbox differently.
  claudeExtraArgs: (process.env.CLAUDE_EXTRA_ARGS || '--dangerously-skip-permissions')
    .split(' ').filter(Boolean),
  statuses: {
    inProgress: process.env.JIRA_STATUS_IN_PROGRESS || 'In Progress',
    inReview: process.env.JIRA_STATUS_IN_REVIEW || 'In Review',
    needsAttention: process.env.JIRA_STATUS_NEEDS_ATTENTION || 'Needs Attention',
  },
};
