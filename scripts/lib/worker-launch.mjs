import { projectDataRoot, readProjectAliases } from './project-aliases.mjs';
import fs from 'node:fs';
import os from 'node:os';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { rulesShared } from './global-rules.mjs';
import { settings as toolGuardSettings } from './tool-guard-state.mjs';
import { withLock, writeJson } from './shared-file.mjs';
import { canonicalPath } from './launch-paths.mjs';
import { withHomebrewPath } from './homebrew-path.mjs';

const shimDir = fileURLToPath(new URL('../hooks/shims', import.meta.url));
export const sharedCliEnv = Object.freeze({ BYTEDCLI_NO_AUTO_UPGRADE: '1',
  PATH: [shimDir, ...withHomebrewPath(process.env.PATH).split(path.delimiter).filter(entry => entry !== shimDir)].join(path.delimiter) });
// macOS path_helper moves /usr/bin before the shims in login shells. Preserve
// the launcher's initialized PATH for worker tools, not for interactive users.
export function workerShellConfig() {
  try { return process.platform === 'darwin' && toolGuardSettings().H3 ? { allow_login_shell: false } : {}; }
  catch { return {}; }
}
const resStateRoot = () => canonicalPath(process.env.RES_DIR || path.join(os.homedir(), '.claude/orchestrator/_shared'));
export const containsPath = (root, file) => file === root || file.startsWith(root.endsWith(path.sep) ? root : root + path.sep);

export function validateResTaskDir(dir, name) {
  const validName = typeof name === 'string' && /^[a-zA-Z0-9][a-zA-Z0-9_.@:-]*$/.test(name) && !name.includes('..');
  if (!validName || typeof dir !== 'string' || !path.isAbsolute(dir)
      || path.basename(dir) !== name || path.basename(path.dirname(dir)) !== 'tasks')
    throw Error('--needs-res --task-dir must be an absolute tasks/<name> directory matching --name');

  const tasks = path.dirname(dir), projectRoot = path.dirname(tasks);
  const home = canonicalPath(os.homedir());
  const orchestrators = [path.join(home, '.claude/orchestrator'), projectDataRoot(),
    process.env.ORCH_ROOT].filter(Boolean).map(root => canonicalPath(root));
  const sharedRoots = [resStateRoot(), canonicalPath(rulesShared())];
  if (!sharedRoots.includes(projectRoot) && !orchestrators.includes(path.dirname(projectRoot)))
    throw Error('--needs-res --task-dir must be in an orchestrator tasks tree');
  const resolved = canonicalPath(dir);
  if ((resolved !== dir && !readProjectAliases().samePath(dir, resolved)) || !fs.statSync(dir, { throwIfNoEntry: false })?.isDirectory())
    throw Error('--needs-res --task-dir must already exist as a canonical directory or its recorded project alias');
  return resolved;
}

// Resolve the actual interpreter outside the sandbox. Darwin's /usr/bin/python3
// shim otherwise tries to update xcrun's per-user cache even with TMPDIR set.
export function resQueryPython() {
  if (process.platform !== 'darwin') return undefined;
  try {
    const file = execFileSync('/usr/bin/xcrun', ['--find', 'python3'],
      { encoding: 'utf8', timeout: 5000, stdio: ['ignore', 'pipe', 'ignore'] }).trim();
    if (path.isAbsolute(file) && file !== '/usr/bin/python3') return file;
  } catch { /* Other installations can still supply python3 on PATH. */ }
}

