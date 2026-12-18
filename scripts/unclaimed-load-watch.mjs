#!/usr/bin/env node
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { isMain, publicKitPath } from './lib/is-main.mjs';
import { isBrowserHostMachine } from './lib/browser-host.mjs';
import { rulesShared, SKILL_ROOT } from './lib/global-rules.mjs';
import { readLeases, safePath, seconds } from './lib/resource-data.mjs';
import { readRegularFile, replaceRegularFile, withLock } from './lib/shared-file.mjs';
import { appendOwnerAlert, readEventHistory, workerContext } from './lib/worker-events.mjs';
import { classifyUnclaimed, indexWorkspaces, loadWatchFile, ownerLoadAlert, publicOffender, readLoadWatch } from './lib/unclaimed-load.mjs';

const psArgs = ['-axo', 'pid=,ppid=,uid=,stat=,lstart=,time=,%cpu=,ucomm='];
const computeLease = id => /^(?:heavy-build(?:-\d+)?|heavy-lane-\d+)$/.test(id);
export function parseProcessTable(text, uid) {
  return text.split('\n').flatMap(line => {
    const match = /^\s*(\d+)\s+(\d+)\s+(\d+)\s+(\S+)\s+(\S+\s+\S+\s+\d+\s+[\d:]+\s+\d{4})\s+([\d:.-]+)\s+([\d.]+)\s+([\w.+-]{1,80})\s*$/.exec(line);
    if (!match || Number(match[3]) !== uid || match[4].startsWith('Z')) return [];
    const [, pid, ppid, , , start, cpuTime, cpu, name] = match;
    const started = start.replace(/\s+/g, ' '), startedAt = Date.parse(started);
    const cpuSeconds = seconds(cpuTime);
    return Number.isFinite(startedAt) && Number.isFinite(cpuSeconds) ? [{ pid: +pid, ppid: +ppid, started, startedAt, cpuSeconds, cpuPct: +cpu, name }] : [];
  });
}

export function parseCwds(text) {
  const found = new Map();
  let pid = null, isCwd = false;
  for (const field of text.split('\0').map(value => value.replace(/^\n/, ''))) {
    if (/^p\d+$/.test(field)) { pid = +field.slice(1); isCwd = false; }
    else if (field.startsWith('f')) isCwd = field === 'fcwd';
    else if (field.startsWith('n/') && pid && isCwd) found.set(pid, field.slice(1));
  }
  return found;
}

export function sampleProcesses({ exec = execFileSync, now = Date.now(), uid = process.getuid() } = {}) {
  const options = { encoding: 'utf8', timeout: 8000, maxBuffer: 2 * 1024 * 1024,
    env: { ...process.env, LC_ALL: 'C' }, stdio: ['ignore', 'pipe', 'ignore'] };
  const readPs = () => parseProcessTable(exec('/bin/ps', psArgs, options), uid);
  const before = new Map(readPs().map(row => [row.pid, row]));
  if (!before.has(process.pid)) throw Error('local process metadata unavailable');
  const pids = [...before.values()].filter(row => row.pid === process.pid || now - row.startedAt >= 60_000).map(row => row.pid);
  let output;
  try { output = exec('/usr/sbin/lsof', ['-nP', '-a', '-d', 'cwd', '-p', pids.join(','), '-F0pfn'], options); }
  catch (error) {
    // A candidate can exit during lsof. Use the read-only probe's output only
    // if it still included the watchdog's own cwd (checked below).
    if (error.status !== 1 || !error.stdout) throw error;
    output = error.stdout;
  }
  const probed = parseCwds(output);
  if (!probed.has(process.pid)) throw Error('local cwd metadata unavailable');
  const rows = readPs();
  const cwds = new Map();
  for (const row of rows) {
    const prior = before.get(row.pid);
    if (row.pid === process.pid || !prior || prior.started !== row.started || prior.name !== row.name) continue;
    const cwd = safePath(probed.get(row.pid));
    if (cwd) cwds.set(row.pid, cwd);
  }
  return { rows, cwds };
}

