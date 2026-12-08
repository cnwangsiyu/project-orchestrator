import '../lib/suite-direct-hint.mjs';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { directSuiteHint } from '../lib/suite-direct-hint.mjs';
import { suiteRegistry } from '../lib/suite-registry.mjs';

const base = { entry: 'scripts/test/land-scenarios.mjs', pid: 17, mainMini: () => true };
const hint = peers => directSuiteHint({ ...base, runningPids: () => peers });
assert.equal(hint([17, 22, 22, -1, NaN]), '');
assert.match(hint([17, 22, 23]), /^WARN:.*run-all\.mjs[^\n]*$/);
const shouldNotProbe = () => assert.fail('probe outside the direct main-mini fixture path');
for (const values of [{ managed: true }, { mainMini: () => false }, { entry: 'scripts/test/run-all.mjs' }, { entry: 'scripts/test/helpers/example.mjs' }]) {
  assert.equal(directSuiteHint({ ...base, ...values, runningPids: shouldNotProbe }), '');
}
// A newly registered .mjs needs no source-level import. Exercise the real
// Node preload using fixture-only host markers and a stub PID probe.
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'direct-suite-fixture-'));
try {
  for (const dir of ['scripts/test', 'scripts/res/test', 'scripts/lib', 'shared']) fs.mkdirSync(path.join(root, dir), { recursive: true });
  fs.writeFileSync(path.join(root, 'shared/mini2-config.json'), '{}');
  fs.writeFileSync(path.join(root, 'shared/res'), '');
  fs.symlinkSync(fileURLToPath(new URL('../lib/suite-direct-hint.mjs', import.meta.url)), path.join(root, 'scripts/lib/suite-direct-hint.mjs'));
  fs.writeFileSync(path.join(root, 'scripts/test/new-scenarios.mjs'), 'console.log("fixture ran");\n');
  const stub = path.join(root, 'fixture-host.mjs');
  fs.writeFileSync(stub, `import cp from 'node:child_process';
import { syncBuiltinESMExports } from 'node:module';
Object.defineProperty(process, 'platform', { value: 'darwin' });
cp.spawnSync = (file) => {
  if (file !== '/usr/bin/pgrep') throw Error('unexpected fixture command');
  return { status: 0, stdout: process.env.FIXTURE_PEER_PIDS };
};
syncBuiltinESMExports();`);
  const suite = suiteRegistry(root).find(entry => entry.name === 'new-scenarios.mjs');
  const invoke = (managed, peers) => spawnSync(suite.exe, ['--import', stub, ...suite.args], {
    cwd: root, encoding: 'utf8', env: { ...process.env, NODE_OPTIONS: '', SUITE_RUN_ALL_CHILD: managed,
      RULES_SHARED: path.join(root, 'shared'), FIXTURE_PEER_PIDS: peers },
  });
  for (const [managed, peers, warns] of [['', '101\n102\n', true], ['', '101\n', false], ['1', '101\n102\n', false]]) {
    const run = invoke(managed, peers);
    assert.equal(run.status, 0, run.stderr);
    assert.equal(run.stdout, 'fixture ran\n');
    if (warns) assert.match(run.stderr, /^WARN:.*run-all\.mjs[^\n]*\n$/);
    else assert.equal(run.stderr, '');
  }
} finally { fs.rmSync(root, { recursive: true, force: true }); }
console.log('PASS advisory warning and central preload for suites without a source import');
