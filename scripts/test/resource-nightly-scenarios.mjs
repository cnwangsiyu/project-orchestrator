#!/usr/bin/env node
import '../lib/suite-direct-hint.mjs';
import '../lib/suite-entry.mjs';
// Exercise the real nightly launcher with fixture CLIs; no live accounts, sessions or files.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
const base = path.dirname(fileURLToPath(import.meta.url));
const tmp = fs.mkdtempSync(path.join(base, '.resource-nightly-'));
const skill = path.dirname(path.dirname(base));
try {
  const bin = path.join(tmp, '.local/bin'); fs.mkdirSync(bin, { recursive: true });
  const shared = path.join(tmp, '.claude/orchestrator/_shared'); fs.mkdirSync(shared, { recursive: true });
  fs.writeFileSync(path.join(shared, 'codex-accounts.json'), JSON.stringify({ fixture: { kind: 'ttadk', home: tmp } }));
  const node = `#!${process.execPath}
import fs from 'node:fs';
import { spawnSync } from 'node:child_process';
const args = process.argv.slice(2);
fs.appendFileSync(process.env.HOME + '/calls.jsonl', JSON.stringify(args) + '\\n');
if (args[0] === '-e') { const r = spawnSync(${JSON.stringify(process.execPath)}, args, { stdio: 'inherit' }); process.exit(r.status ?? 2); }
if (args[0]?.endsWith('/nightly-review.mjs')) { const r = spawnSync(${JSON.stringify(process.execPath)}, args, { stdio: 'inherit' }); process.exit(r.status ?? 2); }
if (args[0]?.endsWith('/route.mjs')) {
  const taskDir = args[args.indexOf('--task-dir') + 1];
  const workerArgs = ['--account', 'fixture', 'start', '--sandbox', 'read-only', '--out', taskDir + '/codex-last.md'];
  const command = ['node', args[0].replace('/route.mjs', '/codex-worker.mjs'), ...workerArgs]
    .map(value => "'" + value.replaceAll("'", "'\\\\''") + "'").join(' ');
  console.log(JSON.stringify({ kind: 'launch', needsUserOK: [], pick: { vendor: 'codex', model: 'fixture-model', effort: 'high', account: 'fixture', sandbox: 'read-only', workerArgs, command } }));
}
else if (args[0]?.endsWith('/codex-worker.mjs')) {
  fs.writeFileSync(process.env.HOME + '/worker-args.txt', args.join(' '));
  fs.writeFileSync(args[args.indexOf('--out') + 1], 'fixture dry report');
  console.log('thread=fixture-thread turn=fixture-turn');
}
else if (args[0]?.endsWith('/resource-sample.mjs')) { if (!args.includes('--read-only')) process.exit(99); console.log(JSON.stringify({ schema: 1, complete: false, processComplete: false })); console.error('fixture UNKNOWN'); process.exit(2); }
else if (args[0]?.endsWith('/resource-review.mjs')) { console.log(JSON.stringify({ coverage: { observedMinutes: 0 }, badCases: [] })); console.error('fixture UNKNOWN'); process.exit(2); }
else console.log('{}');
`;
  fs.writeFileSync(path.join(bin, 'node'), node, { mode: 0o755 });
  fs.writeFileSync(path.join(bin, 'claude'), '#!/bin/sh\n[ "$1" = agents ] || exit 99\nprintf "[]\\n"\n', { mode: 0o755 });
  fs.writeFileSync(path.join(bin, 'codex'), '#!/bin/sh\nprintf "%s\\n" "$*" > "$HOME/worker-args.txt"\nprintf "{}\\n"\n', { mode: 0o755 });
  // macOS covers the launchd shell; Linux exercises the identical Node payload.
  const run = spawnSync(process.platform === 'darwin' ? '/bin/zsh' : process.execPath,
    [path.join(skill, process.platform === 'darwin' ? 'scripts/nightly-review.sh' : 'scripts/nightly-review.mjs')], { env: { ...process.env, HOME: tmp, PATH: `${bin}:/usr/local/bin:/usr/bin:/bin`,
    RULES_SHARED: shared, NIGHTLY_DIR: path.join(shared, 'routing-review'), NIGHTLY_DAY: '2026-11-17',
    NIGHTLY_MODE: 'dry', NIGHTLY_PERSONAL_OK: '0' }, encoding: 'utf8', timeout: 15000 });
  assert.equal(run.status, 0, run.stdout + run.stderr);
  const review = path.join(shared, 'routing-review');
  const day = fs.readdirSync(review).find((s) => s.endsWith('.run'));
  const data = path.join(review, day, 'attempt-1/data');
  assert.ok(fs.existsSync(path.join(data, 'resource-review-24h.txt')));
  assert.ok(fs.existsSync(path.join(data, 'resource-review-24h.json')));
  assert.ok(fs.existsSync(path.join(data, 'resource-review-96h.json')));
  assert.ok(fs.existsSync(path.join(data, 'fleet-report-24h.txt')));
  assert.ok(fs.existsSync(path.join(data, 'fleet-report-24h.json')));
  assert.equal(JSON.parse(fs.readFileSync(path.join(data, 'resource-now.json'), 'utf8')).complete, false);
  assert.match(fs.readFileSync(path.join(data, 'resource-now.json.err'), 'utf8'), /UNKNOWN/);
  assert.match(fs.readFileSync(path.join(tmp, 'worker-args.txt'), 'utf8'), /--sandbox read-only/);
  const metrics = JSON.parse(fs.readFileSync(path.join(review, day, 'attempt-1/metrics.json'), 'utf8'));
  assert.deepEqual(metrics.findings.map(f => f.id), ['new-unknown-classes']);
  assert.ok(metrics.unknownClasses.includes('resource-over-gate-hours'));
  const brief = fs.readFileSync(path.join(review, day, 'attempt-1/brief.md'), 'utf8');
  assert.match(brief, /"id": "new-unknown-classes"/);
  assert.match(brief, /resource-review-24h\.json#utilisation/);
  assert.ok(!fs.existsSync(path.join(tmp, 'Library/LaunchAgents')));
  const calls = fs.readFileSync(path.join(tmp, 'calls.jsonl'), 'utf8').trim().split('\n').map(JSON.parse);
  assert.equal(calls.filter((a) => a[0]?.endsWith('/resource-sample.mjs')).length, 1);
  assert.equal(calls.filter((a) => a[0]?.endsWith('/resource-review.mjs')).length, 3);
  assert.equal(calls.filter((a) => a[0]?.endsWith('/fleet-report.mjs')).length, 2);
  console.log('resource nightly launcher: read-only hooks, UNKNOWN propagation and dry worker all pass');
} finally { fs.rmSync(tmp, { recursive: true, force: true }); }
