import { spawn } from 'node:child_process';

// The inherited descriptors retain the caller's transport flocks until native
// work is gone, including when the caller dies without running signal handlers.
const [owner, descriptorCount, exe, ...args] = process.argv.slice(2);
// iOS alert focus readback may hold endpoint, active and syslog relay locks.
if (!/^[0-3]$/.test(descriptorCount)) throw Error('invalid transport descriptor count');
// Explicitly replace the inherited lock slots with /dev/null in every native
// spawn. They remain open only in this supervisor, even if a tool forks into
// a different session and outlives the controller's process group.
const child = spawn(exe, args, {
  stdio: ['inherit', 'inherit', 'inherit', ...Array(Number(descriptorCount)).fill('ignore')],
});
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
