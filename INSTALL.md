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
| *(optional)* RavenDB client cert (`.pfx`) | lets Claude read real data (§5.5) | RavenDB admin |

The bot drives Docker to run each repo's tests, so the server needs Docker and the bot's user must
be in the `docker` group. For the code-index it also uses `uv`/Serena + language servers (§2.5) —
optional but recommended; the bot still runs without them.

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

### 2.5 Code-index service (Serena) + language servers
The bot points [Serena](https://github.com/oraios/serena) (an LSP-backed MCP server) at your
`projects/` folder so Claude understands cross-project structure — .NET `.sln`/project references and
Python package↔API imports. Serena runs on demand via `uv`:
```bash
curl -LsSf https://astral.sh/uv/install.sh | sh      # installs uv/uvx
# smoke-test that Serena resolves (first run downloads it):
uvx --from git+https://github.com/oraios/serena serena --help | head -5
```
Serena drives per-language LSP servers. Install the ones you need:
```bash
# .NET — the SDK ships the C# language server used by Serena
# (install .NET SDK 10 per https://learn.microsoft.com/dotnet/core/install/linux)
# Python:
pipx install pyright        # or: npm i -g pyright
# TypeScript/Angular:
sudo npm i -g typescript typescript-language-server
```
If Serena or a language server is missing, the bot still runs — Claude falls back to plain file
navigation and logs a warning. Override the launch command with `SERENA_CMD` in `.env`.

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
`fetch`, `node:sqlite`, `node:http`, `node:https`).

The bot expects a **`projects/` folder beside it** holding persistent clones of **all** your repos.
This is important: tickets don't name repos, so the bot discovers the full set from this folder and
Claude searches across it to find where each change belongs. **Clone every project you want the bot to
work on** (on `develop`):
```
/opt/projects/<repo>/     (default is ../projects relative to the bot; override with PROJECTS_DIR)
```
```bash
sudo -u coding-bot mkdir -p /opt/projects
# one clone per project (do this for all of them, including the docs project):
sudo -u coding-bot git clone -b develop https://gitea.your-org.com/your-org/<repo>.git /opt/projects/<repo>
```
Set `PROJECTS_DIR=/opt/projects` in `.env` (§8). A project missing a `develop` branch is skipped (with a
Slack warning) rather than blocking tickets. Add a new project later by cloning it here — no config change.

**Then pre-index once** (after cloning the projects and setting `.env`), so Serena doesn't cold-index all
projects on every ticket (which can time out the coding step):
```bash
cd /opt/coding-bot
sudo -u coding-bot npm run index        # builds projects/.serena cache (local-only, gitignored)
```
Re-run it when you add a project (or `SERENA_INDEX_CMD="… serena project index --force-full"` for a clean
rebuild). The cache survives the per-ticket git reset.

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
4. Copy the token. Note your Gitea base URL and the **owner/org that holds the repos** — this is
   `GITEA_OWNER` and it's the org in the repo URL path (e.g. `oms` in
   `https://gitea.../oms/nastro.git`), **not** the bot's personal username. The bot builds every URL as
   `GITEA_BASE_URL/GITEA_OWNER/<repo>.git`, and the token must have access to that org.

### 5.3 Slack incoming webhook
1. Create (or reuse) a Slack app: https://api.slack.com/apps → **Incoming Webhooks → Activate**.
2. **Add New Webhook to Workspace**, pick the channel for bot updates.
3. Copy the webhook URL (`https://hooks.slack.com/services/…`).

### 5.4 Anthropic API key
From https://console.anthropic.com → **API Keys → Create Key**. Copy it.

### 5.5 RavenDB client certificate (optional, read-only)
Lets Claude inspect real data while fixing data-shaped bugs and writing migrations.
1. In RavenDB Studio, generate/export a **client certificate** (`.pfx`) with **Read-only** clearance
   for the database(s) the bot should see (read-only at the DB is defense-in-depth beyond the CLI).
2. Put it on the server, readable only by the bot:
   ```bash
   sudo -u coding-bot mkdir -p /opt/coding-bot/secrets
   # copy raven.pfx into /opt/coding-bot/secrets/, then:
   sudo chmod 600 /opt/coding-bot/secrets/raven.pfx
   ```
3. You'll set `RAVENDB_URL`, `RAVENDB_CERT_PATH`, `RAVENDB_CERT_PASSWORD`, `RAVENDB_DATABASE` in §8.
   Skip this whole step if you don't need RavenDB access.

---

## 6. Configure the Jira workflow

The bot fits your existing workflow (**Ready, Work in Progress, Blocked, Test Dev**):

```
You assign a ticket to the bot and move it to  →  Work in Progress   (the bot picks it up)
  ├─ Claude implements it   → opens PR(s), STAYS in Work in Progress  (you review PR → Test Dev)
  ├─ Claude is blocked by another ticket        → Blocked  + comment (clarification)
  ├─ Claude needs specs/answers                 → Ready    + comment (the question)
  ├─ Claude clarifies / answers (e.g. env       → Ready    + comment (clarification/answer)
  │   config, not a code bug)
  └─ Technical failure (tests fail, no .botci…) → Ready    + NO comment (Slack only)
```

