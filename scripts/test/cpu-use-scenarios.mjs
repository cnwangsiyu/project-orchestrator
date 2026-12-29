import '../lib/suite-direct-hint.mjs';
import '../lib/suite-entry.mjs';
import assert from 'node:assert/strict';
import { execFile, execFileSync } from 'node:child_process';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { mainMiniHostname } from '../lib/browser-host.mjs';
import { makeCpuSource, parseUsage } from '../lib/cpu-use.mjs';
import { indexWorkspaces } from '../lib/unclaimed-load.mjs';

const helper = fileURLToPath(new URL('../lib/process-usage.py', import.meta.url));
const base = Date.parse('2026-12-29T07:00:00Z'), DAY = 86_400_000;
const lstart = at => { const [week, month, day, year, clock] = new Date(at).toString().split(' '); return `${week} ${month} ${day} ${clock} ${year}`; };
const psTime = value => `${Math.floor(value / 60)}:${(value % 60).toFixed(2).padStart(5, '0')}`;
// own and children are CPU seconds; `system` marks another user's process, which only ps can read.
const p = (pid, ppid, name, own, children = 0, extra = {}) => ({ pid, ppid, name, own, children, at: base - DAY, cwd: '/', ...extra });

function fixture({ load = [28.2, 27, 25], index = () => new Map(), taskRoots = [], cores = 14, ...rest } = {}) {
  const state = { clock: 0, rows: [], busy: 0, idle: 0, load, fail: [], commands: [] };
  const source = makeCpuSource({ host: mainMiniHostname, platform: 'darwin', self: 9, taskRoots, index, censusWaitMs: 20,
    clock: () => state.clock, wall: () => base + state.clock, loadavg: () => state.load,
    cpus: () => Array.from({ length: cores }, () => ({ times: { user: state.busy * 1000 / cores, nice: 0, sys: 0, irq: 0, idle: state.idle * 1000 / cores } })),
    run: async (bin, args) => {
      state.commands.push([bin, ...args]);
      if (state.fail.includes(path.basename(bin))) throw Error('fixture probe failure');
      if (bin === '/bin/ps') return { stdout: state.rows.map(row => `${row.pid} ${row.ppid} ${row.system ? 0 : 501} ${row.zombie ? 'Z' : 'S'} ${lstart(row.at)} ${psTime(row.zombie ? 0 : row.own)} ${row.name.slice(0, 16)}`).join('\n') };
      return { stdout: ['1', ...state.rows.filter(row => !row.system && !row.zombie).flatMap(row => [row.pid, row.ppid, Math.floor(row.at / 1000),
        Math.round(row.own * 1e9), Math.round(row.children * 1e9), row.name, row.cwd])].join('\0') };
    }, ...rest });
  const step = (seconds, busy, rows, options = {}) => {
    state.clock += seconds * 1000; state.busy += busy * seconds; state.idle += (cores - busy) * seconds; state.rows = rows;
    return source({ now: base + state.clock, sessions: Promise.resolve(options.sessions ?? sessions), ...options.input });
  };
  return { state, step };
}
const sessions = [{ pid: 100, name: 'T484', kind: 'worker', project: 'lynx-view', task: 'T484' },
  { pid: 200, name: 'Lynx Game 主对话', kind: 'main', project: null, task: null }];
const claude = p(100, 1, 'claude', 50, 400), main = p(200, 1, 'claude', 10, 30);
const cores = (result, match) => result.top.find(row => row.task === match || row.label?.includes(match))?.cores;

{ // Many short processes under one session: nearly all of the CPU is in children that exited between the samples.
  const { state, step } = fixture();
  assert.equal((await step(0, 0, [claude, main])).state, 'warming', 'a difference needs two samples');
  const result = await step(30, 5, [{ ...claude, own: 53, children: 400 + 84 }, { ...main, own: 13 },
    p(101, 100, 'Google Chrome Helper (Renderer)', 9, 0, { at: base + 5000 }), p(102, 100, 'node', 6, 3, { at: base + 5000 })]);
  assert.deepEqual(result.top[0], { kind: 'worker', project: 'lynx-view', task: 'T484', cores: 3.5, exitedCores: 2.9, names: ['Chrome', 'node'] });
  assert.deepEqual(result.top[1], { kind: 'main', label: 'Lynx Game 主对话', cores: 0.1, exitedCores: 0, names: ['claude'] });
  assert.equal(result.busyCores, 5);
  assert.equal(result.unattributedCores, 1.4, 'busy CPU that no process explains is reported, not hidden');
  assert.equal(state.commands.length, 4, 'two commands per sample however many processes there are');
  assert.ok(state.commands.filter(([bin]) => bin === '/bin/ps').every(args => !/command|args/.test(args.join())), 'never ask ps for arguments');
}

