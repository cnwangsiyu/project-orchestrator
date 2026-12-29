// Who uses this Mac's CPU now. Two bulk reads per sample (one `ps`, one libproc helper) are compared with the previous
// sample. CPU time of children that already exited is in their parent's totals, so short-lived processes count.
// Only process names, PIDs, times and working directories are read, never arguments; directories are not published.
import { execFile } from 'node:child_process';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { isBrowserHostMachine } from './browser-host.mjs';
import { claudeTaskPath, claudeTaskRoots } from './claude-workers.mjs';
import { safePath, seconds } from './resource-data.mjs';
import { indexWorkspaces, matchWorkspace } from './unclaimed-load.mjs';
import { readEventHistory, workerContext } from './worker-events.mjs';

export const usageCommand = ['python3', ['-I', '-S', '-B', fileURLToPath(new URL('./process-usage.py', import.meta.url))]];
const psArgs = ['-axo', 'pid=,ppid=,uid=,stat=,lstart=,time=,ucomm='];
const PROBE_TIMEOUT_MS = 8000;
// The board gives a source ten seconds. Both waits start together and must end before that.
const CENSUS_WAIT_MS = 8000;
const CENSUS_MAX_AGE_MS = 10 * 60_000;
const ROOTS_TTL_MS = 2 * 60_000;
// A longer window is no longer "now"; start again from a new baseline.
const MAX_WINDOW_MS = 5 * 60_000;
const TOP = 5;
const exec = promisify(execFile);
const idOf = row => `${row.pid}:${row.startSec}`;
const total = row => row.own + (row.children ?? 0);
const round = value => Math.round(value * 100) / 100;

export function parsePs(text) {
  return text.split('\n').flatMap(line => {
    const match = /^\s*(\d+)\s+(\d+)\s+(\d+)\s+(\S+)\s+(\S+\s+\S+\s+\d+\s+[\d:]+\s+\d{4})\s+([\d:.-]+)\s+(\S.*?)\s*$/.exec(line);
    if (!match) return [];
    const started = match[5].replace(/\s+/g, ' '), startedAt = Date.parse(started), own = seconds(match[6]);
    if (!Number.isFinite(startedAt) || !Number.isFinite(own)) return [];
    return [{ pid: +match[1], ppid: +match[2], uid: +match[3], zombie: match[4].startsWith('Z'), started, startedAt,
      startSec: startedAt / 1000, own, children: null, name: match[7] }];
  });
}

export function parseUsage(text) {
  const [version, ...fields] = text.split('\0');
  if (version !== '1' || !fields.length || fields.length % 7) throw Error('invalid process usage output');
  const rows = [];
  for (let i = 0; i < fields.length; i += 7) {
    const [pid, ppid, startSec, own, children] = fields.slice(i, i + 5).map(Number);
    if (![pid, ppid, startSec, own, children].every(Number.isFinite)) throw Error('invalid process usage row');
    rows.push({ pid, ppid, startSec, startedAt: startSec * 1000, own: own / 1e9, children: children / 1e9,
      name: fields[i + 5], cwd: fields[i + 6] || null, mine: true });
  }
  return rows;
}

// The helper is more precise and knows exited children; `ps` adds system processes and zombies.
export function mergeProcesses(ps, usage) {
  const rows = new Map(ps.map(row => [row.pid, row]));
  for (const row of usage) {
    const listed = rows.get(row.pid), same = listed?.startSec === row.startSec;
    rows.set(row.pid, { ...row, zombie: same && listed.zombie, started: same ? listed.started : null });
  }
  return rows;
}

function ancestors(row, rows) {
  const chain = new Map();
  for (let at = row; at?.pid > 1 && !chain.has(at.pid);) {
    chain.set(at.pid, at);
    const parent = rows.get(at.ppid);
    if (parent?.startSec > at.startSec) break;
    at = parent;
  }
  return chain;
}

