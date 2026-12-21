import { resolve, join } from 'node:path';
import { config } from './config.js';
import { readBotCI } from './workspace.js';
import { run } from './exec.js';
import { filterBuildWarnings, DEFAULT_FILTERS } from './filter.js';

const filters = config.testFilterPatterns.length ? config.testFilterPatterns : DEFAULT_FILTERS;
const clean = text => filterBuildWarnings(text, filters);

// Run a repo's own test command inside its declared image. Throws if tests fail.
// Returns { skipped: true } for docs-only repos (nothing to test). Build-warning noise (e.g. NuGet
// audit) is filtered from the output so the stored tail + reviewer context show the real result.
export async function test(repo) {
  const cfg = await readBotCI(repo);
  if (cfg.kind === 'docs') return { skipped: true };
  const abs = resolve(join(config.projectsDir, repo));
  try {
    const out = await run('docker',
      ['run', '--rm', '-v', `${abs}:/app`, '-w', '/app', cfg.image, 'sh', '-c', cfg.test],
      { timeoutMs: config.testTimeoutMs, stream: config.consoleLevel >= 2 });
    return { skipped: false, out: clean(out) };
  } catch (err) {
    err.message = clean(err.message);
    throw err;
  }
}
