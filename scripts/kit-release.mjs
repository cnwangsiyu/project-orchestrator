#!/usr/bin/env node
import fs from 'node:fs';
import { spawnSync } from 'node:child_process';
import path from 'node:path';
import os from 'node:os';
import { acquireLock, replaceRegularFile } from './lib/shared-file.mjs';
import { acquireCheckoutUpdateLock, landingHoldFile } from './skill-autoupdate.mjs';
import { activateRelease, collect, currentRelease, installation, migrate, migrationPlan, undoPlan, undo, rollbackTarget } from './lib/kit-releases.mjs';
import { parseOptions } from './lib/task-storage.mjs';
import { isMain } from './lib/is-main.mjs';

const usage = `Usage: kit-release.mjs migrate [--dry-run | --quiesced]
       kit-release.mjs undo --expect SHA [--dry-run | --quiesced]
       kit-release.mjs rollback --expect SHA --to PREVIOUS_SHA [--dry-run]
       kit-release.mjs gc [--hours 48] [--dry-run | --quiesced]
--live PATH overrides the installed kit root. --quiesced means the owner has
paused admission AND drained old callers; this command never stops processes.`;

// This PID-only check catches known entrypoints. The owner's admission pause
// is still required for relative invocations and to prevent new arrivals.
function requireDrain(i) {
  const esc = p => p.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const prefix = `^([^ ]*/)?(node|bash|sh|zsh|python[0-9.]*)[[:space:]]+(-[^[:space:]]+[[:space:]]+)*`;
  const probe = spawnSync('pgrep', ['-f', `${prefix}(${esc(i.live)}/scripts/|${esc(i.store)}/trees/)`], { encoding: 'utf8' });
  if (probe.error || ![0, 1].includes(probe.status) || probe.stderr) throw Error('could not verify legacy callers were drained');
  const pids = probe.stdout.trim().split(/\s+/).filter(Boolean).map(Number);
  if (pids.some(p => p !== process.pid)) throw Error(`kit caller still active; no files changed (PIDs: ${pids.filter(p => p !== process.pid).join(',')})`);
}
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
    const i = command === 'migrate' ? migrationPlan(live, { preview: dry }) : installation(live);
    if (!dry) for (const root of [live, i.parent].filter(Boolean)) {
      const unlock = await acquireCheckoutUpdateLock(shared, root);
      if (!unlock) throw Error(`updater is busy: ${root}`);
      releases.push(unlock);
    }
    if (!dry && ['migrate', 'undo'].includes(command)) requireDrain(i);
    if (command === 'migrate') {
      if (i.bootstrapRequired) console.log('prerequisite: bootstrap the reviewed release-aware kit before applying');
      if (fs.existsSync(landingHoldFile(shared, live))) throw Error('resolve the outstanding landing hold before migration');
      console.log(`${dry ? 'would migrate' : 'migrating'} ${live} at ${i.original}; preserve original in ${i.store}/original`);
      if (!dry) { migrate(live); console.log(`verified managed ${i.original}`); }
      return;
    }
    const sha = currentRelease(i);
    if (command === 'gc') { for (const line of collect(i, Number(opts.hours ?? 48), dry)) console.log(line); return; }
    if (opts.expect !== sha) throw Error(`expected live SHA required: --expect ${sha}`);
    if (command === 'undo') undoPlan(i, sha);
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