{ // A child known from the last sample exits: its earlier CPU also moves to the parent and must not count again.
  const { step } = fixture();
  const shell = p(110, 100, 'zsh', 1, 2), build = p(111, 110, 'clang', 300);
  await step(0, 0, [claude, shell, build]);
  const reaped = await step(30, 1, [{ ...claude, children: 400 + 1 + 2 + 300 + 30 }]);
  assert.equal(cores(reaped, 'T484'), 1);
  // A zombie reports no time; its total reaches the parent only when it is reaped.
  const zombie = fixture();
  await zombie.step(0, 0, [claude, { ...build, ppid: 100 }]);
  await zombie.step(30, 1, [claude, { ...build, ppid: 100, zombie: true }]);
  assert.equal(cores(await zombie.step(30, 1, [{ ...claude, children: 400 + 330 }]), 'T484'), 1);
  // A reused PID starts from zero, and a process whose start was missed has no usable baseline.
  const reused = fixture();
  await reused.step(0, 0, [claude, build]);
  const next = await reused.step(30, 1, [claude, { ...build, ppid: 100, at: base + 10_000, own: 15 }, p(112, 100, 'node', 9999)]);
  assert.equal(cores(next, 'T484'), 0.5);
}

{ // Detached children: one seen under its session before the parent exited, one only identifiable by its workspace.
  const cwd = '/synthetic/repo/task';
  const turn = { account: 'trae', thread: 'thread', turn: 'turn', runId: 'run', event: 'running', t: base - DAY, owner: 'owner', project: 'video-agent', task: 'W900', taskDir: cwd };
  const { step } = fixture({ index: () => indexWorkspaces([turn], () => null, os.homedir()), taskRoots: ['/synthetic/orch'] });
  const seen = p(120, 100, 'node', 0);
  const own = p(130, 1, 'esbuild', 0, 0, { cwd: `${cwd}/src` }), hub = p(140, 1, 'codex', 5), run = p(141, 140, 'zsh', 0, 0, { cwd });
  const claudeDir = p(150, 1, 'Python', 0, 0, { cwd: '/synthetic/orch/lynx-view/tasks/T485/worktree' });
  const stranger = p(160, 1, 'node', 0, 0, { cwd: '/synthetic/elsewhere' });
  await step(0, 0, [claude, seen, own, hub, run, claudeDir, stranger]);
  const result = await step(30, 9, [claude, { ...seen, ppid: 1, own: 60 }, { ...own, own: 45 }, { ...hub, own: 8 }, { ...run, children: 15 },
    { ...claudeDir, own: 33 }, { ...stranger, own: 6 }]);
  assert.deepEqual(result.top.map(row => [row.task ?? row.label, row.cores]), [['T484', 2], ['W900', 2], ['T485', 1.1],
    ['未归属的后台进程', 0.2], ['Codex / TRAE hub（未对应到任务）', 0.1]], 'Codex commands are children of the hub, so their workspace names the task');
  const later = await step(30, 1, [{ ...seen, ppid: 1, own: 90 }], { sessions: [] });
  assert.equal(cores(later, 'T484'), 1, 'the owner is kept after the session itself is gone');
}

