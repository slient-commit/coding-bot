import { readFile, writeFile, appendFile, readdir, rm } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { config } from './config.js';
import { run } from './exec.js';
import * as gitea from './gitea.js';

const projectsDir = config.projectsDir;

// git wrapper: stream the command's output to the console only at high verbosity.
const git = (args, opts) => run('git', args, { stream: config.consoleLevel >= 3, ...opts });

// Every project the bot manages = each git repo cloned under projects/. Tickets don't name repos;
// Claude locates the target itself, so the bot works over the whole discovered set.
export async function listRepos() {
  if (!existsSync(projectsDir)) return [];
  const entries = await readdir(projectsDir, { withFileTypes: true });
  const repos = [];
  for (const e of entries) {
    if (e.isDirectory() && existsSync(join(projectsDir, e.name, '.git'))) repos.push(e.name);
  }
  return repos;
}

// Keep bot-local files out of git without touching the repo: add them to .git/info/exclude.
// .botci.json = per-repo test config; .serena/ = Serena's on-disk index cache (must survive resets).
const LOCAL_IGNORES = ['.botci.json', '.serena/'];
async function excludeLocal(dir) {
  const ex = join(dir, '.git', 'info', 'exclude');
  const lines = (existsSync(ex) ? await readFile(ex, 'utf8') : '').split('\n');
  const missing = LOCAL_IGNORES.filter(p => !lines.includes(p));
  if (missing.length) await appendFile(ex, '\n' + missing.join('\n') + '\n');
}

// Bring a persistent working copy to a clean <base> at origin's latest, preserving .botci.json.
// Clones on first use. Missing base branch throws → caller moves the ticket to Ready.
export async function ensureAndReset(repo, base) {
  const dir = join(projectsDir, repo);
  if (!existsSync(join(dir, '.git'))) {
    await gitea.cloneBase(repo, dir, base); // clone -b <base>; fails loudly if base is missing
  } else {
    await gitea.setAuthRemote(dir, repo); // ensure fetch/push use the bot token
    await git(['-C', dir, 'fetch', 'origin']);
    await git(['-C', dir, 'checkout', '-f', base]); // discard any leftover changes
    await git(['-C', dir, 'reset', '--hard', `origin/${base}`]);
    await git(['-C', dir, 'clean', '-fd', '-e', '.botci.json', '-e', '.serena']);
  }
  await excludeLocal(dir);
  return dir;
}

// Repos that actually have uncommitted code changes after the coder ran.
// Bot-generated files live at the projects root (not inside repos) and .botci.json is excluded,
// so status reflects only real code.
export async function changedRepos(repos) {
  const changed = [];
  for (const repo of repos) {
    const status = await git(['-C', join(projectsDir, repo), 'status', '--porcelain']);
    if (status.trim()) changed.push(repo);
  }
  return changed;
}

// Each repo declares its own image + test command, or kind:"docs" to skip testing.
export async function readBotCI(repo) {
  const p = join(projectsDir, repo, '.botci.json');
  if (!existsSync(p)) throw new Error(`${repo} has no .botci.json`);
  const cfg = JSON.parse(await readFile(p, 'utf8'));
  cfg.kind ||= 'code';
  if (cfg.kind === 'code' && (!cfg.image || !cfg.test)) {
    throw new Error(`${repo}/.botci.json must set "image" and "test" (or "kind":"docs")`);
  }
  return cfg;
}

// Base branch for a repo: its local .botci.json override, else the global default.
export async function baseBranchFor(repo) {
  const p = join(projectsDir, repo, '.botci.json');
  if (existsSync(p)) {
    try { const c = JSON.parse(await readFile(p, 'utf8')); if (c.baseBranch) return c.baseBranch; } catch {}
  }
  return config.gitea.baseBranch;
}

// Claude's handoff: the conventional type + slug it chose for the branch.
export async function readBotMeta() {
  const p = join(projectsDir, '.bot-meta.json');
  if (!existsSync(p)) return null;
  try { return JSON.parse(await readFile(p, 'utf8')); } catch { return null; }
}

const HANDOFFS = ['.bot-meta.json', '.bot-review.json', '.bot-pr.md'];

// Remove last run's handoff files so a stale verdict/meta can't leak into this ticket.
export async function clearHandoffs() {
  for (const f of HANDOFFS) await rm(join(projectsDir, f), { force: true });
}

// Remove just the reviewer's verdict (so a round that fails to write it can't read a stale one).
export async function clearReview() {
  await rm(join(projectsDir, '.bot-review.json'), { force: true });
}

// Interpret the reviewer's .bot-review.json. Approved when it says LGTM or has no items.
export function parseReview(obj) {
  const items = Array.isArray(obj?.items) ? obj.items : [];
  const approved = obj?.verdict === 'LGTM' || items.length === 0;
  return { approved, items };
}

export async function readBotReview() {
  const p = join(projectsDir, '.bot-review.json');
  if (!existsSync(p)) return null;
  try { return parseReview(JSON.parse(await readFile(p, 'utf8'))); } catch { return null; }
}

// The PR description the worker wrote (detailed, no signature), or null.
export async function readBotPr() {
  const p = join(projectsDir, '.bot-pr.md');
  if (!existsSync(p)) return null;
  const text = (await readFile(p, 'utf8')).trim();
  return text || null;
}