export function runLoadWatch({ write = false, now = Date.now(), shared = rulesShared(), resRoot = process.env.RES_DIR || shared,
  host = os.hostname(), sample = sampleProcesses, history = readEventHistory } = {}) {
  if (write && shared !== rulesShared()) throw Error('watchdog shared directory must match RULES_SHARED');
  if (process.platform !== 'darwin' || !isBrowserHostMachine('mini', host)) return { status: 'not-main-mini', offenders: [] };
  const run = () => {
    const previous = readLoadWatch(shared);
    const { rows, cwds } = sample({ now });
    // Read claims after the process crawl to avoid flagging newly admitted work.
    const leases = readLeases(resRoot, { include: computeLease });
    if (!leases.complete) throw Error('local compute claims unavailable');
    const contexts = new Map();
    const roots = indexWorkspaces(history(), (account, thread) => {
      const key = JSON.stringify([account, thread]);
      if (!contexts.has(key)) {
        let row;
        try { row = workerContext(account, thread, true); } catch { /* Missing historical metadata is not evidence. */ }
        contexts.set(key, row);
      }
      return contexts.get(key);
    }, os.homedir());
    const result = classifyUnclaimed({ now, rows, cwds, roots, leases: leases.held, host, previous });
    if (write) {
      // Bound inbox work during the initial backlog; all flags still reach the board.
      for (const row of result.offenders.filter(row => !result.tracks[row.id].notified).slice(0, 10)) {
        const track = result.tracks[row.id];
        appendOwnerAlert({ owner: row.owner, runId: row.runId, project: row.project, task: row.task,
          kind: 'unclaimed-load', text: ownerLoadAlert(row) }, `unclaimed-load:${row.id}:${row.owner}`);
        track.notified = row.owner;
      }
      replaceRegularFile(loadWatchFile(fs.realpathSync.native(shared)), `${JSON.stringify(result)}\n`);
    }
    return { status: 'ok', at: now, offenders: result.offenders.map(publicOffender) };
  };
  return write ? withLock(loadWatchFile(shared), run, { ownerPid: true, timeoutMs: 0 }) : run();
}

const agentLabel = 'dev.project-orchestrator.unclaimed-load-watch';
const xmlEscape = value => value.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;')
  .replaceAll('"', '&quot;').replaceAll("'", '&apos;');
const runQuiet = (bin, args) => spawnSync(bin, args, { stdio: 'ignore', timeout: 10_000 }).status === 0;

export function installLoadWatch({ home = os.homedir(), host = os.hostname(), platform = process.platform,
  uid = process.getuid(), node = process.execPath, run = runQuiet } = {}) {
  if (platform !== 'darwin' || !isBrowserHostMachine('mini', host) || uid === 0)
    throw Error('run installation as the main-mini user, without sudo');
  const userHome = fs.realpathSync.native(home), out = path.join(userHome, 'Library/LaunchAgents');
  const file = path.join(out, `${agentLabel}.plist`);
  const values = { HOME: userHome, SKILL: publicKitPath(SKILL_ROOT), NODE: node };
  const template = fs.readFileSync(path.join(SKILL_ROOT, 'templates/launchd', `${agentLabel}.plist.in`), 'utf8');
  const plist = template.replace(/__(HOME|SKILL|NODE)__/g, (_, key) => xmlEscape(values[key]));
  fs.mkdirSync(out, { recursive: true });
  if (fs.realpathSync.native(out) !== out) throw Error('LaunchAgents directory is not canonical');
  let existing;
  try { existing = readRegularFile(file); }
  catch (error) { if (error.code !== 'ENOENT') throw Error('installed watchdog plist is unreadable or not a regular file'); }
  if (existing && existing.toString('utf8') !== plist) throw Error('installed watchdog plist differs; review it before retrying');
  if (!existing) replaceRegularFile(file, plist, { exclusive: true });
  if (!run('/usr/bin/plutil', ['-lint', file])) throw Error('watchdog plist lint failed');
  const domain = `gui/${uid}`, service = `${domain}/${agentLabel}`;
  const launchctl = (...args) => run('/bin/launchctl', args);
  if (!launchctl('enable', service)) throw Error('launchctl enable failed');
  if (!launchctl('print', service) && !launchctl('bootstrap', domain, file)) throw Error('launchctl bootstrap failed');
  if (!launchctl('print', service)) throw Error('watchdog registration was not confirmed');
  return service;
}

if (isMain(import.meta.url)) {
  const args = process.argv.slice(2), [mode] = args;
  if (args.length === 1 && ['--help', '-h'].includes(mode)) console.log('usage: unclaimed-load-watch.mjs [--read-only | --install]');
  else if (args.length > 1 || mode && !['--read-only', '--install'].includes(mode)) {
    console.error('unclaimed-load-watch: unknown option'); process.exitCode = 1;
  } else {
    try {
      if (mode === '--install') console.log(`Enabled ${installLoadWatch()}`);
      else {
        const write = mode !== '--read-only';
        const result = runLoadWatch({ write });
        if (!write) console.log(JSON.stringify(result));
      }
    } catch (error) {
      console.error(mode === '--install' ? `unclaimed-load-watch: ${error.message}`
        : 'unclaimed-load-watch: sample unavailable; last published sample unchanged');
      process.exitCode = 2;
    }
  }
}
