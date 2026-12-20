# Installation Guide

Step-by-step setup of **coding-bot** on a headless Ubuntu server. End state: a systemd service
that polls Jira, codes tickets with Claude Code, tests each change in Docker, opens Gitea PRs,
reports to Slack, and logs everything to a queryable SQLite DB + localhost web view.

> Estimated time: ~30–45 min, most of it creating API tokens.

---

## 1. What you need before starting

| Thing | Why | Where |
|---|---|---|
| Ubuntu server (22.04+), SSH access, sudo | runs the bot | — |
| A Jira account for the bot | polls & transitions tickets | your Jira admin |
| A Gitea account for the bot | clones repos, pushes, opens PRs | your Gitea admin |
| A Slack incoming webhook | sends you updates | Slack admin |
| An Anthropic API key | powers Claude Code | https://console.anthropic.com |

The bot drives Docker to run each repo's tests, so the server needs Docker and the bot's user must
be in the `docker` group.

---

## 2. Install system prerequisites

SSH into the server and install Node 20.6+, Docker, and git.

### 2.1 Node.js (20.6+ required; 22 LTS recommended)
```bash
curl -fsSL https://deb.nodesource.com/setup_22.x | sudo -E bash -
sudo apt-get install -y nodejs
node --version      # must be >= 20.6 (node:sqlite + --env-file)
```

### 2.2 git
```bash
sudo apt-get install -y git
```

### 2.3 Docker
```bash
curl -fsSL https://get.docker.com | sudo sh
sudo systemctl enable --now docker
docker run --rm hello-world     # sanity check
```

### 2.4 Claude Code CLI
```bash
sudo npm install -g @anthropic-ai/claude-code
claude --version
```

---

## 3. Create a service user

The bot runs as its own unprivileged user that can talk to Docker.

```bash
sudo useradd -r -m -s /bin/bash -G docker coding-bot
# verify docker access as that user:
sudo -u coding-bot docker ps
```

If `docker ps` fails with a permission error, re-check the `-G docker` membership
(`groups coding-bot`) and that `docker.service` is running.

---

## 4. Get the code onto the server

```bash
sudo mkdir -p /opt/coding-bot
sudo chown coding-bot:coding-bot /opt/coding-bot
# then copy the project in, e.g. from your machine:
#   scp -r ./walid/* server:/opt/coding-bot/
# or clone it from Gitea:
sudo -u coding-bot git clone https://gitea.your-org.com/your-org/coding-bot.git /opt/coding-bot
```

No `npm install` is needed — the bot has **zero runtime dependencies** (it uses Node's built-in
`fetch`, `node:sqlite`, `node:http`).

---

## 5. Create the API credentials

### 5.1 Jira API token
1. Log in to Jira **as the bot account**.
2. Go to **Account settings → Security → API tokens → Create API token**.
3. Copy the token. You'll also need the bot's login email and your Jira base URL
   (e.g. `https://your-org.atlassian.net`).

### 5.2 Gitea access token
1. Log in to Gitea **as the bot account**.
2. **Settings → Applications → Generate New Token**.
3. Scopes required: **`write:repository`** (clone/push + create PRs) and **`read:user`**.
4. Copy the token. Note your Gitea base URL and the **owner/org** that holds the 7 repos.

### 5.3 Slack incoming webhook
1. Create (or reuse) a Slack app: https://api.slack.com/apps → **Incoming Webhooks → Activate**.
2. **Add New Webhook to Workspace**, pick the channel for bot updates.
3. Copy the webhook URL (`https://hooks.slack.com/services/…`).

### 5.4 Anthropic API key
From https://console.anthropic.com → **API Keys → Create Key**. Copy it.

---

## 6. Configure the Jira workflow

The bot uses Jira statuses as its state machine. Your project's workflow must have these statuses,
reachable as **transitions** from each other:

```
Ready for Dev  --(bot picks up)-->  In Progress  --(PR opened)-->  In Review
                       \---------------(on failure)-------------->  Needs Attention
```

