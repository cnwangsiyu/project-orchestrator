#!/usr/bin/env node
import { hygieneMessage, keepItem, readHygieneConfig, scanState } from './lib/state-hygiene.mjs';
import { isMain } from './lib/is-main.mjs';
import { parseOptions } from './lib/task-storage.mjs';

const usage = `usage: state-hygiene.mjs [--project P] [--json]
       state-hygiene.mjs keep ITEM --project P --until YYYY-MM-DD --reason TEXT
Without a command: print the list each owner would get now. This changes nothing and sends nothing.
keep: leave ITEM (file name, task id, unindexed-files, parked-tasks) out of the lists until that date.`;

async function main(argv) {
  if (argv.includes('--help') || argv.includes('-h')) { console.log(usage); return; }
  const { opts, pos } = parseOptions(argv, { values: ['project', 'until', 'reason'], booleans: ['json'] });
  if (pos[0] === 'keep' && pos.length === 2) { console.log(JSON.stringify(keepItem({ ...opts, item: pos[1] }))); return; }
  if (pos.length || opts.until || opts.reason) throw Error(usage);
  if (opts.project && !readHygieneConfig().owners[opts.project]) throw Error(`unknown project: ${opts.project}`);
  const report = await scanState();
  if (opts.project) report.owners = { [opts.project]: report.owners[opts.project] };
  if (opts.json) { console.log(JSON.stringify(report, null, 2)); return; }
  const day = new Date(report.at).toISOString().slice(0, 10);
  for (const [project, own] of Object.entries(report.owners))
    console.log(own.items.length ? `${hygieneMessage(project, own, { day })}\n` : `${project}: nothing to send\n`);
  if (report.unverified.length) console.log(`Worker state unknown, not reported: ${report.unverified.join(', ')}`);
  if (report.failed.length) { console.log(`Could not check: ${report.failed.join('; ')}`); process.exitCode = 1; }
}
if (isMain(import.meta.url)) main(process.argv.slice(2)).catch(error => { console.error(`state-hygiene: ${error.message}`); process.exitCode = 2; });
