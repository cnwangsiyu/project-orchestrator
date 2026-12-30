import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';

// Each line names the part that starts now. A stopped suite keeps its output, so
// the last line shows where it stopped.
export const step = name => console.log(`STEP ${process.uptime().toFixed(1)}s ${name}`);

// Run one test file of scripts/res/test. Past 150 s a Python file prints its stacks
// and exits; the later kill covers a process that cannot even do that.
export async function resTest(file) {
  step(file);
  const [exe, ...args] = file.endsWith('.py')
    ? ['python3', '-B', 'scripts/test/fixtures/stall-dump.py', '150', 'scripts/res/test/' + file, '-v']
    : [process.execPath, 'scripts/res/test/' + file];
  const child = spawn(exe, args, { stdio: ['ignore', 'pipe', 'pipe'], timeout: 170_000, killSignal: 'SIGKILL' });
  let output = '';
  for (const stream of [child.stdout, child.stderr]) stream.setEncoding('utf8').on('data', text => { output += text; });
  const [code, signal] = await new Promise((resolve, reject) => {
    child.once('error', reject);
    child.once('close', (...result) => resolve(result));
  });
  assert.equal(code, 0, `${file}: ${signal ?? 'exit ' + code}\n${output}`);
  step(file + ' passed');
}