export function resWorkerSandbox(mode, { directory, task, name = task, network, cwd, taskDir, queryPython } = {}) {
  if (!['read-only', 'workspace-write'].includes(mode)) throw Error('--needs-res requires a bounded sandbox');
  const root = resStateRoot();
  if (root === path.parse(root).root) throw Error('--needs-res requires a res state directory below the filesystem root');
  if (directory !== undefined && (typeof directory !== 'string' || canonicalPath(directory) !== root))
    throw Error('--res-state-directory must match RES_DIR or the default res directory');
  if (typeof task !== 'string' || !task.trim() || task === '.' || task === '..') throw Error('--needs-res requires a task name');
  const scratch = path.join(root, 'tmp', 'needs-res', encodeURIComponent(task));
  if (canonicalPath(scratch) !== scratch) throw Error('--needs-res scratch directory must be inside the res scratch tree without symlinks');
  const boundedWorkspace = (value) => {
    const workspace = canonicalPath(value);
    const fromRes = path.relative(root, workspace);
    const inRes = fromRes !== '' && !fromRes.startsWith('..' + path.sep) && fromRes !== '..' && !path.isAbsolute(fromRes);
    const taskWorkspace = fromRes.split(path.sep)[0] === 'tasks' && fromRes.split(path.sep).length >= 2;
    const coversRes = workspace === root || root.startsWith(workspace.endsWith(path.sep) ? workspace : workspace + path.sep);
    if (coversRes || (inRes && !taskWorkspace)) throw Error('--needs-res workspace overlaps the res control directory');
    return workspace;
  };
  if (mode === 'workspace-write' && cwd) boundedWorkspace(cwd);
  const filesystem = { [scratch]: 'write' };
  if (taskDir !== undefined) filesystem[boundedWorkspace(validateResTaskDir(taskDir, name))] = 'write';
  const profile = 'orchestrator_res';
  return {
    default_permissions: profile,
    permissions: {
      [profile]: {
        extends: mode === 'read-only' ? ':read-only' : ':workspace',
        filesystem,
        ...(network === undefined ? {} : { network: { enabled: network } }),
      },
    },
    shell_environment_policy: { set: { ...sharedCliEnv, RES_DIR: root, RES_QUERY_SCRATCH: scratch, TMPDIR: scratch,
      ...(queryPython ? { RES_QUERY_PYTHON: queryPython } : {}) } },
  };
}

// A legacy workspaceWrite reply can represent several filesystem profiles.
// For a read-only baseline, require the named profile or explicit read-only
// evidence with the exact root. False means mismatch, null means no proof.
export function resWorkerSandboxVerified(response, config, cwd) {
  const profile = response?.activePermissionProfile ?? response?.thread?.activePermissionProfile;
  const sandbox = response?.sandbox ?? response?.thread?.sandbox;
  const name = config.default_permissions;
  const { extends: base, network, filesystem } = config.permissions[name];
  const type = typeof sandbox === 'string' ? sandbox : sandbox?.type;
  const workspaceWrite = type === 'workspaceWrite' || type === 'workspace-write';
  if (type && !workspaceWrite && !['readOnly', 'read-only'].includes(type)) return false;
  const roots = sandbox?.writableRoots ?? undefined;
  const expected = Object.keys(filesystem).filter(root => filesystem[root] === 'write');
  // The legacy workspaceWrite projection can omit an explicit grant equal to
  // its implicit cwd. Never infer another root or apply this to read-only.
  const reportedCwd = response?.cwd ?? response?.thread?.cwd;
  const implicitCwd = base === ':workspace' && workspaceWrite && reportedCwd === cwd ? cwd : undefined;
  if (roots !== undefined && (!Array.isArray(roots) || new Set(roots).size !== roots.length
    || roots.some(root => !expected.includes(root))
    || expected.some(root => root !== implicitCwd && !roots.includes(root)))) return false;
  if (network && typeof sandbox?.networkAccess === 'boolean' && sandbox.networkAccess !== network.enabled) return false;
  if (profile != null) {
    const id = typeof profile === 'string' ? profile : profile.id;
    return id === name && (profile.extends == null || profile.extends === base);
  }
  if (roots !== undefined && ['workspaceWrite', 'workspace-write', 'readOnly', 'read-only'].includes(type))
    return base === ':workspace' || type === 'readOnly' || type === 'read-only' ? true : null;
  return null;
}