- The names must match what you put in `.env` (`JIRA_STATUS_*`). Defaults: `In Progress`,
  `In Review`, `Needs Attention`. Rename in `.env` if your workflow uses different labels.
- **Tell the bot which repos a ticket touches** — two supported ways:
  - **Labels** (preferred): add `repo-api`, `repo-web`, etc. to the issue (one per affected repo).
  - **Description line**: include `repos: api, web` anywhere in the description.
- Assign tickets to the bot account and move them to **Ready for Dev** when they're ready to work.

The polling query is `JIRA_BOT_JQL` in `.env` — keep it narrow so the bot only grabs what you intend:
```
project = DEV AND status = "Ready for Dev" AND assignee = currentUser() ORDER BY created ASC
```

---

## 7. Add `.botci.json` to each of your 7 repos

The bot never guesses how to test a stack — each repo declares its own Docker image + test command
in a `.botci.json` at its root. Commit one to every repo. Examples live in [examples/](examples/):

```jsonc
// .NET Core 10 repo
{ "image": "mcr.microsoft.com/dotnet/sdk:10.0", "test": "dotnet test" }

// Angular repo
{ "image": "node:20", "test": "npm ci && npx ng test --watch=false --browsers=ChromeHeadless" }

// Node (native) repo
{ "image": "node:20", "test": "npm ci && npm test" }

// Python repo
{ "image": "python:3.12", "test": "pip install -r requirements.txt && pytest" }
```

A changed repo with **no** `.botci.json` sends the ticket to `Needs Attention` + a Slack warning.

> **Pre-pull the images** so the first ticket isn't slow (optional):
> ```bash
> for img in node:20 mcr.microsoft.com/dotnet/sdk:10.0 python:3.12; do docker pull "$img"; done
> ```

---

## 8. Fill in `.env`

```bash
cd /opt/coding-bot
sudo -u coding-bot cp .env.example .env
sudo -u coding-bot nano .env      # fill every value
sudo chmod 600 .env               # it holds secrets
```

Reference:

| Variable | Example / default | Notes |
|---|---|---|
| `JIRA_BASE_URL` | `https://your-org.atlassian.net` | no trailing slash needed |
| `JIRA_EMAIL` | `bot@your-org.com` | bot account login |
| `JIRA_TOKEN` | *(from 5.1)* | |
| `JIRA_BOT_JQL` | *(see §6)* | keep it narrow |
| `JIRA_STATUS_IN_PROGRESS` | `In Progress` | must match your workflow |
| `JIRA_STATUS_IN_REVIEW` | `In Review` | |
| `JIRA_STATUS_NEEDS_ATTENTION` | `Needs Attention` | |
| `GITEA_BASE_URL` | `https://gitea.your-org.com` | |
| `GITEA_TOKEN` | *(from 5.2)* | |
| `GITEA_OWNER` | `your-org` | org/user owning the repos |
| `GITEA_BASE_BRANCH` | `main` | PR target branch |
| `SLACK_WEBHOOK_URL` | *(from 5.3)* | |
| `ANTHROPIC_API_KEY` | `sk-ant-…` | |
| `WORKDIR` | `./tickets` | scratch clones (wiped each run) |
| `POLL_INTERVAL_MS` | `30000` | how often to check Jira |
| `CODER_TIMEOUT_MS` | `1800000` | max per coding/test step (30 min) |
| `LOG_DB_PATH` | `./data/coding-bot.db` | log database |
| `LOG_WEB_HOST` | `127.0.0.1` | **keep localhost** unless you add auth |
| `LOG_WEB_PORT` | `8787` | log viewer port |

---

## 9. Smoke-test before installing the service

```bash
cd /opt/coding-bot

# 9.1 Pure-function self-check (no secrets needed):
sudo -u coding-bot npm test            # expect: "selfcheck ok"

# 9.2 Dry run: create ONE test ticket in Jira (status "Ready for Dev",
#     assigned to the bot, label repo-<one-test-repo>, a trivial task like
#     "add a hello function and a test"). Then run the bot in the foreground:
sudo -u coding-bot npm start
```

