import { config } from './config.js';
import { run } from './exec.js';
import { branchMatchesKey, isActionableReview } from './branch.js';

const { baseUrl, token, owner } = config.gitea;

// git wrapper: stream the command's output to the console only at high verbosity.
const git = (args, opts) => run('git', args, { stream: config.consoleLevel >= 3, ...opts });

// Clone URL with the token embedded so git auth is non-interactive.
function cloneUrl(repo) {
  const u = new URL(`${baseUrl}/${owner}/${repo}.git`);
  u.username = token; // Gitea accepts a personal access token as the username
  return u.toString();
}

// Fresh clone directly on the base branch (fails if the base branch doesn't exist).
export async function cloneBase(repo, dest, base) {
  await git(['clone', '-b', base, cloneUrl(repo), dest]);
}

// Point an existing clone's origin at the token-authed URL, so fetch/push work even when a human
// cloned the repo without the bot's credentials.
export async function setAuthRemote(dir, repo) {
  await git(['-C', dir, 'remote', 'set-url', 'origin', cloneUrl(repo)]);
}

async function commit(dir, message) {
  await git(['-C', dir, 'add', '-A']);
  await git(['-C', dir, '-c', 'user.name=coding-bot', '-c', 'user.email=bot@local',
    'commit', '-m', message]);
}

// New branch off the current (develop) HEAD, commit, push.
export async function createBranchCommitPush(dir, branch, message) {
  await git(['-C', dir, 'checkout', '-b', branch]);
  await commit(dir, message);
  await git(['-C', dir, 'push', 'origin', branch]);
}

// Reuse an existing PR's branch: point it at the new work and force-update (lease-guarded).
export async function forcePush(dir, branch, message) {
  await git(['-C', dir, 'checkout', '-B', branch]); // move branch to current (develop+changes) HEAD
  await commit(dir, message);
  await git(['-C', dir, 'fetch', 'origin', branch]).catch(() => {}); // refresh the lease
  await git(['-C', dir, 'push', '--force-with-lease', 'origin', branch]);
}

// Does this branch already exist on the remote? (Claude's suggested name may collide with a re-run.)
export async function remoteBranchExists(dir, branch) {
  const out = await git(['-C', dir, 'ls-remote', '--heads', 'origin', branch]);
  return out.trim().length > 0;
}

// Return the working copy to base and drop the local feature branch (avoid buildup).
export async function cleanupBranch(dir, base, branch) {
  await git(['-C', dir, 'checkout', base]);
  await git(['-C', dir, 'branch', '-D', branch]).catch(() => {});
}

async function giteaApi(method, path, body) {
  const res = await fetch(`${baseUrl}/api/v1${path}`, {
    method,
    headers: { Authorization: `token ${token}`, 'Content-Type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  if (!res.ok) throw new Error(`Gitea ${method} ${path} → ${res.status} ${await res.text()}`);
  return res.status === 204 ? null : res.json();
}

export async function createPR(repo, branch, base, title, body) {
  const pr = await giteaApi('POST', `/repos/${owner}/${repo}/pulls`, { head: branch, base, title, body });
  return { url: pr.html_url, number: pr.number };
}

export async function commentOnPR(repo, number, body) {
  await giteaApi('POST', `/repos/${owner}/${repo}/issues/${number}/comments`, { body });
}

export async function updatePR(repo, number, body) {
  await giteaApi('PATCH', `/repos/${owner}/${repo}/pulls/${number}`, { body });
}

// Open PR for this ticket in a repo (matched by the branch name), or null.
export async function listOpenPrForKey(repo, key) {
  const pr = (await listOpenPrs(repo)).find(p => branchMatchesKey(p.branch, key));
  return pr || null;
}

export async function listOpenPrs(repo) {
  const prs = await giteaApi('GET', `/repos/${owner}/${repo}/pulls?state=open&limit=50`);
  return (prs || []).map(p => ({ number: p.number, branch: p.head?.ref || '', url: p.html_url }));
}

// Actionable (request-changes/comment, non-dismissed, has content) reviews on a PR, newest id first.
export async function prReviews(repo, number) {
  const reviews = await giteaApi('GET', `/repos/${owner}/${repo}/pulls/${number}/reviews`);
  return (reviews || [])
    .filter(isActionableReview)
    .map(r => ({ id: r.id, state: r.state, body: r.body || '', user: r.user?.login || 'reviewer', commentsCount: r.comments_count || 0 }))
    .sort((a, b) => b.id - a.id);
}

export async function prReviewComments(repo, number, reviewId) {
  const comments = await giteaApi('GET', `/repos/${owner}/${repo}/pulls/${number}/reviews/${reviewId}/comments`);
  return (comments || []).map(c => ({ path: c.path, line: c.new_position ?? c.position, body: c.body || '' }));
}