// CPU seconds each process used since `before`: its own, and that of children it reaped. Both use one source per field.
export function cpuDeltas(before, rows, sinceMs) {
  const same = row => { const now = rows.get(row?.pid); return row && now?.startSec === row.startSec ? now : null; };
  // A zombie no longer reports its time. Keep the last totals until its parent reaps it.
  for (const row of rows.values()) if (row.zombie) {
    const old = before.get(row.pid);
    if (old?.startSec === row.startSec) Object.assign(row, { own: old.own, children: old.children });
  }
  // What an exited process had used before this window also moves into its parent's children total. Do not count it again.
  const carried = new Map();
  for (const row of before.values()) {
    if (same(row)) continue;
    const survivor = [...ancestors(row, before).values()].slice(1).map(same).find(Boolean);
    if (survivor) carried.set(survivor.pid, (carried.get(survivor.pid) ?? 0) + total(row));
  }
  const deltas = new Map();
  for (const row of rows.values()) {
    const old = before.get(row.pid);
    let own = 0, exited = 0;
    if (old?.startSec === row.startSec) {
      own = row.own - old.own;
      if (row.children !== null && old.children !== null) exited = row.children - old.children - (carried.get(row.pid) ?? 0);
    } else if (row.startedAt >= sinceMs - 1000) { own = row.own; exited = row.children ?? 0; }
    deltas.set(row.pid, { own: Math.max(0, own), exited: Math.max(0, exited) });
  }
  return deltas;
}

const software = [
  [/^corplink/i, 'CorpLink（公司软件）'],
  [/^(?:com\.apple\.Virtua|limactl|qemu-)/i, '虚拟机（Virtualization）'],
  [/^(?:Google Chrome|chrome)/i, 'Chrome'],
  [/^(?:mds|mdworker|mdbulkimport|corespotlight|spotlight)/i, 'Spotlight 索引'],
  [/^(?:XProtect|syspolicyd|trustd|amfid)/, 'macOS 安全检查'],
  [/^(?:launchd_sim|SimLaunchHost|Simulator|com\.apple\.CoreSim)/, 'iOS 模拟器'],
  [/^WallpaperAerials/, '动态壁纸'],
  [/^(?:claude|\d+\.\d+\.\d+)$/, 'Claude（未对应到会话）'],
];
const loose = /^(?:node|npm|npx|bun|deno|python|ruby|perl|java|bash|zsh|sh|esbuild|git|ssh|rg|grep|find|tar|make|ninja|clang|swift|cargo|rustc|go)(?:$|[\d.-])/i;
export function processLabel(name) {
  if (/^\d+\.\d+\.\d+$/.test(name)) return 'claude';
  if (/^(?:Google Chrome|chrome)/i.test(name)) return 'Chrome';
  if (/^python/i.test(name)) return 'Python';
  if (/^com\.apple\.Virtua/.test(name)) return 'Virtualization';
  // `ps` cuts names to 16 characters.
  if (name === 'CorpLinkExtensio') return 'CorpLinkExtension';
  return name.replace(/[^\p{L}\p{N} ._+()-]/gu, '').trim().slice(0, 40) || '未知';
}
const hub = /^(?:codex|traex)(?:$|-)/;
const softwareGroup = (row, top) => {
  const known = [row, top].map(({ name }) => software.find(([pattern]) => pattern.test(name))?.[1]).find(Boolean);
  if (known) return { key: `app:${known}`, kind: 'app', label: known };
  if (loose.test(top.name)) return { key: 'loose', kind: 'loose', label: '未归属的后台进程' };
  const label = processLabel(top.name);
  return { key: `app:${label}`, kind: 'app', label };
};
const taskGroup = ({ project, task }) => ({ key: `task:${project ?? ''}/${task}`, kind: 'worker', project: project ?? null, task });