Watch the output. You should see, in order:
`picked DEV-xxx → resolve → clone → code → test → pr → done`, a PR appear in Gitea, the Jira issue
move to **In Review** with the PR link, and a Slack message. Press `Ctrl+C` to stop.

If it goes to **Needs Attention** instead, read the Slack message and the logs (§11) — common causes
are a missing `.botci.json`, a failing test, or a Jira status name mismatch.

---

## 10. Install as a systemd service

Run the bot and the log viewer as managed services that restart on failure and start at boot.

```bash
sudo cp /opt/coding-bot/deploy/coding-bot.service /etc/systemd/system/
sudo cp /opt/coding-bot/deploy/coding-bot-web.service /etc/systemd/system/
sudo systemctl daemon-reload
sudo systemctl enable --now coding-bot coding-bot-web

sudo systemctl status coding-bot            # should be "active (running)"
```

The units assume the project is at `/opt/coding-bot` and run as user `coding-bot`. If you used a
different path/user, edit `WorkingDirectory`, `ExecStart`, and `User` in both unit files first.

---

## 11. Access the logs

**Live stream** (stdout via journald):
```bash
journalctl -u coding-bot -f
```

**Query history** (SQLite, from the server):
```bash
cd /opt/coding-bot
sudo -u coding-bot npm run logs -- --ticket DEV-123        # full timeline for one ticket
sudo -u coding-bot npm run logs -- --repo api --since 1h   # one project, last hour
sudo -u coding-bot npm run logs -- --level error --detail  # failures + output tails
# flags: --ticket/--ref  --repo  --since 30m|2h|1d|ISO  --level  --phase  --run  --limit  --detail  --json
```

**Web view** (read-only, bound to localhost). From **your** machine, open an SSH tunnel:
```bash
ssh -L 8787:localhost:8787 coding-bot-server
# then browse http://localhost:8787  — filter by ref / repo / since / level
```
> The viewer has no authentication by design — only reach it over the SSH tunnel (or a VPN).
> Do **not** set `LOG_WEB_HOST=0.0.0.0` unless you put auth in front of it.

---

## 12. Troubleshooting

| Symptom | Likely cause → fix |
|---|---|
| `Missing required env vars: …` on start | A value is blank in `.env`. Fill it. |
| Startup exits immediately | Node < 20.6 (`node --version`), or `.env` unreadable (`chmod 600`, owned by `coding-bot`). |
| Ticket → `Needs Attention`, "no repos declared" | Add a `repo-<name>` label or a `repos:` line to the issue. |
| Ticket → `Needs Attention`, "has no .botci.json" | Commit `.botci.json` to that repo's root (§7). |
| `No transition to "In Review"…` | Jira status name in `.env` doesn't match your workflow, or the transition isn't allowed from the current status. |
| Tests always fail | Run the repo's `.botci.json` `test` command manually inside its image: `docker run --rm -v $PWD:/app -w /app <image> sh -c "<test>"`. |
| `permission denied` on Docker | `coding-bot` not in `docker` group, or `docker.service` down (§3). |
| `claude: command not found` | Install the CLI globally so it's on the service `PATH` (§2.4). |
| Clone/push 401 from Gitea | Token missing `write:repository` scope, or wrong `GITEA_OWNER`. |
| Web view empty | No runs logged yet, or wrong `LOG_DB_PATH`. Confirm with `npm run logs -- --limit 5`. |

Check service health anytime: `sudo systemctl status coding-bot` and `journalctl -u coding-bot -n 100`.

---

## 13. Updating & uninstalling

**Update:**
```bash
cd /opt/coding-bot
sudo -u coding-bot git pull        # (or re-copy files)
sudo systemctl restart coding-bot coding-bot-web
```

**Uninstall:**
```bash
sudo systemctl disable --now coding-bot coding-bot-web
sudo rm /etc/systemd/system/coding-bot*.service
sudo systemctl daemon-reload
sudo rm -rf /opt/coding-bot
sudo userdel -r coding-bot
```
