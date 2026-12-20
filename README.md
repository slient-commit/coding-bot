# coding-bot

Headless bot that closes the loop **Jira → Claude Code → Docker tests → Gitea PRs → Slack**,
then stops for a human to review and merge. Node.js, no runtime dependencies (native `fetch`).

## Layout
The bot lives beside a `projects/` folder of **persistent clones** of all your repos (one is a
docs-only project — architecture notes — always present as context):
```
coding-bot/            # this repo
projects/              # PROJECTS_DIR (default ../projects) = Claude's cwd + code-index root
  .mcp.json            # bot-generated: Serena code-index MCP
  CLAUDE.md            # bot-generated: in-scope repos, tools, rules
  .bot-meta.json       # Claude writes { type, slug }
  <repo>/  (.botci.json is LOCAL, gitignored)
  architecture-docs/   # .botci.json kind:"docs" → never tested, always context
```

## How it works
One long-running process. Each cycle:
1. Poll Jira for the oldest issue matching `JIRA_BOT_JQL`.
2. Resolve which repos it touches (labels `repo-<name>`, or a `repos: a, b` line).
3. **The bot owns git**: for each affected repo → `fetch`, hard-reset to **`develop`** at origin, `clean` (keeping `.botci.json`). Clones on first use.
4. Generate `.mcp.json` (Serena code-index) + workspace `CLAUDE.md`, then run `claude -p` **once** over `projects/` — a change can span several repos coherently, with cross-project code intelligence.
5. Test **each changed repo** in Docker via its own `.botci.json` (`docs` repos skip tests).
6. If **all** pass: create one branch `<type>/<TICKET>_<slug>` off develop (Claude picks `type`), push + open a PR per repo (into develop), cross-link siblings.
7. Move Jira to `In Review`, post links to Slack. On any failure → `Needs Attention` + Slack, **no PRs**.

Jira status *is* the state store — no database. The model only edits files; it never runs git.

## Per-repo setup (`.botci.json`, local-only)
Place a `.botci.json` at each project's root in `projects/` — **keep it out of git** (the bot adds it to
`.git/info/exclude`, or add it to the repo's `.gitignore`). It declares how to test that stack. See [examples/](examples/):
```json
{ "image": "mcr.microsoft.com/dotnet/sdk:10.0", "test": "dotnet test" }
```
- Docs-only project: `{ "kind": "docs" }` — never tested, always available as context.
- Per-repo base override: add `"baseBranch": "main"` if a repo doesn't use `develop`.
- A changed code repo with no `.botci.json` → `Needs Attention` (the bot never guesses the stack).

Commit a `CLAUDE.md` at each repo root describing its structure (esp. .NET solutions, Python
package/API layout) — Claude Code loads it automatically. See [examples/repo-CLAUDE.md](examples/repo-CLAUDE.md).

## Code context (Serena) & RavenDB
- **Code-index**: the bot points the [Serena](https://github.com/oraios/serena) MCP server at `projects/`
  so Claude gets symbol/reference/dependency intelligence across multi-project .NET solutions and
  Python package↔API imports. Install per [INSTALL.md](INSTALL.md); override the launch with `SERENA_CMD`.
- **RavenDB (read-only)**: set `RAVENDB_*` and the model can inspect real data while fixing data-shaped
  bugs / writing migrations: `npm run raven -- query "from Users limit 5"` (also `get <id>`, `collections`).
  Read-only allowlist; give the PFX cert read-only clearance too.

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
Needs Node 20.6+, Docker, git, the `claude` CLI, and (for the code-index) `uv`/Serena + language
servers — see [INSTALL.md](INSTALL.md) for the full setup.
```bash
sudo cp -r . /opt/coding-bot && cd /opt/coding-bot
sudo useradd -r -G docker coding-bot          # Docker socket access
sudo cp deploy/coding-bot.service deploy/coding-bot-web.service /etc/systemd/system/
sudo systemctl enable --now coding-bot coding-bot-web
journalctl -u coding-bot -f                    # live stream
```

## Not in v1 (ask to add)
Two-way Slack Q&A, auto-merge on green, cross-repo integration tests, concurrent tickets,
RavenDB writes / mounting the cert into test containers, a persistent code-index daemon.
