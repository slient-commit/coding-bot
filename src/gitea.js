import { config } from './config.js';
import { run } from './exec.js';

const { baseUrl, token, owner } = config.gitea;

// Clone URL with the token embedded so git auth is non-interactive.
function cloneUrl(repo) {
  const u = new URL(`${baseUrl}/${owner}/${repo}.git`);
  u.username = token; // Gitea accepts a personal access token as the username
  return u.toString();
}

// Fresh clone directly on the base branch (fails if the base branch doesn't exist).
export async function cloneBase(repo, dest, base) {
  await run('git', ['clone', '-b', base, cloneUrl(repo), dest]);
}

// Point an existing clone's origin at the token-authed URL, so fetch/push work even when a human
// cloned the repo without the bot's credentials.
export async function setAuthRemote(dir, repo) {
  await run('git', ['-C', dir, 'remote', 'set-url', 'origin', cloneUrl(repo)]);
}

// Create the conventional branch off the current (base) HEAD, commit, push.
export async function createBranchCommitPush(dir, branch, message) {
  await run('git', ['-C', dir, 'checkout', '-b', branch]);
  await run('git', ['-C', dir, 'add', '-A']);
  await run('git', ['-C', dir, '-c', 'user.name=coding-bot', '-c', 'user.email=bot@local',
    'commit', '-m', message]);
  await run('git', ['-C', dir, 'push', 'origin', branch]);
}

// Does this branch already exist on the remote? (Claude's suggested name may collide with a re-run.)
export async function remoteBranchExists(dir, branch) {
  const out = await run('git', ['-C', dir, 'ls-remote', '--heads', 'origin', branch]);
  return out.trim().length > 0;
}

// Return the working copy to base and drop the local feature branch (avoid buildup).
export async function cleanupBranch(dir, base, branch) {
  await run('git', ['-C', dir, 'checkout', base]);
  await run('git', ['-C', dir, 'branch', '-D', branch]).catch(() => {});
}

async function giteaApi(path, body) {
  const res = await fetch(`${baseUrl}/api/v1${path}`, {
    method: 'POST',
    headers: { Authorization: `token ${token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  if (!res.ok) throw new Error(`Gitea POST ${path} → ${res.status} ${await res.text()}`);
  return res.json();
}

export async function createPR(repo, branch, base, title, body) {
  const pr = await giteaApi(`/repos/${owner}/${repo}/pulls`, { head: branch, base, title, body });
  return { url: pr.html_url, number: pr.number };
}

export async function commentOnPR(repo, number, body) {
  await giteaApi(`/repos/${owner}/${repo}/issues/${number}/comments`, { body });
}