export const kitSuitePreamble = 'For project-orchestrator kit tests use node scripts/test/run-all.mjs --changed or --files NAME,..., not direct suite commands. Keep main-mini checks to the 1–3 closest suites, prefix KIT_LOCAL_SUITE=1, at most two concurrently per worker; shared suite admission still applies; larger selections and whole-kit sweeps use leased devboxes and Mini2, never the main mini.';

export const claudeWorkspacePreamble = (workspace, review = false) => [(review
  ? `The repository under review is ${workspace}. Read it with git -C or absolute paths. Make your own worktree for tests.`
  : `The task workspace is ${workspace}. Use git -C or absolute paths to access it.`), kitSuitePreamble].join('\n');

const keys = ['route-args', 'auto-reroute-depth', 'owner', 'name', 'cwd', 'brief', 'log', 'out', 'stall-min',
  'queue-patience-min', 'alt', 'queue-alternative', 'queue-alt-start-min', 'background', 'require-model', 'no-auto-continue', 'model', 'effort', 'context',
  // Browser/desktop scope must survive a continuation: without it the hub answers every site approval with a decline
  // and the worker reports "The user declined approval" (VAK W304-queue-cancel-2, 2026-11-15).
  'browser-origins', 'computer-use-apps', 'chrome-profile-dir','project','task','task-dir','report-file','role','routed-seat','sandbox','network','needs-res'];
const launchFile = (account, thread) => {
  if (![account, thread].every((v) => typeof v === 'string' && /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,199}$/.test(v)))
    throw Error('invalid public account/thread identifier');
  return path.join(rulesShared(), 'worker-launches', account, `${thread}.json`);
};
const readLaunch = (file) => {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); }
  catch (e) { if (e.code === 'ENOENT') return null; throw e; }
};
const launchDefaults = (opts, owner = opts.owner) => {
  const defaults = Object.fromEntries(keys.filter((key) => opts[key] !== undefined).map((key) => [key,
    ['cwd', 'brief', 'log', 'out', 'task-dir', 'report-file'].includes(key) ? canonicalPath(opts[key]) : opts[key]]));
  if (owner) defaults.owner = owner;
  return defaults;
};
export const inheritedLaunch = (account, opts) => {
  const record = readLaunch(launchFile(account, opts.thread));
  if (!record) return null;
  if (record.account !== account || record.thread !== opts.thread || !record.defaults) throw Error('invalid launch record');
  return Object.fromEntries(keys.filter((key) => opts[key] === undefined && record.defaults[key] !== undefined)
    .map((key) => [key, record.defaults[key]]));
};
export const savedLaunch = (account, thread) => readLaunch(launchFile(account, thread));
export const saveLaunch = (account, thread, opts, owner, evidence = {}) => {
  const file = launchFile(account, thread);
  const defaults = launchDefaults(opts, owner);
  withLock(file, () => {
    const record = readLaunch(file);
    // --force-large permits a turn without clearing the provider's size evidence.
    const now = Date.now();
    writeJson(file, { account, thread, t: now, launchedAt: record?.launchedAt ?? record?.t ?? now,
      defaults, effort: opts.effort ?? record?.effort ?? null, ...evidence,
      ...(record?.requestBufferExceededAt != null ? { requestBufferExceededAt: record.requestBufferExceededAt } : {}),
      ...(record?.retirement ? { retirement: record.retirement } : {}),
      ...(record?.ownerInterrupts ? { ownerInterrupts: record.ownerInterrupts } : {}),
      ...(record?.turnInterruptRequests ? { turnInterruptRequests: record.turnInterruptRequests } : {}),
      ...(record?.handoffClaims ? { handoffClaims: record.handoffClaims } : {}),
      ...(record?.queueHandoffRetry ? {queueHandoffRetry:record.queueHandoffRetry}:{}),
      ...(record?.transportRetry ? { transportRetry: record.transportRetry } : {}) });
  });
};

