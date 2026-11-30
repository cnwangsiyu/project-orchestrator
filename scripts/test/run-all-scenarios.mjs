#!/usr/bin/env node
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const root = path.dirname(path.dirname(path.dirname(fileURLToPath(import.meta.url))));
const runner = path.join(root, 'scripts/test/run-all.mjs');
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'run-all-scenarios-'));
const fake = path.join(tmp, 'res');
const fakeDevbox = path.join(tmp, 'devbox-run.mjs');
const calls = path.join(tmp, 'calls');
fs.writeFileSync(fake, `#!/bin/sh\nprintf '%s\\n' "$*" >> "${calls}"\ncase "$1" in\n  pool-capacity) printf '{"fixture":{"claims":0,"gate":"headroom"}}\\n' ;;\n  wait-lane) printf 'lane=fixture-lane\\n' ;;\n  return) printf 'returned fixture-lane\\n' ;;\nesac\n`, { mode: 0o700 });
fs.writeFileSync(fakeDevbox, `
import fs from 'node:fs';
import { spawnSync } from 'node:child_process';
const at = process.argv.indexOf('--');
if (process.env.FAKE_SHARD_FAILURES) {
  const ref = process.argv[process.argv.indexOf('--ref') + 1];
  fs.writeFileSync(process.env.FAKE_SHARD_HEAD, ref);
  const results = process.env.FAKE_SHARD_FAILURES.split(',').map(file => {
    console.log('FAIL [devbox] ' + file + ': duration=0.100s exit=1');
    return { file, pass: false, exit: 1, error: null, durationSec: 0.1, log: '/remote/fixture.log' };
  });
  console.log('SUITE_RESULT_JSON=' + Buffer.from(JSON.stringify(results)).toString('base64'));
  process.exitCode = 1;
} else {
  const run = spawnSync('/bin/bash', ['-c', process.argv[at + 1]], { encoding: 'utf8' });
  process.stdout.write(run.stdout || '');
  process.stderr.write(run.stderr || '');
  process.exitCode = run.status;
}
`);
const repeated = Array(9).fill('resource-scenarios.mjs').join(',');
const run = (extra = [], env = {}) => spawnSync(process.execPath, [runner, ...extra], { cwd: root, env: { ...process.env, SUITE_RES_BIN: fake, SUITE_NO_CLAIM_REASON: '', SUITE_REMOTE_CHILD: '', SUITE_LOCATION: '', SUITE_RESULT_STDOUT: '', SUITE_ON: '', ...env }, encoding: 'utf8', timeout: 30000 });

let result = run(['--on', 'local', '--files', repeated]);
assert.equal(result.status, 0, result.stderr);
assert.match(result.stdout, /waiting for a suite slot: 0 ahead/);
assert.match(result.stdout, /suite slot: fixture-lane/);
assert.match(fs.readFileSync(calls, 'utf8'), /wait-lane .*--profile medium .*--cores 1 .*--mem-gib 2 .*--wrapper/);
assert.match(fs.readFileSync(calls, 'utf8'), /return fixture-lane/);

fs.writeFileSync(calls, '');
result = run(['--on', 'local', '--files', repeated, '--no-claim']);
assert.notEqual(result.status, 0);
assert.match(result.stderr, /refused without a TTY/);
result = run(['--on', 'local', '--files', repeated, '--no-claim'], { SUITE_NO_CLAIM_REASON: 'runner fixture' });
assert.equal(result.status, 0, result.stderr);
assert.match(result.stdout, /suite claim bypassed: reason=runner fixture/);
assert.equal(fs.readFileSync(calls, 'utf8'), '');

result = run(['--files', 'resource-scenarios.mjs']);
assert.equal(result.status, 0, result.stderr);
assert.equal(fs.readFileSync(calls, 'utf8'), '');
result = run(['--files', repeated], { SUITE_DEVBOX_RUN_BIN: fakeDevbox });
assert.equal(result.status, 0, result.stderr);
assert.match(result.stdout, /PASS \[(?:devbox|local)\] resource-scenarios\.mjs/);
assert.equal((result.stdout.match(/Full suite:/g) || []).length, 1);
assert.doesNotMatch(result.stdout, /SUITE_RESULT_JSON=/);

const shardHead = path.join(tmp, 'shard-head');
const retryHeads = path.join(tmp, 'retry-heads');
const shardEnv = { SUITE_DEVBOX_RUN_BIN: fakeDevbox, FAKE_SHARD_HEAD: shardHead };
const flakyFile = 'resource-scenarios.mjs';
const flakyReport = path.join(tmp, 'flaky.json');
result = run(['--on', 'devbox', '--files', flakyFile, '--report', flakyReport, '--stop-on-failure'], {
  ...shardEnv, FAKE_SHARD_FAILURES: flakyFile,
});
assert.equal(result.status, 0, result.stderr);
assert.match(result.stdout, /^FLAKY-SHARD \[devbox\] resource-scenarios\.mjs: .*exit=0$/m);
assert.doesNotMatch(result.stdout, /^FAIL \[devbox\]/m);
assert.match(result.stdout, /Full suite: 1\/1 passed; attempted=1; FLAKY-SHARD=1/);
const [flaky] = JSON.parse(fs.readFileSync(flakyReport, 'utf8')).results;
assert.equal(flaky.pass, true);
assert.equal(flaky.status, 'FLAKY-SHARD');
assert.equal(flaky.shard.pass, false);

const fakePython = path.join(tmp, 'python3');
fs.writeFileSync(fakePython, `#!/bin/sh
git rev-parse HEAD >> "${retryHeads}"
echo fixture-local-failure
exit 7
`, { mode: 0o700 });
const mixedReport = path.join(tmp, 'mixed.json');
const mixedFiles = [flakyFile, 'cleanup-python'].join(',');
result = run(['--on', 'devbox', '--files', mixedFiles, '--report', mixedReport, '--list-failing'], {
  ...shardEnv, FAKE_SHARD_FAILURES: mixedFiles, PATH: tmp + path.delimiter + process.env.PATH,
});
assert.equal(result.status, 1, result.stderr);
assert.match(result.stdout, /^FLAKY-SHARD \[devbox\] resource-scenarios\.mjs:/m);
assert.equal((result.stdout.match(/^FAIL \[devbox\] cleanup-python: .*exit=7$/gm) || []).length, 1);
assert.doesNotMatch(result.stdout, /fixture-local-failure|SUITE_RESULT_JSON=/);
assert.match(result.stdout, /Full suite: 1\/2 passed; attempted=2; FLAKY-SHARD=1/);
const mixed = JSON.parse(fs.readFileSync(mixedReport, 'utf8')).results;
assert.deepEqual(mixed.map(row => [row.file, row.pass, row.status]), [[flakyFile, true, 'FLAKY-SHARD'], ['cleanup-python', false, 'FAIL']]);
const head = fs.readFileSync(shardHead, 'utf8');
assert.match(head, /^[0-9a-f]{40}$/);
assert.equal(fs.readFileSync(retryHeads, 'utf8'), head + '\n', 'persistent failure should retry exactly once at the shard commit');
assert.match(fs.readFileSync(mixed[1].log, 'utf8'), /fixture-local-failure/);
console.log('PASS full-suite claim, release, no-claim guard and small-selection bypass');
console.log('PASS shard retries: pinned commit, flaky and persistent verdicts, list-failing and reports');
