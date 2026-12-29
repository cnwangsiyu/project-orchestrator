import '../lib/suite-direct-hint.mjs';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { deviceRouteWarning, lintBrief } from '../lib/brief-lint.mjs';
import { renderBrief } from '../new-brief.mjs';
import { CLAUDE_WORKER_ENDING, fixedWorkerInstructions } from '../lib/fixed-worker-notes.mjs';

const direct = lintBrief('Run `node scripts/test/route-scenarios.mjs`. No push.');
assert.equal(direct.length, 3);
assert.match(direct[0], /suite entry/);
assert.match(direct[1], /PID-only/);
assert.match(direct[2], /local commits/);
assert.match(lintBrief('Gate: route-scenarios.mjs, queue-decision-scenarios.mjs. Local commits only.')[0], /suite entry/);
assert.deepEqual(lintBrief('Do not run node scripts/test/a-scenarios.mjs. Do not commit; no push.'), []);
assert.deepEqual(lintBrief('No push. Commit on the task branch. Run npm test. Stop only owned PIDs.'), []);
for (const cmd of [
  'bytedcli legacy job get 123',
  'bytedcli --json --site cn bits client workflow job get --job-id 123',
  'bytedcli --json bits client workflow \\\n  job get --job-id 123',
  'bytedcli ... job get',
]) {
  const warnings = lintBrief(`Read with \`${cmd}\`. Local commits only.`);
  assert.equal(warnings.length, 1);
  assert.match(warnings[0], /scripts\/bits-job\.mjs get <jobId>/);
}
for (const cmd of ['node scripts/bits-job.mjs get 123', 'bytedcli bits job-run 123', 'bytedcli forge job get 123']) {
  assert.deepEqual(lintBrief(`Read with \`${cmd}\`. Local commits only.`), []);
}
assert.match(lintBrief('Do not commit; no push.', { category: 'device' })[0], /lease/);
assert.match(lintBrief('Use the shared device. Do not commit; no push. Hold a lease and return it.')[0], /yield/);
const bounded = { needsRes: true, cwd: '/test workspace', taskDir: '/tasks/R-fixture', name: 'R-fixture' };
for (const text of ['Run the device tests.', 'Take a device lease on S21.', 'res take iphone11', 'res device run-test dora-ios']) {
  const warning = deviceRouteWarning(text, bounded);
  assert.match(warning, /DEVICE_ROUTE_REQUIRED:.*route\.mjs build-run --impact throwaway --needs-device/);
  assert.match(warning, /--cwd '\/test workspace' --task-dir \/tasks\/R-fixture --name R-fixture/);
  assert.equal(deviceRouteWarning(text, { ...bounded, needsDevice: true }), undefined);
}
assert.equal(deviceRouteWarning('Run `res device status s21` only. Do not take a device lease.', bounded), undefined);
assert.equal(deviceRouteWarning('Read with res device artifact-digest FILE. Never run res device screenrecord.', bounded), undefined);
assert.match(deviceRouteWarning('', { ...bounded, deviceLease: true }), /DEVICE_ROUTE_REQUIRED/);
for (const kind of ['kit-change', 'device', 'review', 'research']) {
  const brief = renderBrief(kind, 'R-fixture');
  assert.match(brief, /PID-only stops/);
  assert.match(brief, /no push/);
  assert.match(brief, /End with a statement, never with a question.*under "For the orchestrator"/);
  assert.ok(brief.includes(CLAUDE_WORKER_ENDING), 'the brief and the launch text say the same');
  assert.deepEqual(lintBrief(brief), [], kind);
}
assert.ok(fixedWorkerInstructions({ vendor: 'claude' }).includes(CLAUDE_WORKER_ENDING));
assert.throws(() => renderBrief('unknown', 'R-bad'), /Usage/);
assert.throws(() => renderBrief('device', '../bad'), /task/);

const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'brief-fixtures-')));
try {
  const cli = fileURLToPath(new URL('../new-brief.mjs', import.meta.url));
  const run = () => spawnSync(process.execPath, [cli, '--kind', 'device', '--task', 'R-device'], {
    encoding: 'utf8', env: { ...process.env, RULES_SHARED: root },
  });
  const first = run();
  assert.equal(first.status, 0, first.stderr);
  const file = path.join(root, 'tasks', 'R-device', 'brief.md');
  assert.equal(first.stdout.trim(), file);
  const before = fs.readFileSync(file, 'utf8');
  assert.equal(before, renderBrief('device', 'R-device'));
  assert.notEqual(run().status, 0);
  assert.equal(fs.readFileSync(file, 'utf8'), before);
} finally { fs.rmSync(root, { recursive: true, force: true }); }
console.log('PASS brief lints, four canonical templates and exclusive publication');