// Keep the claim across follower restarts. An uncertain successor launch must
// be reconciled through the task's reroute.json before another launch.
export const claimWorkerHandoff = (account, thread, turn, opts, reason = 'thread-too-large') => {
  const file = launchFile(account, thread);
  const key = turn ? 'turn:' + turn : reason;
  return withLock(file, () => {
    const record = readLaunch(file) ?? { account, thread, t: Date.now(), defaults: launchDefaults(opts) };
    if (Object.hasOwn(record.handoffClaims ?? {}, key) || (turn && record.turn && record.turn !== turn)) return false;
    writeJson(file, { ...record, handoffClaims: { ...record.handoffClaims, [key]: Date.now() } });
    return true;
  });
};
// Exact claim timestamps prevent a failed controller from releasing a later attempt.
export const releaseWorkerHandoff = (account, thread, turn, claimedAt) => {
  const file = launchFile(account, thread), key = 'turn:' + turn;
  if (!Number.isFinite(claimedAt)) return false;
  return withLock(file, () => {
    const record = readLaunch(file);
    if (record?.handoffClaims?.[key] !== claimedAt || record.turn && record.turn !== turn) return false;
    const claims = { ...record.handoffClaims }; delete claims[key];
    writeJson(file, { ...record, handoffClaims: claims }); return true;
  });
};
export const recordQueueHandoffRetry = (account,thread,turn,failures,retryAt) => {
  const file=launchFile(account,thread);
  return withLock(file,()=>{const record=readLaunch(file);
    if(!record||record.turn&&record.turn!==turn)return false;
    writeJson(file,{...record,queueHandoffRetry:{turn,failures,retryAt}});return true;});
};
// The claim is durable before backoff/RPC. Uncertain starts are never repeated.
export const claimTransportContinuation = (account, thread, turn, now = Date.now()) => {
  const file = launchFile(account, thread);
  return withLock(file, () => {
    const record = readLaunch(file);
    if (!record) return 'missing launch metadata';
    if (record.transportRetry?.sourceTurn === turn || record.transportRetry?.continuationTurn === turn)
      return 'one automatic continuation already claimed';
    if (record.transportRetry && !record.transportRetry.continuationTurn)
      return 'unacknowledged automatic continuation claim is consumed; reconcile it explicitly';
    if (record.turn && record.turn !== turn) return 'launch metadata belongs to a newer turn; reconcile it before continuing';
    writeJson(file, { ...record, transportRetry: { sourceTurn: turn, phase:'claimed', claimedAt: now, pid: process.pid } });
    return null;
  });
};
export const markTransportContinuationStarting = (account, thread, sourceTurn, now = Date.now()) => {
  const file = launchFile(account, thread);
  return withLock(file, () => {
    const record = readLaunch(file);
    if (record?.transportRetry?.sourceTurn !== sourceTurn || record.transportRetry.continuationTurn)
      throw Error('transport continuation claim changed before start');
    writeJson(file,{...record,transportRetry:{...record.transportRetry,phase:'starting',startRequestedAt:now}});
  });
};
export const saveTransportContinuation = (account, thread, sourceTurn, continuationTurn) => {
  const file = launchFile(account, thread);
  return withLock(file, () => {
    const record = readLaunch(file);
    if (record?.transportRetry?.sourceTurn !== sourceTurn) throw Error('transport retry claim changed');
    writeJson(file, { ...record, turn: continuationTurn, transportRetry: { ...record.transportRetry,
      phase:'acknowledged',acknowledgedAt:Date.now(),continuationTurn } });
  });
};
// Record the request before the RPC so a fast hub completion can see it.
export const markOwnerInterrupt = (account, thread, turn) => {
  const file = launchFile(account, thread);
  withLock(file, () => {
    const record = readLaunch(file);
    if (record) writeJson(file, { ...record, ownerInterrupts: { ...record.ownerInterrupts, [turn]: Date.now() },
      turnInterruptRequests:{...record.turnInterruptRequests,[turn]:{kind:'owner',at:Date.now()}} });
  });
};
export const ownerInterruptAt = (account, thread, turn) =>
  savedLaunch(account, thread)?.ownerInterrupts?.[turn];

