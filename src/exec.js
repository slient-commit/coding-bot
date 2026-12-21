import { spawn } from 'node:child_process';

// Run a command, capture stdout+stderr, resolve trimmed stdout on exit 0, reject otherwise.
// opts.timeoutMs kills the process and rejects if it runs too long.
export function run(cmd, args, opts = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(cmd, args, { cwd: opts.cwd, env: opts.env || process.env });
    let out = '', err = '';
    child.stdout.on('data', d => { out += d; if (opts.stream) process.stdout.write(d); });
    child.stderr.on('data', d => { err += d; if (opts.stream) process.stderr.write(d); });

    let timer;
    if (opts.timeoutMs) {
      timer = setTimeout(() => {
        child.kill('SIGKILL');
        reject(new Error(`timeout after ${opts.timeoutMs}ms: ${cmd} ${args.join(' ')}`));
      }, opts.timeoutMs);
    }

    child.on('error', reject);
    child.on('close', code => {
      clearTimeout(timer);
      if (code === 0) resolve(out.trim());
      else reject(new Error(`${cmd} ${args.join(' ')} exited ${code}\n${(err || out).slice(-2000)}`));
    });
  });
}
