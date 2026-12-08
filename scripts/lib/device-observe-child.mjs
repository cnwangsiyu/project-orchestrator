import { spawn } from 'node:child_process';

// Hold the inherited device lock until the process group is gone. A command
// sent on stdin asks the native child to flush, without interrupting the supervisor.
const [descriptorCount, exe, ...args] = process.argv.slice(2);
const killGroup = () => process.kill(-process.pid, 'SIGKILL');
const child = spawn(exe, args, {
  stdio: ['ignore', 'inherit', 'inherit', ...Array(Number(descriptorCount)).fill('ignore')],
});
process.stdin.on('end', killGroup);
process.stdin.on('data', () => child.kill('SIGINT'));
process.stdin.resume();
process.once('SIGTERM', killGroup);
process.once('SIGINT', killGroup);
child.on('error', error => {
  process.stderr.write(`could not start native command (${error.code || error.name})\n`);
  process.exitCode = 127;
  process.stdin.pause();
});
child.on('close', code => {
  process.exitCode ??= code ?? 1;
  process.stdin.pause();
});