// Soft-read each repo's .botci.json to tell Claude exactly how the bot will verify its work.
async function describeTests(repos) {
  const lines = [];
  for (const repo of repos) {
    const p = join(projectsDir, repo, '.botci.json');
    if (!existsSync(p)) {
      lines.push(`- \`${repo}\` → ⚠️ no \`.botci.json\`; a change here can't be verified and routes the ticket to Ready.`);
      continue;
    }
    let cfg;
    try { cfg = JSON.parse(await readFile(p, 'utf8')); } catch { cfg = {}; }
    if (cfg.kind === 'docs') lines.push(`- \`${repo}\` → not tested (docs).`);
    else if (cfg.image && cfg.test) lines.push(`- \`${repo}\` → the bot will run \`${cfg.test}\` in \`${cfg.image}\` after you finish.`);
    else lines.push(`- \`${repo}\` → ⚠️ incomplete \`.botci.json\` (needs \`image\` + \`test\`); routes to Ready.`);
  }
  return lines.join('\n');
}

// Build the ticket-context sections (full description, discussion, related tickets) for CLAUDE.md.
function contextSections({ description, comments = [], related = [], prReview = null }) {
  let s = '';
  if (prReview) s += `\n## PR review feedback (address every point — a human reviewed the open PR)\n${prReview}\n`;
  if (description) s += `\n## Ticket\n${description}\n`;
  if (comments.length) {
    s += `\n## Discussion (comments)\n` + comments.map(c => `- **${c.author}:** ${c.body}`).join('\n') + '\n';
  }
  if (related.length) {
    s += `\n## Related tickets (parent & dependencies — read these for scope)\n` +
      related.map(r => `### ${r.relation}: ${r.key} — ${r.summary}\n${r.description || '(no description)'}`).join('\n\n') + '\n';
  }
  return s;
}

// Write the Serena code-index MCP config + a workspace CLAUDE.md the model reads automatically.
export async function writeContextFiles(key, summary, repos, ctx = {}) {
  const repoList = repos.length ? repos.join(', ') : '(none discovered)';
  const testsSection = await describeTests(repos);
  const [command, ...args] = config.serenaCmd.split(' ');
  await writeFile(
    join(projectsDir, '.mcp.json'),
    JSON.stringify({ mcpServers: { serena: { command, args: [...args, '--project', projectsDir] } } }, null, 2),
  );

  const ravenJs = join(config.botRoot, 'src', 'raven.js');
  const ravenLine = config.ravendb
    ? `- **RavenDB (read-only)**: inspect real data with ` +
      `\`node ${ravenJs} query "from Users limit 5"\` (also \`get <docId>\`, \`collections\`). ` +
      `With no \`--db\`, it searches the configured databases in order and prints which one the data came ` +
      `from (\`// database: <name>\`); pass \`--db <DatabaseName>\` to target one. ` +
      `Read-only — use it to understand data-shaped bugs and migrations.`
    : '';

  const md = `# Ticket ${key}

**Task:** ${summary}

**Projects available here:** ${repoList}

The ticket does **not** say which project to change. Figure it out: use the code-index to locate where
this feature/bug lives, then edit the right files — possibly across several projects and their
sub-projects (.NET \`.csproj\`, Python packages). Edit **only** what the ticket needs; leave everything
else untouched. If you can't confidently locate it, use \`needs-info\` below instead of guessing.
${contextSections(ctx)}
## Rules
- Do **not** run git, commit, push, or switch branches — the bot handles all git.
- **Always** end by writing \`.bot-meta.json\` at this folder's root with your outcome — one of:
  \`\`\`json
  // you implemented the change:
  { "outcome": "done", "type": "fix", "slug": "short_snake_case_summary" }
  // blocked by work in another ticket (name it + the dev if you can infer them):
  { "outcome": "blocked", "message": "Needs OMNISSIUM-1600 (auth refactor, @dev) merged first." }
  // you need answers/specs before you can implement it:
  { "outcome": "needs-info", "message": "Which roles see the admin panel? Expected error copy?" }
  // it's NOT a code change, or you're answering a question in the comments:
  { "outcome": "clarify", "message": "Not a code bug — the API 500s because RAVENDB_URL is unset in dev. No code change needed." }
  \`\`\`
  \`type\` ∈ feat|fix|chore|refactor|docs|test|perf|build|ci|style. For \`blocked\`/\`needs-info\`/\`clarify\`,
  don't change code — just write the file. These three post a comment to the ticket (watched by the team),
  so write \`message\` as a clear question, answer, or clarification for a human — short and specific.
- For a \`done\` outcome, also write **\`.bot-pr.md\`** — the pull-request description: what you changed
  and why, in clear prose/bullets. **No signature, no "automated change" boilerplate.** This becomes the
  PR body verbatim.
- Every project you change **must have a passing automated test for your change** — see below.
- A **reviewer** (another Claude) will inspect your diff and may return feedback items; the bot will send
  them back to you to address, and this repeats until the review is clean. Expect to iterate.

## How your work is tested
After you finish, the bot runs each changed project's test command in Docker:
${testsSection}

**You are responsible for making that command pass.** If your change isn't covered by a test — or the
project has **no test setup at all** — create it: add the test script, a test runner, and a test for your
change (following the project's language/conventions). If you add test dependencies, update the manifest
**and its lockfile** so the install step (\`npm ci\`, \`dotnet restore\`, \`pip install\`) still succeeds.
Run the command locally to confirm it passes before you finish. Don't leave a change untested.

## Tools & context
- **Serena** code-index MCP is available — use it to find symbols, references, and cross-project
  dependencies (.NET \`.sln\`/project references, Python package↔API imports) instead of guessing.
- Other folders here are sibling projects (including architecture docs) — read them for context.
${ravenLine}

## Multi-project notes
- .NET: respect the solution and inter-project references; build/test via the solution.
- Python: internal packages are imported by the APIs — keep package boundaries intact.
`;
  await writeFile(join(projectsDir, 'CLAUDE.md'), md);
}
