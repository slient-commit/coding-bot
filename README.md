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
1. Poll Jira for tickets in **Work in Progress** assigned to the bot (`JIRA_BOT_JQL`); pick the first **without the `in_pr` label**. (The bot adds `in_pr` once a PR is open; **remove it** — e.g. after QA returns the ticket with comments — to have the bot rework it. The ticket's comments are fed to Claude.)
2. **Discover** all projects (every git repo cloned in `projects/`) — tickets don't name repos; Claude locates the target.
3. **The bot owns git**: **every** discovered repo → `fetch`, hard-reset to **`develop`** at origin, `clean` (keeping `.botci.json`). A repo that can't reset (no `develop`) is skipped with a Slack warning.
4. Generate `.mcp.json` (Serena code-index over all of `projects/`) + workspace `CLAUDE.md` — including the ticket description, its comments, and its **parent + dependency tickets** (parent chain, issue links, and `PROJECT-123` keys mentioned in the text) so a brief ticket still has scope. Then run `claude -p` **once**. Claude **locates** the right project(s)/sub-project(s), edits them, and writes its **outcome** to `.bot-meta.json`. The bot PRs whatever actually changed.

   > Tip: keep Jira **parent/epic** and **issue links** (blocks, depends on, relates to) accurate — the bot reads them, so good links mean better scope and fewer hallucinations.
5. Act on the outcome:
   - **done** → **worker↔reviewer loop**: each round tests the changed repos (Docker) and a second Claude reviews the diff, returning `LGTM` or leveled items (`info`/`warning`/`error`/`fatal`). The worker addresses any items; repeat until **LGTM + tests pass** (or `REVIEW_MAX_ROUNDS`). Then open one branch `<type>/<TICKET>_<slug>` off develop, push + PR per repo into develop, cross-link. PR **title** `KEY: type: summary`, **body** written by Claude (`.bot-pr.md`, no signature). **Ticket stays in Work in Progress** (a human reviews → Test Dev). Rounds exhausted with tests green → PR opens with an *Unresolved reviewer notes* section; tests still red → **Ready**.
   - **blocked** (needs another dev's ticket) → move to **Blocked** + a brief comment.
   - **needs-info** (needs specs/answers) → move to **Ready** + a comment with the questions.
   - **clarify** (not a code change — e.g. "it's env config, not a code bug" — or answering a question in the comments) → move to **Ready** + that comment.

   **Jira comments are reserved for a question / answer / clarification** (the three outcomes above) — the team watches these tickets, so everything operational (PR links on success, test failures, bot/git errors) goes to **Slack only**, never Jira.

   The whole loop is logged — `npm run logs -- --ticket KEY --phase review` shows each round's verdict/items (spot runaway loops).

**Branches & reworks:** one branch name per ticket, different content per project. At push time, for each repo Claude changed: if that project already has an **open** PR for the ticket → force-push to its branch and update the PR (no duplicate); otherwise a fresh branch off develop (`-2`/`-3` suffix if the name clashes). On a rework Claude works from develop and the review loop guards against under-reproducing the original change before anything is pushed.

**Rework triggers:** (1) remove the `in_pr` label, or (2) **leave a review on the open PR** — the bot polls its open PRs and, on a new *Request-changes* or *Comment* review, reworks the branch to address it (the review body + inline comments go into Claude's context), force-pushes, and comments "please re-review". Approvals do nothing. Dedup is by review id, so the same review isn't redone. Disable with `PR_REVIEW_POLL=false`.
6. **Slack fires on every event** (pickup + outcome), verbose, private to you. Jira comments stay minimal (the team sees them).

The model only edits files and picks the outcome; it never runs git. The events log doubles as the
"already done" record so finished-but-still-WIP tickets aren't re-worked.

## Per-repo setup (`.botci.json`, local-only)
Place a `.botci.json` at each project's root in `projects/` — **keep it out of git** (the bot adds it to
`.git/info/exclude`, or add it to the repo's `.gitignore`). It declares how to test that stack. See [examples/](examples/):
```json
{ "image": "mcr.microsoft.com/dotnet/sdk:10.0", "test": "dotnet test" }
```
- Docs-only project: `{ "kind": "docs" }` — never tested, always available as context.
- Per-repo base override: add `"baseBranch": "main"` if a repo doesn't use `develop`.
- The `test` command **must terminate** — use CI/non-watch flags (`ng test --watch=false`, `CI=true`, `vitest run`); a watch-mode or server command hangs until `TEST_TIMEOUT_MS` (default 20 min) then fails the ticket to Ready.
- Set `test` to the **intended** command even if the project has no suite yet — Claude is told how each project is verified and **writes the missing tests** to make that command pass. If Claude may add test deps, prefer a command that tolerates lockfile updates (e.g. `npm install && npm test`) or expect it to update the lockfile.
- A changed code repo with no `.botci.json` → ticket moved to **Ready** (the bot never guesses the stack).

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

**Verbosity** — `CONSOLE_LOG_LEVEL` and `ACTIVITY_LOG_LEVEL` (independent), each `low|medium|high`:
- **low** (default): phase boundaries only — plus every warn/error (severity always shows).
- **medium**: + a "starting…" line per stage **and live streaming** of Claude's and Docker's output, so
  the long `code`/`test` steps aren't silent. Run `CONSOLE_LOG_LEVEL=medium npm start` to watch Claude work.
- **high**: + live git output and the full `detail` blob.

Set them independently, e.g. keep the console quiet (`low`) but record everything to the DB (`high`).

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
