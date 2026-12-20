# coding-bot

Headless bot that closes the loop **Jira → Claude Code → Docker tests → Gitea PRs → Slack**,
then stops for a human to review and merge. Node.js, no runtime dependencies (native `fetch`).

## How it works
One long-running process. Each cycle:
1. Poll Jira for the oldest issue matching `JIRA_BOT_JQL`.
2. Figure out which repos it touches (labels `repo-<name>`, or a `repos: a, b` line).
3. Clone each affected repo into `tickets/<KEY>/<repo>` on branch `bot/<KEY>`.
4. Run `claude -p` **once** over the whole workspace — a change can span several repos coherently.
5. Test **each changed repo** in Docker using that repo's own `.botci.json` (`{ image, test }`).
6. If **all** pass: push each branch, open one PR per repo, cross-link siblings.
7. Move Jira to `In Review`, post links to Slack. On any failure → `Needs Attention` + Slack, **no PRs**.

Jira status *is* the state store — no database.

## Per-repo setup
Drop a `.botci.json` at the root of each of your repos declaring how to test it. See [examples/](examples/):
```json
{ "image": "mcr.microsoft.com/dotnet/sdk:10.0", "test": "dotnet test" }
```
A changed repo with no `.botci.json` sends the ticket to `Needs Attention` — the bot never guesses the stack.

## Run
```bash
cp .env.example .env   # fill in tokens
npm test               # pure-function self-check (no secrets needed)
npm start              # start the loop
```

## Logs (what the bot did, and when)
Every step is written to a SQLite file (`LOG_DB_PATH`, default `data/coding-bot.db`) via Node's
built-in `node:sqlite` — no server, no dependency. stdout still streams to journald for live tailing.

Query history from the CLI:
```bash
npm run logs -- --ticket DEV-123            # full timeline for one ticket
npm run logs -- --repo api --since 1h       # one project, last hour
npm run logs -- --level error --detail      # failures with output tails
# flags: --ticket/--ref --repo --since 30m|2h|1d|ISO --level --phase --run --limit --detail --json
```
Or browse it: `npm run web` → a read-only page on `127.0.0.1:8787` (localhost only). Reach it with an
SSH tunnel: `ssh -L 8787:localhost:8787 server`, then open http://localhost:8787 and filter by
ref / repo / since / level.

Each row: `ts, run_id, source, ref` (ticket), `repo, phase, level, message, detail` (JSON — PR URLs,
last ~2KB of Claude/test output, error stacks).

## Deploy (Ubuntu, no GUI)
Needs Node 20.6+, Docker, git, and the `claude` CLI on `PATH`.
```bash
sudo cp -r . /opt/coding-bot && cd /opt/coding-bot
sudo useradd -r -G docker coding-bot          # Docker socket access
sudo cp deploy/coding-bot.service deploy/coding-bot-web.service /etc/systemd/system/
sudo systemctl enable --now coding-bot coding-bot-web
journalctl -u coding-bot -f                    # live stream
```

## Not in v1 (ask to add)
Two-way Slack Q&A, auto-merge on green, cross-repo integration tests, concurrent tickets, metrics/history DB.
