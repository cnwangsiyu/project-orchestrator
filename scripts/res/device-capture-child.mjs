import { spawn } from 'node:child_process';

// The inherited descriptor 3 retains the caller's transport flock until native
// work is gone, including when the caller dies without running signal handlers.
const [owner, exe, ...args] = process.argv.slice(2);
const child = spawn(exe, args, { stdio: ['ignore', 'inherit', 'inherit'] });
const stop = () => {
  // This process and every native descendant belong to our detached group.
  try { process.kill(-process.pid, 'SIGKILL'); } catch { process.exit(1); }
};
const watcher = setInterval(() => {
  try { process.kill(Number(owner), 0); } catch { stop(); }
}, 250);
process.on('SIGTERM', stop);
process.on('SIGINT', stop);
process.on('SIGHUP', stop);
child.on('error', error => {
  process.stderr.write(`${exe} failed to start (${error.code || error.name})\n`);
  clearInterval(watcher);
  process.exitCode = 127;
});
child.on('close', code => {
  clearInterval(watcher);
  process.exitCode = code ?? 1;
});
