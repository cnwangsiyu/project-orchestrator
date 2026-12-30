import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const here = name => fileURLToPath(new URL(name, import.meta.url));

// One contract for both answers to the kit's listener probe: the real lsof on
// Darwin (device-kit-ios-interaction on mini2), and linux-wda on devboxes.
export function checkWdaListener() {
  const env = process.platform === 'linux' ? { ...process.env, PYTHONPATH: here('./linux-wda/') } : process.env;
  const result = spawnSync('python3', ['-B', here('./device-wda-listener.py')], { env, encoding: 'utf8', timeout: 60_000 });
  assert.equal(result.status, 0, result.stderr || result.error?.message);
  assert.equal(result.stdout.trim(), `PASS WDA listener contract on ${process.platform}`);
}