**Jira comments are reserved for a question, an answer, or a clarification** (the three middle cases) —
the team watches these tickets. Everything operational (PR links on success, test failures, bot/git
errors) goes to **Slack only**, never Jira.

- The bot only **transitions** to **Blocked** and **Ready** — set these in `.env` as `JIRA_STATUS_BLOCKED`
  / `JIRA_STATUS_READY` (defaults `Blocked` / `Ready`). **Your workflow must allow Work in Progress →
  Ready and Work in Progress → Blocked** transitions — otherwise the bot can't move a finished/failed
  ticket out of WIP and would re-pick it forever; as a safety net it then **parks the ticket with the
  `bot_hold` label** (skipped by polling) and warns. Remove `bot_hold` after you fix the cause. It never
  moves tickets to Test Dev — a human does that after reviewing the PR. Success **leaves the ticket in Work in Progress** and adds the **`in_pr`**
  label; a WIP ticket carrying `in_pr` is skipped. **To rework a ticket** (e.g. QA returned it to Work in
  Progress with comments), **remove the `in_pr` label** — the bot reprocesses it, feeds the comments to
  Claude, and updates the existing PR (no duplicate).
- **Tickets don't name repos.** Claude reads the summary + description, then uses the code-index to
  locate which project(s)/sub-project(s) the change belongs in and edits them — so the bot must have
  **all** your repos cloned in `projects/` (that's how it knows the universe; see §4). Write a clear
  description; that's all Claude gets.
- Workflow: assign the ticket to the bot account and move it to **Work in Progress**. If it comes back to
  **Ready** with a question, update the description and move it to Work in Progress again.

The polling query (`JIRA_BOT_JQL`) defaults to:
```
assignee = currentUser() AND status = "Work in Progress" ORDER BY created ASC
```

**Branching:** the bot branches off **`develop`** and opens PRs back into it, naming the branch
`<type>/<TICKET>_<slug>` (e.g. `fix/OMNISSIUM-1532_fixing_login_error_message`). Claude picks the
`type`. If a repo uses a different base, set `"baseBranch"` in that repo's `.botci.json` (§7).

---

## 7. Add a local `.botci.json` to each project

The bot never guesses how to test a stack — each project declares its own Docker image + test command
in a `.botci.json` at its root, **inside `projects/<repo>/`**. This file is **local-only, never
committed** (the bot adds it to `.git/info/exclude` automatically; you can also list it in the repo's
`.gitignore`). Examples live in [examples/](examples/):

```jsonc
// .NET solution (one dotnet test at the root; MSBuild resolves inter-project references)
{ "image": "mcr.microsoft.com/dotnet/sdk:10.0", "test": "dotnet test" }

// Angular
{ "image": "node:20", "test": "npm ci && npx ng test --watch=false --browsers=ChromeHeadless" }

// Node (native)
{ "image": "node:20", "test": "npm ci && npm test" }

// Python monorepo — editable-install local packages so the API can import them
{ "image": "python:3.12", "test": "pip install -e ./packages/pkg-a && pip install -r api/requirements.txt && pytest" }

// Docs-only project — never tested, always available to Claude as context
{ "kind": "docs" }

// Optional per-repo base override (if a repo doesn't use develop)
{ "image": "node:20", "test": "npm test", "baseBranch": "main" }
```

Place them:
```bash
sudo -u coding-bot nano /opt/projects/<repo>/.botci.json
```
A changed **code** repo with no `.botci.json` sends the ticket to **Ready** + a Slack warning.

Also recommended: commit a **`CLAUDE.md`** at each repo's root describing its structure (which project
is the API, which are libraries, build order) — Claude Code loads it automatically. See
[examples/repo-CLAUDE.md](examples/repo-CLAUDE.md). This is how the .NET solution/project split and the
Python package/API split get communicated.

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
| `JIRA_STATUS_BLOCKED` | `Blocked` | transition target when blocked by another ticket |
| `JIRA_STATUS_READY` | `Ready` | transition target for needs-info / technical failures |
| `JIRA_IN_PR_LABEL` | `in_pr` | label added once a PR is open; a WIP ticket with it is skipped (remove to rework) |
| `JIRA_HOLD_LABEL` | `bot_hold` | label the bot parks a ticket with when it can't transition it out of WIP (no WIP→Ready/Blocked transition); skipped by polling. Remove to retry |
| `GITEA_BASE_URL` | `https://gitea.your-org.com` | |
| `GITEA_TOKEN` | *(from 5.2)* | |
| `GITEA_OWNER` | `oms` | the **org** in the repo URL path (not your username); token must access it |
| `GITEA_BASE_BRANCH` | `develop` | branch to base off and target PRs at |
| `SLACK_WEBHOOK_URL` | *(from 5.3)* | |
| `ANTHROPIC_API_KEY` | `sk-ant-…` | |
| `PROJECTS_DIR` | `../projects` | persistent clones folder (abs path recommended, e.g. `/opt/projects`) |
| `SERENA_CMD` | *(built-in default)* | override the Serena launch command (§2.5) |
| `RAVENDB_URL` | *(optional)* | set to enable the read-only query tool (§5.5) |
| `RAVENDB_CERT_PATH` | `/opt/coding-bot/secrets/raven.pfx` | PFX client cert |
| `RAVENDB_CERT_PASSWORD` | *(pfx password)* | |
| `RAVENDB_DATABASE` | *(empty)* | optional fallback only; the model passes `--db <name>` per query (many databases) |
| `POLL_INTERVAL_MS` | `30000` | how often to check Jira |
| `CODER_TIMEOUT_MS` | `1800000` | max per Claude (code/review) step (30 min) |
| `TEST_TIMEOUT_MS` | `1200000` | max per Docker test run (20 min) |
| `REVIEW_MAX_ROUNDS` | `4` | worker↔reviewer rounds before opening the PR with unresolved notes |
| `PR_REVIEW_POLL` | `true` | poll open PRs; a human Request-changes/Comment review auto-reworks the branch |
| `CONSOLE_LOG_LEVEL` | `low` | `low`\|`medium`\|`high` — medium+ streams Claude/Docker output live |
| `ACTIVITY_LOG_LEVEL` | `low` | `low`\|`medium`\|`high` — how much detail the SQLite log records |
| `LOG_DB_PATH` | `./data/coding-bot.db` | log database |
| `LOG_WEB_HOST` | `127.0.0.1` | **keep localhost** unless you add auth |
| `LOG_WEB_PORT` | `8787` | log viewer port |

