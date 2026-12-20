import { config } from './config.js';
import { run } from './exec.js';

// Run Claude Code headless over the whole workspace; a single run may edit several repos.
export async function code(root, prompt) {
  return run('claude', ['-p', prompt, ...config.claudeExtraArgs], {
    cwd: root,
    timeoutMs: config.coderTimeoutMs,
    env: { ...process.env, ANTHROPIC_API_KEY: config.anthropicKey },
  });
}
