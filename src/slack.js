import { config } from './config.js';

// One-way updates via an incoming webhook. Two-way Q&A would need Socket Mode (out of scope v1).
export async function notify(text) {
  const res = await fetch(config.slackWebhook, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ text }),
  });
  if (!res.ok) throw new Error(`Slack webhook → ${res.status} ${await res.text()}`);
}