---

## 9. Smoke-test before installing the service

```bash
cd /opt/coding-bot

# 9.1 Pure-function self-check (no secrets needed):
sudo -u coding-bot npm test            # expect: "selfcheck ok"

# 9.2 Dry run: create ONE test ticket in Jira, assigned to the bot, with a clear
#     description of a trivial change in one of your cloned projects (e.g. "add a
#     /health endpoint to the API"). Move it to "Work in Progress", then run foreground:
sudo -u coding-bot npm start
```

Watch the output. You should see, in order:
`picked DEV-xxx → resolve → clone (reset to develop) → code → test → pr → done`, a PR appear in Gitea
on a branch like `fix/DEV-xxx_<slug>` into `develop`, a Slack message, and the ticket **stays in Work in
Progress** (you review the PR, then move it to Test Dev). Press `Ctrl+C` to stop.

If it goes to **Ready** or **Blocked** instead, read the Slack message and Jira comment (§11) — the bot
moves a ticket to **Ready** when it needs specs / hits a technical issue (missing `.botci.json`, missing
`develop` branch, failing test) and to **Blocked** when Claude judges it depends on another ticket.

**Optional — verify RavenDB read access** (if you set it up in §5.5). Pass `--db <name>` — there are
many databases:
```bash
sudo -u coding-bot npm run raven -- collections --db YourDb                 # collections + counts
sudo -u coding-bot npm run raven -- query "from Users limit 3" --db YourDb  # a read query
sudo -u coding-bot npm run raven -- delete users/1 --db YourDb             # must be REFUSED (read-only)
```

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
| Ticket → `Ready`, "No projects found" | Clone your repos into `projects/` (§4) — the bot discovers them there. |
| Ticket → `Ready`, "No changes produced" | Claude couldn't locate the target — make the ticket description more specific. |
| Ticket → `Ready`, "has no .botci.json" | Add a local `.botci.json` in `projects/<repo>/` (§7). |
| Ticket → `Ready`, clone/checkout of `develop` fails | The repo has no `develop` branch — create it, or set `"baseBranch"` in its `.botci.json`. |
| Bot keeps re-picking a finished ticket | It should skip tickets with a logged `done`; if the log DB was wiped, move the ticket to Test Dev. |
| `No transition to "Blocked"/"Ready"…` | The status name in `.env` doesn't match your workflow, or that transition isn't allowed from Work in Progress. |
| Tests always fail | Run the repo's `.botci.json` `test` command manually inside its image: `docker run --rm -v $PWD:/app -w /app <image> sh -c "<test>"`. |
| `permission denied` on Docker | `coding-bot` not in `docker` group, or `docker.service` down (§3). |
| `claude: command not found` | Install the CLI globally so it's on the service `PATH` (§2.4). |
| Serena/code-index warning in logs | `uv`/Serena or a language server missing (§2.5). The bot still runs without it, just with less code context. |
| `raven` refuses a read command | `RAVENDB_DATABASE` unset, cert/password wrong, or the cert lacks read access (§5.5). |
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
