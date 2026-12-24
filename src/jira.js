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
    labels: issue.fields.labels || [],
  }));
}

export async function addLabel(key, label) {
  await jira(`/rest/api/3/issue/${key}`, {
    method: 'PUT',
    body: JSON.stringify({ update: { labels: [{ add: label }] } }),
  });
}

// Ticket discussion (QA feedback etc.), oldest first.
export async function comments(key) {
  const data = await jira(`/rest/api/3/issue/${key}/comment`);
  return (data.comments || []).map(c => ({
    author: c.author?.displayName || 'unknown',
    created: c.created,
    body: adfToText(c.body),
  }));
}

export async function getIssue(key, fields) {
  return jira(`/rest/api/3/issue/${encodeURIComponent(key)}?fields=${fields}`);
}

// Fetch one issue in the same shape nextIssues returns (for PR-review-triggered reworks).
export async function issueByKey(key) {
  const issue = await getIssue(key, 'summary,description,labels');
  return {
    key: issue.key,
    summary: issue.fields.summary,
    description: adfToText(issue.fields.description),
    labels: issue.fields.labels || [],
  };
}

// Extract Jira issue keys (PROJECT-123) from free text, de-duped, order-preserving.
export function ticketKeys(text) {
  const out = [];
  for (const m of String(text || '').matchAll(/\b[A-Z][A-Z0-9]+-\d+\b/g)) {
    if (!out.includes(m[0])) out.push(m[0]);
  }
  return out;
}

const RELATED_MAX = 15;
const RELATED_DESC_CHARS = 1500;

// Parent chain + linked (dependency) tickets + keys mentioned in the text — each with summary +
// (truncated) description, so a brief ticket still gives Claude the surrounding scope.
export async function relatedContext(key, { descriptionText = '', commentsText = '' } = {}) {
  const seen = new Set([key]);
  const out = [];
  const add = async (relation, k) => {
    if (seen.has(k) || out.length >= RELATED_MAX) return null;
    seen.add(k);
    try {
      const iss = await getIssue(k, 'summary,description,parent');
      out.push({
        relation, key: k,
        summary: iss.fields.summary || '',
        description: adfToText(iss.fields.description).slice(0, RELATED_DESC_CHARS),
      });
      return iss;
    } catch { return null; }
  };

  // Walk the parent chain (subtask → story → epic), up to 3 hops.
  const root = await getIssue(key, 'parent,issuelinks').catch(() => null);
  let parent = root?.fields?.parent?.key;
  for (let hop = 0; hop < 3 && parent; hop++) {
    const iss = await add('Parent', parent);
    parent = iss?.fields?.parent?.key;
  }

  // Issue links (blocks / is blocked by / depends on / relates to…).
  for (const link of root?.fields?.issuelinks || []) {
    const other = link.outwardIssue || link.inwardIssue;
    const relation = link.outwardIssue ? link.type?.outward : link.type?.inward;
    if (other?.key) await add(relation || 'Linked', other.key);
  }

  // Keys mentioned as text in the description or comments.
  for (const k of ticketKeys(`${descriptionText}\n${commentsText}`)) await add('Mentioned', k);

  return out;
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
