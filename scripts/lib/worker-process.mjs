import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFile, execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { rulesShared } from './global-rules.mjs';
import { writeJson } from './shared-file.mjs';
import { isBrowserHostMachine } from './browser-host.mjs';

const directory = fileURLToPath(new URL('../hooks/worker-shell/', import.meta.url));
const shimDir = path.join(directory, 'bin');
const helper = fileURLToPath(new URL('./worker-process.py', import.meta.url));
const run = promisify(execFile);
const attempts = new Map();
const claimIdRe = /^(?:heavy-(?:build|lane)(?:-[1-9]\d*)?|devbox-cn-[\w-]+|mini2-exec-[\w-]+)$/;
const canonical = dir => dir && fs.realpathSync(dir);

export const validClaimId = id => typeof id === 'string' && claimIdRe.test(id);
export function gitSupportsNoLazyFetch(env, exec = execFileSync) {
  try {
    const options = { env, encoding: 'utf8', timeout: 1500, stdio: ['ignore', 'pipe', 'ignore'] };
    const [, major, minor] = /^git version (\d+)\.(\d+)/.exec(exec('git', ['--version'], options)) ?? [];
    // Probe the matching global option as well: vendor versions may differ.
    return (Number(major) > 2 || Number(major) === 2 && Number(minor) >= 48)
      && /^git version /.test(exec('git', ['--no-lazy-fetch', '--version'], options));
  } catch { return false; }
}

export function processWorkerEnv(base, { note = console.error, probe = gitSupportsNoLazyFetch } = {}) {
  const count = Number(base.GIT_CONFIG_COUNT ?? 0);
  const offset = Number.isSafeInteger(count) && count >= 0 && count < 4096 ? count : 0;
  const noLazy = probe(base);
  if (!noLazy) note('worker-process: installed Git does not support the checked no-lazy-fetch option; skipping GIT_NO_LAZY_FETCH');
  return {
    ...base,
    PATH: [shimDir, ...(base.PATH ?? '').split(path.delimiter).filter(p => p && p !== shimDir)].join(path.delimiter),
    GIT_CONFIG_COUNT: String(offset + 2),
    [`GIT_CONFIG_KEY_${offset}`]: 'maintenance.auto', [`GIT_CONFIG_VALUE_${offset}`]: 'false',
    [`GIT_CONFIG_KEY_${offset + 1}`]: 'gc.auto', [`GIT_CONFIG_VALUE_${offset + 1}`]: '0',
    ...(noLazy ? { GIT_NO_LAZY_FETCH: '1' } : {}),
    KIT_WORKER_NODE: process.execPath,
    KIT_WORKER_HYGIENE: '1',
    BASH_ENV: path.join(directory, 'bash-env'), ZDOTDIR: directory,
    KIT_WORKER_PYTHON: 'python3', KIT_WORKER_SHELL_ACTIVE: '0',
  };
}

export function processScope({ cwd, taskDir, project, task, shared = rulesShared(), env, temp, session }) {
  temp = fs.realpathSync(temp ?? os.tmpdir());
  const roots = [...new Set([cwd, taskDir].flatMap(dir => {
    try { return [canonical(dir)].filter(Boolean); } catch { return []; }
  }))];
  const taskOwner = typeof project === 'string' && project && typeof task === 'string' && task ? { project, task } : null;
  const resRoot = env?.RES_DIR ?? shared;
  const reusable = !!session;
  // TRAE can apply a prompt to an already-running notification turn without
  // replacing its shell environment. Keep the same scope on an explicit resume.
  const prior = session?.thread && sessionScope(shared, session, { temp, roots, taskOwner, resRoot });
  const state = prior?.state ?? fs.mkdtempSync(path.join(temp, 'kit-worker-process-'));
  return { state, started: prior?.started ?? Date.now() / 1000, roots, shared, resRoot, taskOwner, reusable,
    env: { ...env, KIT_WORKER_PROCESS_SCOPE: state } };
}

function turnFile(account, thread, turn, shared) {
  if (![account, thread, turn].every(id => typeof id === 'string' && /^[\w-][\w.-]{0,127}$/.test(id))) return null;
  return path.join(shared, 'worker-process-turns', account, thread, `${turn}.json`);
}

function scopeDirectory(state) {
  if (typeof state !== 'string' || !path.isAbsolute(state) || !path.basename(state).startsWith('kit-worker-process-')) return false;
  const info = fs.lstatSync(state);
  return info.isDirectory() && info.uid === process.getuid() && !(info.mode & 0o077);
}

function sessionScope(shared, { account, thread }, { temp, roots, taskOwner, resRoot }) {
  const file = turnFile(account, thread, 'lookup', shared);
  if (!file) return null;
  const dir = path.dirname(file);
  let entries;
  try { entries = fs.readdirSync(dir); } catch (error) { if (error.code === 'ENOENT') return null; throw error; }
  let newest;
  for (const entry of entries) {
    if (!entry.endsWith('.json')) continue;
    try {
      const row = JSON.parse(fs.readFileSync(path.join(dir, entry), 'utf8'));
      if (row?.reusable !== true || !Number.isFinite(row.started) || row.started <= (newest?.started ?? 0) ||
          row.resRoot !== resRoot || JSON.stringify(row.taskOwner) !== JSON.stringify(taskOwner) ||
          JSON.stringify(row.roots) !== JSON.stringify(roots) || !scopeDirectory(row.state) ||
          path.dirname(row.state) !== temp || fs.existsSync(path.join(row.state, 'closed'))) continue;
      newest = row;
    } catch { /* Old or unreadable receipts cannot supply a reusable scope. */ }
  }
  return newest;
}

