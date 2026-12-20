import { config } from './config.js';
import { run } from './exec.js';

const { baseUrl, token, owner, baseBranch } = config.gitea;

// Clone URL with the token embedded so git auth is non-interactive.
function cloneUrl(repo) {
  const u = new URL(`${baseUrl}/${owner}/${repo}.git`);
  u.username = token; // Gitea accepts a personal access token as the username
  return u.toString();
}

export async function clone(repo, dest, branch) {
  await run('git', ['clone', cloneUrl(repo), dest]);
  await run('git', ['-C', dest, 'checkout', '-b', branch]);
}

export async function commitAndPush(dir, branch, message) {
  await run('git', ['-C', dir, 'add', '-A']);
  await run('git', ['-C', dir, '-c', 'user.name=coding-bot', '-c', 'user.email=bot@local',
    'commit', '-m', message]);
  await run('git', ['-C', dir, 'push', 'origin', branch]);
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

export async function createPR(repo, branch, title, body) {
  const pr = await giteaApi(`/repos/${owner}/${repo}/pulls`, { head: branch, base: baseBranch, title, body });
  return { url: pr.html_url, number: pr.number };
}

export async function commentOnPR(repo, number, body) {
  await giteaApi(`/repos/${owner}/${repo}/issues/${number}/comments`, { body });
}
