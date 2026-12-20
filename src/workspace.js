import { mkdir, rm, readFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { config } from './config.js';
import { run } from './exec.js';
import * as gitea from './gitea.js';

// Clone every affected repo under tickets/<KEY>/<repo>, each on branch bot/<KEY>,
// so one Claude Code run sees them all together.
export async function prepare(key, repos) {
  const root = join(config.workdir, key);
  await rm(root, { recursive: true, force: true });
  await mkdir(root, { recursive: true });
  const branch = `bot/${key}`;
  for (const repo of repos) await gitea.clone(repo, join(root, repo), branch);
  return { root, branch };
}

// Repos that actually have uncommitted changes after the coder ran.
export async function changedRepos(root, repos) {
  const changed = [];
  for (const repo of repos) {
    const status = await run('git', ['-C', join(root, repo), 'status', '--porcelain']);
    if (status.trim()) changed.push(repo);
  }
  return changed;
}

// Each repo declares its own Docker image + test command. No guessing the stack.
export async function readBotCI(root, repo) {
  const p = join(root, repo, '.botci.json');
  if (!existsSync(p)) throw new Error(`${repo} has no .botci.json`);
  const cfg = JSON.parse(await readFile(p, 'utf8'));
  if (!cfg.image || !cfg.test) throw new Error(`${repo}/.botci.json must set "image" and "test"`);
  return cfg;
}
