import { config } from './config.js';
import { run } from './exec.js';

// One-time: build Serena's on-disk index for the whole projects/ workspace, so per-ticket `claude -p`
// runs reuse the .serena cache instead of cold-indexing every time. Run after cloning your projects
// (and when you add one). Pass --force-full via SERENA_INDEX_CMD for a clean rebuild.
const [cmd, ...args] = config.serenaIndexCmd.split(' ');

console.log(`indexing ${config.projectsDir} with Serena… (one-time; reused by every ticket)`);
console.log('If Serena asks which language servers to enable, pick only the ones you use (e.g. csharp,');
console.log('python, typescript) and answer N to the rest. This also creates the project config the');
console.log('per-ticket MCP server needs, so it stops prompting.\n');
try {
  await run(cmd, [...args, config.projectsDir], {
    cwd: config.projectsDir,
    interactive: true,     // let Serena prompt (project-config auto-creation) — you run this by hand
    timeoutMs: 3_600_000,  // up to 1h for a full index of all projects
  });
  console.log(`\ndone. config + cache under ${config.projectsDir}/.serena (local-only, gitignored).`);
} catch (err) {
  console.error('indexing failed:', err.message);
  process.exit(1);
}
