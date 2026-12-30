#!/usr/bin/env node
// Runs the suites that moved from a Mac to devboxes once a night on mini2. docs/suite-placement.md describes it.
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { isMain } from './lib/is-main.mjs';
import { deadlineAt, mini2Busy, nightNames, nightStore, recordFailure, runNight, runGroup } from './lib/night-suites.mjs';
import { parseOptions, sharedDir } from './lib/task-storage.mjs';

const self = fileURLToPath(import.meta.url), kit = path.dirname(path.dirname(self));
const usage = `usage: night-suites.mjs start [--until HH:MM]   run in a process of its own and return at once (the 03:07 job)
       night-suites.mjs run [--until HH:MM]     run here; starts nothing after that local time (default 06:00)`;

async function main(argv) {
  if (argv.includes('--help') || argv.includes('-h')) { console.log(usage); return; }
  const { opts, pos } = parseOptions(argv, { values: ['until'] });
  if (pos.length !== 1 || !['start', 'run'].includes(pos[0])) throw Error(usage);
  const until = deadlineAt(opts.until ?? '06:00');
  const store = nightStore(sharedDir());
  if (pos[0] === 'start') {
    fs.mkdirSync(store, { recursive: true });
    const log = fs.openSync(path.join(store, 'launch.log'), 'a');
    // A session of its own: launchd ends the process group of the 03:07 job with that job.
    spawn(process.execPath, [self, 'run', '--until', opts.until ?? '06:00'], { detached: true, stdio: ['ignore', log, log] }).unref();
    return;
  }
  const result = await runNight({ store, until, names: nightNames(kit), busy: () => mini2Busy(kit),
    run: (names, dir, attempt) => runGroup({ kit, names, dir, attempt, busy: () => mini2Busy(kit, { holding: true }) }) });
  console.log(`night-suites: ${result.state}${result.note ? `; ${result.note}` : ''}; ${result.dir}`);
  if (result.state === 'failed') process.exitCode = 1;
}
if (isMain(import.meta.url)) main(process.argv.slice(2)).catch(error => {
  console.error(`night-suites: ${error.message}`);
  // A net that cannot run must not look like one that passed.
  if (process.argv[2] === 'run') recordFailure({ store: nightStore(sharedDir()), failed: ['the night run itself'], log: path.join(nightStore(sharedDir()), 'launch.log') });
  process.exitCode = 2;
});