export const turnInterruptRequest = (account,thread,turn) => savedLaunch(account,thread)?.turnInterruptRequests?.[turn];
export function recordTurnInterruptRequest(account,thread,turn,request) {
  const file=launchFile(account,thread);
  withLock(file,()=>{const record=readLaunch(file)??{account,thread,t:Date.now(),defaults:{}};
    writeJson(file,{...record,turnInterruptRequests:{...record.turnInterruptRequests,[turn]:request}});});
}

export const readRequestBufferExceededAt = (account, thread) => readLaunch(launchFile(account, thread))?.requestBufferExceededAt ?? null;
export const markRequestBufferExceeded = (account, thread, opts = {}, now = Date.now()) => {
  const file = launchFile(account, thread);
  return withLock(file, () => {
    const record = readLaunch(file) ?? { account, thread, t: now, defaults: launchDefaults(opts) };
    const at = record.requestBufferExceededAt ?? now;
    writeJson(file, { ...record, requestBufferExceededAt: at });
    return at;
  });
};
export function clearRequestBufferExceeded(account, thread, expectedAt) {
  const file = launchFile(account, thread);
  withLock(file, () => {
    const record = readLaunch(file);
    if (record?.requestBufferExceededAt !== expectedAt) return;
    const { requestBufferExceededAt, requestBufferSettlement, ...remaining } = record;
    writeJson(file, remaining);
  });
}
export function recordRequestBufferSettlement(account,thread,settlement) {
  const file=launchFile(account,thread);
  withLock(file,()=>{
    const record=readLaunch(file);
    if(record?.requestBufferExceededAt!=null && record.t===settlement.launchAt)
      writeJson(file,{...record,requestBufferSettlement:{turn:settlement.turn,launchAt:settlement.launchAt}});
  });
}
export const recordLaunchModel = (account, thread, turn, evidence) => {
  const file = launchFile(account, thread);
  withLock(file, () => {
    const record = readLaunch(file);
    // A stale follower must not replace a newer continuation's model evidence.
    if (record && (record.turn == null || record.turn === turn))
      writeJson(file, { ...record, turn, ...evidence, modelObservedAt: Date.now() });
  });
};

const retireAfterMs = 6 * 60 * 60 * 1000;
export function retirementHint(record, now = Date.now(), turn = record?.turn) {
  const stats = record?.retirement;
  const activeMs = turn && turn === record?.turn && turn !== stats?.measuredTurn && Number.isFinite(record.t)
    ? Math.max(0, now - record.t) : 0;
  const turnHours = ((stats?.turnMs ?? 0) + activeMs) / 3600000, steers = stats?.steers ?? 0;
  return turnHours >= retireAfterMs / 3600000 || steers >= 15
    ? `large-thread: ${record.thread}: ${turnHours.toFixed(1)}h of turn time, ${steers} steers; consider retiring this thread` : null;
}

export function recordRetirementEvidence(account, thread, turn, event, now = Date.now()) {
  const file = launchFile(account, thread);
  return withLock(file, () => {
    const record = readLaunch(file);
    if (!record) return null;
    const retirement = { ...record.retirement };
    if (event === 'steer') retirement.steers = (retirement.steers ?? 0) + 1;
    if (event === 'ended' && record.turn === turn && retirement.measuredTurn !== turn) {
      retirement.turnMs = (retirement.turnMs ?? 0) + (Number.isFinite(record.t) ? Math.max(0, now - record.t) : 0);
      retirement.measuredTurn = turn;
    }
    const next = { ...record, retirement };
    writeJson(file, next);
    return retirementHint(next, now, turn);
  });
}
