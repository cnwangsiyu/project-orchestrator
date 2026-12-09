#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { acquireLock, replaceRegularFile } from './lib/shared-file.mjs';
import { acquireCheckoutUpdateLock, landingHoldFile } from './skill-autoupdate.mjs';
import { activateRelease, collect, currentRelease, installation, migrate, migrationPlan, undo, rollbackTarget } from './lib/kit-releases.mjs';
import { parseOptions } from './lib/task-storage.mjs';
import { isMain } from './lib/is-main.mjs';

const usage = `Usage: kit-release.mjs migrate [--dry-run | --quiesced]
       kit-release.mjs undo --expect SHA [--dry-run | --quiesced]
       kit-release.mjs rollback --expect SHA --to PREVIOUS_SHA [--dry-run]
       kit-release.mjs gc [--hours 48] [--dry-run | --quiesced]
--live PATH overrides the installed kit root. --quiesced means the owner has
paused admission AND drained old callers; this command never stops processes.`;

export async function manage(argv) {
  if (!argv.length || argv.includes('--help')) return console.log(usage);
  const [command, ...args] = argv;
  const { opts, pos } = parseOptions(args, { values: ['live', 'expect', 'to', 'hours'], booleans: ['dry-run', 'quiesced'] });
  if (pos.length || !['migrate', 'undo', 'rollback', 'gc'].includes(command)) throw Error(usage);
  const live = fs.realpathSync(opts.live || path.join(os.homedir(), '.agents/skills/project-orchestrator'));
  const dry = !!opts['dry-run'];
  if (!dry && command !== 'rollback' && !opts.quiesced) throw Error('owner maintenance window required: use --dry-run or --quiesced');
  const shared = path.resolve(process.env.RULES_SHARED || path.join(os.homedir(), '.claude/orchestrator/_shared'));
  const releases = [];
  try {
    if (!dry) {
      const lock = acquireLock(path.join(shared, 'kit-landings/queue'), { timeoutMs: 0, ownerPid: true });
      if (!lock) throw Error('landing queue is busy; no release changed');
      releases.push(lock);
    }
    const i = command === 'migrate' ? migrationPlan(live) : installation(live);
    if (!dry) for (const root of [live, i.parent].filter(Boolean)) {
      const unlock = await acquireCheckoutUpdateLock(shared, root);
      if (!unlock) throw Error(`updater is busy: ${root}`);
      releases.push(unlock);
    }
    if (command === 'migrate') {
      if (fs.existsSync(landingHoldFile(shared, live))) throw Error('resolve the outstanding landing hold before migration');
      console.log(`${dry ? 'would migrate' : 'migrating'} ${live} at ${i.original}; preserve original in ${i.store}/original`);
      if (!dry) { migrate(live); console.log(`verified managed ${i.original}`); }
      return;
    }
    const sha = currentRelease(i);
    if (command === 'gc') { for (const line of collect(i, Number(opts.hours ?? 48), dry)) console.log(line); return; }
    if (opts.expect !== sha) throw Error(`expected live SHA required: --expect ${sha}`);
    const to = command === 'undo' ? i.original : rollbackTarget(i, sha, opts.to);
    console.log(`${dry ? 'would ' : ''}${command}: ${sha} -> ${to}; remote kit and skills pin are not rewritten`);
    if (!dry) {
      // After undo the legacy updater must not immediately reinstall the tip.
      const hold = landingHoldFile(shared, live);
      if (!fs.existsSync(hold)) replaceRegularFile(hold, JSON.stringify({ previous: sha, revision: to, operation: command }) + '\n', { exclusive: true });
      if (command === 'undo') undo(i, sha); else activateRelease(i, sha, to);
      console.log(`verified ${to}; updater hold: ${hold}`);
    }
  } finally { for (const release of releases.reverse()) await release(); }
}
if (isMain(import.meta.url)) manage(process.argv.slice(2)).catch(error => { console.error(`kit-release: ${error.message}`); process.exitCode = 1; });
