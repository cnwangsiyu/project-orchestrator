import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { publicKitPath } from './is-main.mjs';
import { SKILL_ROOT } from './global-rules.mjs';
import { processAlive } from './process-identity.mjs';
import { readRegularFile, replaceRegularFile } from './shared-file.mjs';

const oid = value => typeof value === 'string' && /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(value);
const pid = value => Number.isSafeInteger(value) && value > 0;
export const HUB_STALE_MS = 60 * 60_000;
export const hubDirectory = home => path.join(home, '.claude/orchestrator/_shared/hub-launchd');
export const hubAccountId = account => {
  if (typeof account !== 'string' || !/^[a-zA-Z0-9_-]{1,80}$/.test(account)) throw Error('invalid hub account ID');
  return account;
};
const runtimeFile = (home, account) => path.join(hubDirectory(home), `${hubAccountId(account)}.runtime.json`);

export function readLiveHubCode(root = SKILL_ROOT) {
  const env = { ...process.env };
  for (const name of ['GIT_DIR', 'GIT_WORK_TREE', 'GIT_COMMON_DIR', 'GIT_INDEX_FILE']) delete env[name];
  const git = (...args) => execFileSync('git', ['-C', root, ...args],
    { env, encoding: 'utf8', timeout: 2000, stdio: ['ignore', 'pipe', 'ignore'] }).trim();
  try {
    const physical = fs.realpathSync(git('rev-parse', '--show-toplevel')), requested = fs.realpathSync(root);
    if (requested !== physical && requested !== publicKitPath(physical)) return null;
    const revision = git('rev-parse', '--verify', 'HEAD');
    if (!oid(revision)) return null;
    let changedAt = null;
    try {
      const match = /^HEAD@\{(\d+)\} ([0-9a-f]+)$/.exec(git('reflog', 'show', '-1', '--format=%gD %H', '--date=unix', 'HEAD'));
      if (match?.[2] === revision) changedAt = Number(match[1]) * 1000;
    } catch { /* A missing reflog does not make the commit unknown. */ }
    return { revision, changedAt };
  } catch { return null; }
}

// The switch receipt also handles a symlink swap to an existing checkout whose
// HEAD reflog may predate the switch. Rescheduling the same revision is not a switch.
const switchFile = home => path.join(hubDirectory(home), 'live-revision.json');
function readSwitch(home) {
  try { return JSON.parse(readRegularFile(switchFile(home))); } catch { return null; }
}

export function recordHubSwitch(home, root) {
  const live = readLiveHubCode(root);
  if (!live) throw Error('live checkout revision unknown');
  const checkout = fs.realpathSync(root), file = switchFile(home), prior = readSwitch(home);
  if (prior?.checkout === checkout && prior.revision === live.revision && prior.t >= (live.changedAt ?? 0)) return;
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  replaceRegularFile(path.join(fs.realpathSync.native(path.dirname(file)), path.basename(file)), JSON.stringify({ checkout, revision: live.revision, t: Date.now() }));
}

export function readHubLiveCode(home, root = publicKitPath(SKILL_ROOT)) {
  const live = readLiveHubCode(root), switched = readSwitch(home);
  try {
    if (live && switched?.revision === live.revision && Number.isSafeInteger(switched.t)
      && switched.checkout === fs.realpathSync(root)) live.changedAt = Math.max(live.changedAt ?? 0, switched.t);
  } catch { return null; }
  return live;
}

export function readHubRuntime(home, account) {
  const file = runtimeFile(home, account);
  try {
    const stat = fs.lstatSync(file);
    if (!stat.isFile() || stat.size > 4096) throw Error('unsafe hub runtime metadata');
    const row = JSON.parse(readRegularFile(file));
    if (row.schema !== 1 || !pid(row.pid) || !(row.childPid === null || pid(row.childPid))
      || !Number.isSafeInteger(row.startedAt) || row.startedAt <= 0
      || typeof row.startedTick !== 'string' || !/^\d+$/.test(row.startedTick) || typeof row.hub !== 'string'
      || typeof row.entry !== 'string' || !path.isAbsolute(row.entry) || !(row.revision === null || oid(row.revision)))
      throw Error('invalid hub runtime metadata');
    if (row.dispatchRevision !== undefined && (!oid(row.dispatchRevision) || typeof row.dispatchScript !== 'string'
      || !path.isAbsolute(row.dispatchScript))) throw Error('invalid hub dispatch metadata');
    return row;
  } catch (error) { if (error.code === 'ENOENT') return null; throw error; }
}

export function writeHubRuntime(home, account, row) {
  const file = runtimeFile(home, account);
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  replaceRegularFile(path.join(fs.realpathSync.native(path.dirname(file)), path.basename(file)), JSON.stringify({ schema: 1, ...row }) + '\n');
}

export function hubCodeStatus(home, account, { live = readHubLiveCode(home), now = Date.now(), alive = processAlive, hub } = {}) {
  let runtime;
  try { runtime = readHubRuntime(home, account); } catch { /* Unknown is visible, not assumed current. */ }
  const supervisorAlive = runtime && (!hub || runtime.hub === hub) && alive(runtime.pid);
  const loaded = supervisorAlive ? runtime.revision : null;
  const dispatch = supervisorAlive ? runtime.dispatchRevision ?? loaded : null;
  const mismatch = Boolean(dispatch && live?.revision && dispatch !== live.revision);
  const staleSince = mismatch && live.changedAt != null ? Math.max(runtime.startedAt, live.changedAt) : null;
  return { loadedRevision: loaded, dispatchRevision: dispatch, liveRevision: live?.revision ?? null, pid: supervisorAlive ? runtime.pid : null,
    childPid: supervisorAlive && runtime.childPid && alive(runtime.childPid) ? runtime.childPid : null,
    staleSince, stale: staleSince !== null && now - staleSince > HUB_STALE_MS };
}

export const hubCodeWarning = (account, code) => code?.stale
  ? `Hub ${account} has run stale code for over 1 h: loaded=${code.loadedRevision} dispatch=${code.dispatchRevision} live=${code.liveRevision}; tell the global-rules owner.`
  : null;
