import '../lib/suite-direct-hint.mjs';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { migrate, currentRelease, installation, undoPlan, undo } from '../lib/kit-releases.mjs';
import { setTimeout as sleep } from 'node:timers/promises';
import { land, landingRulesMode } from '../land.mjs';
import { git as landingGit } from '../lib/landing-git.mjs';
import { landingMainRed } from '../lib/landing-notices.mjs';
import { saveSuiteReceipts } from '../lib/suite-receipts.mjs';
import { continuationIssues } from '../lib/continuation.mjs';
import { devboxSuitePlan, admittedSuiteSlots } from '../lib/suite-placement.mjs';
import { recordWorkerItem, readWorkerItems } from '../lib/worker-disposition.mjs';
import { landingHoldFile } from '../skill-autoupdate.mjs';

function assertPlan(count, hosts, expected, cpu, limits) {
  const { reason, ...plan } = devboxSuitePlan(count, hosts, cpu, limits);
  assert.deepEqual(plan, expected);
  assert.ok(reason.length);
  assert.ok(plan.shards * plan.parallel <= Math.max(1, count));
  return reason;
}
assertPlan(42, cores => cores <= 6 ? 2 : 0, { shards: 2, parallel: 6 });
assertPlan(42, cores => cores <= 3 ? 2 : cores <= 4 ? 1 : 0, { shards: 2, parallel: 3 });
assertPlan(42, cores => cores <= 2 ? 1 : 0, { shards: 1, parallel: 2 });
assert.match(assertPlan(3, () => 0, { shards: 1, parallel: 1 }), /no live admitted width/);
assertPlan(230, cores => cores <= 36 ? 1 : 0, { shards: 1, parallel: 36 });
assertPlan(230, cores => cores <= 4 ? 1 : 0, { shards: 1, parallel: 4 });
assertPlan(230, cores => cores <= 16 ? 3 : 0, { shards: 3, parallel: 16 });
assertPlan(230, () => 1, { shards: 1, parallel: 48 });
assertPlan(5, () => 10, { shards: 1, parallel: 5 });
// CPU permits 36 workers, but available memory admits only ten reservations.
assertPlan(230, cores => cores <= 36 && 2 * cores <= 20 ? 1 : 0, { shards: 1, parallel: 10 });
assertPlan(230, () => 0, { shards: 1, parallel: 1 });
// A previously planned width of 21 reserves 54.75 measured cores, but each
// host can admit only 20. Both automatic and explicit layouts must shrink.
const expensiveCpu = { measured: 230, total: 230, cores: workers => workers * 2.5 + 2.25 };
assertPlan(230, cores => cores <= 20 ? 3 : 0, { shards: 3, parallel: 7 }, expensiveCpu);
assertPlan(230, cores => cores <= 20 ? 3 : 0, { shards: 1, parallel: 7 }, expensiveCpu, { shards: 1, parallel: 21 });
assertPlan(230, cores => cores <= 16 ? 3 : 0, { shards: 2, parallel: 16 }, undefined, { shards: 2 });
assertPlan(230, cores => cores <= 16 ? 3 : 0, { shards: 1, parallel: 16 }, undefined, { parallel: 48 });
assert.match(assertPlan(1, () => null, { shards: 1, parallel: 1, probeFailed: 'no answer' }), /capacity probe failed/);
const candidates = ['large', 'small'].map(host => ({ machine: `devbox:${host}`, eligible: true, reason: 'open', spareCores: 1 }));
assertPlan(230, cores => admittedSuiteSlots(candidates, {
  large: { gate: 'headroom', claims: Math.floor(36 / cores) },
  small: { gate: 'headroom', claims: Math.floor(12 / cores) },
}), { shards: 4, parallel: 12 });
assert.equal(admittedSuiteSlots([...candidates, candidates[0]], {
  large: { gate: 'headroom', claims: 3 }, small: { gate: 'memory', claims: 2 },
}), 3);
assert.equal(admittedSuiteSlots([{ ...candidates[0], spareCores: null }], {
  large: { gate: 'headroom', claims: 3 },
}), 0);
assert.equal(admittedSuiteSlots(candidates), 2);

