import { reviewArgs, fixtureReviewBrief } from './helpers/review-intent.mjs';
import '../lib/suite-direct-hint.mjs';
import '../lib/suite-entry.mjs';
import { fixtureExclusions } from './helpers/route-fixture.mjs';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { parseRouteJSON } from './helpers/route-fixture.mjs';

const task = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'cursor-lane-')));
const lane = path.join(task, 'cursor-worker');
const bin = path.join(lane, 'bin', 'run-cursor');
fs.mkdirSync(path.dirname(bin), { recursive: true });
const owner = 'b052274b-1f42-4cbb-9e20-337fe154fa03';
const here = path.dirname(new URL(import.meta.url).pathname);
const file = name => path.join(task, name);
const write = (name, value) => fs.writeFileSync(file(name), JSON.stringify(value));
const read = name => JSON.parse(fs.readFileSync(file(name), 'utf8'));
const env = { ...process.env, RULES_SHARED: task, CODEX_ACCOUNTS: file('accounts.json'), QUOTA_CACHE: file('quota.json'),
  ROUTE_LOG_FILE: file('route-log.jsonl'), ROUTE_LOG: '1', ROUTE_RR: file('rotation'), ORCHESTRATOR_OWNER: owner };
const call = (script, args, nodeArgs = []) => spawnSync(process.execPath, [...nodeArgs, path.join(here, '..', script), ...(script === 'route.mjs' ? fixtureExclusions(args,task) : args)],
  { env, cwd: task, encoding: 'utf8', maxBuffer: 16 << 20, timeout: 20000 });
const cached = accounts => {
  const now = Date.now();
  for (const name of ['quota.json.routing-last-good.json', 'quota.json']) fs.rmSync(file(name), { force: true });
  write('accounts.json', Object.fromEntries(accounts.map(({ name, kind, home, hub }) => [name, { kind, home, hub }])));
  write('quota.json', { checkedAt: now, claude: [], codexAccounts: accounts.map(row => ({ ...row, seenAt: now })) });
};
const route = (category, name, extra = [], dry = true) => {
  if (category === 'review') fs.writeFileSync(path.join(task, 'brief.md'), fixtureReviewBrief);
  const r = call('route.mjs', reviewArgs([category, '--name', name, '--project', 'cursor-fixture', '--cwd', task, '--task-dir', task,
    ...(category.startsWith('implement') ? ['--impact', 'throwaway'] : []),
    ...(!extra.includes('--sandbox') ? ['--sandbox', 'workspace-write'] : []), ...extra, ...(dry ? ['--dry'] : []), '--json']));
  assert.equal(r.status, 0, r.stderr);
  return parseRouteJSON(r.stdout);
};
const events = () => fs.readFileSync(file('worker-events.jsonl'), 'utf8').trim().split('\n').map(JSON.parse);
const cursor = (args, prompt) => call('codex-worker.mjs', [...args, prompt]);
const fake = `#!${process.execPath}
const fs = require('node:fs');
const args = process.argv.slice(2);
const prompt = args.at(-1);
const model = args[args.indexOf('--model') + 1];
const resume = args.includes('--resume') ? args[args.indexOf('--resume') + 1] : null;
if (!args.includes('--sandbox') || args[args.indexOf('--sandbox') + 1] !== 'enabled'
  || !args.includes('--trust') || !['-low', '-medium', '-high', '-xhigh', '-max'].some(suffix => model.endsWith(suffix)) || (prompt.endsWith('read-only') && !args.includes('ask'))) process.exit(18);
const id = resume || 'chat-' + process.pid;
const send = row => console.log(JSON.stringify({ session_id: id, ...row }));
const success = result => {
  const report = 'DONE\\n\\n## Summary\\n\\n' + result + '\\n';
  fs.writeFileSync(${JSON.stringify(file('report.md'))}, report);
  send({ type: 'result', subtype: 'success', is_error: false, result: report });
};
send({ type: 'system', subtype: 'init', model });
if (prompt.endsWith('wait')) {
  const sub = require('node:child_process').spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
  fs.writeFileSync('sub.pid', String(sub.pid));
  process.on('SIGTERM', () => sub.once('exit', () => process.exit(143)));
  setInterval(() => {}, 1000);
} else if (prompt.endsWith('quota')) {
  send({ type: 'result', subtype: 'error', is_error: true, result: 'Usage limit exceeded' });
  process.exit(1);
} else if (prompt.endsWith('context-overflow')) {
  send({ type: 'result', subtype: 'error', is_error: true, error: { code: 'context_length_exceeded' } });
  process.exit(1);
} else if (prompt.endsWith('missing-model')) {
  send({ type: 'result', subtype: 'error', is_error: true, error: { code: 'model_not_found' } });
  process.exit(1);
} else if (prompt.endsWith('login')) {
  console.error('Not logged in');
  process.exit(1);
} else if (prompt.endsWith('fail')) send({ type: 'result', subtype: 'error', is_error: true, result: 'Invalid request' });
else if (prompt.endsWith('successor')) success(prompt.includes('# Fresh-thread handoff') ? 'fixture successor context' : 'missing handoff');
else success(resume ? 'resumed ' + resume : 'fixture result');
`;
fs.writeFileSync(bin, fake, { mode: 0o700 });
write('cursor-worker/lane.json', { concurrency: 1, cooldownMinutes: 15 });

