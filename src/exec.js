import { spawn } from 'node:child_process';

// Run a command, capture stdout+stderr, resolve trimmed stdout on exit 0, reject otherwise.
// opts.timeoutMs kills the process and rejects if it runs too long.
export function run(cmd, args, opts = {}) {
  return new Promise((resolve, reject) => {
    // Default: stdin 'ignore' → EOF immediately, so tools like `claude -p` don't wait on stdin and the
    // terminal's keystrokes can't leak into the child. `interactive` wires the terminal through so a
    // one-off command (e.g. Serena's index setup) can prompt the user.
    const stdio = opts.interactive ? 'inherit' : ['ignore', 'pipe', 'pipe'];
    const child = spawn(cmd, args, { cwd: opts.cwd, env: opts.env || process.env, stdio });
    const label = `${cmd} ${args.join(' ')}`.slice(0, 160); // short, for error messages (not the whole prompt)
    let out = '', err = '';
    if (child.stdout) child.stdout.on('data', d => { out += d; if (opts.stream) process.stdout.write(d); });
    if (child.stderr) child.stderr.on('data', d => { err += d; if (opts.stream) process.stderr.write(d); });

    let timer;
    if (opts.timeoutMs) {
      timer = setTimeout(() => {
        child.kill('SIGKILL');
        reject(new Error(`timeout after ${opts.timeoutMs}ms: ${label}`));
      }, opts.timeoutMs);
    }

    child.on('error', reject);
    child.on('close', code => {
      clearTimeout(timer);
      if (code === 0) resolve(out.trim());
      else reject(new Error(`${label} exited ${code}\n${(err || out).slice(-2000)}`));
    });
  });
}
