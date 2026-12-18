import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { fileURLToPath } from 'node:url';

if (process.env.KIT_WORKER_NESTED_GATE === '1') {
  // Pause the real runner before its entrypoint executes so the sibling reaper
  // observes it alive. Listing suites after release requires no compute claim.
  const release = once(process, 'message');
  process.send({ event: 'nested-ready', pid: process.pid });
  await release;
} else {
  const child = spawn(process.execPath, ['--import', fileURLToPath(import.meta.url),
    fileURLToPath(new URL('../run-all.mjs', import.meta.url)), '--list-suites'], {
    env: { ...process.env, KIT_WORKER_NESTED_GATE: '1' }, stdio: ['ignore', 'ignore', 'pipe', 'ipc'],
  });
  child.stderr.pipe(process.stderr);
  const forward = () => child.kill('SIGTERM');
  process.on('SIGTERM', forward);
  process.on('disconnect', forward);
  process.on('message', message => child.send(message));
  child.on('message', message => process.send(message));
  child.on('error', error => { console.error(error.code); process.exitCode = 1; });
  child.on('close', (code, signal) => {
    process.removeListener('SIGTERM', forward);
    process.removeAllListeners('message');
    process.exitCode = code ?? (signal === 'SIGTERM' ? 143 : 1);
    process.disconnect();
  });
}
