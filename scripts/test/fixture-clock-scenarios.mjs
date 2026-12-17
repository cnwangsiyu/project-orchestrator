import '../lib/suite-direct-hint.mjs';
import '../lib/suite-entry.mjs';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { FIXTURE_EPOCHS, fixtureClock } from './fixtures/fixture-clock.mjs';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'kit-fixture-clock-'));
const policy = new URL('../lib/night-mode.mjs', import.meta.url);
const env = { PATH: process.env.PATH, HOME: tmp, TZ: 'America/Los_Angeles' };
const read = (exe, args) => execFileSync(exe, args, { encoding: 'utf8', env, timeout: 10000 }).trim();
try {
  const selected = process.env.SUITE_FIXTURE_CLOCK;
  assert.ok(!selected || Object.hasOwn(FIXTURE_EPOCHS, selected), 'unknown fixture clock variant');
  for (const mode of selected ? [selected] : Object.keys(FIXTURE_EPOCHS)) {
    const clock = fixtureClock(FIXTURE_EPOCHS[mode]);
    const stamp = path.join(tmp, mode);
    fs.writeFileSync(stamp, 'fixture civil time\n', { flag: 'wx' });
    fs.utimesSync(stamp, clock.at / 1000, clock.at / 1000);

    // The child has an allowlisted environment. Its clock is passed explicitly;
    // Python and the shell use the underlying fixture file, not NODE_OPTIONS.
    const node = read(process.execPath, [...clock.args, '--input-type=module', '-e', `
      import { statSync } from 'node:fs';
      import { isNightMode } from ${JSON.stringify(policy.href)};
      console.log(JSON.stringify([Date.now(), +new Date(), statSync(process.argv[1]).mtimeMs, isNightMode()]));
    `, stamp]);
    assert.deepEqual(JSON.parse(node), [clock.at, clock.at, clock.at, mode === 'night']);
    const python = read('python3', ['-I', '-B', '-c', 'import os, sys; print(os.stat(sys.argv[1]).st_mtime_ns // 1000000)', stamp]);
    const shell = read('/bin/sh', ['-c', 'stat -c %Y "$1" 2>/dev/null || stat -f %m "$1"', 'fixture-clock', stamp]);
    assert.equal(Number(python), clock.at);
    assert.equal(Number(shell) * 1000, clock.at);
    console.log(`Fixture clock ${mode}: Node, Python, shell and filesystem agree at ${new Date(clock.at).toISOString()}`);
  }
  const wall = Date.now();
  assert.ok(Math.abs(Number(read(process.execPath, ['-p', 'Date.now()'])) - wall) < 10000,
    'an unconfigured child retains the real wall clock');
} finally {
  fs.rmSync(tmp, { recursive: true, force: true });
}