// The nearest known session above a process owns it. A process that lost its parent keeps the owner it had, then the
// workspace it runs in decides; anything else is named software.
export function attribute(rows, { sessions = [], sessionsAt = Infinity, roots = new Map(), taskRoots = [], remembered = new Map(),
  resolveTask = value => value } = {}) {
  const live = new Map(sessions.filter(row => rows.get(row.pid)?.startedAt <= sessionsAt).map(row => [row.pid, row]));
  const canonical = new Map(), workspaces = new Map(), groups = new Map();
  const workspace = row => {
    if (!row.cwd) return null;
    if (!canonical.has(row.cwd)) canonical.set(row.cwd, safePath(row.cwd));
    if (!workspaces.has(row.pid)) {
      const cwd = canonical.get(row.cwd);
      const found = cwd && (matchWorkspace(cwd, row, ancestors(row, rows), roots) ?? claudeTaskPath(cwd, taskRoots));
      workspaces.set(row.pid, found?.task ? taskGroup(resolveTask({ project: found.project, task: found.task })) : null);
    }
    return workspaces.get(row.pid);
  };
  const sessionGroup = ({ name, project, task, kind }) => kind === 'worker' && task ? taskGroup(resolveTask({ project, task }))
    : { key: `${kind}:${name}`, kind, label: name };
  for (const row of rows.values()) {
    const line = [...ancestors(row, rows).values()];
    const session = line.find(at => live.has(at.pid));
    const inHub = line.findIndex(at => hub.test(at.name)), below = inHub < 0 ? line : line.slice(0, inHub);
    const group = session ? sessionGroup(live.get(session.pid))
      : line.map(at => remembered.get(idOf(at))).find(Boolean)
        ?? below.reduce((found, at) => found ?? workspace(at), null);
    groups.set(row.pid, group ?? (inHub >= 0 ? { key: 'hub', kind: 'hub', label: 'Codex / TRAE hub（未对应到任务）' }
      : softwareGroup(row, line.at(-1) ?? row)));
  }
  return groups;
}
const rememberable = group => ['worker', 'main', 'session'].includes(group.kind);

export function summarize(rows, deltas, groups, { windowSec, busyCores }) {
  const found = new Map();
  let attributed = 0;
  for (const [pid, { own, exited }] of deltas) {
    if (!(own + exited > 0)) continue;
    const group = groups.get(pid);
    const entry = found.get(group.key) ?? { ...group, cpu: 0, exited: 0, names: new Map() };
    found.set(group.key, entry);
    entry.cpu += own + exited; entry.exited += exited; attributed += own + exited;
    const name = processLabel(rows.get(pid).name);
    entry.names.set(name, (entry.names.get(name) ?? 0) + own);
  }
  const sorted = [...found.values()].sort((a, b) => b.cpu - a.cpu);
  const top = sorted.filter(row => row.cpu / windowSec >= 0.05).slice(0, TOP);
  const rest = sorted.slice(top.length);
  return {
    top: top.map(({ key: _key, cpu, exited, names, ...group }) => ({ ...group, cores: round(cpu / windowSec), exitedCores: round(exited / windowSec),
      names: [...names].filter(([, used]) => used >= cpu * 0.05).sort((a, b) => b[1] - a[1]).slice(0, 3).map(([name]) => name) })),
    rest: { count: rest.length, cores: round(rest.reduce((sum, row) => sum + row.cpu, 0) / windowSec) },
    // The kernel, and processes that exited without a parent this sampler can read.
    unattributedCores: round(Math.max(0, busyCores - attributed / windowSec)),
  };
}

export const cpuTotals = cpus => cpus.reduce((sum, { times }) => ({ busy: sum.busy + times.user + times.nice + times.sys + times.irq,
  all: sum.all + times.user + times.nice + times.sys + times.irq + times.idle }), { busy: 0, all: 0 });

function workspaceIndex() {
  const contexts = new Map();
  return indexWorkspaces(readEventHistory(), (account, thread) => {
    const key = JSON.stringify([account, thread]);
    if (!contexts.has(key)) {
      let row;
      try { row = workerContext(account, thread, true); } catch { /* Missing historical metadata is not evidence. */ }
      contexts.set(key, row);
    }
    return contexts.get(key);
  }, os.homedir());
}

