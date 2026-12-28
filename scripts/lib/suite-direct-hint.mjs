import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';

const fixturePath = /(?:^|\/)scripts\/(?:res\/)?test\/(?:[^/]+-scenarios\.mjs|pipeline-invariants\.mjs|run\.mjs)$/;
const message = 'WARN: two or more kit suites are already running on the main mini; use node scripts/test/run-all.mjs --on devbox --files NAME,...';

// Relative to the suite's checkout, including pinned retries and remote shards.
export const suiteNodeArgs = entry => ['--import', './scripts/lib/suite-direct-hint.mjs', entry];

export function directSuiteHint({ entry, managed, mainMini, pid, runningPids }) {
  if (!entry || managed || !fixturePath.test(entry) || !mainMini()) return '';
  const peers = new Set(runningPids().filter(other => Number.isInteger(other) && other > 1 && other !== pid));
  return peers.size >= 2 ? message : '';
}

function mainMini() {
  if (process.platform !== 'darwin') return false;
  const shared = process.env.RULES_SHARED ?? path.join(os.homedir(), '.claude/orchestrator/_shared');
  // The local controller for mini2 lives on the main mini, not on mini2.
  // Check installation markers, never read the machine registry here.
  return fs.existsSync(path.join(shared, 'mini2-config.json')) && fs.existsSync(path.join(shared, 'res'));
}

function runningPids() {
  // The probe emits PIDs only, never command strings. This is advisory: it
  // doesn't reserve slots or change the suite limiter's admission decisions.
  const p = spawnSync('/usr/bin/pgrep', ['-f', '^([^[:space:]]*/)?node[[:space:]].*scripts/(res/)?test/([^ ]+-scenarios[.]mjs|pipeline-invariants[.]mjs|run[.]mjs)([[:space:]]|$)'],
    { encoding: 'utf8', timeout: 1000, stdio: ['ignore', 'pipe', 'ignore'] });
  return p.status === 0 ? p.stdout.trim().split(/\s+/).map(Number) : [];
}

// Existing suites cover routing with every provider allowed. A suite about the
// provider switch sets its own value.
if (process.argv[1] && fixturePath.test(process.argv[1])) process.env.KIT_WORKER_PROVIDERS ??= 'null';
const hint = directSuiteHint({ entry: process.argv[1], managed: process.env.SUITE_RUN_ALL_CHILD === '1',
  mainMini, pid: process.pid, runningPids });
if (hint) console.warn(hint);
