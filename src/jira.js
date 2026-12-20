import { config } from './config.js';

const { baseUrl, email, token, jql } = config.jira;
const auth = 'Basic ' + Buffer.from(`${email}:${token}`).toString('base64');

async function jira(path, init = {}) {
  const res = await fetch(`${baseUrl}${path}`, {
    ...init,
    headers: {
      Authorization: auth,
      'Content-Type': 'application/json',
      Accept: 'application/json',
      ...init.headers,
    },
  });
  if (!res.ok) throw new Error(`Jira ${init.method || 'GET'} ${path} → ${res.status} ${await res.text()}`);
  return res.status === 204 ? null : res.json();
}

// Up to `max` issues matching the bot's JQL (oldest first). The caller filters out ones it has
// already completed — success leaves the ticket in Work in Progress, so a single-fetch would stick.
// Uses the current /search/jql endpoint (the old /search was removed, CHANGE-2046).
export async function nextIssues(max = 50) {
  const data = await jira('/rest/api/3/search/jql', {
    method: 'POST',
    body: JSON.stringify({ jql, maxResults: max, fields: ['summary', 'description', 'labels'] }),
  });
  return (data.issues || []).map(issue => ({
    key: issue.key,
    summary: issue.fields.summary,
    description: adfToText(issue.fields.description),
    repos: resolveRepos(issue.fields),
  }));
}

// Which of the 7 repos a ticket touches: labels `repo-<name>` first, else a `repos: a, b` line.
export function resolveRepos(fields) {
  const fromLabels = (fields.labels || [])
    .filter(l => l.startsWith('repo-'))
    .map(l => l.slice('repo-'.length));
  if (fromLabels.length) return fromLabels;

  const m = adfToText(fields.description).match(/repos?\s*:\s*([^\n]+)/i);
  return m ? m[1].split(',').map(s => s.trim()).filter(Boolean) : [];
}

// Flatten Atlassian Document Format (or a plain string) to text — we only need its words.
export function adfToText(node) {
  if (!node) return '';
  if (typeof node === 'string') return node;
  let out = node.text || '';
  for (const child of node.content || []) {
    out += adfToText(child);
    if (child.type === 'paragraph') out += '\n';
  }
  return out;
}

// Move an issue to the named status (matched against each transition's target status name).
export async function transition(key, statusName) {
  const { transitions } = await jira(`/rest/api/3/issue/${key}/transitions`);
  const t = transitions.find(t => t.to.name.toLowerCase() === statusName.toLowerCase());
  if (!t) {
    throw new Error(`No transition to "${statusName}" for ${key} (have: ${transitions.map(x => x.to.name).join(', ')})`);
  }
  await jira(`/rest/api/3/issue/${key}/transitions`, {
    method: 'POST',
    body: JSON.stringify({ transition: { id: t.id } }),
  });
}

export async function comment(key, text) {
  await jira(`/rest/api/3/issue/${key}/comment`, {
    method: 'POST',
    body: JSON.stringify({
      body: { type: 'doc', version: 1, content: [{ type: 'paragraph', content: [{ type: 'text', text }] }] },
    }),
  });
}
