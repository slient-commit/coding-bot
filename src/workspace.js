import { readFile, writeFile, appendFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { config } from './config.js';
import { run } from './exec.js';
import * as gitea from './gitea.js';

const projectsDir = config.projectsDir;

// Make .botci.json local-only without touching the repo: add it to .git/info/exclude.
async function excludeBotCI(dir) {
  const ex = join(dir, '.git', 'info', 'exclude');
  const current = existsSync(ex) ? await readFile(ex, 'utf8') : '';
  if (!current.split('\n').includes('.botci.json')) {
    await appendFile(ex, '\n.botci.json\n');
  }
}

// Bring a persistent working copy to a clean <base> at origin's latest, preserving .botci.json.
// Clones on first use. Missing base branch throws → caller sends the ticket to Needs Attention.
export async function ensureAndReset(repo, base) {
  const dir = join(projectsDir, repo);
  if (!existsSync(join(dir, '.git'))) {
    await gitea.cloneBase(repo, dir, base); // clone -b <base>; fails loudly if base is missing
  } else {
    await run('git', ['-C', dir, 'fetch', 'origin']);
    await run('git', ['-C', dir, 'checkout', '-f', base]); // discard any leftover changes
    await run('git', ['-C', dir, 'reset', '--hard', `origin/${base}`]);
    await run('git', ['-C', dir, 'clean', '-fd', '-e', '.botci.json']);
  }
  await excludeBotCI(dir);
  return dir;
}

// Repos that actually have uncommitted code changes after the coder ran.
// Bot-generated files live at the projects root (not inside repos) and .botci.json is excluded,
// so status reflects only real code.
export async function changedRepos(repos) {
  const changed = [];
  for (const repo of repos) {
    const status = await run('git', ['-C', join(projectsDir, repo), 'status', '--porcelain']);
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

// Write the Serena code-index MCP config + a workspace CLAUDE.md the model reads automatically.
export async function writeContextFiles(key, summary, repos) {
  const [command, ...args] = config.serenaCmd.split(' ');
  await writeFile(
    join(projectsDir, '.mcp.json'),
    JSON.stringify({ mcpServers: { serena: { command, args: [...args, '--project', projectsDir] } } }, null, 2),
  );

  const ravenLine = config.ravendb
    ? `- **RavenDB (read-only)**: inspect real data with ` +
      `\`node ${join(config.botRoot, 'src', 'raven.js')} query "from Users limit 5"\` ` +
      `(also \`get <docId>\`, \`collections\`). Read-only — use it to understand data-shaped bugs and migrations.`
    : '';

  const md = `# Ticket ${key}

**Task:** ${summary}

**In-scope repos (edit only these):** ${repos.join(', ')}

## Rules
- Do **not** run git, commit, push, or switch branches — the bot handles all git.
- When done, write \`.bot-meta.json\` at this folder's root:
  \`\`\`json
  { "type": "fix", "slug": "short_snake_case_summary" }
  \`\`\`
  \`type\` ∈ feat|fix|chore|refactor|docs|test|perf|build|ci|style.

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
