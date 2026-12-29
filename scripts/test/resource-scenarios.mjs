#!/usr/bin/env node
import '../lib/suite-direct-hint.mjs';
import '../lib/suite-entry.mjs';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { attribute, category, commandName, GIB, parseCpu, parseCwd, parsePs, parseSwap, parseVm, readJsonl, readRegistry, readBoardTasks } from '../lib/resource-data.mjs';
import { resourceUtilisation } from '../lib/resource-utilisation.mjs';
import { parseHeavyCheck } from '../lib/resource-locks.mjs';
import { appendSample, collect } from '../resource-sample.mjs';
import { review, reviewRemoteEntryScripts } from '../resource-review.mjs';
import { readBoardSnapshot } from '../lib/task-board-reader.mjs';
const base = path.dirname(fileURLToPath(import.meta.url)), tmp = fs.mkdtempSync(path.join(base, '.resource-test-'));
let checks = 0;
function test(name, f) { return Promise.resolve().then(f).then(() => { checks++; console.log(`PASS ${name}`); }); }
const owner = { project: 'p', task: 'T1', status: 'done', changedAt: 1, activityAt: 1, taskDir: '/tmp/orchestrator/p/tasks/T1' };
const processRow = (i, extra = {}) => ({ pid: 100, ppid: 1, id: '100:start:hash', kind: 'worker', owner, rssBytes: GIB, cpuSeconds: 0, cpuPct: 0, ...extra });
const sample = (i, extra = {}) => ({ schema: 1, host: 'test', t: 10000000 + i * 300000, at: new Date(10000000 + i * 300000).toISOString(), cores: 14, complete: true, processComplete: true, cpu: { user: 10, sys: 10, idle: 80 }, load: [2, 2, 2], memory: { availableBytes: 20 * GIB, pressure: 'normal', swapUsedBytes: 0 }, disk: { freeBytes: 2 * 10 ** 12 - i * GIB }, processes: [processRow(i)], heavyRoots: [], tasks: [], ...extra });
try {
  await test('macOS ps/cwd/CPU/memory parsing', () => {
    const r = parsePs('101 1 501 1-01:30:00 123.4 4096 S 01:12:00 Fri Nov 13 01:00:00 2026 node --token=PRIVATE\n');
    assert.equal(r.errors.length, 0); assert.equal(r.rows[0].elapsedSeconds, 91800); assert.equal(r.rows[0].cpuSeconds, 4320);
    assert.equal(parseCwd('p101\nfcwd\nn/tmp/project\n').get(101), '/tmp/project');
    assert.deepEqual(parseCpu('CPU usage: 1% user, 2% sys, 97% idle\nCPU usage: 10% user, 20% sys, 70% idle'), { user: 10, sys: 20, idle: 70, source: 'top interval (1 second)' });
    assert.equal(parseVm('Mach Virtual Memory Statistics: (page size of 16384 bytes)\nPages free: 1.\nPages inactive: 2.\nPages speculative: 3.\n').pageHeadroomBytes, 6 * 16384);
    assert.equal(parseVm('malformed'), null); assert.equal(parseSwap('used = 1024.00M'), GIB);
  });
  await test('executable-only privacy and build categories', () => {
    assert.equal(commandName('TOKEN=PRIVATE node -e PRIVATE'), 'unknown');
    assert.equal(commandName('node --api-key PRIVATE'), 'node');
    assert.equal(category('java org.gradle.wrapper.GradleWrapperMain assemble'), 'gradle');
    assert.equal(category('java org.gradle.launcher.daemon.bootstrap.GradleDaemon'), 'daemon');
    assert.equal(category('node --test a.test.ts'), 'node-test');
    assert.equal(category('/Applications/Google Chrome.app/Contents/MacOS/Google Chrome --headless'), 'headless');
  });
  await test('task paths, boundary, worker name, ancestry and ambiguous shared repo', () => {
    const registry = { tasks: [{ ...owner, workers: [] }], mappings: [{ path: '/tmp/repo/.worktrees/T1', project: 'p', task: 'T1' }, { path: '/tmp/shared', project: 'p', task: null }, { path: '/tmp/shared', project: 'q', task: null }] };
    let rows = [{ pid: 10, ppid: 1, cwd: '/tmp/repo/.worktrees/T1/src', _command: 'codex --token=PRIVATE' }, { pid: 11, ppid: 10, _command: 'clang' }, { pid: 12, ppid: 1, cwd: '/tmp/shared', _command: 'node' }, { pid: 13, ppid: 1, cwd: '/tmp/repo/.worktrees/T10', _command: 'node' }];
    let owners = attribute(rows, registry);
    assert.equal(owners.get(10).task, 'T1'); assert.equal(owners.get(11).evidence, 'ancestor:10'); assert.equal(owners.get(12).evidence, 'ambiguous'); assert.equal(owners.get(13).task, null);
    owners = attribute([{ pid: 20, ppid: 1, _command: 'node codex-worker.mjs --name p-T1-fix' }, { pid: 21, ppid: 1, _command: 'node /Users/u/code/.claude-data/orchestrator/q/tasks/T2/build.js' }], registry);
    assert.equal(owners.get(20).task, 'T1'); assert.equal(owners.get(21).project, 'q');
    registry.mappings.push({ path: '/tmp/owned-repo', project: 'p', task: null });
    owners = attribute([{ pid: 30, ppid: 1, cwd: '/tmp/owned-repo/.claude/worktrees/t1-build', _command: 'node' }, { pid: 31, ppid: 30, _command: 'clang' }], registry);
    assert.equal(owners.get(30).task, 'T1'); assert.equal(owners.get(30).evidence, 'inferred-worktree-id');
    assert.equal(owners.get(31).inferred, true);
  });
  await test('current boards retain queue coverage despite oversized historical metadata', () => {
    const root = path.join(tmp, 'boards'), legacy = path.join(tmp, 'legacy-boards');
    const dir = path.join(root, 'p'); fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'ledger.md'), 'x'.repeat(2 ** 21 + 1));
    fs.writeFileSync(path.join(dir, 'board.json'), JSON.stringify({ schemaVersion: 1, project: 'p', tasks: [
      { id: 'T1', state: 'done', deps: [] }, { id: 'T2', state: 'queued', deps: ['T1'] },
      { id: 'T3', state: 'waiting-user', deps: [] }, { id: 'T4', state: 'queued', deps: ['missing'] },
    ] }));
    fs.mkdirSync(path.join(legacy, 'p'), { recursive: true });
    fs.writeFileSync(path.join(legacy, 'p', 'board.json'), 'invalid stale board');
    const state = readBoardTasks({ roots: [root, legacy], now: sample(0).t });
    assert.equal(state.complete, true); assert.equal(state.tasks.length, 4);
    assert.equal(state.tasks.find(t => t.task === 'T2').ready, true);
    assert.equal(state.tasks.find(t => t.task === 'T3').waitReason, 'user');
    assert.equal(state.tasks.find(t => t.task === 'T4').ready, false);
    const logs = [0, 1].map(i => sample(i, { attributionComplete: false, taskStateComplete: true, tasks: state.tasks,
      heavyGate: parseHeavyCheck('dynamic_gate=OPEN dynamic_reason=headroom dynamic_claims=0 dynamic_reserved=0 dynamic_memory_floor_gib=4 dynamic_load5=2 dynamic_available_gib=20', 0) }));
    const u = resourceUtilisation(logs, { now: logs[1].t, since: logs[0].t });
    assert.ok(u.cpu.readinessObservedHours > 0); assert.ok(u.queue.observedHours > 0);
    assert.ok(u.cpu.gateObservedHours > 0); assert.equal(u.cpu.hoursOverGate, 0);
    logs[1].taskStateComplete = false;
    assert.equal(resourceUtilisation(logs, { now: logs[1].t, since: logs[0].t }).queue.hours, null);
    fs.writeFileSync(path.join(dir, 'board.json'), '{');
    assert.equal(readBoardTasks({ roots: [root] }).complete, false);
  });
  await test('sampling shares alias-aware board and archive observations without writing them', () => {
    const root = path.join(tmp, 'alias-boards'), canonical = path.join(root, 'orchestrator');
    const legacy = path.join(root, 'project-orchestrator'), now = Date.now(), old = now - 8 * 86400000;
    for (const dir of [canonical, legacy]) fs.mkdirSync(dir, { recursive: true });
    const row = (id, fields = {}) => ({ id, title: id, state: 'queued', deps: [], auto: { workers: [] }, ...fields });
    const worker = (state, eventAt) => ({ account: 'fixture', thread: `${state}-${eventAt}`, state, eventAt,
      updatedAt: new Date(now).toISOString() });
    const canonicalFile = path.join(canonical, 'board.json'), legacyFile = path.join(legacy, 'board.json');
    const archiveFile = path.join(legacy, 'board-archive.jsonl');
    const owned = JSON.stringify({ schemaVersion: 1, project: 'orchestrator', tasks: [
      row('split', { state: 'blocked', stateSource: 'orchestrator', blocker: 'external:owner judgement', next: 'Keep owner next' }),
      row('waiting', { state: 'waiting-user', stateSource: 'orchestrator' }),
    ] });
    const stray = JSON.stringify({ schemaVersion: 1, project: 'project-orchestrator', tasks: [
      row('split', { auto: { workers: [worker('finished', now - 1)] } }),
      row('stale-probe', { auto: { workers: [worker('unknown', old)] } }),
      row('stale-accept', { auto: { workers: [worker('finished', old)] } }),
      row('after-archive', { deps: ['archived-done'], stateSource: 'orchestrator' }),
    ] });
    const archive = JSON.stringify({ archivedAt: new Date(old).toISOString(), task: row('archived-done', { state: 'done' }) }) + '\n';
    fs.writeFileSync(canonicalFile, owned); fs.writeFileSync(legacyFile, stray); fs.writeFileSync(archiveFile, archive);
    const snapshot = readBoardSnapshot('project-orchestrator', { root, file: canonicalFile, withArchive: true });
    assert.equal(snapshot.board.project, 'orchestrator');
    assert.equal(snapshot.board.tasks.find(t => t.id === 'split').next, 'Keep owner next');
    assert.equal(snapshot.board.tasks.find(t => t.id === 'split').auto.workers.length, 1);
    const state = readBoardTasks({ roots: [root], now });
    assert.equal(state.complete, true); assert.equal(state.tasks.length, 5);
    assert.ok(state.tasks.every(t => t.project === 'orchestrator'));
    assert.equal(state.tasks.filter(t => t.task === 'split').length, 1);
    assert.equal(state.tasks.find(t => t.task === 'split').status, 'blocked');
    assert.equal(state.tasks.find(t => t.task === 'waiting').waitReason, 'user');
    assert.deepEqual(state.tasks.filter(t => t.ready).map(t => t.task), ['after-archive']);
    assert.equal(fs.readFileSync(canonicalFile, 'utf8'), owned);
    assert.equal(fs.readFileSync(legacyFile, 'utf8'), stray);
    assert.equal(fs.readFileSync(archiveFile, 'utf8'), archive);
    fs.writeFileSync(canonicalFile, JSON.stringify(snapshot.board));
    fs.writeFileSync(path.join(canonical, 'board-archive.jsonl'), snapshot.archive.map(t => JSON.stringify(t)).join('\n') + '\n');
    fs.writeFileSync(archiveFile, 'invalid retained legacy archive');
    const imported = readBoardTasks({ roots: [root], now });
    assert.equal(imported.complete, true, 'completed imports do not reread legacy archives');
    assert.deepEqual(imported.tasks.filter(t => t.ready).map(t => t.task), ['after-archive']);
    const legacyOnly = path.join(tmp, 'alias-only-boards');
    fs.mkdirSync(path.join(legacyOnly, 'project-orchestrator'), { recursive: true });
    fs.writeFileSync(path.join(legacyOnly, 'project-orchestrator/board.json'), JSON.stringify({
      schemaVersion: 1, project: 'project-orchestrator', tasks: [row('new-task', { stateSource: 'orchestrator' })],
    }));
    const only = readBoardTasks({ roots: [legacyOnly], now });
    assert.equal(only.complete, true); assert.equal(only.tasks[0].project, 'orchestrator'); assert.equal(only.tasks[0].ready, true);
  });
  await test('actual ledger + explicit metadata + later route reopens finished task', async () => {
    const root = path.join(tmp, 'orchestrator'), dir = path.join(root, 'p'); fs.mkdirSync(path.join(dir, 'tasks', 'T1'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'ledger.md'), '- Orchestrator session: "P main"\n### T1\n- status: DONE\n- worktree: /tmp/repo/.worktrees/T1\n');
    fs.writeFileSync(path.join(dir, 'resource-tasks.json'), JSON.stringify({ tasks: [{ task: 'T1', status: 'done', changedAt: 1, paths: ['/tmp/isolated'], workers: ['named-worker'] }] }));
    const route = path.join(tmp, 'route-log.jsonl'); fs.writeFileSync(route, JSON.stringify({ t: Date.now(), project: 'p', name: 'p-T1-fix', kind: 'route' }) + '\n');
    const registry = await readRegistry({ roots: [root], routeFile: route, trustHistory: true });
    assert.equal(registry.complete, true); assert.equal(registry.tasks[0].status, 'running'); assert.equal(registry.projects[0].orchestrator, 'P main');
    fs.unlinkSync(path.join(dir, 'resource-tasks.json'));
    const outcomeTime = Date.now() - 10000;
    fs.writeFileSync(route, JSON.stringify({ t: outcomeTime, project: 'p', name: 'T1', kind: 'outcome', result: 'pass' }) + '\n');
    let next = await readRegistry({ roots: [root], routeFile: route, trustHistory: true });
    assert.equal(next.tasks[0].status, 'done'); assert.equal(next.tasks[0].changedAt, outcomeTime);
    for (const kind of ['launch', 'unrouted']) fs.appendFileSync(route, JSON.stringify({ t: outcomeTime + 2, project: 'p', name: 'T1', kind }) + '\n');
    next = await readRegistry({ roots: [root], routeFile: route, trustHistory: true });
    assert.equal(next.tasks[0].status, 'done'); assert.equal(next.tasks[0].changedAt, outcomeTime);
    fs.appendFileSync(route, JSON.stringify({ t: outcomeTime + 1, project: 'p', name: 'T1', kind: 'route' }) + '\n');
    next = await readRegistry({ roots: [root], routeFile: route, trustHistory: true }); assert.equal(next.tasks[0].status, 'running');
  });
  await test('large ledger and route history are read within a bound; truncated history never counts as complete', async () => {
    const root = path.join(tmp, 'large'), dir = path.join(root, 'p'), route = path.join(tmp, 'large-route.jsonl'); fs.mkdirSync(path.join(dir, 'tasks', 'T1'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'ledger.md'), '### T1\n- status: READY\n' + 'x'.repeat(2 ** 21));
    const row = (name, extra) => JSON.stringify({ t: 1000, project: 'p', name, kind: 'route', ...extra }) + '\n';
    fs.writeFileSync(route, row('T1', { pad: 'x'.repeat(2 ** 21) }) + row('T1', { t: 2000 }));
    let registry = await readRegistry({ roots: [root], routeFile: route, routeFullBytes: 2 ** 20, trustHistory: true });
    assert.equal(registry.tasks[0].status, 'running'); assert.equal(registry.tasks[0].changedAt, 2000);
    assert.equal(registry.complete, false, 'guarded cleanup needs the whole history');
    assert.deepEqual(registry.errors, ['route history read from 1970-01-01T00:00:02.000Z only; older task state unverified']);
    fs.writeFileSync(route, row('T1'));
    registry = await readRegistry({ roots: [root], routeFile: route, trustHistory: true }); assert.equal(registry.complete, true);
    fs.writeFileSync(path.join(dir, 'ledger.md'), 'x'.repeat(16 * 2 ** 20 + 1));
    registry = await readRegistry({ roots: [root], routeFile: route, trustHistory: true }); assert.match(registry.errors[0], /too large/);
  });
  await test('sampler records exited-children CPU and Claude sessions, and finds the task when lsof times out', async () => {
    const at = 'Fri Nov 13 01:00:00 2026', dir = path.join(tmp, 'work'), list = [{ pid: 100, name: 'P 主对话', sessionId: 'aaaaaaaa-1' }, { pid: 101, name: 'PRIVATE title', sessionId: 'bbbbbbbb-1' }];
    fs.mkdirSync(dir, { recursive: true });
    const usage = ['1', ...[100, 101].flatMap(pid => [pid, 1, Date.parse(at) / 1000, 0, 12.5e9, 'claude', pid === 101 ? dir : '/'])].join('\0');
    const options = { shared: tmp, registry: { complete: true, errors: [], tasks: [{ ...owner, workers: [] }], projects: [], mappings: [{ path: fs.realpathSync(dir), project: 'p', task: 'T1' }] },
      leases: { held: [], registered: [], complete: true, errors: [] }, journal: { events: [], complete: true, errors: [] } };
    const readings = { ps: [100, 101].map(pid => `${pid} 1 501 01:00 0.0 1024 S 00:00 ${at} claude\n`).join(''), 'process usage': { stdout: usage }, 'claude sessions': { stdout: JSON.stringify(list) } };
    const data = await collect({ ...options, probe: label => readings[label] ?? '' });
    assert.deepEqual(data.processes.map(p => [p.reapedCpuSeconds, p.session, p.owner.task]), [[12.5, 'P 主对话', null], [12.5, 'Claude bbbbbbbb', 'T1']]);
    assert.ok(data.failedProbes.includes('cwd')); assert.ok(data.cpuTicks.all > 0); assert.ok(!JSON.stringify(data).includes('PRIVATE'));
    const without = await collect({ ...options, probe: label => label === 'ps' ? readings.ps : '' });
    assert.deepEqual(without.cpuAttribution, { exitedChildren: false, claudeSessions: false });
    assert.ok(!without.failedProbes.some(label => /usage|sessions/.test(label)), 'missing attribution extras do not fail the sample');
  });
  await test('CPU shares count exited children and name software and sessions; only the rest is unknown', () => {
    const at = 'Tue Dec 29 01:00:00 2026', t0 = Date.parse(at) + 60000, none = { project: null, task: null };
    const p = (pid, ppid, name, cpuSeconds, extra = {}) => ({ pid, ppid, id: `${pid}`, name, started: at, state: 'S', kind: 'other', owner: none, rssBytes: GIB, cpuSeconds, cpuPct: 0, ...extra });
    const logs = [0, 1].map(i => sample(i, { t: t0 + i * 300000, cpuTicks: { busy: i * 1000, all: i * 14000 }, processes: [
      p(10, 1, 'claude', 0, { owner, reapedCpuSeconds: i * 60 }), p(11, 1, 'claude', 0, { session: 'P 主对话', reapedCpuSeconds: 5 + i * 30 }),
      p(12, 1, 'codex', i * 90), p(13, 1, 'CorpLink', i * 45), p(14, 1, 'node', i * 15)] }));
    const shares = r => Object.fromEntries(r.resourceShares.map(s => [s.owner, [s.sampledCpuSeconds, s.exitedChildCpuSeconds]]));
    const now = logs[1].t;
    assert.deepEqual(shares(review(logs, { now })), { '[Codex / TRAE hub（未对应到任务）]': [90, 0], 'p/T1': [60, 60], '[kernel, or exited unseen]': [60, 0],
      '[CorpLink（公司软件）]': [45, 0], '[P 主对话]': [30, 30], '(unknown)': [15, 0] });
    for (const s of logs) { delete s.cpuTicks; for (const row of s.processes) delete row.reapedCpuSeconds; }
    assert.equal(shares(review(logs, { now }))['p/T1'][0], 0, 'samples from before this change stay readable');
  });
  await test('sampler keeps raw args transient and collapses compiler children', async () => {
    const registry = { complete: true, errors: [], tasks: [], mappings: [], projects: [] };
    const data = await collect({ registry, leases: { held: [], registered: ['heavy-build', 'heavy-lane-1', 'heavy-lane-2'], complete: true, errors: [] }, journal: { events: [], complete: true, errors: [] }, probe: async (label) => ({ ps: '100 1 501 01:00 0.0 1024 S 00:00 Fri Nov 13 01:00:00 2026 xcodebuild --token=PRIVATE\n101 100 501 01:00 0.0 1024 S 00:00 Fri Nov 13 01:00:00 2026 clang -DPRIVATE\n', cwd: 'p100\nn/tmp/test\n', CPU: 'CPU usage: 10% user, 20% sys, 70% idle', 'memory pages': 'page size of 16384 bytes\nPages free: 1.\nPages inactive: 2.\nPages speculative: 3.\n', 'memory pressure': 'System-wide memory free percentage: 70%', swap: 'used = 0M', memorystatus: '50\n', 'heavy-check': 'load1m=2.00 avail=20.00GiB (memorystatus 50%) pages_headroom=18.00GiB swap_used=0.00GiB gate=OK' })[label] ?? '' });
    assert.equal(data.heavyRoots.length, 1); assert.equal(data.counts.native, 1); assert.equal(data.complete, true); assert.ok(!JSON.stringify(data).includes('PRIVATE')); assert.ok(!JSON.stringify(data).includes('_command'));
  });
  await test('heavy-check reads archived combined output and current weighted verdicts', async () => {
    const legacy = 'thresholds source=machine.conf LOAD_LIMIT=12 LOAD_LIMIT_WITH_LANES=20 MIN_AVAIL_GIB=16 LANE3_LOAD=8 LANE3_AVAIL_GIB=32\n'
      + 'load1m=2.00 limit=12 lanes_held=0 avail=32.00GiB (memorystatus 50%) pages_headroom=18.00GiB swap_used=0.00GiB gate=OK lane3=OPEN';
    const dynamic = '\ndynamic_gate=CLOSED dynamic_reason=load dynamic_claims=3 dynamic_reserved=[4,8,4] dynamic_memory_floor_gib=8.0\n';
    const sampleGate = async (stdout, exitCode) => (await collect({
      registry: { complete: true, errors: [], tasks: [], mappings: [], projects: [] },
      leases: { held: [], registered: [], complete: true, errors: [] }, journal: { events: [], complete: true, errors: [] },
      probe: label => label === 'heavy-check' ? { stdout, exitCode } : '',
    })).heavyGate;
    const closed = await sampleGate(legacy + dynamic, 5);
    assert.equal(closed.state, 'OVERLOADED');
    assert.equal(closed.legacyState, 'OK');
    assert.deepEqual(closed.dynamic, { state: 'CLOSED', reason: 'load', claims: 3 });
    assert.equal(closed.lane3, 'OPEN');
    const weighted = parseHeavyCheck('dynamic_gate=CLOSED dynamic_reason=memory dynamic_claims=0 dynamic_reserved=[4,8,4] dynamic_memory_floor_gib=8.0 dynamic_load5=11.5 dynamic_available_gib=10', 5);
    assert.equal(weighted.authoritative, true);
    assert.equal(weighted.state, 'OVERLOADED'); assert.equal(weighted.dynamic.reason, 'memory');
    assert.equal(weighted.load5, 11.5); assert.equal(weighted.availableBytes, 10 * GIB);
    assert.equal(weighted.lane3, null); assert.equal(weighted.lanes_held, null);

    const open = dynamic.replace('CLOSED', 'OPEN').replace('reason=load', 'reason=headroom');
    assert.equal((await sampleGate(legacy + open, 0)).state, 'OK');
    assert.equal((await sampleGate(legacy.replace('gate=OK', 'gate=OVERLOADED') + open, 5)).state, 'OVERLOADED');
    assert.equal((await sampleGate(legacy + dynamic, 0)).state, 'UNKNOWN');
    assert.equal((await sampleGate(legacy + dynamic.replace('CLOSED', 'bad'), 5)).state, 'UNKNOWN');
  });
  await test('weighted gate accepts only documented CPU diagnostic suffixes', () => {
    const line = 'dynamic_gate=OPEN dynamic_reason=headroom dynamic_claims=2 dynamic_reserved=[0,0,0] dynamic_memory_floor_gib=7.68 dynamic_load5=5.29 dynamic_available_gib=52.48';
    const suffix = ' (idle_cores=9.115 requested_cores=4 margin_cores=1 available_cores=8.115 reserved_cores=0 starting_cores=0 admitted_builds=0 holders=[])';
    const gate = parseHeavyCheck(line + suffix, 0);
    assert.equal(gate.state, 'OK'); assert.equal(gate.load5, 5.29); assert.equal(gate.memoryGateGiB, 7.68);
    assert.equal(gate.kernelPressureLevel, null); // Older dynamic output is still authoritative.
    assert.equal(parseHeavyCheck(line + ' dynamic_pressure_level=1' + suffix, 0).kernelPressureLevel, 1);
    for (const pressure of ['None', '3', 'broken']) {
      const unknownPressure = parseHeavyCheck(line + ` dynamic_pressure_level=${pressure}` + suffix, 0);
      assert.equal(unknownPressure.kernelPressureLevel, null);
      assert.equal(unknownPressure.authoritative, true);
    }
    assert.equal(parseHeavyCheck(line + ' dynamic_pressure_level=1' + suffix, 5).state, 'UNKNOWN');
    assert.equal(parseHeavyCheck(line + ' unexpected=diagnostic', 0).state, 'UNKNOWN');
    assert.equal(parseHeavyCheck(line + suffix.replace('idle_cores=9.115', 'idle_cores=bad'), 0).state, 'UNKNOWN');
  });
  await test('denied, timed-out, malformed probes retain partial UNKNOWN data', async () => {
    const options = { registry: { complete: true, errors: [], tasks: [], mappings: [], projects: [] },
      leases: { held: [], registered: ['heavy-build', 'heavy-lane-1', 'heavy-lane-2'], complete: true, errors: [] },
      journal: { events: [], complete: true, errors: [] } };
    const readings = { ps: '100 1 501 01:00 0.0 1024 S 00:00 Fri Nov 13 01:00:00 2026 xcodebuild archive\n',
      cwd: 'p100\nn/tmp/test\n', CPU: 'CPU usage: 10% user, 20% sys, 70% idle',
      'memory pages': 'page size of 16384 bytes\nPages free: 1.\nPages inactive: 2.\nPages speculative: 3.\n',
      'memory pressure': 'System-wide memory free percentage: 70%', swap: 'used = 0M', memorystatus: '50\n',
      'heavy-check': 'load1m=2.00 avail=20.00GiB (memorystatus 50%) pages_headroom=18.00GiB swap_used=0.00GiB gate=OK',
      'hub listeners': { stdout: '', exitCode: 1 }, ccache: 'Hits: 0\nMisses: 10\n' };
    const healthy = await collect({ ...options, probe: (label) => readings[label] });
    assert.equal(healthy.complete, true); assert.deepEqual(healthy.failedProbes, []);
    assert.equal(healthy.probeTimeouts['heavy-check'], 10000);
    assert.ok(Number.isFinite(healthy.heavyGate.observedAt));
    for (const label of ['ps', 'cwd', 'CPU', 'memory pages', 'memory pressure', 'swap', 'memorystatus', 'heavy-check', 'hub listeners']) {
      for (const failure of ['denied', 'timeout', 'malformed', 'invalid']) {
        const data = await collect({ ...options, probe: (name) => {
          if (name !== label) return readings[name];
          if (failure === 'invalid') return null;
          if (failure === 'malformed') return 'not a probe reading';
          throw Object.assign(Error('PRIVATE raw diagnostic'), { code: 'EPERM', killed: failure === 'timeout', stderr: 'PRIVATE' });
        } });
        assert.equal(data.complete, false, `${label} ${failure}`);
        assert.ok(data.failedProbes.includes(label), `${label} ${failure}`);
        assert.ok(data.errors.some((s) => s.startsWith(label + ':')));
        assert.ok(!JSON.stringify(data).includes('PRIVATE'));
        if (label === 'ps') { assert.equal(data.processComplete, false); assert.equal(data.counts.xcodebuild, null); assert.equal(data.chrome.state, 'unknown'); }
        if (label === 'memorystatus') assert.equal(data.memory.availableBasis, 'free+inactive+speculative (estimate)');
        if (label === 'heavy-check') assert.equal(data.heavyGate.state, 'UNKNOWN');
        if (label === 'hub listeners') assert.equal(data.hubs.state, 'UNKNOWN');
      }
    }
    let fallbackCalls = 0;
    const fallback = await collect({ ...options, registry: { ...options.registry, mappings: [{ path: '/tmp/test', project: 'p' }] }, budgetMs: 30, probe: (label, bin, args, { signal }) => {
      if (label === 'ps') return new Promise(() => {});
      if (label !== 'ps fallback') return readings[label];
      fallbackCalls++;
      assert.equal(bin, '/bin/ps');
      assert.ok(args.includes('pid=,ppid=,uid=,pcpu=,rss=,comm='));
      assert.equal(signal.aborted, false);
      return Array.from({ length: 26 }, (_, j) => `${100 + j} ${j ? 100 : 1} 501 ${j}.0 ${1000 + j} clang`).join('\n');
    } });
    assert.equal(fallbackCalls, 1);
    assert.equal(fallback.probeTimeouts['ps fallback'], 30);
    assert.equal(fallback.processComplete, false);
    assert.equal(fallback.counts.native, null);
    assert.equal(fallback.heavyLocks.waitersComplete, false);
    assert.equal(fallback.processes.length, 20);
    assert.deepEqual(fallback.topCpu, fallback.processes.map(p => p.id));
    const [top] = fallback.processes;
    assert.deepEqual([top.pid, top.name, top.cpuPct, top.rssBytes], [125, 'clang', 25, 1025 * 1024]);
    assert.equal(top.owner.evidence, 'ancestor:100');
    const timedOut = await collect({ ...options, budgetMs: 20, probe: label =>
      label.startsWith('ps') ? new Promise(() => {}) : readings[label] });
    assert.deepEqual(timedOut.failedProbes, ['ps', 'ps fallback']);
    assert.deepEqual(timedOut.processes, []);
    const blocked = await collect({ ...options, probe: (label) => {
      if (['ps', 'CPU', 'swap', 'memorystatus'].includes(label)) throw Object.assign(Error('PRIVATE'), { code: 'EPERM' });
      return readings[label];
    } });
    assert.equal(blocked.complete, false); assert.equal(blocked.cpu, null); assert.equal(blocked.memory.swapUsedBytes, null);
    assert.deepEqual(new Set(blocked.failedProbes), new Set(['ps', 'ps fallback', 'CPU', 'swap', 'memorystatus']));
    assert.ok(blocked.disk.freeBytes > 0); assert.equal(blocked.hubs.state, 'ALL_MISSING');
  });
  await test('synthetic 24h utilisation, overlapping roots and owner shares', () => {
    const logs = Array.from({ length: 289 }, (_, i) => sample(i, { processes: [processRow(i, { kind: 'xcodebuild', cpuSeconds: i * 30 })], tasks: [{ project: 'p', task: 'T2', status: 'queued', ready: true, waitReason: 'heavy-build' }], heavyRoots: [{ id: 'a', pid: 100, kind: 'xcodebuild', owner }, { id: 'b', pid: 200, kind: 'gradle', owner: { project: 'q', task: 'T3' } }] }));
    const r = review(logs, { hours: 24, now: logs.at(-1).t });
    assert.equal(r.coverage.coveragePct, 100); assert.equal(r.utilisation.underuseMinutes, 1440); assert.equal(r.resourceShares[0].sampledCpuSeconds, 8640); assert.equal(r.badCases.find((c) => c.type === 'overlapping_package_builds').minutes, 1440);
    assert.equal(r.diskTrend.changeBytes, -288 * GIB);
    logs[0].heavyLocks = { complete: true, locks: ['heavy-lane-1', 'heavy-lane-2'].map(id => ({ id, state: 'FREE' })) };
    logs[0].heavyRoots.push({ id: 'c', pid: 300, kind: 'native', owner: { project: 'r', task: 'T4' } });
    assert.ok(review(logs, { hours: 24, now: logs.at(-1).t }).badCases.some((c) => c.type === 'overlapping_heavy_workloads'));
  });
  await test('contention, possible under-use vs network wait, no implicit readiness', () => {
    const a = sample(0, { load: [20, 2, 2], memory: { availableBytes: 8 * GIB, pressure: 'warning', swapUsedBytes: 0 }, tasks: [{ project: 'p', task: 'T2', status: 'waiting' }] });
    const r = review([a, sample(1)], { now: sample(1).t });
    assert.ok(r.badCases.some((c) => c.type === 'contention')); assert.ok(r.badCases.some((c) => c.type === 'possible_underuse')); assert.equal(r.utilisation.underuseMinutes, 0);
    a.tasks[0].waitReason = 'network'; assert.equal(review([a, sample(1)], { now: sample(1).t }).utilisation.possibleUnderuseMinutes, 0);
  });
  await test('continuous idle/Chrome evidence, gaps and PID reuse reset duration', () => {
    const logs = Array.from({ length: 25 }, (_, i) => sample(i));
    let r = review(logs, { now: logs.at(-1).t }); assert.ok(r.badCases.some((c) => c.type === 'idle_worker')); assert.ok(r.badCases.some((c) => c.type === 'possible_orphan_tree'));
    r = review(logs.filter((_, i) => i < 5 || i > 10), { now: logs.at(-1).t }); assert.ok(!r.badCases.some((c) => c.type === 'idle_worker')); assert.equal(r.coverage.gaps, 1);
    r = review(logs.map((s, i) => ({ ...s, processes: [processRow(i, { id: i < 12 ? 'old' : 'reused' })] })), { now: logs.at(-1).t }); assert.ok(!r.badCases.some((c) => c.type === 'idle_worker'));
    const chrome = Array.from({ length: 13 }, (_, i) => sample(i, { processes: [processRow(i, { kind: 'chrome', cpuSeconds: i * 600 })] }));
    assert.ok(review(chrome, { now: chrome.at(-1).t }).badCases.some((c) => c.type === 'suspected_hung_chrome'));
    const simulators = logs.map((s) => ({ ...s, processes: s.processes.map((p) => ({ ...p, kind: 'simulator' })) }));
    assert.ok(review(simulators, { now: simulators.at(-1).t }).badCases.some((c) => c.type === 'simulator_left_running'));
  });
  await test('missing/incomplete data is not zero use; no extrapolation or mixed hosts', () => {
    const r = review([sample(0, { complete: false, cpu: null, processComplete: false, processes: [] }), sample(1, { complete: false, cpu: null, processComplete: false, processes: [] })], { now: sample(1).t });
    assert.equal(r.utilisation.meanCpuIdlePct, null); assert.equal(r.coverage.processMinutes, 0); assert.equal(r.resourceShares.length, 0);
    assert.equal(review([sample(0)], { now: sample(1).t }).coverage.observedMinutes, 0);
    assert.equal(review([sample(0)], { now: sample(1).t }).diskTrend, null);
    assert.equal(review([sample(0), sample(1, { host: 'other' })], { now: sample(1).t }).coverage.observedMinutes, 0);
  });
  await test('rotation preserves records, review reads archives, locks fail closed', async () => {
    const file = path.join(tmp, 'resource-log.jsonl'); appendSample(sample(0), file, { maxBytes: 1000 }); appendSample(sample(1), file, { maxBytes: 1000 });
    assert.ok(fs.existsSync(file + '.1')); const read = await readJsonl([file, file + '.1']); assert.equal(read.rows.length, 2); assert.equal(read.errors.length, 0);
    fs.writeFileSync(file + '.lock', ''); assert.throws(() => appendSample(sample(2), file), /lock/); fs.unlinkSync(file + '.lock');
    assert.throws(() => appendSample(sample(2), path.join(tmp, 'cookies.jsonl')), /refused/);
  });
  await test('remote-entry advisory ignores local cd/release wording and keeps real CI/remote signals', () => {
    // Ordinary shell scaffolding plus a local heavy-build wrapper is not a remote/CI entry.
    assert.deepEqual(reviewRemoteEntryScripts([
      { path: '/repo/scripts/build.sh', text: 'cd "$(dirname "$0")"\n./heavy-build.sh --archive\n' },
      { path: '/repo/scripts/package.sh', text: 'echo "release build"\n./heavy-build.sh\n' },
      { path: '/repo/scripts/verify.sh', text: 'cd build && make verify\n' },
    ]), []);
    // Real CI/remote entry points that also take the local lock remain actionable.
    const findings = reviewRemoteEntryScripts([
      { path: '/repo/.github/workflows/build.yml', text: 'run: ./heavy-build.sh\n' },
      { path: '/repo/ci/build.sh', text: 'CI=1 ./heavy-build.sh\n' },
      { path: '/repo/scripts/remote.sh', text: 'bits repo build && res wait --shared-lock\n' },
      { path: '/repo/scripts/deploy.sh', text: 'tce deploy && heavy-build.sh\n' },
    ]);
    assert.deepEqual(findings.map((f) => f.path), ['/repo/.github/workflows/build.yml', '/repo/ci/build.sh', '/repo/scripts/remote.sh', '/repo/scripts/deploy.sh']);
    // A remote marker without a local throttle, or malformed entries, produce nothing.
    assert.deepEqual(reviewRemoteEntryScripts([{ path: '/repo/.github/workflows/lint.yml', text: 'run: npm test\n' }, { path: 42, text: null }]), []);
  });
  console.log(`resource scenarios: ${checks} groups all pass`);
} finally { fs.rmSync(tmp, { recursive: true, force: true }); }
