import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { shellQuote } from './pipeline/presentation.mjs';
import { readRegularFile } from './shared-file.mjs';

const runAll = /\brun-all(?:\.mjs)?\b/i;
const suitePath = /\b(?:\.\/)?scripts\/(?:res\/)?test\/[^\s`,';]+\.(?:mjs|py|sh)\b/gi;
const standalone = /\bnode\b[^\n;|&]*?\s[`'\"]?(?:\.\/)?scripts\/test\/(?!run-all\.mjs\b)[^\s`,';]+\.mjs\b/i;
const bareSuite = /\b[\w-]+-scenarios\.mjs\b/gi;
const testsAllowed = text => standalone.test(text) || /(?:\b(?:run|execute|rerun|re-run)\b[^\n]{0,80}\b(?:tests?|suites?|fixtures?|run-all|pytest|unittest)\b|\b(?:npm|pnpm|yarn|uv|cargo|go)\s+(?:run )?test\b)/i.test(text);

const phone = /\b(?:iphone\d+|s21|dora-(?:ios|android|pool)|shared (?:test )?(?:phone|device))\b/i;
const deviceCli = /\bres\s+device\s+([a-z][\w-]*)/gi;
const deviceActions = text => text.split(/\n|(?<=[.!?;])\s+/).some(line => {
  if (/^\s*(?:[-*]\s*)?(?:do not|never|no|without)\b/i.test(line)) return false;
  const verbs = [...line.matchAll(deviceCli)].map(([, verb]) => verb.toLowerCase());
  if (verbs.some(verb => !['status', 'artifact-digest', 'help'].includes(verb))) return true;
  if (/\bres\s+(?:take|wait|return)\s+[`'"]?(?:iphone\d+|s21|dora-(?:ios|android))\b/i.test(line)) return true;
  if (verbs.length || /\b(?:read.only|status.only)\b/i.test(line)) return false;
  return /\b(?:run|execute|perform|take|hold|acquire|return|release|need|requires?)\b[^;.!?]{0,60}\b(?:device|phone)\s+(?:leases?|tests?)\b/i.test(line)
    || (phone.test(line) && /\b(?:take|lease|install on|tests?|reboot|operate|use)\b/i.test(line));
});

export function deviceRouteCommand({ cwd, taskDir, name, project, owner } = {}) {
  const fields = { cwd, 'task-dir': taskDir, name, project, owner };
  return [process.execPath, fileURLToPath(new URL('../route.mjs', import.meta.url)), 'build-run', '--impact', 'throwaway', '--needs-device',
    ...Object.entries(fields).filter(([, value]) => value).flatMap(([key, value]) => [`--${key}`, value]),
  ].map(shellQuote).join(' ');
}

export function deviceRouteWarning(text, context = {}) {
  if (context.needsRes && !context.needsDevice && (context.deviceLease || deviceActions(text ?? '')))
    return `DEVICE_ROUTE_REQUIRED: --needs-res only brokers device status; route device leases/tests with ${deviceRouteCommand(context)}`;
}

export function lintBrief(text, context = {}) {
  const { category } = context;
  const warnings = [];
  const rawBitsJobGet = /\bbytedcli(?:[ \t]+[^\s`|;&]+)*?[ \t]+(?:bits|legacy|\.\.\.)(?:[ \t]+[\w-]+)*?[ \t]+job[ \t]+get\b/i;
  if (rawBitsJobGet.test(text.replace(/\\\r?\n/g, ' '))) {
    warnings.push('BITS job lookup: use node scripts/bits-job.mjs get <jobId> [--fields a,b,c] instead of raw bytedcli output');
  }
  // Drop negated directions before inferring that an execution is in scope.
  const instructions = text.split('\n').filter(line => !/^\s*(?:[-*]\s*)?(?:do not|never|no)\s+(?:run|execute|tests?|suites?|fixtures?)\b/i.test(line)).join('\n');
  const list = [...(instructions.match(suitePath) ?? []), ...(instructions.match(bareSuite) ?? [])];
  const named = new Set(list.map(name => path.basename(name)));
  if ((standalone.test(instructions) || named.size >= 2) && !runAll.test(instructions)) {
    warnings.push('suite entry: use node scripts/test/run-all.mjs --files NAME,... instead of invoking or listing individual kit test files');
  }
  if ((testsAllowed(instructions) || named.size >= 2) && !/\bPID[- ]only stops?\b|\bstop only (?:the )?(?:exact |owned )?PIDs?\b|\bkill only (?:the )?(?:exact |owned )?PIDs?\b/i.test(text)) {
    warnings.push('test execution: state PID-only stops for owned processes');
  }
  const noPush = /\b(?:no (?:git )?push(?:es)?|do not (?:git )?push|never (?:git )?push|local commits? only)\b/i.test(text);
  const commit = /\b(?:local commits?|no commits?|(?:do not|never|may|can|only) commit|commit (?:only|on|to|instructions))\b/i.test(text);
  if (!noPush || !commit) warnings.push('git boundary: state no push and whether the worker should make local commits');
  const device = category === 'device' || /<!--\s*brief-kind:\s*device\s*-->/i.test(instructions) || deviceActions(instructions);
  const routeWarning = deviceRouteWarning(text, context);
  if (routeWarning) warnings.push(routeWarning);
  const lease = /\blease\b/i.test(text) && /\b(?:return|hand back|release)\b/i.test(text);
  const yieldRule = /\byield\b[^\n]{0,150}\b(?:queue|queued|queues|preempt)|\b(?:queued|queues|preempt)\b[^\n]{0,150}\byield\b/i.test(text);
  if (device && (!lease || !yieldRule)) warnings.push('shared device: state the res lease/return and yield-to-queued-work sentence');
  return warnings;
}

export function lintBriefFile(taskDir, context) {
  try { return lintBrief(readRegularFile(path.join(taskDir, 'brief.md')).toString('utf8'), context); }
  catch (error) {
    return [error.code === 'ENOENT' ? 'brief.md is missing; use scripts/new-brief.mjs' : 'brief.md is not a readable regular file'];
  }
}