let running, competing;
try {
  cached([]);
  assert.equal(route('lookup', 'light').pick.model, 'gpt-6.1-terra');
  assert.equal(route('review', 'normal').pick.model, 'gpt-6.2-sol');
  assert.equal(route('review', 'hard', ['--stakes', 'high']).pick.model, 'gpt-6.2-astra');
  for (const [category, flags] of [['implement', []], ['implement-hard', []], ['lookup', ['--needs-git-write']]]) {
    const git = route(category, 'git-write', flags);
    assert.notEqual(git.pick?.account, 'cursor');
    const cursorRows = git.plan.trace.candidates.filter(r => r.candidate.accountId === 'cursor');
    assert.ok(cursorRows.length && cursorRows.every(r => r.predicates.some(p => p.reason?.code === 'CAPABILITY_GIT_WRITE')));
  }
  const hardSol = route('review', 'hard-sol', ['--stakes', 'high', '--exclude-model', 'gpt-6.2-astra'], false);
  assert.equal(hardSol.pick?.account, 'cursor', JSON.stringify(hardSol.plan.trace.candidates
    .filter(r => r.candidate.modelId === 'gpt-6.2-sol').map(r => [r.candidate.effort, r.predicates.filter(p => !p.ok).map(p => p.reason.code)])));
  assert.equal(hardSol.pick.model, 'gpt-6.2-sol');
  assert.equal(cursor(hardSol.pick.workerArgs, 'Run hard fixture on the Sol fallback').status, 0);
  for (const [category, opts] of [['review', ['--needs-steering']], ['review', ['--sandbox', 'workspace-write', '--network', 'off']],
    ['review', ['--security', '--defensive']], ['build-run', ['--impact', 'throwaway']]])
    assert.notEqual(route(category, 'excluded', opts).pick?.account, 'cursor');

  const company = kind => ({ name: kind, kind, home: file(kind), models: ['gpt-6.1-sol'],
    live: true, healthy: true, loggedIn: true, windows: [], load: { 'gpt-6.1-sol': { percent: 10, t: Date.now() } }, quota: { sampledAt: Date.now(),
      daily: { 'gpt-6.1-sol': { used: 1, limit: 100, resetsAt: Date.now() + 3600000 } } } });
  for (const kind of ['trae', 'ttadk']) {
    cached([company(kind)]);
    const selected = route('implement', 'precedence', ['--exclude-account', kind === 'trae' ? 'ttadk' : 'trae']);
    assert.equal(selected.pick.account, kind, JSON.stringify(selected.plan.trace.candidates.filter(r => r.candidate.accountId === kind).map(r => [r.candidate.effort, r.predicates.filter(p => !p.ok).map(p => p.reason?.code), r.estimate?.basis, r.estimate?.startDelayMin, r.estimate?.balance?.freeNow])));
  }
  cached([{ name: 'main', kind: 'chatgpt', home: file('main'), models: ['gpt-6.2-sol'], live: true, healthy: true,
    windows: [{ label: 'week', used: 10, resetsAt: Date.now() + 3600000, windowMins: 10080 }] }]);
  assert.equal(route('review', 'before-personal', ['--exclude-account', 'trae,ttadk']).pick.account, 'cursor');
  cached([]);

  const impossible = call('route.mjs', ['lookup', '--name', 'cursor-read-only', '--project', 'cursor-fixture', '--cwd', task,
    '--task-dir', task, '--sandbox', 'read-only', '--exclude-account', 'trae,ttadk', '--json']);
  assert.equal(impossible.status, 2); assert.match(impossible.stderr, /TASK_DIRECTORY_SANDBOX_UNSUPPORTED/);
  const start = route('lookup', 'cursor-unit', ['--sandbox', 'workspace-write', '--exclude-account', 'trae,ttadk'], false).pick.workerArgs;
  // A stale saved route or a directly constructed launch cannot bypass the router.
  for (const [category, flags] of [['implement', []], ['lookup', ['--needs-git-write']]]) {
    const oldRoute = [...start], index = oldRoute.indexOf('--route-args') + 1;
    const [, ...args] = JSON.parse(oldRoute[index]);
    oldRoute[index] = JSON.stringify([category, ...args, ...flags]);
    const rejected = cursor(oldRoute, 'Do not launch Git-writing fixture');
    assert.notEqual(rejected.status, 0);
    assert.match(rejected.stderr, /cannot write Git metadata/);
  }
  const launch = cursor(start, 'Read fixture');
  assert.equal(launch.status, 0, launch.stderr);
  const completed = events().findLast(row => row.event === 'finished');
  assert.equal(completed.owner, owner);
  assert.equal(completed.account, 'cursor');
  assert.match(completed.thread, /^chat-/);
  assert.equal(fs.readFileSync(completed.outFile, 'utf8'), 'DONE\n\n## Summary\n\nfixture result\n');
  assert.ok(fs.readFileSync(completed.logFile, 'utf8').split('\n').filter(Boolean).map(JSON.parse)
    .some(row => row.type === 'result'));

  const successor = cursor([...start, '--reroute-hop-at', '1', '--reroute-preamble', '# Fresh-thread handoff'], 'Continue as successor');
  assert.equal(successor.status, 0, successor.stderr);
  assert.equal(fs.readFileSync(completed.outFile, 'utf8'), 'DONE\n\n## Summary\n\nfixture successor context\n');

  const resume = ['--account', 'cursor', 'turn', '--thread', completed.thread, '--owner', owner];
  const follow = cursor(resume, 'Resume fixture');
  assert.equal(follow.status, 0, follow.stderr);
  assert.match(fs.readFileSync(completed.outFile, 'utf8'), /^DONE\n\n## Summary\n\nresumed chat-/);
  const wrongOwner = cursor(resume.slice(0, -1).concat('b052274b-1f42-4cbb-9e20-337fe154fa04'), 'Resume fixture');
  assert.notEqual(wrongOwner.status, 0);
  assert.equal(cursor(resume, 'fixture fail').status, 1);
  assert.equal(events().at(-1).event, 'failed');
  assert.match(cursor(resume, 'fixture login').stderr, /WORKER-RESULT: blocked-environment/);
  const tooLarge = cursor([...resume, '--no-auto-handoff'], 'fixture context-overflow');
  assert.equal(tooLarge.status, 1); assert.match(tooLarge.stderr, /in-place compaction is unavailable/);

  running = spawn(process.execPath, [path.join(here, '../codex-worker.mjs'), ...resume, 'fixture wait'],
    { env, cwd: task, stdio: 'ignore' });
  const exit = new Promise(resolve => running.once('exit', resolve));
  for (let i = 0; i < 100 && !fs.existsSync(file('sub.pid')); i++) await delay(25);
  assert.ok(fs.existsSync(file('sub.pid')), 'fake worker started its child');
  assert.notEqual(route('lookup', 'capacity').pick?.account, 'cursor');
  competing=spawn(process.execPath,[path.join(here,'../codex-worker.mjs'),...resume,'competing resume'],
    {env,cwd:task,stdio:['ignore','pipe','pipe']});
  let competingOutput='',competingError='';
  competing.stdout.on('data',data=>{competingOutput+=data;});
  competing.stderr.on('data',data=>{competingError+=data;});
  const competingExit=new Promise(resolve=>competing.once('close',resolve));
  for(let i=0;i<160&&!competingOutput.includes('queued position=1');i++)await delay(25);
  assert.match(competingOutput,/task dispatch is already claimed; queued position=1/);
  assert.ok(events().some(row=>row.pid===competing.pid&&row.phase==='task-dispatch-wait'
    &&row.thread===null&&row.pendingThread===completed.thread),'queued resume does not shadow the active Cursor follower');
  const stopped = call('codex-worker.mjs', ['--account', 'cursor', 'interrupt', '--owner', owner, '--thread', completed.thread]);
  assert.equal(stopped.status, 0, stopped.stderr);
  assert.equal(await exit, 143);
  assert.equal(await competingExit,0,competingError);
  competing=null;
  assert.ok(events().some(row => row.event === 'cancelled' && row.thread === completed.thread));
  running = null;

  const rejected = route('lookup', 'cursor-missing-model', ['--sandbox', 'workspace-write', '--exclude-account', 'trae'], false).pick.workerArgs;
  cached([{ ...company('ttadk'), hub: 'ws://127.0.0.1:1' }]);
  env.REROUTE_FIXTURE = JSON.stringify({ source: 'gpt-6.1-terra', sourceAccount: 'cursor', rpc: file('rpc.jsonl') });
  const replaced = call('codex-worker.mjs', [...rejected, 'fixture missing-model'], ['--import', path.join(here, 'fixtures/reroute-transport.mjs')]);
  assert.equal(replaced.status, 0, replaced.stderr + replaced.stdout);
  assert.deepEqual(read('model-availability.json').pairs.map(({ accountId, modelId }) => [accountId, modelId]),
    [['cursor', 'gpt-6.1-terra']]);
  const missingRecovery = read('reroute.json');
  assert.equal(missingRecovery.reason, 'model-not-found');
  assert.equal(missingRecovery.route.failures, 0);
  assert.equal(missingRecovery.route.pick.account, 'ttadk');
  assert.notEqual(route('lookup', 'cursor-model-cooled').pick?.account, 'cursor');
  cached([]);
  assert.equal(route('review', 'cursor-other-model').pick.account, 'cursor');
  fs.unlinkSync(file('model-availability.json'));

  const quota = route('lookup', 'quota-test', ['--sandbox', 'workspace-write', '--exclude-account', 'trae'], false).pick.workerArgs;
  cached([{ ...company('ttadk'), hub: 'ws://127.0.0.1:1' }]);
  env.REROUTE_FIXTURE = JSON.stringify({ source: 'gpt-6.1-terra', sourceAccount: 'cursor', mode: 'quota', rpc: file('rpc.jsonl') });
  const recovered = call('codex-worker.mjs', [...quota, 'fixture quota'], ['--import', path.join(here, 'fixtures/reroute-transport.mjs')]);
  const retry = read('reroute.json').route;
  assert.equal(recovered.status, 0, JSON.stringify({ kind: retry?.kind, why: retry?.why, attempts: retry?.plan?.task?.previousAttempts, rows: retry?.plan?.trace?.candidates.filter(r => r.candidate.accountId === 'ttadk').map(r => r.predicates.filter(p => !p.ok).map(p => p.reason?.code)) }));
  assert.ok(read('cursor-worker/runtime.json').cooldownUntil > Date.now());
  assert.notEqual(route('lookup', 'cooldown').pick?.account, 'cursor');
  const recovery = read('reroute.json');
  assert.equal(recovery.reason, 'cursor-quota-exhausted');
  assert.equal(recovery.routeArgs[recovery.routeArgs.indexOf('--exclude-account') + 1], 'trae,cursor');
  assert.equal(recovery.status, 'finished');
  assert.equal(recovery.route.pick.account, 'ttadk');
  assert.equal(recovery.exitCode, 0);
  assert.ok(events().some(row => row.account === 'ttadk' && row.event === 'finished'));
  console.log('PASS Cursor lane routing, events, resume, failure, login stop, capacity, group cancellation and quota reroute');
} finally {
  if(competing)competing.kill('SIGTERM');
  running?.kill('SIGTERM');
  fs.rmSync(task, { recursive: true, force: true });
}
