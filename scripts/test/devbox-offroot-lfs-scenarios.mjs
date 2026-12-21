import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const fixture = fileURLToPath(new URL('./fixtures/devbox-offroot-archive.py', import.meta.url));
const run = spawnSync('python3', ['-B', fixture, '--lfs'], { encoding: 'utf8', timeout: 90000 });
assert.equal(run.error, undefined, run.error?.message);
assert.equal(run.status, 0, run.stderr);
console.log(run.stdout.trim());
