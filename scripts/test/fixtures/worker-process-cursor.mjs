import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { toolShell } from './worker-process-shell.mjs';

const pidFile = path.join(process.cwd(), 'cursor-pids.json');
const shared = path.dirname(process.env.TMPDIR.replace(/\/$/, ''));
const lock = path.join(shared, '../locks/heavy-build-4.d');
const emit = row => fs.writeSync(1, JSON.stringify({ session_id: 'cursor-fixture', ...row }) + '\n');
const pids = {};
try {
  const shell = await toolShell('/bin/bash', '(exec /bin/sleep 60) </dev/null >/dev/null 2>&1 & printf %s "$!"');
  if (shell.status !== 0) throw Error('Bash fixture process failed');
  pids.shell = Number(shell.stdout);
  pids.recordedRoots = fs.readdirSync(process.env.KIT_WORKER_PROCESS_SCOPE).filter(name => name.startsWith('root-')).length;
  // Both children inherit the provider session; the claimed one also holds
  // the CLI streams open, so the follower must not wait on EOF indefinitely.
  pids.plain = spawn('/bin/sleep', ['60'], { stdio: 'inherit' }).pid;
  pids.claimed = spawn('/bin/sleep', ['60'], { stdio: 'inherit' }).pid;
  fs.mkdirSync(lock, { recursive: true });
  fs.writeFileSync(path.join(lock, 'lease.json'), JSON.stringify({ host: os.hostname(), start: (Date.now() + 1000) / 1000,
    generation: 'cursor-fixture', pid: pids.claimed }));
  emit({ type: 'system', subtype: 'init', model: 'gpt-6.2-sol-high' });
  if (!process.argv.includes('cancel')) emit({ type: 'result', subtype: 'success', is_error: false, result: 'DONE cursor fixture' });
} finally {
  fs.writeFileSync(pidFile, JSON.stringify({ ...pids, leakedEnv: Object.hasOwn(process.env, 'UNRELATED_WORKER_ENV') }));
}
if (process.argv.includes('cancel')) setInterval(() => {}, 1000);
else process.exit(0);
