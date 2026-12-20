import { resolve, join } from 'node:path';
import { config } from './config.js';
import { readBotCI } from './workspace.js';
import { run } from './exec.js';

// Run a repo's own test command inside its declared image. Throws if tests fail.
export async function test(root, repo) {
  const { image, test } = await readBotCI(root, repo);
  const abs = resolve(join(root, repo));
  return run('docker', ['run', '--rm', '-v', `${abs}:/app`, '-w', '/app', image, 'sh', '-c', test], {
    timeoutMs: config.coderTimeoutMs,
  });
}