export function recordProcessTurn(scope, account, thread, turn) {
  const file = scope && turnFile(account, thread, turn, scope.shared);
  if (!file) return;
  const { state, started, roots, resRoot, taskOwner, reusable } = scope;
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  writeJson(file, { state, started, roots, resRoot, taskOwner, ...(reusable && { reusable }) });
  return true;
}

export const recordedSessionCommand = (scope, command, args) =>
  ['python3', ['-B', helper, 'exec-session', scope.state, command, ...args]];

export function recordDeviceProcess(child, lease, state = process.env.KIT_WORKER_PROCESS_SCOPE) {
  if (!state || !child.pid || !lease?.generation) return;
  const { id, holder, pid, start, generation } = lease;
  try {
    const name = execFileSync('python3', ['-B', helper, 'record-device', state, String(child.pid),
      JSON.stringify({ id, holder, pid, start, generation })],
    { encoding: 'utf8', timeout: 1500, stdio: ['ignore', 'pipe', 'ignore'] }).trim();
    if (!/^device-\d+-[\d-]+\.json$/.test(name)) return;
    child.once('close', () => {
      try { fs.unlinkSync(path.join(state, name)); } catch { /* A closed turn may already have removed its state. */ }
    });
  } catch { /* A process without a verified receipt is not exempt. */ }
}

export function processTurnReaped(account, thread, turn, shared = rulesShared()) {
  const file = turnFile(account, thread, turn, shared);
  if (!file) return null;
  try { return Number.isFinite(JSON.parse(fs.readFileSync(file, 'utf8')).reapedAt); }
  catch (error) { return error.code === 'ENOENT' ? null : false; }
}

export async function reapProcessScope(scope, { note = console.error, close = true, before } = {}) {
  if (!scope) return false;
  const { state, started, roots, shared } = scope;
  if (!Number.isFinite(started) || !Array.isArray(roots)) return false;
  try { if (!scopeDirectory(state)) return false; } catch (error) { return error.code === 'ENOENT'; }
  const mode = close ? 'reap' : before === undefined ? 'sweep' : 'sweep-until';
  try {
    const { stdout } = await run('python3', ['-B', helper, mode, state, scope.resRoot ?? shared,
      String(started), '1', shared, process.execPath, JSON.stringify(scope.taskOwner ?? null),
      ...(mode === 'sweep-until' ? [String(before)] : []), ...roots],
    { encoding: 'utf8', timeout: 16000, maxBuffer: 1024 * 1024 });
    for (const line of stdout.trim().split('\n').filter(Boolean)) note(line);
    return true;
  } catch (error) {
    for (const line of error.stdout?.trim().split('\n').filter(Boolean) ?? []) note(line);
    note('worker-process: turn cleanup unverified');
    return false;
  }
}

export function reapProcessTurn(account, thread, turn, shared = rulesShared(), { close = true, completedAt } = {}) {
  const file = turnFile(account, thread, turn, shared);
  if (!file) return Promise.resolve(false);
  const attempt = `${file}:${close}`;
  if (!attempts.has(attempt)) attempts.set(attempt, (async () => {
    let record;
    try { record = JSON.parse(fs.readFileSync(file, 'utf8')); }
    catch (error) {
      if (error.code !== 'ENOENT') console.error('worker-process: turn receipt unreadable');
      return false;
    }
    if (record.reusable) {
      if (record.sweptThrough) return true;
      // The hub reports Unix seconds. Retain the ambiguous boundary second,
      // including a successor that started before this notification arrived.
      if (!Number.isSafeInteger(completedAt) || completedAt <= 0 || completedAt > Math.floor(Date.now() / 1000)) {
        console.error('worker-process: reusable scope sweep skipped; terminal time unverified');
        return false;
      }
      if (!await reapProcessScope({ ...record, shared }, { close: false, before: completedAt })) return false;
      writeJson(file, { ...record, sweptThrough: completedAt });
      return true;
    }
    if (record.reapedAt) return true;
    if (!await reapProcessScope({ ...record, shared }, { close })) return false;
    if (close) {
      // A missing scope also closes admission, so a late bootstrap cannot
      // recreate it. Keep the exact-turn receipt for reattached observers.
      writeJson(file, { ...record, reapedAt: Date.now() });
      fs.rmSync(record.state, { recursive: true, force: true });
    }
    return true;
  })().catch(() => {
    console.error('worker-process: turn cleanup receipt unverified');
    return false;
  }).finally(() => attempts.delete(attempt)));
  return attempts.get(attempt);
}

export function heavyCommandAllowed(tool, { env = process.env, hostname = os.hostname(), load5 = os.loadavg()[1],
  cores, claim = env.RES_CLAIM_ID, note = console.error } = {}) {
  if (validClaimId(claim) || !isBrowserHostMachine('mini', hostname)) return true;
  if (cores === undefined) {
    try { cores = Number(execFileSync('/usr/sbin/sysctl', ['-n', 'hw.physicalcpu'], { encoding: 'utf8', timeout: 1000 })); }
    catch { return true; }
  }
  if (!(Number.isFinite(load5) && cores > 0 && load5 >= cores)) return true;
  if (env.KIT_WORKER_LOCAL_ONLY === '1') {
    note(`worker-process: local-only override for ${tool} (load5=${load5.toFixed(2)}, cores=${cores})`);
    return true;
  }
  note(`worker-process: ${tool} refused on busy main mini (load5=${load5.toFixed(2)}, cores=${cores}); use res place / res claim-any.`);
  return false;
}
