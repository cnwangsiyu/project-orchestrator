#!/usr/bin/env node
// Rotation of the shared route log. The nightly review runs `rotate`; `migrate` is a one-time step run by hand.
import { rulesLog } from './lib/global-rules.mjs';
import { isMain } from './lib/is-main.mjs';
import { rotateRouteLog } from './lib/route-log.mjs';

const usage = `usage: route-log.mjs rotate [--dry-run]
       route-log.mjs migrate [--apply]
rotate   move rows older than 30 days into a compressed segment; does nothing before the migration
migrate  split the never-rotated log and drop its unused candidate traces; the original is kept, compressed.
         Without --apply it only reports.`;

function main([command, ...flags]) {
  if (command === '--help' || command === '-h') { console.log(usage); return 0; }
  const allowed = { rotate: '--dry-run', migrate: '--apply' }[command];
  if (!allowed || flags.length > 1 || flags.length && flags[0] !== allowed) { console.error(usage); return 2; }
  const migrate = command === 'migrate', dryRun = migrate ? !flags.length : flags.length > 0;
  const result = rotateRouteLog(rulesLog(), { migrate, dryRun });
  console.log(JSON.stringify(result, null, 2));
  return result.status === 'busy' ? 1 : 0;
}
if (isMain(import.meta.url)) {
  try { process.exitCode = main(process.argv.slice(2)); }
  catch (error) { console.error(`route-log: ${error.message}`); process.exitCode = 1; }
}