// One instance per collector process: it holds the previous sample. A failed sample keeps the old baseline, so the next
// good one covers the gap.
export function makeCpuSource({ host = os.hostname(), platform = process.platform, run = exec, cpus = os.cpus, loadavg = os.loadavg,
  clock = () => performance.now(), index = workspaceIndex, taskRoots = claudeTaskRoots(), self = process.pid, censusWaitMs = CENSUS_WAIT_MS, wall = Date.now } = {}) {
  let previous, remembered = new Map(), census, roots = { at: -Infinity, value: new Map() };
  const options = { encoding: 'utf8', timeout: PROBE_TIMEOUT_MS, killSignal: 'SIGKILL', maxBuffer: 8 * 1024 * 1024, env: { ...process.env, LC_ALL: 'C' } };
  const read = async (bin, args, parse) => {
    const rows = parse((await run(bin, args, options)).stdout);
    if (!rows.length) throw Error('empty process sample');
    return rows;
  };
  const workspaces = at => {
    // Rebuilding reads the event history, so do it every few minutes only. On failure keep the last index.
    if (at - roots.at >= ROOTS_TTL_MS) {
      try { roots = { at, value: index() }; } catch { roots = { at, value: roots.value }; }
    }
    return roots.value;
  };
  const latestCensus = async (pending, now) => {
    let timer;
    const sessions = await Promise.race([Promise.resolve(pending).catch(() => null),
      new Promise(resolve => { timer = setTimeout(resolve, censusWaitMs, null); })]);
    clearTimeout(timer);
    if (Array.isArray(sessions)) census = { at: now, sessions };
    return census && now - census.at <= CENSUS_MAX_AGE_MS ? census : null;
  };
  return async ({ now = Date.now(), sessions, resolveTask } = {}) => {
    if (platform !== 'darwin' || !isBrowserHostMachine('mini', host)) return { state: 'unsupported' };
    const pendingCensus = latestCensus(sessions, now);
    const [ps, usage] = await Promise.allSettled([read('/bin/ps', psArgs, parsePs),
      read(...usageCommand, parseUsage)]);
    if (ps.status === 'rejected' && usage.status === 'rejected') throw Error('process sample failed');
    // Without the helper short-lived processes are missed; without `ps`, other users' processes are.
    const current = { at: clock(), wall: wall(), cpu: cpuTotals(cpus()), rows: mergeProcesses(ps.value ?? [], usage.value ?? []),
      missing: usage.status === 'rejected' ? 'exited' : ps.status === 'rejected' ? 'system' : null };
    const load = loadavg(), cores = cpus().length;
    const base = previous && current.at - previous.at <= MAX_WINDOW_MS && current.at > previous.at ? previous : null;
    previous = current;
    const known = await pendingCensus;
    const groups = attribute(current.rows, { roots: workspaces(current.at), taskRoots, remembered, resolveTask,
      sessions: [...known?.sessions ?? [], { pid: self, name: '值班台采集', kind: 'board' }], sessionsAt: (known?.at ?? now) + 60_000 });
    remembered = new Map([...groups].filter(([, group]) => rememberable(group)).map(([pid, group]) => [idOf(current.rows.get(pid)), group]));
    const result = { state: 'warming', at: new Date(now).toISOString(), cores, load1: round(load[0]), load5: round(load[1]) };
    if (!base) return result;
    const windowSec = (current.at - base.at) / 1000, ticks = current.cpu.all - base.cpu.all;
    const busyCores = ticks > 0 ? round(cores * (current.cpu.busy - base.cpu.busy) / ticks) : null;
    return { ...result, state: 'ok', windowSec: Math.round(windowSec), busyCores,
      // A difference needs the reading at both ends.
      missing: current.missing ?? base.missing,
      sessionsKnown: !known ? 'unknown' : known.at === now ? 'current' : 'earlier',
      ...summarize(current.rows, cpuDeltas(base.rows, current.rows, base.wall), groups, { windowSec, busyCores: busyCores ?? 0 }) };
  };
}
