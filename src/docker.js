import { resolve, join } from 'node:path';
import { config } from './config.js';
import { readBotCI } from './workspace.js';
import { run } from './exec.js';

// Run a repo's own test command inside its declared image. Throws if tests fail.
// Returns { skipped: true } for docs-only repos (nothing to test).
export async function test(repo) {
  const cfg = await readBotCI(repo);
  if (cfg.kind === 'docs') return { skipped: true };
  const abs = resolve(join(config.projectsDir, repo));
  const out = await run('docker',
    ['run', '--rm', '-v', `${abs}:/app`, '-w', '/app', cfg.image, 'sh', '-c', cfg.test],
    { timeoutMs: config.testTimeoutMs, stream: config.consoleLevel >= 2 });
  return { skipped: false, out };
}