{ // Only system and company software.
  const { step } = fixture({ load: [9, 8, 8] });
  const link = p(300, 1, 'corplink-service', 0, 0, { system: true }), ui = p(301, 1, 'CorpLink Helper (Renderer)', 0);
  const vm = p(302, 1, 'com.apple.Virtualization.VirtualMachine', 0), paper = p(303, 1, 'WallpaperAerialsExtension', 0);
  const others = Array.from({ length: 8 }, (_, i) => p(310 + i, 1, `daemon${String.fromCharCode(97 + i)}`, 0, 0, { system: true }));
  await step(0, 0, [link, ui, vm, paper, ...others]);
  const result = await step(30, 6, [{ ...link, own: 36 }, { ...ui, own: 6 }, { ...vm, own: 60 }, { ...paper, own: 12 }, ...others.map((row, i) => ({ ...row, own: 3 + i / 10 }))]);
  assert.deepEqual(result.top.slice(0, 3).map(row => [row.kind, row.label, row.cores]),
    [['app', '虚拟机（Virtualization）', 2], ['app', 'CorpLink（公司软件）', 1.4], ['app', '动态壁纸', 0.4]]);
  assert.equal(result.top.length, 5);
  assert.deepEqual(result.rest, { count: 6, cores: 0.65 });
}

{ // High load with an idle CPU is reported as measured; the page explains it.
  const { step } = fixture();
  await step(0, 0, [claude]);
  const result = await step(30, 1.4, [{ ...claude, own: 80 }]);
  assert.equal(result.busyCores, 1.4);
  assert.equal(result.load1, 28.2);
}

{ // Failed probes. One lost reader is named; losing both fails the sample but keeps the baseline for the next one.
  const { state, step } = fixture();
  await step(0, 0, [claude]);
  state.fail = ['ps', 'python3'];
  await assert.rejects(step(30, 2, [{ ...claude, own: 80 }]), /process sample failed/);
  state.fail = [];
  const recovered = await step(30, 2, [{ ...claude, own: 110 }]);
  assert.equal(recovered.windowSec, 60);
  assert.equal(cores(recovered, 'T484'), 1);
  state.fail = ['python3'];
  const partial = await step(30, 2, [{ ...claude, own: 140, children: 430 }]);
  assert.deepEqual([partial.missing, cores(partial, 'T484')], ['exited', 1]);
  state.fail = [];
  assert.equal((await step(30, 2, [{ ...claude, own: 170, children: 460 }])).missing, 'exited', 'both ends need the reading');
  assert.equal((await step(30, 2, [{ ...claude, own: 200, children: 490 }])).missing, null);
  state.fail = ['ps'];
  assert.equal((await step(30, 2, [{ ...claude, own: 230 }])).missing, 'system');
  state.fail = [];
  assert.equal((await step(10 * 60, 2, [{ ...claude, own: 230 }])).state, 'warming', 'a window over five minutes is not "now"');
}

{ // The Claude list can be slow or fail on a busy host. Sampling goes on with the last list.
  const { step } = fixture();
  await step(0, 0, [claude]);
  const slow = await step(30, 1, [{ ...claude, own: 80 }], { input: { sessions: new Promise(() => {}) } });
  assert.deepEqual([slow.sessionsKnown, cores(slow, 'T484')], ['earlier', 1]);
  const never = fixture();
  await never.step(0, 0, [claude], { input: { sessions: Promise.reject(Error('down')) } });
  const unknown = await never.step(30, 1, [{ ...claude, own: 80 }], { input: { sessions: null } });
  assert.deepEqual([unknown.sessionsKnown, cores(unknown, 'Claude')], ['unknown', 1]);
}

assert.deepEqual(await makeCpuSource({ host: 'other-host', platform: 'darwin', taskRoots: [], run: () => assert.fail('no sampling elsewhere') })(), { state: 'unsupported' });
for (const fields of [[''], ['2', ''], ['1', '1', '2'], ['1', 'x', '1', '1', '1', '1', 'node', '/']])
  assert.throws(() => parseUsage(fields.join('\0')), /invalid process usage/);

if (process.platform === 'darwin') { // The real helper must see CPU of children that have exited, nested ones too.
  const read = async () => parseUsage((await promisify(execFile)('python3', ['-I', '-S', '-B', helper])).stdout).find(row => row.pid === process.pid);
  const before = await read();
  const burn = 'import time\nwhile time.process_time() < 0.15: pass';
  for (let i = 0; i < 4; i++) execFileSync('/bin/sh', ['-c', 'python3 -I -S -c "$0"; true', burn]);
  const after = await read(), used = after.children - before.children;
  assert.ok(used >= 0.6 && used < 2, `four 0.15 s grandchildren were counted as ${used} s`);
  assert.equal(after.cwd, process.cwd());
}
console.log('cpu-use scenarios passed');
