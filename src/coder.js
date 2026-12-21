import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { config } from './config.js';
import { run } from './exec.js';

// Run Claude Code headless over the projects/ workspace; a single run may edit several repos.
// Picks up the generated .mcp.json (Serena code-index) and CLAUDE.md automatically.
export async function code(prompt) {
  const cwd = config.projectsDir;
  const mcp = join(cwd, '.mcp.json');
  const args = ['-p', prompt];
  if (existsSync(mcp)) args.push('--mcp-config', mcp);
  args.push(...config.claudeExtraArgs);
  return run('claude', args, {
    cwd,
    timeoutMs: config.coderTimeoutMs,
    env: { ...process.env, ANTHROPIC_API_KEY: config.anthropicKey },
    stream: config.consoleLevel >= 2, // show Claude working live (no long silent gap)
  });
}