const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'land-fixtures-')));
const initial = Array.from({length: 20}, (_, i) => `line ${i}`).join('\n') + '\n';
const parallelSuites = ['pipeline-invariants.mjs', 'land-scenarios.mjs', 'run-all-scenarios.mjs', 'resource-scenarios.mjs'];
const g = (cwd, ...args) => execFileSync('git', ['-C', cwd, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
const log = (base, file) => fs.existsSync(path.join(base, file)) ? fs.readFileSync(path.join(base, file), 'utf8') : '';
function fixture(name, behavior = '', location = 'task.txt', content, extraFiles = {}) {
  const dir = path.join(root, name);
  fs.mkdirSync(dir);
  const remote = path.join(dir, 'bare.git'), live = path.join(dir, 'live'), shared = path.join(dir, 'shared');
  const task = path.join(dir, name), w = path.join(task, 'worktree'), advance = path.join(dir, 'advance');
  g(dir, 'init', '--bare', '--initial-branch=main', remote);
  g(dir, 'clone', remote, live);
  const write = (cwd, file, text, mode) => {
    fs.mkdirSync(path.dirname(path.join(cwd, file)), { recursive: true });
    fs.writeFileSync(path.join(cwd, file), text, { mode });
  };
  const commit = (cwd, message) => {
    g(cwd, 'config', 'user.name', 'fixture'); g(cwd, 'config', 'user.email', 'fixture@example.invalid');
    g(cwd, 'add', '.'); g(cwd, '-c', 'commit.gpgsign=false', 'commit', '--quiet', '-m', message);
    return g(cwd, 'rev-parse', 'HEAD');
  };
  write(live, 'task.txt', initial);
  write(live, 'scripts/landing-cli.json', JSON.stringify(Object.fromEntries(['scripts/good.mjs','scripts/crash.mjs','scripts/exit.mjs','scripts/res/res'].map(file => [file, ['--help']]))));
  write(live, 'scripts/lib/kit-releases.mjs', '// fixture deployment protocol\n');
  write(live, 'scripts/codex-worker.mjs', '// fixture provider dispatcher\n');
  write(live, 'references/global-rules.md', '# Legacy digest\n' + 'legacy '.repeat(70) + '\n');
  write(live, 'scripts/rules-lint.mjs', `import fs from 'node:fs';
import { checkRulesDigestChange, formatRulesFinding } from ${JSON.stringify(new URL('../rules-lint.mjs', import.meta.url).href)};
fs.appendFileSync(process.env.LAND_FIXTURE_ROOT+'/lint-log','lint\\n');
const issues = checkRulesDigestChange({ repo: process.cwd(), changedFiles: ['references/global-rules.md'], orchestrators: [] });
for (const finding of issues) console.log(formatRulesFinding(finding));
if (issues.length) process.exitCode=1;
`);
  write(live, 'scripts/res/test/.keep', '');
  for (const name of parallelSuites) write(live, `scripts/test/${name}`, '');
  write(live, 'scripts/test/other-scenarios.mjs', '');
  write(live, 'scripts/res/res', String.raw`#!/bin/sh
if [ "$1" = place ]; then
  shift
  while [ "$#" -gt 1 ]; do
    if [ "$1" = --cores ]; then cores=$2; break; fi
    shift
  done
  if [ "$cores" -le 2 ]; then
    printf '%s\n' '{"candidates":[{"eligible":true,"reason":"open","machine":"devbox:fixture-a","spareCores":2},{"eligible":true,"reason":"open","machine":"devbox:fixture-b","spareCores":2}]}'
  else
    printf '%s\n' '{"candidates":[]}'
  fi
else
  printf "ok %s\n" "$1"
fi
`, 0o755);
  write(live, 'scripts/board.mjs', `import fs from 'node:fs'; fs.appendFileSync(process.env.LAND_FIXTURE_ROOT+'/board-log',process.argv.slice(2).join(' ')+'\\n');`);
  write(live, 'scripts/test/run-all.mjs', `import fs from 'node:fs';
import { execFileSync } from 'node:child_process';
const args=process.argv.slice(2), base=process.env.LAND_FIXTURE_ROOT;
if (args.includes('--help')) { console.log('usage: run-all'); process.exit(0); }
if (process.env.KIT_LAND || !args.includes('--no-local-retry') || args[args.indexOf('--on')+1] !== 'devbox' || !args.includes('--shards') || !args.includes('--parallel')) process.exit(4);
const marker=base+'/gate-log', first=!fs.existsSync(marker);
fs.appendFileSync(marker, 'gate\\n');
fs.appendFileSync(base+'/gate-args', JSON.stringify(args)+'\\n');
const behavior=fs.readFileSync(base+'/behavior','utf8');
if (behavior==='gate-stall') {
  const keep=setInterval(()=>{},100);
  const stop=()=>{ fs.writeFileSync(base+'/gate-clean', 'closed'); clearInterval(keep); process.exit(143); };
  process.once('disconnect',stop);
  if (!process.connected) stop();
  fs.writeFileSync(base+'/gate-ready', 'ready');
  await new Promise(()=>{});
}
if (behavior==='fail') process.exit(2);
if (behavior==='move' && first) execFileSync('git',['-C',base+'/advance','push','origin','HEAD:refs/heads/main']);
const names=args[args.indexOf('--files')+1].split(',');
const report=args[args.indexOf('--report')+1];
const candidate=fs.readFileSync('task.txt','utf8').startsWith('changed 0');
const resume=report.includes('/continuation-');
const stoppedFlake=behavior.startsWith('flake-stop');
if (behavior==='flake-stop-partial-infra' && resume) {
 fs.writeFileSync(report, JSON.stringify({results:names.map(file=>file==='mini2-scenarios.mjs'
  ? {file,pass:false,status:'INFRA RETRYABLE',reason:'resource-busy',exit:null,error:'REMOTE_UNAVAILABLE',place:'mini2'}
  : {file,pass:true,exit:0,error:null,place:'devbox'})}));
 process.exit(75);
}
if (behavior==='invalid-receipt' || (behavior==='flake-stop-invalid' && resume)) {
 fs.writeFileSync(report, JSON.stringify({results:{file:names[0],pass:false}}));
 process.exit(1);
}
if (behavior==='mini2-unavailable' || (behavior==='flake-stop-unavailable' && resume)) {
 fs.writeFileSync(report, JSON.stringify({results:names.map(file=>({file,pass:false,status:'INFRA RETRYABLE',
   reason:'host-unreachable',exit:null,error:'REMOTE_UNAVAILABLE',durationSec:0,place:'mini2'}))}));
 process.exit(75);
}
if (behavior.startsWith('place-lost')) {
 fs.writeFileSync(report, JSON.stringify({results:names.map(file=>file==='mini2-scenarios.mjs'
  ? {file,pass:false,status:'INFRA RETRYABLE',reason:behavior==='place-lost-old-runner'?'resource-busy':'cleanup-unconfirmed',exit:null,error:null,durationSec:0,place:'mini2'}
  : {file,pass:true,exit:0,error:null,durationSec:1,place:'devbox'})}));
 process.exit(behavior==='place-lost'?75:70);
}
if (behavior==='baseline-unavailable' && !candidate) process.exit(3);
if (behavior==='baseline-dirty' && !candidate) fs.appendFileSync('task.txt','fixture dirty baseline\\n');
if (behavior==='isolation-unavailable' && candidate && !first) process.exit(3);
if (behavior==='isolation-dirty' && candidate && !first) fs.appendFileSync('task.txt','fixture dirty isolation\\n');
const timedOut=behavior==='pre-existing-timeout';
if (behavior==='not-run') {
 fs.writeFileSync(args[args.indexOf('--report')+1], JSON.stringify({results:names.map(file=>({file,pass:false,status:'NOT RUN',reason:'resource-busy',exit:null,error:null,place:'mini2'}))}));
 process.exit(0);
}
const failed=timedOut || behavior==='pre-existing' || (['caused','baseline-unavailable','baseline-dirty'].includes(behavior) && candidate)
  || (behavior==='candidate-relocated-flake' && candidate && first)
 || ((stoppedFlake || ['flake','mixed-flake','isolation-unavailable','isolation-dirty'].includes(behavior)) && candidate && first);
const results=names.map(file=>{
 if (stoppedFlake && first && file!=='pipeline-invariants.mjs')
  return {file,pass:false,status:'NOT RUN',reason:'prior-failure',exit:null,error:null,place:file==='mini2-scenarios.mjs'?'mini2':'devbox'};
 const bad=failed || behavior==='mixed-flake' && candidate && file==='other-scenarios.mjs'
  || behavior==='flake-stop-fail' && file==='other-scenarios.mjs';
  const native = behavior.startsWith('candidate-') && file.startsWith('candidate-native-')
   || behavior==='candidate-relocated-flake' && candidate;
  return {file,pass:!bad,exit:timedOut?null:bad?1:0,error:timedOut?'ETIMEDOUT':null,
   place:behavior==='local'?'local':native && behavior!=='candidate-wrong-place'?'mini2':'devbox'}; });
fs.writeFileSync(args[args.indexOf('--report')+1], JSON.stringify({results}));
if (results.some(row=>!row.pass)) process.exit(1);
`);
  const previous = commit(live, 'baseline');
  g(live, 'push', 'origin', 'HEAD:refs/heads/main');
  g(live, 'checkout', '--detach', previous);
  fs.mkdirSync(task);
  g(dir, 'clone', remote, w);
  write(w, location, content ?? (location === 'task.txt' ? initial.replace('line 0', 'changed 0') : '#!/usr/bin/env node\nthrow new ReferenceError("fixture smoke crash");\n'));
  for (const [file, text] of Object.entries(extraFiles)) write(w, file, text);
  const sha = commit(w, 'fixture change');
  fs.writeFileSync(path.join(dir, 'behavior'), behavior);
  g(dir, 'clone', remote, advance);
  const move = (mode) => {
    if (mode === 'separate') write(advance, 'other.txt', 'upstream\n');
    else write(advance, 'task.txt', mode === 'overlap' ? initial.replace('line 18', 'changed 18') : initial.replace('line 0', 'conflict'));
    return commit(advance, 'upstream');
  };
  const remoteHead = () => g(remote, 'rev-parse', 'refs/heads/main');
  const invoke = async (opts = {}, overrides = {}) => {
    process.env.LAND_FIXTURE_ROOT = dir;
    const lines = [], original = console.log;
    console.log = (...args) => lines.push(args.join(' '));
    try {
      const installed = overrides.live || live;
      if (!opts['dry-run'] && !opts['no-switch'] && !fs.lstatSync(path.join(installed, '.git')).isSymbolicLink()) migrate(installed);
      const published = await land({ task, commit: sha.slice(0, 8), suites: 'pipeline-invariants.mjs', ...opts }, { live, shared, refresh: () => {}, ...overrides });
      return { published, lines: lines.join('\n') };
    } catch (error) { return { error, lines: lines.join('\n') }; }
    finally { console.log = original; delete process.env.LAND_FIXTURE_ROOT; }
  };
  return { dir, task, shared, live, previous, sha, advance, remoteHead, move, invoke };
}

try {
  for (const signal of ['SIGTERM', 'SIGKILL']) {
    const interrupted = fixture(`R-gate-${signal}`, 'gate-stall');
    const program = `import { land } from ${JSON.stringify(new URL('../land.mjs', import.meta.url).href)};
import { suiteCancellation } from ${JSON.stringify(new URL('../lib/suite-lifecycle.mjs', import.meta.url).href)};
const {signal, dispose} = suiteCancellation();
try { await land(${JSON.stringify({ task: interrupted.task, suites: 'pipeline-invariants.mjs', 'no-switch': true })},
  { live: ${JSON.stringify(interrupted.live)}, shared: ${JSON.stringify(interrupted.shared)}, signal }); }
catch (e) { process.exitCode = signal.aborted ? signal.reason.exitCode : 1; }
finally { dispose(); }`;
    const child = spawn(process.execPath, ['--input-type=module', '-e', program], {
      env: { ...process.env, LAND_FIXTURE_ROOT: interrupted.dir }, stdio: 'ignore',
    });
    const ended = new Promise(resolve => child.once('close', (status, signal) => resolve({ status, signal })));
    const waitFor = async file => {
      const until = Date.now() + 10_000;
      while (!fs.existsSync(path.join(interrupted.dir, file)) && Date.now() < until) await sleep(25);
      assert.ok(fs.existsSync(path.join(interrupted.dir, file)), `missing ${file} after ${signal}`);
    };
    try {
      await waitFor('gate-ready');
      assert.ok(child.kill(signal));
      assert.deepEqual(await ended, signal === 'SIGTERM' ? { status: 143, signal: null } : { status: null, signal });
      await waitFor('gate-clean');
      assert.equal(interrupted.remoteHead(), interrupted.previous, 'interrupted gate must not push');
    } finally { if (child.exitCode === null && child.signalCode === null) child.kill('SIGTERM'); }
  }
  const normal = fixture('R-short-sha', '', 'task.txt', undefined, { 'scripts/good.mjs': `#!/usr/bin/env node
import assert from 'node:assert/strict';
import path from 'node:path';
assert.equal(process.argv[2], '--help');
assert.equal(process.env.LAND_FIXTURE_ROOT, undefined);
assert.equal(process.env.HOME, process.env.TMPDIR);
assert.equal(process.env.ORCH_ROOT, path.join(process.env.HOME, 'orch'));
assert.equal(process.env.RULES_SHARED, path.join(process.env.ORCH_ROOT, '_shared'));
console.log('usage: good');
` });
  const plan = await normal.invoke({'dry-run':true});
  assert.match(plan.lines, /^INTEGRATE PLAN .*\nSMOKE_PRECHECK PLAN /m);
  assert.match(plan.lines, /GATE PLAN/);
  assert.equal(fs.existsSync(normal.shared), false);
  const submitted = { event: 'finished', owner: 'landing-fixture', account: 'fixture', project: 'orchestrator', task: 'R-short-sha', t: Date.now() - 1000 };
  const landedItem = recordWorkerItem({ ...submitted, runId: 'approved' }, { shared: normal.shared });
  const otherItem = recordWorkerItem({ ...submitted, runId: 'other-project', project: 'other' }, { shared: normal.shared });
  const receiveHook = path.join(normal.dir, 'bare.git', 'hooks', 'pre-receive');
  fs.writeFileSync(receiveHook, '#!/bin/sh\n[ "$KIT_LAND" = 1 ] || exit 1\nprintf "marked\\n" > kit-land-receipt\n', { mode: 0o755 });
  const done = await normal.invoke();
  assert.equal(done.error, undefined, done.lines);
  assert.match(done.lines, new RegExp(`RESOLVE OK ${normal.sha}`));
  assert.match(done.lines, /^INTEGRATE OK .*\nSMOKE_PRECHECK OK scripts\/good\.mjs --help\n[\s\S]*^SUITES RUN /m);
  assert.match(done.lines, /--shards 1 --parallel 1/);
  const normalArgs = JSON.parse(log(normal.dir,'gate-args').trim());
  assert.equal(normalArgs[normalArgs.indexOf('--stop-after') + 1], '3', 'one or two failures let the plan finish');
  assert.equal(normal.remoteHead(), normal.sha);
  assert.equal(log(path.join(normal.dir, 'bare.git'), 'kit-land-receipt'), 'marked\n');
  assert.equal(g(normal.live, 'rev-parse', 'HEAD'), normal.sha);
  assert.match(log(normal.shared, 'rules-owner-ledger.md'), /landed [a-f0-9]+ \(R-short-sha\).*live smoke passed/);
  assert.match(log(normal.dir, 'board-log'), new RegExp(`set R-short-sha --project orchestrator --state done --note Landed ${normal.sha}`));
  assert.match(done.lines, /DISPOSITION OK 1 item/);
  const disposition = await readWorkerItems({ shared: normal.shared, includeDisposed: true });
  assert.equal(disposition.find(row => row.id === landedItem).disposition.sha, normal.sha);
  assert.equal(disposition.find(row => row.id === otherItem).disposition, undefined);
  assert.match(done.lines, /SMOKE OK scripts\/good\.mjs --help/);
  assert.match(done.lines, /SMOKE OK scripts\/res\/res place-devboxes/);
  assert.match(done.lines, /HUBS OK dispatch reconciled; app-servers retained/);
  assert.equal(log(normal.dir, 'lint-log'), '', 'unchanged legacy findings do not dispatch lint');
  assert.equal(landingRulesMode(normal.shared), 'advisory');

  const managed = fixture('R-managed');
  const parentRemote = path.join(managed.dir, 'skills.git'), parent = path.join(managed.dir, 'skills');
  g(managed.dir, 'init', '--bare', '--initial-branch=main', parentRemote);
  g(managed.dir, 'clone', parentRemote, parent);
  g(parent, 'config', 'user.name', 'fixture');
  g(parent, 'config', 'user.email', 'fixture@example.invalid');
  g(parent, '-c', 'protocol.file.allow=always', 'submodule', 'add', path.join(managed.dir, 'bare.git'), 'project-orchestrator');
  g(parent, '-c', 'commit.gpgsign=false', 'commit', '-m', 'initial skills pin');
  g(parent, 'push', 'origin', 'main');
  const installed = path.join(parent, 'project-orchestrator');
  g(installed, 'checkout', '--detach', managed.previous);
  const originalGitfile = log(installed, '.git'), originalCore = g(installed, 'config', 'core.worktree');
  const sibling = path.join(managed.dir, 'existing-task');
  g(installed, 'worktree', 'add', '--detach', sibling, managed.previous);
  const managedDone = await managed.invoke({}, { live: installed });
  assert.equal(managedDone.error, undefined, managedDone.lines);
  assert.match(managedDone.lines, /SKILLS_PIN OK/);
  assert.equal(g(parent, 'rev-parse', 'HEAD'), g(parentRemote, 'rev-parse', 'refs/heads/main'));
  assert.equal(g(parent, 'rev-parse', 'HEAD:project-orchestrator'), managed.sha);

  assert.equal(g(parent, 'status', '--porcelain'), '');
  assert.equal(g(installed, 'rev-parse', '--path-format=absolute', '--git-common-dir'), g(sibling, 'rev-parse', '--path-format=absolute', '--git-common-dir'));
  assert.ok(g(installed, 'worktree', 'list', '--porcelain').includes('worktree ' + sibling));
  assert.equal(g(sibling, 'rev-parse', '--show-toplevel'), sibling);
  assert.equal(g(sibling, 'rev-parse', 'HEAD'), managed.previous);
  const managedInstall = installation(installed);
  assert.equal(currentRelease(managedInstall), managed.sha);
  g(sibling, 'config', '--worktree', 'fixture.preserve', 'yes');
  assert.throws(() => undoPlan(managedInstall, managed.sha), /worktree config|git config failed/);
  assert.equal(g(sibling, 'config', '--worktree', 'fixture.preserve'), 'yes');
  g(sibling, 'config', '--worktree', '--unset', 'fixture.preserve');
  fs.unlinkSync(g(sibling, 'rev-parse', '--path-format=absolute', '--git-path', 'config.worktree'));
  undo(managedInstall, managed.sha);
  assert.equal(log(installed, '.git'), originalGitfile);
  assert.equal(g(installed, 'config', 'core.worktree'), originalCore);
  assert.equal(g(installed, 'rev-parse', '--show-toplevel'), installed);
  assert.equal(g(installed, 'rev-parse', 'HEAD'), managed.previous);

  const conflict = fixture('R-conflict');
  const conflicting = conflict.move('conflict');
  g(conflict.advance, 'push', 'origin', 'HEAD:refs/heads/main');
  const rejected = await conflict.invoke();
  assert.match(rejected.lines, /INTEGRATE FAIL CONFLICT task.txt/);
  assert.equal(conflict.remoteHead(), conflicting);
  assert.equal(log(conflict.dir, 'gate-log'), '');

  for (const behavior of ['fail', 'local']) {
    const failing = fixture(`R-${behavior}`, behavior);
    const bad = await failing.invoke();
    assert.match(bad.lines, behavior === 'fail' ? /GATE RETRY.*missing or invalid suite receipt/ : /GATE FAIL/);
    assert.equal(failing.remoteHead(), failing.previous);
    assert.equal(log(failing.dir, 'board-log'), '');
  }
  const nativeNames = ['candidate-native-a-scenarios.mjs', 'candidate-native-b-scenarios.mjs'];
  const candidateRegistry = `
import { suiteRegistry as original } from ${JSON.stringify(new URL('../lib/suite-registry.mjs', import.meta.url).href)};
export const suitePlacements = Object.fromEntries(${JSON.stringify(nativeNames)}.map(name => [name, { place: 'mini2' }]));
export const suiteRegistry = (root, timeouts) => original(root, timeouts).map(suite => ({ ...suite, ...suitePlacements[suite.name] }));
export const landingSuites = () => ${JSON.stringify(nativeNames)};
`;
  for (const behavior of ['candidate-placement', 'candidate-wrong-place']) {
    const candidate = fixture(`R-${behavior}`, behavior, 'task.txt', undefined, {
      'scripts/lib/suite-registry.mjs': candidateRegistry,
      ...Object.fromEntries(nativeNames.map(name => [`scripts/test/${name}`, ''])),
    });
    const checked = await candidate.invoke({ suites: undefined, 'no-switch': true });
    const args = JSON.parse(log(candidate.dir, 'gate-args').trim());
    assert.deepEqual(args[args.indexOf('--files') + 1].split(','), nativeNames, 'candidate selects its own new suites');
    assert.equal(args[args.indexOf('--shards') + 1], '1');
    assert.equal(args[args.indexOf('--parallel') + 1], '1', 'native-only candidate has no Linux workers to size');
    if (behavior === 'candidate-placement') {
      assert.ifError(checked.error);
      assert.match(checked.lines, /SUITES OK 2 passing remote receipts/);
      assert.equal(fs.readdirSync(path.join(candidate.shared, 'kit-landings/receipts')).length, 2);
    } else {
      assert.match(checked.lines, /GATE FAIL.*incomplete or non-remote suite receipt/);
      assert.equal(candidate.remoteHead(), candidate.previous);
      assert.equal(fs.readdirSync(path.join(candidate.shared, 'kit-landings/receipts')).length, 0);
    }
  }
  const relocated = fixture('R-candidate-relocated-flake', 'candidate-relocated-flake', 'task.txt', undefined, {
    'scripts/lib/suite-registry.mjs': candidateRegistry.replaceAll(JSON.stringify(nativeNames), JSON.stringify(['pipeline-invariants.mjs'])),
  });
  const recovered = await relocated.invoke({ 'no-switch': true });
  assert.ifError(recovered.error);
  assert.match(recovered.lines, /pipeline-invariants.mjs: FLAKE \(passed in isolation\)/);
  assert.equal(log(relocated.dir, 'gate-log').match(/gate/g).length, 3,
    'candidate failure on Mini2 is compared to the devbox baseline and isolated on Mini2');
  for (const [behavior, classification] of [['pre-existing', 'pre-existing'], ['pre-existing-timeout', 'pre-existing'], ['caused', 'caused by this change'], ['baseline-unavailable', 'UNCONFIRMED'], ['baseline-dirty', 'UNCONFIRMED']]) {
    const failing = fixture(`R-explain-${behavior}`, behavior);
    const bad = await failing.invoke();
    assert.match(bad.lines, /GATE FAIL/);
    assert.match(bad.lines, new RegExp(`pipeline-invariants.mjs: ${classification}`), bad.lines);
    assert.equal(log(failing.dir, 'gate-log').match(/gate/g).length, behavior === 'caused' ? 3 : 2, 'a passing baseline requires an isolated candidate rerun');
    assert.equal(failing.remoteHead(), failing.previous, 'a baseline failure never permits landing');
    assert.equal(g(failing.live, 'rev-parse', 'HEAD'), failing.previous);
    assert.equal(log(failing.dir, 'board-log'), '');
    assert.equal(/^MAIN RED /m.test(bad.lines), classification === 'pre-existing', bad.lines);
  }
  {
    // 2026-12-18: 56b788ac and 96aad0ff left main red, and only the next,
    // unrelated landing saw it. Its gate printed `pre-existing` and told nobody.
    const red = fixture('R-main-red', 'pre-existing'), suite = 'pipeline-invariants.mjs';
    const landed = ['first', 'second'].map(text => {
      fs.writeFileSync(path.join(red.advance, 'other.txt'), text);
      g(red.advance, 'add', '.');
      g(red.advance, '-c', 'user.name=fixture', '-c', 'user.email=fixture@example.invalid', '-c', 'commit.gpgsign=false', 'commit', '--quiet', '-m', text);
      return g(red.advance, 'rev-parse', 'HEAD');
    });
    g(red.advance, 'push', 'origin', 'HEAD:refs/heads/main');
    saveSuiteReceipts(path.join(red.shared, 'kit-landings/receipts'), red.previous,
      new Map([[suite, { place: 'devbox', fingerprint: 'fixture', documents: 'fixture' }]]), [{ file: suite, pass: true, exit: 0, place: 'devbox' }]);
    const bad = await red.invoke({ 'no-switch': true });
    const suspects = `last recorded green commit ${red.previous.slice(0, 8)}; suspects, newest first: ${landed[1].slice(0, 8)} ${landed[0].slice(0, 8)}`;
    assert.ok(bad.lines.includes(`MAIN RED ${suite} fails on ${landed[1].slice(0, 8)}; ${suspects}`), bad.lines);
    assert.equal(log(red.dir, 'gate-log').match(/gate/g).length, 2, 'naming the suspects runs no extra suite');
    const id = `landing-main-red-${suite}`, boardOf = () => JSON.parse(fs.readFileSync(path.join(red.shared, 'projects/orchestrator/board.json')));
    const row = () => boardOf().tasks.find(task => task.id === id);
    assert.equal(row()?.state, 'queued');
    assert.ok(row().note.includes(suspects), row().note);
    assert.ok(continuationIssues(boardOf()).some(issue => issue.task === id && issue.ready && !issue.diagnosticOnly), 'the notice wakes the kit owner');
    const again = { file: suite, base: landed[1], baselineReport: 'fixture', passed: null };
    const set = state => execFileSync(process.execPath, [fileURLToPath(new URL('../board.mjs', import.meta.url)), 'set', id, '--project', 'orchestrator', '--state', state],
      { env: { ...process.env, RULES_SHARED: red.shared }, stdio: 'ignore' });
    set('running');
    assert.ok(landingMainRed(red.shared, again));
    assert.equal(row().state, 'running', 'a second red gate does not requeue a fix in progress');
    assert.match(row().note, /no recorded pass/);
    set('done');
    assert.ok(landingMainRed(red.shared, { ...again, passed: { revision: landed[1], since: [] } }));
    assert.equal(row().state, 'queued', 'main red again after a fix opens the row again');
    assert.match(row().note, /suspect a flake/);
  }
  const flake = fixture('R-explain-flake', 'flake');
  const isolatedPass = await flake.invoke();
  assert.equal(isolatedPass.error, undefined, isolatedPass.lines);
  assert.match(isolatedPass.lines, /pipeline-invariants.mjs: FLAKE \(passed in isolation\)/);
  assert.equal(log(flake.dir, 'gate-log').match(/gate/g).length, 3);
  const flakeRun = fs.readdirSync(path.join(flake.shared, 'kit-landings')).find(name => name.startsWith('R-explain-flake-'));
  const flakeRows = JSON.parse(fs.readFileSync(path.join(flake.shared, 'kit-landings', flakeRun, 'suites-1.json'))).results;
  assert.equal(flakeRows[0].status, 'FLAKE'); assert.equal(flakeRows[0].originalFailure.pass, false);
  assert.equal(JSON.parse(fs.readFileSync(flakeRows[0].isolationReceipt)).results[0].pass, true);
  assert.equal(fs.readdirSync(path.join(flake.shared, 'kit-landings/receipts')).length, 0, 'flakes never supply reusable passing receipts');
  assert.equal(fs.readdirSync(path.join(flake.shared, 'kit-landings/flakes')).length, 1);
  const flakeBoard = JSON.parse(fs.readFileSync(path.join(flake.shared, 'projects/orchestrator/board.json')));
  assert.ok(flakeBoard.tasks.some(row => row.id === 'landing-flake-pipeline-invariants.mjs' && row.state === 'queued'));
  g(path.join(flake.dir, 'bare.git'), 'update-ref', 'refs/heads/main', flake.previous, flake.sha);
  // Clear the fixture's first-run marker while keeping the baseline proof.
  fs.unlinkSync(path.join(flake.dir, 'gate-log'));
  const again = await flake.invoke({ 'no-switch': true });
  assert.equal(again.error, undefined, again.lines);
  assert.match(again.lines, /BASELINE REUSED pipeline-invariants.mjs/);
  assert.equal(log(flake.dir, 'gate-log'), 'gate\ngate\n');
  const stoppedFlake = fixture('R-flake-stop', 'flake-stop');
  const continuedFlake = await stoppedFlake.invoke({ suites: 'pipeline-invariants.mjs,other-scenarios.mjs' });
  assert.equal(continuedFlake.error, undefined, continuedFlake.lines);
  assert.match(continuedFlake.lines, /SUITES CONTINUE other-scenarios.mjs/);
  const continuedArgs = log(stoppedFlake.dir, 'gate-args').trim().split('\n').map(line => JSON.parse(line));
  assert.equal(continuedArgs.length, 4);
  assert.equal(continuedArgs.at(-1)[continuedArgs.at(-1).indexOf('--files') + 1], 'other-scenarios.mjs');
  assert.ok(continuedArgs[0].includes('--stop-after'));
  assert.ok(!continuedArgs.at(-1).includes('--stop-after'));
  const partialContinuation = fixture('R-flake-stop-partial-infra', 'flake-stop-partial-infra', 'task.txt', undefined,
    { 'scripts/test/mini2-scenarios.mjs': '' });
  const incompleteContinuation = await partialContinuation.invoke({
    suites: 'pipeline-invariants.mjs,other-scenarios.mjs,mini2-scenarios.mjs', 'no-switch': true });
  assert.equal(incompleteContinuation.error?.exitCode, 75, incompleteContinuation.lines);
  assert.match(incompleteContinuation.lines, /GATE RETRY.*mini2: resource-busy/);
  const continuationReceipts = path.join(partialContinuation.shared, 'kit-landings/receipts');
  assert.deepEqual(fs.readdirSync(continuationReceipts).map(file =>
    JSON.parse(fs.readFileSync(path.join(continuationReceipts, file))).suite), ['other-scenarios.mjs'],
  'a continuation pass is reusable even when a peer remains infra-incomplete; flakes stay excluded');
  for (const [behavior, expected, count] of [
    ['invalid-receipt', /GATE RETRY.*expected a results array/, 1],
    ['mini2-unavailable', /GATE RETRY.*mini2: host-unreachable/, 1],
    ['flake-stop-invalid', /GATE RETRY.*invalid continuation receipt/, 4],
    ['flake-stop-unavailable', /GATE RETRY.*mini2: host-unreachable/, 4],
    ['flake-stop-fail', /GATE FAIL.*run-all failed/, 5],
  ]) {
    const task = fixture(`R-${behavior}`, behavior, 'task.txt', undefined, { 'scripts/test/mini2-scenarios.mjs': '' });
    const native = behavior.endsWith('unavailable');
    const continuation = behavior.startsWith('flake-stop');
    const suites = [(!native || continuation) && 'pipeline-invariants.mjs',
      native ? 'mini2-scenarios.mjs' : continuation && 'other-scenarios.mjs'].filter(Boolean).join(',');
    const verdict = await task.invoke({ suites, 'no-switch': true });
    assert.match(verdict.lines, expected);
    assert.doesNotMatch(verdict.lines, /rows\.filter/);
    if (behavior !== 'flake-stop-fail') {
      assert.equal(verdict.error?.exitCode, 75);
      assert.doesNotMatch(verdict.lines, /BATCH REJECTED/);
    } else assert.match(verdict.lines, /other-scenarios.mjs: pre-existing/);
    assert.equal(log(task.dir, 'gate-log').match(/gate/g).length, count, 'only observed suite failures get a baseline');
    assert.equal(task.remoteHead(), task.previous, 'incomplete or failing gate never pushes');
  }
  for (const [behavior, kept] of [['place-lost', ['other-scenarios.mjs']], ['place-lost-unclean', ['other-scenarios.mjs']], ['place-lost-old-runner', []]]) {
    const lost = fixture(`R-${behavior}`, behavior, 'task.txt', undefined, { 'scripts/test/mini2-scenarios.mjs': '' });
    const verdict = await lost.invoke({ suites: 'other-scenarios.mjs,mini2-scenarios.mjs', 'no-switch': true });
    assert.equal(verdict.error?.exitCode, 75, verdict.lines);
    assert.match(verdict.lines, /GATE RETRY.*mini2: (?:cleanup-unconfirmed|resource-busy)/);
    const store = path.join(lost.shared, 'kit-landings/receipts');
    assert.deepEqual((fs.existsSync(store) ? fs.readdirSync(store) : []).map(file => JSON.parse(fs.readFileSync(path.join(store, file))).suite), kept, behavior);
    assert.equal(lost.remoteHead(), lost.previous, 'a lost place never pushes');
  }
  for (const behavior of ['isolation-unavailable', 'isolation-dirty']) {
    const uncertain = fixture(`R-${behavior}`, behavior);
    const verdict = await uncertain.invoke();
    assert.match(verdict.lines, /pipeline-invariants.mjs: UNCONFIRMED/);
    assert.match(verdict.lines, /GATE FAIL/);
    assert.equal(uncertain.remoteHead(), uncertain.previous);
  }
  const mixed = fixture('R-mixed-flake', 'mixed-flake');
  const mixedResult = await mixed.invoke({ suites: 'pipeline-invariants.mjs,other-scenarios.mjs' });
  assert.match(mixedResult.lines, /pipeline-invariants.mjs: FLAKE \(passed in isolation\)/);
  assert.match(mixedResult.lines, /other-scenarios.mjs: caused by this change/);
  assert.match(mixedResult.lines, /GATE FAIL/);
  assert.equal(mixed.remoteHead(), mixed.previous, 'a real failure still blocks despite a peer flake');
  const quietFailure = fixture('R-no-explain', 'pre-existing');
  const quiet = await quietFailure.invoke({ 'no-explain-failures': true });
  assert.match(quiet.lines, /GATE FAIL/);
  assert.doesNotMatch(quiet.lines, /BASELINE RUN/);
  assert.equal(log(quietFailure.dir, 'gate-log').match(/gate/g).length, 1);
  for (const keepGoing of [false, true]) {
    const failing = fixture(keepGoing ? 'R-keep-going' : 'R-parallel-fail-fast', 'pre-existing');
    const bad = await failing.invoke({ suites: parallelSuites.join(','), 'keep-going': keepGoing });
    assert.match(bad.lines, /GATE FAIL/);
    const [candidate, ...baselines] = log(failing.dir, 'gate-args').trim().split('\n').map(JSON.parse);
    const suites = args => args[args.indexOf('--files') + 1];
    assert.equal(suites(candidate), parallelSuites.join(','));
    assert.equal(candidate[candidate.indexOf('--shards') + 1], '2');
    assert.equal(candidate[candidate.indexOf('--parallel') + 1], '2');
    assert.deepEqual(baselines.map(suites), parallelSuites);
    for (const args of baselines) {
      assert.equal(args[args.indexOf('--shards') + 1], '1');
      assert.equal(args[args.indexOf('--parallel') + 1], '1');
      assert.ok(!args.includes('--stop-after'));
    }
    assert.equal(candidate.includes('--stop-after'), !keepGoing);
    assert.equal(failing.remoteHead(), failing.previous);
  }
  for (const accepted of [undefined,'pipeline-invariants.mjs','mini2-scenarios.mjs']) {
    const native=fixture(`R-not-run-${accepted??'none'}`,'not-run','scripts/test/mini2-scenarios.mjs');
    const result=await native.invoke({suites:'mini2-scenarios.mjs','no-switch':true,...(accepted?{'accept-not-run':accepted}:{})});
    assert.match(result.lines,/GATE PASS with NOT RUN: mini2-scenarios.mjs/);
    if(accepted==='mini2-scenarios.mjs') {
      assert.equal(result.error,undefined,result.lines);
      assert.match(result.lines,/NOT_RUN ACCEPTED/); assert.equal(native.remoteHead(),native.sha);
      assert.doesNotMatch(result.lines,/GATE OK/,'accepted skips retain the explicit partial verdict');
    } else {
      assert.match(result.lines,/owner acceptance required: --accept-not-run mini2-scenarios.mjs/);
      assert.equal(native.remoteHead(),native.previous); assert.equal(log(native.dir,'board-log'),'');
    }
  }
  for (const mode of ['separate', 'overlap']) {
    const moving = fixture(`R-${mode}`, 'move');
    const newBase = moving.move(mode);
    const done = await moving.invoke({ 'no-switch': true });
    assert.equal(done.error, undefined, done.lines);
    assert.match(done.lines, mode === 'overlap' ? /overlap: task.txt/ : /no overlap; checking suite receipts/);
    assert.equal(log(moving.dir, 'gate-log').match(/gate/g).length, mode === 'overlap' ? 2 : 1);
    assert.equal(moving.remoteHead(), done.published);
    assert.equal(g(moving.advance, 'show', '-s', '--format=%P', newBase), moving.previous);
    assert.equal(g(moving.live, 'rev-parse', 'HEAD'), moving.previous);
  }
  for (const mode of ['advisory', 'blocking']) {
    const linted = fixture(`R-lint-${mode}`, '', 'references/global-rules.md', '# Bad changed digest\n' + 'x'.repeat(401) + '\n');
    fs.mkdirSync(linted.shared, { recursive: true });
    fs.writeFileSync(path.join(linted.shared, 'kit-landing.json'), JSON.stringify({ rulesLint: mode }));
    const checked = await linted.invoke({ 'no-switch': true });
    assert.match(checked.lines, new RegExp(`RULES_LINT ${mode.toUpperCase()} 1 finding`));
    assert.match(checked.lines, /\[line-bytes\]/);
    assert.equal(log(linted.dir, 'lint-log'), 'lint\n');
    if (mode === 'blocking') {
      assert.match(checked.lines, /RULES_LINT FAIL global digest lint failed before suite dispatch or push/);
      assert.equal(linted.remoteHead(), linted.previous);
      assert.equal(log(linted.dir, 'gate-log'), '');
    } else {
      assert.equal(checked.error, undefined, checked.lines);
      assert.equal(linted.remoteHead(), linted.sha);
      assert.equal(log(linted.dir, 'gate-log'), 'gate\n');
    }
  }
  const cleanRules = fixture('R-lint-clean', '', 'references/global-rules.md', '# Global Rules\n- Read the routing policy for current thresholds.\n');
  fs.mkdirSync(cleanRules.shared, { recursive: true });
  fs.writeFileSync(path.join(cleanRules.shared, 'kit-landing.json'), JSON.stringify({ rulesLint: 'blocking' }));
  const cleanChecked = await cleanRules.invoke({ 'no-switch': true });
  assert.equal(cleanChecked.error, undefined, cleanChecked.lines);
  assert.match(cleanChecked.lines, /RULES_LINT BLOCKING 0 finding/);
  assert.equal(cleanRules.remoteHead(), cleanRules.sha);
  const movingRules = fixture('R-lint-moving', 'move', 'references/global-rules.md', '# Changed digest\n' + 'x'.repeat(401) + '\n');
  movingRules.move('separate');
  const movingChecked = await movingRules.invoke({ 'no-switch': true });
  assert.equal(movingChecked.error, undefined, movingChecked.lines);
  assert.match(movingChecked.lines, /no overlap; checking suite receipts/);
  assert.equal(log(movingRules.dir, 'lint-log'), 'lint\nlint\n', 'advancing candidate is checked even when suites are reused');
  assert.equal(log(movingRules.dir, 'gate-log'), 'gate\n');
  const broken = fixture('R-smoke-precheck', '', 'scripts/crash.mjs', undefined, {
    'scripts/exit.mjs': '#!/usr/bin/env node\nconsole.error("fixture exit");\nprocess.exitCode = 3;\n',
  });
  const failure = await broken.invoke();
  assert.equal(failure.error?.message, 'landing stopped at SMOKE_PRECHECK');
  assert.match(failure.lines, /^SMOKE_PRECHECK FAIL smoke failed: scripts\/crash\.mjs --help \(1\)\n[\s\S]*^smoke failed: scripts\/exit\.mjs --help \(3\)\nfixture exit$/m);
  assert.doesNotMatch(failure.lines, /^(?:SUITES|GATE|PUSH|ROLLBACK|ORIGIN_MAIN) /m);
  assert.equal(log(broken.dir, 'gate-log'), '');
  assert.equal(broken.remoteHead(), broken.previous);
  assert.equal(g(broken.live, 'rev-parse', 'HEAD'), broken.previous);
  assert.equal(log(broken.dir, 'board-log'), '');

  const helper = fixture('R-smoke-helper', '', 'scripts/res/internal-helper.py', 'raise RuntimeError("not a CLI")\n');
  const helperDone = await helper.invoke({ 'no-switch': true });
  assert.equal(helperDone.error, undefined, helperDone.lines);
  assert.match(helperDone.lines, /SMOKE_PRECHECK SKIP no changed entries/);
  const failureBoard = JSON.parse(fs.readFileSync(path.join(broken.shared, 'projects/orchestrator/board.json')));
  assert.ok(failureBoard.tasks.some(row => row.id === 'R-smoke-precheck-landing-failed' && row.state === 'blocked'));

  const brokenReadbacks = fixture('R-smoke-readbacks', '', 'scripts/res/res', String.raw`#!/bin/sh
if [ "$1" = --help ]; then exit 0; fi
printf 'usage: fixture readback %s\n' "$1"
exit 1
`);
  const rollback = await brokenReadbacks.invoke();
  assert.equal(rollback.error?.message, 'landing stopped at SMOKE');
  assert.match(rollback.lines, /^SMOKE_PRECHECK OK scripts\/res\/res --help$/m);
  assert.match(rollback.lines, /^SMOKE FAIL smoke failed: scripts\/res\/res status \(1\)\nusage: fixture readback status\nsmoke failed: scripts\/res\/res place-devboxes .* \(1\)\nusage: fixture readback place-devboxes$/m);
  assert.match(rollback.lines, /ROLLBACK OK live unchanged.*candidate never exposed/);
  assert.match(rollback.lines, /ORIGIN_MAIN PUBLISHED/);
  assert.equal(brokenReadbacks.remoteHead(), brokenReadbacks.sha);
  const rollbackLedger = log(brokenReadbacks.shared, 'rules-owner-ledger.md');
  assert.ok(rollbackLedger.includes(`published ${brokenReadbacks.sha} (orchestrator/R-smoke-readbacks) from ${brokenReadbacks.sha}.`));
  assert.doesNotMatch(rollbackLedger, /live smoke passed/);
  assert.equal(g(brokenReadbacks.live, 'rev-parse', 'HEAD'), brokenReadbacks.previous);
  assert.equal(JSON.parse(fs.readFileSync(landingHoldFile(brokenReadbacks.shared, brokenReadbacks.live))).revision, brokenReadbacks.sha);
  assert.equal(log(brokenReadbacks.dir, 'board-log'), '');
  const integrationRoot = path.join(normal.shared, 'kit-landings', fs.readdirSync(path.join(normal.shared, 'kit-landings')).find(name => name.startsWith('R-short-sha-')));
  const integration = path.join(integrationRoot, 'integration');
  // Use the landing Git environment, not the remote suite runner's hook override.
  const hook = landingGit(integration, 'rev-parse', '--path-format=absolute', '--git-path', 'hooks/pre-push');
  assert.equal(hook, path.join(integrationRoot, 'hooks/pre-push'));
  const manual = spawnSync(hook, ['origin'], {
    cwd: integration, input: `HEAD ${'a'.repeat(40)} refs/heads/main ${'b'.repeat(40)}\n`,
    env: { ...process.env, KIT_LAND: '', TOOL_GUARD_SELF_TEST: '1' }, encoding: 'utf8',
  });
  assert.equal(manual.status, 0, manual.stderr);
  assert.equal(manual.stderr, '');
  const guardReceipt = JSON.parse(log(normal.shared, 'tool-guard-events.ndjson').trim().split('\n').at(-1));
  assert.equal(guardReceipt.surface, 'git-pre-push');
  assert.equal(guardReceipt.reasonCode, 'not-kit', 'synthetic landing repo is outside the H2 pilot');
  assert.equal(guardReceipt.selfTest, true);
  console.log('PASS land: dry-run, short SHA, conflict, suite/receipt failure, both kinds of main movement and live rollback');
} finally {
  // Generated release directories are intentionally read-only.
  const writable = dir => { fs.chmodSync(dir, 0o700); for (const e of fs.readdirSync(dir, { withFileTypes: true })) if (e.isDirectory()) writable(path.join(dir, e.name)); };
  writable(root); fs.rmSync(root, { recursive: true, force: true });
}
