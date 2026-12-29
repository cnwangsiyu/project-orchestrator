#!/usr/bin/env node
// Starts the nightly reading of memory, boards and ledgers. references/state-hygiene.md describes it.
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { isMain } from './lib/is-main.mjs';
import { collectReview, decideItem, reviewBrief, reviewStatus, reviewStore, setReviewStatus, submitReview } from './lib/state-review.mjs';
import { day } from './lib/state-hygiene.mjs';
import { atomicJson, atomicText, oneLine, parseOptions } from './lib/task-storage.mjs';

const self = fileURLToPath(import.meta.url);
const usage = `usage: state-review.mjs run [--full] [--store DIR]       prepare the night's input and start one Claude worker
       state-review.mjs collect [--full] [--store DIR]   prepare the input only
       state-review.mjs submit --dir RUN_DIR             the worker's last step: check lists.json against the live files
       state-review.mjs reject ID --reason TEXT [--until YYYY-MM-DD]
reject: the owner refuses item ID of a list; it does not come back (or not before that date).`;
const shellQuote = text => `'${text.replaceAll("'", "'\\''")}'`;

function launch(dir, date) {
  const name = `state-review-${date}`;
  const routed = spawnSync('node', [path.join(path.dirname(self), 'route.mjs'), 'analysis', '--stakes', 'high', '--writes', '--json',
    '--project', 'routing', '--name', name, '--cwd', dir, '--task-dir', dir], { encoding: 'utf8', timeout: 120_000, maxBuffer: 16 * 2 ** 20 });
  let route; try { route = JSON.parse(routed.stdout); } catch { throw Error(`no route: ${oneLine(routed.stderr || routed.error?.message || 'unreadable answer', 160)}`); }
  atomicJson(path.join(dir, 'route.json'), route);
  const pick = route.pick;
  if (route.kind !== 'launch' || route.needsUserOK?.length || !pick?.command) throw Error(`the router did not start it: ${oneLine(route.deferred || route.needsUserOK?.join('; ') || route.kind || 'no seat', 160)}`);
  // The user decided: Claude only, Opus.
  if (pick.vendor !== 'claude' || !/opus/i.test(pick.model)) throw Error('the router offered no Claude Opus seat');
  const started = spawnSync('sh', ['-c', pick.command], { cwd: dir, encoding: 'utf8', timeout: 120_000 });
  if (started.status !== 0) throw Error(`the worker did not start: ${oneLine(started.stderr || started.error?.message || `exit ${started.status}`, 160)}`);
  return `${pick.model} ${pick.effort}`;
}

async function run(opts, start) {
  const store = path.resolve(opts.store ?? reviewStore());
  const today = path.join(store, day(Date.now())), before = reviewStatus(today);
  // A second run must not replace the input under a worker that is reading it.
  if (before && before.state !== 'failed') throw Error(`already ${before.state} today; see ${today}`);
  const input = await collectReview({ store, ...(opts.full ? { full: true } : {}) });
  const { dir, date } = input;
  if (!start) { console.log(JSON.stringify(input)); return; }
  if (input.quiet) {
    atomicJson(path.join(dir, 'lists.json'), { owners: Object.fromEntries(JSON.parse(fs.readFileSync(path.join(dir, 'facts.json'), 'utf8')).owners.map(owner => [owner, []])) });
    submitReview(dir); console.log('state-review: nothing changed since the last reading; no worker needed'); return;
  }
  atomicText(path.join(dir, 'brief.md'), reviewBrief(dir, { submit: `node ${shellQuote(self)} submit --dir ${shellQuote(dir)}` }));
  setReviewStatus(dir, 'launched');
  try { console.log(`state-review: started ${launch(dir, date)}; ${input.full ? 'full' : 'changes only'}, ${input.files} files, ${input.bytes} bytes; ${dir}`); }
  catch (error) { setReviewStatus(dir, 'failed', error.message); throw error; }
}

async function main(argv) {
  if (argv.includes('--help') || argv.includes('-h')) { console.log(usage); return; }
  const { opts, pos } = parseOptions(argv, { values: ['store', 'dir', 'reason', 'until'], booleans: ['full'] });
  if (pos[0] === 'reject' && pos.length === 2) { console.log(JSON.stringify(decideItem({ id: pos[1], ...opts }, opts.store ? { store: path.resolve(opts.store) } : {}))); return; }
  if (pos.length !== 1) throw Error(usage);
  if (pos[0] === 'submit' && opts.dir) {
    const { refused, owners } = submitReview(path.resolve(opts.dir));
    if (refused.length) { console.log(`refused, correct these:\n${refused.join('\n')}`); process.exitCode = 1; return; }
    console.log(`accepted: ${Object.entries(owners).map(([project, items]) => `${project} ${items.length}`).join(', ')}`); return;
  }
  if (!['run', 'collect'].includes(pos[0])) throw Error(usage);
  // launchd starts this job, so its worker has no session as launcher.
  if (!process.env.ORCHESTRATOR_OWNER) process.env.ORCHESTRATOR_SCHEDULED_JOB = 'state-review';
  await run(opts, pos[0] === 'run');
}
if (isMain(import.meta.url)) main(process.argv.slice(2)).catch(error => { console.error(`state-review: ${error.message}`); process.exitCode = 2; });
