import { config } from './config.js';
import { run } from './exec.js';

// One-time: build Serena's on-disk index for the whole projects/ workspace, so per-ticket `claude -p`
// runs reuse the .serena cache instead of cold-indexing every time. Run after cloning your projects
// (and when you add one). Pass --force-full via SERENA_INDEX_CMD for a clean rebuild.
const [cmd, ...args] = config.serenaIndexCmd.split(' ');

console.log(`indexing ${config.projectsDir} with Serena… (one-time; reused by every ticket)`);
try {
  await run(cmd, [...args, config.projectsDir], {
    cwd: config.projectsDir,
    stream: true,          // long-running — show progress live
    timeoutMs: 3_600_000,  // up to 1h for a full index of all projects
  });
  console.log(`done. cache under ${config.projectsDir}/.serena (local-only, gitignored).`);
} catch (err) {
  console.error('indexing failed:', err.message);
  process.exit(1);
}
