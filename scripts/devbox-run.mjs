#!/usr/bin/env node
import { deflateSync } from 'node:zlib';
import { sameProject } from './lib/project-aliases.mjs';
import { isMain, publicKitPath } from './lib/is-main.mjs';
// Linux work runs under a public res hold; this process never takes a mini lane.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, fork, spawnSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { StringDecoder } from 'node:string_decoder';
import { privateKeyBlockStream } from './lib/private-key-blocks.mjs';
import { projectCommandUnits } from './lib/project-command-units.mjs';
import { runState } from './lib/devbox-run-state.mjs';
import { recentUsage, usageP75 } from './lib/recent-usage.mjs';
import { attemptTiming, timingLine } from './lib/devbox-phase-timing.mjs';
import { redactLogFile } from './lib/log-redaction.mjs';
import { prepareRunOutput, worktreeFor, assertMaskTarget } from './lib/masking-scope.mjs';
import { maskLogText } from './lib/nightly-audit.mjs';
import { manifest, duration, inputKey, indexFile, readIndex, inputSettings, placement, warmCost, warmInput, median, observedCost, fingerprint, inputPython, seedPython, seedProgress, uniqueInputs, uploadEstimate, uploadProbeThreshold, describeUploadBudget, watchSeedUpload, preparationBudget } from './lib/devbox-inputs.mjs';
import { transferFindings, seedAllowEntries, seedFindingAllowed } from './lib/devbox-transfer-check.mjs';
import { fileDigest, artifactName, readArtifactManifest, retainedArtifactPython, artifactRangePython, readArchive, artifactTimeoutMs } from './lib/devbox-artifacts.mjs';
import { sharedHostSamples } from './lib/shared-host-samples.mjs';
import { controlOptions, muxFailure, muxRetrySafe } from './lib/devbox-ssh.mjs';
import { uploadProbePython } from './lib/devbox-upload-probe.mjs';
import { retentionPython } from './lib/devbox-retention.mjs';
import { archiveRun, coldArchiveConfig, coldArchivePython, coldRemoteOps, companyOrigin, retireColdArchive } from './lib/devbox-cold-archive.mjs';
import { cleanupEvidencePython } from './lib/devbox-cleanup-pending.mjs';
import { readStopEvidence, runnerSettled, stopBudgetMs } from './lib/devbox-stop-evidence.mjs';
import { processIdentity } from './lib/process-identity.mjs';
import { runTmpdirPython } from './lib/devbox-tmpdir.mjs';
import { cleanupEvidence, containerLabelKey, containerLabelVariable, containerPython, containerReason, notableContainers, recordContainers } from './lib/devbox-containers.mjs';
import { vakInstallPython } from './lib/devbox-vak-install.mjs';
import { slotScopePython, slotHygienePython } from './lib/devbox-slot-hygiene.mjs';
import { gcTreeId, treeGitRetentionPython, treeSettings, treePreference, treeScript } from './lib/devbox-trees.mjs';
import { withHomebrewEnv, withHomebrewPath } from './lib/homebrew-path.mjs';
import { toolchainFailure } from './lib/devbox-toolchain.mjs';

const devboxDiskPython = fs.readFileSync(new URL('./res/devbox_disk.py', import.meta.url), 'utf8');
const employeeDiskInfra = 'employee_disk_reserve';
const employeeDiskExit = 75;
const employeeDiskMarker = `DEVBOX_INFRA ${employeeDiskInfra}`;

const script = fs.realpathSync(fileURLToPath(import.meta.url)), here = path.dirname(script);
const GiB = 1024 ** 3;
const sensitive = /password|passwd|token|secret|apikey|api_key|credential|authorization/i;
const sensitiveFile = /(^|\/)(\.env(?:\..*)?|\.netrc|\.pypirc|\.git|\.ssh|\.aws|\.kube|id_rsa|id_ed25519)(\/|$)|\.(?:pem|p12|pfx|key|keystore)$/i;
// Bundles include ancestors. Limit the history query to matching paths so a
// deleted sensitive file cannot ride along behind an otherwise clean commit.
const privateNames = ['.env', '.env.*', '.netrc', '.pypirc', '.git', '.ssh', '.aws', '.kube', 'id_rsa', 'id_ed25519'];
const privateHistoryPaths = [
  ...privateNames.flatMap(name => [`**/${name}`, `**/${name}/**`]),
  ...['pem', 'p12', 'pfx', 'key', 'keystore'].map(ext => `**/*.${ext}`),
].map(glob => `:(glob,icase)${glob}`);
const quote = value => `'${String(value).replaceAll("'", "'\\''")}'`;
const pause = ms => new Promise(resolve => setTimeout(resolve, ms));
const cacheDir = () => process.env.DEVBOX_CACHE_DIR || sharedDir();
const sharedDir = () => process.env.RES_DIR || process.env.RULES_SHARED || path.join(os.homedir(), '.claude/orchestrator/_shared');
// Code follows the runner, not the mutable public res link. RES_DIR still selects state.
const bundledRes = path.join(here, 'res/res');
const resOverride = process.env.RES_COMMAND;
const resolvedOverride = () => {
  if (!resOverride || resOverride === path.join(sharedDir(), 'res')) return bundledRes;
  const file = resOverride.includes(path.sep) ? resOverride : withHomebrewPath(process.env.PATH).split(path.delimiter)
    .map(dir => path.resolve(dir, resOverride)).find(candidate => fs.existsSync(candidate));
  try {
    const resolved = fs.realpathSync(file);
    return publicKitPath(resolved) === publicKitPath(bundledRes) ? bundledRes : resolved;
  } catch { return resOverride; } // Let spawn report the explicitly requested missing tool.
};
const controller = resolvedOverride();
export const runnerRes = () => controller;

export function parseArgs(args) {
  const opts = { ref: 'HEAD', pool: 'devbox-cn', shards: 1, timeout: 120, fetchTimeout: 15, artifactTimeout: 120, artifactFetch: 'all', artifactStreams: 1, retainHours: 24, artifacts: [], env: {}, days: 7, need: [], excludeSlot: [], excludeHost: [], inputs: [], allowLfsPointers: false };
  if (args[0] === 'gc') { opts.gc = true; args = args.slice(1); }
  if (args[0] === 'prewarm') { opts.prewarm = true; opts.ref = 'main'; opts.task = 'prewarm'; args = args.slice(1); }
  const names = new Map(['project', 'task', 'repo', 'ref', 'pool', 'shards', 'workers', 'target-seconds', 'out', 'timeout', 'queue-timeout', 'wait-idle', 'prefer-host', 'watch-pid', 'affinity', 'host', 'days', 'units-file', 'commands-file', 'serial-units-file', 'command', 'parent-slot', 'parent-by', 'handoff-file', 'fetch-timeout', 'artifact-timeout', 'artifact-fetch', 'artifact-streams', 'retain-hours', 'exclude-reason', 'for', 'priority', 'profile', 'prefer-slot', 'warm-cost', 'inputs', 'cores', 'mem-gib', 'disk-gib'].map(n => [`--${n}`, n.replace(/-([a-z])/g, (_, c) => c.toUpperCase())]));
  for (let i = 0; i < args.length; i++) {
    const arg = args[i] === '--memory' ? '--mem-gib' : args[i];
    if (arg === '--') { if (opts.command) throw Error('provide only one command'); opts.command = args.slice(i + 1).join(' '); break; }
    if (arg === '--help' || arg === '-h') return { help: true };
    if (arg === '--worker-trees') { opts.workerTrees = true; continue; }
    if (arg === '--serial') { opts.serial = true; continue; }
    if (arg === '--submodules') { opts.submodules = true; continue; }
    if (arg === '--allow-lfs-pointers') { opts.allowLfsPointers = true; continue; }
    if (arg === '--rerun-on-fail') { opts.rerunOnFail = true; continue; }
    if (arg === '--allow-flaky') { opts.allowFlaky = true; continue; }
    if (arg === '--retain-on-fail') { opts.retainOnFail = true; continue; }
    if (!names.has(arg) && !['--env', '--artifact', '--need', '--exclude-slot', '--exclude-host', '--input'].includes(arg)) throw Error(`unknown option ${arg}`);
    const value = args[++i];
    if (value === undefined || value === '--') throw Error(`missing value for ${arg}`);
    if (arg === '--command' && !opts.prewarm) throw Error('--command is for prewarm; use -- COMMAND for runs');
    if (arg === '--wait-idle' && !opts.prewarm) throw Error('--wait-idle is for prewarm only');
    if (opts.prewarm && ['--shards', '--units-file'].includes(arg)) throw Error('prewarm builds once per idle host, without unit sharding');
    if (arg === '--input') { opts.inputs.push(value); continue; }
    if (['--need', '--exclude-host', '--exclude-slot'].includes(arg)) {
      const caps = value.split(',');
      if (caps.some(cap => !/^[A-Za-z0-9][A-Za-z0-9_.-]*$/.test(cap))) throw Error('invalid capability');
      const field = { '--need': 'need', '--exclude-slot': 'excludeSlot', '--exclude-host': 'excludeHost' }[arg];
      opts[field].push(...caps);
    } else if (arg === '--artifact') {
      if (path.posix.isAbsolute(value) || value.split('/').includes('..') || value.includes('\0')) throw Error('artifacts must be workspace-relative globs');
      opts.artifacts.push(value);
    } else if (arg === '--env') {
      const match = /^([A-Za-z_][A-Za-z0-9_]*)=(.*)$/s.exec(value);
      if (!match || sensitive.test(match[1]) || /^(HOME|USER|SSH_.*|KRB5.*|GIT_.*|LD_.*|DYLD_.*|BASH_ENV|ENV)$/.test(match[1])) throw Error('invalid or credential-related --env name');
      opts.env[match[1]] = match[2];
    } else if (arg === '--inputs') {
      const declared = JSON.parse(fs.readFileSync(value,'utf8'));
      const values = Array.isArray(declared) ? declared : declared.inputs;
      if (!Array.isArray(values)) throw Error('--inputs needs an input array');
      opts.inputs.push(...values);
    } else {
      if (arg === '--profile' && opts.profile !== undefined) throw Error('duplicate --profile');
      opts[names.get(arg)] = value;
    }
  }
  if (opts.for !== undefined && (!opts.for.trim() || /[\t\r\n]/.test(opts.for))) throw Error('invalid --for reason');
  if (opts.priority !== undefined && (opts.priority !== 'high' || !opts.for || opts.prewarm || opts.gc || opts.parentSlot))
    throw Error('--priority high requires --for REASON and a new queued devbox claim');
  if (opts.profile !== undefined && (opts.profile !== 'browser-cold' || opts.pool !== 'devbox-cn'
      || Number(opts.shards) !== 1 || opts.workers !== undefined || opts.prewarm || opts.gc
      || opts.parentSlot || opts.parentBy || opts.handoffFile))
    throw Error('--profile browser-cold requires one new devbox-cn command claim (no workers, prewarm, GC or parent lease)');
  if (opts.commandsFile) {
    if (opts.command || opts.unitsFile || opts.prewarm || opts.serialUnitsFile || opts.parentSlot) throw Error('--commands-file conflicts with a command, source unit list or parent/prewarm run');
    const planned = projectCommandUnits(fs.readFileSync(opts.commandsFile, 'utf8'));
    opts.command = planned.command; opts.commandUnits = planned.units; opts.projectCommands = planned.receipts;
  }
  if (opts.excludeReason !== undefined && (!opts.excludeReason.trim() || /[\t\r\n]/.test(opts.excludeReason))) throw Error('invalid --exclude-reason');
  opts.days = Number(opts.days);
  if (!Number.isFinite(opts.days) || opts.days < 1) throw Error('--days must be at least 1');
  if (opts.gc) return opts;
  opts.retainHours = Number(opts.retainHours);
  if (!Number.isFinite(opts.retainHours) || opts.retainHours <= 0 || opts.retainHours > 72) throw Error('--retain-hours must be >0 and <=72');
  if (!['manifest', 'all'].includes(opts.artifactFetch)) throw Error('--artifact-fetch must be manifest or all');
  opts.artifactStreams = Number(opts.artifactStreams);
  if (!Number.isInteger(opts.artifactStreams) || opts.artifactStreams < 1 || opts.artifactStreams > 4) throw Error('--artifact-streams must be 1..4');
  opts.inputs = manifest(opts.inputs);
  if (opts.warmCost !== undefined) opts.warmCost = duration(opts.warmCost);
  if (opts.prewarm && opts.inputs.length && !opts.command) opts.command='true';
  if (opts.prewarm && !opts.project) throw Error('prewarm requires --project');
  for (const name of (opts.project === undefined ? ['task'] : ['project', 'task'])) if (!/^[A-Za-z0-9][A-Za-z0-9_.-]{0,100}$/.test(opts[name] || '')) throw Error(`--${name} needs a simple identifier`);
  if (!opts.repo || !opts.command?.trim()) throw Error('--repo and a command after -- are required');
  for (const name of ['cores', 'memGib', 'diskGib']) if (opts[name] !== undefined && (!/^[0-9]+(?:\.[0-9]+)?$/.test(opts[name]) || !(Number(opts[name]) > (name === 'diskGib' ? -1 : 0)) || Number(opts[name]) > 65536)) throw Error('invalid claim weight ' + name);
  if (!['devbox-cn', 'devbox-cn-light'].includes(opts.pool)) throw Error('unsupported pool');
  if (opts.workers !== undefined) {
    opts.workers = Number(opts.workers);
    if (!Number.isInteger(opts.workers) || opts.workers < 1 || opts.workers > 64) throw Error('--workers must be 1..64');
    if (opts.prewarm) throw Error('prewarm does not support --workers');
    if (!opts.unitsFile && !opts.command.includes('{units}')) throw Error('--workers needs a unit list or {units}');
    if (opts.workers > 1 && (Number(opts.cores) < 0.25 || !opts.cores || Number(opts.memGib) < 0.25 || !opts.memGib || opts.diskGib === undefined))
      throw Error('--workers requires explicit per-worker --cores and --mem-gib (at least 0.25 each) and --disk-gib');
    if (opts.workers > 1 && opts.serial) throw Error('--serial conflicts with --workers greater than 1');
  } else if (opts.workerTrees || opts.targetSeconds !== undefined) throw Error('--worker-trees and --target-seconds require --workers');
  if (opts.targetSeconds !== undefined) {
    opts.targetSeconds = Number(opts.targetSeconds);
    if (!(opts.targetSeconds > 0 && opts.targetSeconds <= 86400)) throw Error('--target-seconds must be >0 and <=86400');
  }
  opts.shards = opts.shards === 'auto' ? 'auto' : Number(opts.shards); opts.timeout = Number(opts.timeout);
  if (opts.targetSeconds !== undefined && opts.shards !== 1) throw Error('--target-seconds requires coordinated worker placement');
  if (opts.shards !== 'auto' && (!Number.isInteger(opts.shards) || opts.shards < 1 || opts.shards > 64)) throw Error('--shards must be auto or 1..64');
  if (!Number.isFinite(opts.timeout) || opts.timeout <= 0 || opts.timeout > 120) throw Error('--timeout must be >0 and <=120 minutes');
  opts.autoQueueTimeout = opts.queueTimeout === 'auto';
  opts.queueTimeout = opts.autoQueueTimeout ? 20 : opts.queueTimeout === undefined ? Math.max(opts.timeout, 30) : Number(opts.queueTimeout);
  if (!Number.isFinite(opts.queueTimeout) || opts.queueTimeout <= 0 || opts.queueTimeout > 120) throw Error('--queue-timeout must be auto or >0 and <=120 minutes');
  if (opts.parentSlot || opts.parentBy || opts.handoffFile) {
    if (!/^devbox-cn-[A-Za-z0-9_.-]+$/.test(opts.parentSlot || '') || !opts.parentBy || !path.isAbsolute(opts.handoffFile || '')
        || opts.shards !== 1 || opts.workers || opts.prewarm || opts.inputs.length)
      throw Error('parent claim requires one ordinary shard, --parent-slot, --parent-by and absolute --handoff-file');
  }
  if (opts.waitIdle !== undefined) {
    opts.waitIdle = Number(opts.waitIdle);
    if (!(opts.waitIdle > 0 && opts.waitIdle <= 120)) throw Error('--wait-idle must be >0 and <=120 minutes');
  }
  opts.fetchTimeout = Number(opts.fetchTimeout);
  if (!Number.isFinite(opts.fetchTimeout) || opts.fetchTimeout <= 0 || opts.fetchTimeout > 120) throw Error('--fetch-timeout must be >0 and <=120 minutes');
  opts.artifactTimeout = Number(opts.artifactTimeout);
  if (!Number.isFinite(opts.artifactTimeout) || opts.artifactTimeout <= 0 || opts.artifactTimeout > 120) throw Error('--artifact-timeout must be >0 and <=120 minutes');
  if (opts.watchPid && (!/^\d+$/.test(opts.watchPid) || Number(opts.watchPid) < 2)) throw Error('invalid --watch-pid');
  opts.repo = fs.realpathSync(opts.repo);
  if (opts.unitsFile) opts.unitsFile = path.resolve(opts.unitsFile);
  if (opts.prewarm && opts.command.includes('{units}')) throw Error('prewarm does not support {units}');
  opts.repoName = path.basename(opts.repo).replace(/[^A-Za-z0-9_.-]/g, '_');
  opts.out = path.resolve(opts.out || path.join(os.tmpdir(), `devbox-run-output-${Date.now()}-${process.pid}`));
  return opts;
}

const legacyPoolSlot = pool => pool === 'devbox-cn' ? /^devbox-cn-[0-9]+$/ : /^devbox-cn-light(?:-[0-9]+)?$/;
const devboxHostRow = /^devbox-host-([A-Za-z0-9][A-Za-z0-9_.-]*)$/;
const foreignPlatform = description => [...description.matchAll(/(?:^|\s)os=([^\s]+)/gi)]
  .some(([, platform]) => platform.toLowerCase() !== 'linux');

function controllerRegistry(dir) {
  const result = spawnSync(bundledRes, ['devbox-registry'], {
    env: withHomebrewEnv({ ...process.env, RULES_SHARED: dir, RES_DIR: dir }), encoding: 'utf8', timeout: 30000, maxBuffer: 8 * 2 ** 20 });
  if (result.status !== 0) throw Error('devbox catalog failed: ' + (result.stderr || result.error?.message || result.status));
  return JSON.parse(result.stdout);
}

function registryRows(dir, { includeLegacyRoots = false, includeProbedCaps = false } = {}) {
  const text = fs.readFileSync(path.join(dir, 'resources.tsv'), 'utf8');
  const entries = text.trim().split('\n').map(line => {
    const [slot, kind, policy, , ...description] = line.split('\t');
    return [slot, kind, policy, description.join('\t')];
  });
  if (/^devbox-host-/m.test(text)) {
    // The allocator expands leases, but only the raw devbox rows can establish
    // membership and the SSH target. A broad catalog (e.g. an older res) cannot.
    const defined = new Map(), hosts = [], nonLinux = new Set();
    for (const [slot, kind, , description] of entries) {
      if (kind !== 'remote') continue;
      const targets = new Set(description.match(/[A-Za-z_][A-Za-z0-9_.-]*@[A-Za-z0-9][A-Za-z0-9.-]*/g));
      if (targets.size !== 1) continue;
      const [target] = targets, [user, address] = target.split('@');
      const host = address.replace(/\.$/, '');
      if (foreignPlatform(description)) nonLinux.add(host);
      const source = { user, host, target };
      const label = devboxHostRow.exec(slot)?.[1];
      if (label) {
        const aliases = /(?:^|\s)aliases=([^\s]+)/.exec(description)?.[1].split(',') || [];
        hosts.push({ ...source, aliases, prefix: `devbox-cn-${label}-` });
      } else if (legacyPoolSlot('devbox-cn').test(slot) || legacyPoolSlot('devbox-cn-light').test(slot)) {
        defined.set(slot, source);
      }
    }
    return controllerRegistry(dir).filter(row => {
      if (row.kind !== 'remote' || typeof row.slot !== 'string' || nonLinux.has(row.host)) return false;
      const matches = source => source && source.target === row.target && source.host === row.host && source.user === row.user;
      if (defined.has(row.slot) || !row.dynamic) return !row.dynamic && matches(defined.get(row.slot));
      return hosts.some(source => matches(source) && (source.aliases.includes(row.slot)
        || row.slot.startsWith(source.prefix) && /^[1-9][0-9]*$/.test(row.slot.slice(source.prefix.length))));
    });
  }
  const observed = includeProbedCaps ? new Map(controllerRegistry(dir).map(row => [row.slot, row])) : new Map();
  return entries.flatMap(([slot, kind, policy, description]) => {
    if (foreignPlatform(description)) return [];
    const addresses = [...description.matchAll(/\b([A-Za-z_][A-Za-z0-9_.-]*)@((?:\d{1,3}\.){3}\d{1,3})\b/g)];
    const unique = [...new Set(addresses.map(m => `${m[1]}@${m[2]}`))];
    const caps = (/\bcaps=([A-Za-z0-9_,.-]+)/.exec(description)?.[1].split(',') || []).filter(cap => cap !== 'cxx');
    const matching = observed.get(slot);
    if (unique.length === 1 && matching?.target === unique[0] && matching.caps.includes('cxx')) caps.push('cxx');
    const registeredRoot = includeLegacyRoots && /(?:^|\s)root=([^\s]+)/.exec(description)?.[1];
    return [{ slot, kind, policy, caps, ...(registeredRoot ? { registeredRoot } : {}),
      ...(unique.length === 1 ? { user: addresses[0][1], host: addresses[0][2], target: unique[0] } : {}) }];
  });
}

export function dynamicShardCapacity(rows, opts) {
  const hosts = new Set(rows.filter(row=>row.dynamic).map(row=>row.host));
  let count = rows.filter(row=>!row.dynamic).length;
  if (!hosts.size) return count;
  const weights = ['cores', 'memGib', 'diskGib'].flatMap(name=>opts[name]===undefined?[]:
    ['--'+name.replace(/[A-Z]/g,c=>'-'+c.toLowerCase()),String(opts[name])]);
  const result=spawnSync(bundledRes, ['pool-capacity',opts.pool,...weights],
    {env:withHomebrewEnv({...process.env,RES_DIR:sharedDir()}),encoding:'utf8',timeout:30000});
  if(result.status!==0) throw Error('dynamic capacity query failed: '+result.stderr);
  const capacity=JSON.parse(result.stdout);
  for(const host of hosts) count+=capacity[host]?.claims || 0;
  return count;
}

export function readRegistry(dir, pool, options) {
  if (pool !== 'devbox-cn' && pool !== 'devbox-cn-light') return [];
  const pattern = legacyPoolSlot(pool);
  // Verified host-row leases (including generated aliases) are shared by both
  // weighted pools. Only standalone legacy slots belong to a single pool.
  return registryRows(dir, options).filter(row => row.kind === 'remote' && (row.policy === 'open' || row.dynamic && row.resolverOnly) && (row.dynamic || pattern.test(row.slot)));
}

export const devboxLeaseRows = () => registryRows(sharedDir(), { includeLegacyRoots: true }).filter(row => row.kind === 'remote' && row.target
  && (row.policy === 'open' || row.dynamic && row.resolverOnly)
  && (row.dynamic || legacyPoolSlot('devbox-cn').test(row.slot) || legacyPoolSlot('devbox-cn-light').test(row.slot)));

export function resolveSlot(dir, slot) {
  const result = spawnSync(bundledRes, ['slot-host', slot], {
    env: withHomebrewEnv({ ...process.env, RES_DIR: dir, RULES_SHARED: dir }), encoding: 'utf8', timeout: 30000,
  });
  if (result.status !== 0) throw Error('devbox lease resolution failed: ' + (result.stderr || result.error?.message || result.status));
  const row = JSON.parse(result.stdout);
  if (row.slot !== slot || row.kind !== 'remote' || !row.target || !row.host) throw Error('invalid resolved devbox lease');
  return row;
}

const lockPath = (dir, slot) => path.join(dir, 'locks', `${slot}.d`);
function previousWorkspaceOwner(row, workspace) {
  try {
    const record = JSON.parse(fs.readFileSync(path.join(sharedDir(), 'devbox-run-holds', row.slot + '.json'), 'utf8'));
    if (record.slot === row.slot && record.workspace === workspace && record.holder)
      return { job: `${record.holder.project}/${record.holder.task}`, runId: record.runId, holder: record.holder.by };
  } catch (error) { if (error.code !== 'ENOENT') throw error; }
}
const freeSlot = (dir, row) => !fs.existsSync(lockPath(dir, row.slot));
const hasCapabilities = (opts, row) => opts.need.every(cap => row.caps.includes(cap));
const eligibleSlot = (opts, row) => !row.resolverOnly && (!opts.profile || row.dynamic) && hasCapabilities(opts, row)
  && (!opts.prewarm || opts.host === undefined || row.host === opts.host)
  && !opts.excludeSlot.includes(row.slot) && !opts.excludeHost.includes(row.host);
const uniqueRows = rows => [...new Map(rows.map(row => [row.slot, row])).values()];
const runRows = opts => {
  const read = pool => readRegistry(sharedDir(), pool, { includeProbedCaps: opts.need.includes('cxx') });
  return (opts.prewarm ? uniqueRows([...read('devbox-cn'), ...read('devbox-cn-light')]) : read(opts.pool))
    .filter(row => !row.resolverOnly);
};

// Workspaces that preparation could not clean. Placement skips such a slot for the same
// project and source store only: other projects use another checkout on that slot.
const dirtySlotFile = () => path.join(sharedDir(), 'devbox-dirty-slots.json');
const repairCommand = slot => `${quote(process.execPath)} ${quote(script)} repair-slot --slot ${slot}`;
function dirtyMarks() {
  try { return JSON.parse(fs.readFileSync(dirtySlotFile(), 'utf8')) || {}; }
  catch { return {}; } // Advisory. A lost mark only lets the next checkout report the slot again.
}
// A dynamic host row stands for every lease name on that host, so only the marked name is excluded there.
function dirtySlots(opts, rows) {
  return Object.values(dirtyMarks()).filter(mark => sameProject(mark.project, opts.project) && mark.storeKey === opts.snapshot.storeKey
    && rows.some(row => row.host === mark.host && (row.dynamic || row.slot === mark.slot)));
}
const isDirtySlot = (dirty, row) => !row.dynamic && dirty.some(mark => mark.slot === row.slot);
const dirtyNotice = mark => `skipping dirty slot ${mark.slot}; repair: ${repairCommand(mark.slot)}`;
async function setDirtyMark(workspace, host, mark, state) {
  await withStateLock(dirtySlotFile(), () => {
    const marks = dirtyMarks(), key = `${host}:${workspace}`;
    if (mark) marks[key] = { ...mark, host, workspace, at: new Date().toISOString() }; else delete marks[key];
    writeJSON(dirtySlotFile(), marks);
  }, undefined, state);
}

// Slot preparation prints one record per line: DEVBOX_LFS= has the content to send, and plain JSON has
// saved edits, nested repositories, leftovers and a quarantine that fills up.
function slotReport(stdout) {
  const report = { hygiene: null, nested: [], dirty: null, quarantine: null, missingLfs: [] }, lfs = 'DEVBOX_LFS=';
  for (const line of stdout.split('\n')) {
    if (line.startsWith(lfs)) { report.missingLfs = JSON.parse(line.slice(lfs.length)); continue; }
    let record; try { record = JSON.parse(line); } catch { continue; }
    // Checkout looks before and after its reset, so it can report one refused repository twice.
    if (Array.isArray(record?.nested)) report.nested.push(...record.nested.filter(item => item.action !== 'left'
      || !report.nested.some(seen => seen.action === 'left' && seen.path === item.path)));
    else if (record?.dirty) report.dirty = record.dirty;
    else if (record?.quarantine) report.quarantine = record.quarantine;
    else if (record?.patches) report.hygiene = record;
  }
  return report;
}
// Built from the record: output masking can replace the remote error line that has the same names.
const leftText = ({ paths, total }) => `left: ${paths.map(name => JSON.stringify(name)).join(', ')}${total > paths.length ? ` and ${total - paths.length} more` : ''}`;
const nestedLine = item => `nested repository ${JSON.stringify(item.path)} ${item.action}: ${item.reason}`
  + (item.quarantine ? `; kept in ${item.quarantine} (${(item.bytes / GiB).toFixed(3)} GiB, never expires)` : '');
const quarantineLine = (host, use) => `WARNING: ${use.path} on ${host} is over half full: ${use.entries} of ${use.entryLimit} entries, `
  + `${(use.bytes / GiB).toFixed(1)} of ${(use.byteLimit / GiB).toFixed(0)} GiB. Nothing there expires; the owner must review it`;

function quarantinedHosts(dir) {
  let health;
  try { health = JSON.parse(fs.readFileSync(path.join(dir, 'box-health.json'), 'utf8')); }
  catch (error) {
    if (error.code === 'ENOENT') return new Set();
    throw Error('invalid box-health.json for automatic placement');
  }
  if (!health || typeof health !== 'object' || Array.isArray(health)) throw Error('invalid box-health.json for automatic placement');
  const blocked = new Set(), now = Date.now() / 1000;
  for (const [host, entry] of Object.entries(health)) {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)
      || (entry.manual !== undefined && typeof entry.manual !== 'boolean')
      || (entry.autoQuarantined !== undefined && typeof entry.autoQuarantined !== 'boolean')
      || (entry.quarantinedUntil !== undefined && (!Number.isFinite(entry.quarantinedUntil) || entry.quarantinedUntil < 0))
      || (entry.failures !== undefined && (!Array.isArray(entry.failures)
        || entry.failures.some(failure => !failure || typeof failure !== 'object' || !Number.isFinite(failure.at)))))
      throw Error('invalid box-health.json for automatic placement');
    if (entry.manual || (entry.quarantinedUntil || 0) > now) blocked.add(host);
  }
  return blocked;
}

function heldSlots(dir, host, liveOnly = false) {
  return registryRows(dir).filter(row => {
    if (row.kind !== 'remote' || row.host !== host || !/^devbox-cn-(?:\d+|light(?:-\d+)?|[A-Za-z0-9][A-Za-z0-9_.-]*-[1-9]\d*)$/.test(row.slot) || freeSlot(dir, row)) return false;
    if (liveOnly) {
      try {
        const info = Object.fromEntries(fs.readFileSync(path.join(lockPath(dir, row.slot), 'info'), 'utf8').trim().split('\n').map(line => line.split('\t')));
        if (info.host === os.hostname() && /^[1-9]\d*$/.test(info.pid || '')) {
          try { process.kill(Number(info.pid), 0); } catch (error) { if (error.code === 'ESRCH') return false; }
        }
      } catch (error) { if (error.code !== 'ENOENT') throw error; }
    }
    // Missing/remote PID metadata does not prove a hold dead.
    return true;
  });
}

export function cpuBudget(dir, host, hostCores) {
  if (!Number.isInteger(hostCores) || hostCores < 1) throw Error(`missing valid core count for ${host}`);
  const heavyHolders = heldSlots(dir, host, true).filter(row => row.dynamic ? row.category === 'HEAVY' : /^devbox-cn-\d+$/.test(row.slot)).length;
  return { cpus: Math.min(hostCores, Math.max(2, Math.floor(hostCores / Math.max(1, heavyHolders)))), hostCores, heavyHolders };
}

export function cpuEnvironment(cpus) {
  return { DEVBOX_CPUS: String(cpus), MAKEFLAGS: `-j${cpus}`, CMAKE_BUILD_PARALLEL_LEVEL: String(cpus),
    NODE_TEST_WORKERS: String(cpus), VITEST_MAX_THREADS: String(cpus), JEST_WORKERS: String(cpus), npm_config_jobs: String(cpus) };
}

export function generousMemoryBytes(requested, fields) {
  const available = Number(fields?.memory_available_gib), grant = Number(fields?.memory_grant_gib);
  if (!Number.isFinite(available) || !Number.isFinite(grant)) return requested;
  if (grant * 2 ** 30 + 1 < requested) throw Error('runtime memory request exceeds admission grant');
  return Math.min(Math.floor(grant * 2 ** 30), Math.max(requested, Math.floor(available * 2 ** 30 / 4)));
}

export function parseUnits(text) {
  const units = text.split(/\r?\n/).filter(line => line.trim());
  if (!units.length) throw Error('unit list is empty');
  if (units.some(unit => path.posix.isAbsolute(unit) || unit.includes('\0') || unit.split('/').some(part => !part || part === '..' || part === '.') || sensitiveFile.test(unit)))
    throw Error('units must be source-only workspace-relative paths');
  if (new Set(units).size !== units.length) throw Error('duplicate unit in list');
  return units;
}

export function discoverUnits(files) {
  return files.filter(file => /(?:^|\/)(?:__tests__\/.*\.(?:[cm]?[jt]sx?)|test_[^/]+\.py|[^/]+_test\.go|[^/]+Test\.(?:java|kt))$|\.(?:test|spec)\.[cm]?[jt]sx?$/.test(file)).sort();
}

export function serialUnitReason(opts) {
  if (opts.serial || opts.workers === 1) return 'caller-opt-out';
  if (opts.serialUnits?.length) return 'unit-opt-out';
  if (opts.artifacts?.length || opts.retainOnFail) return 'workspace-artifacts';
  if (Object.entries(opts.env || {}).some(([name, value]) => /(?:^|_)PORT$/.test(name) && value.trim() !== '0'))
    return 'fixed-port';
  if (/(?:\b[A-Z_]*PORT\s*=\s*["']?[1-9]\d*|--port(?:=|\s+)["']?[1-9]\d*)\b/.test(opts.command))
    return 'fixed-port';
  if (/\b(?:adb|docker|podman|kubectl|ssh|scp|rsync|curl|wget|git|xcodebuild|gradlew|cmake|make)\s|\b(?:npm|pnpm|yarn|bun)\s+(?:ci|install|add|build|run\s+(?:build|prepare|dev|start))\b/.test(opts.command))
    return 'host-or-checkout-command';
  return null;
}

export function autoUnitBudget(units, usage, claimCores, claimMemoryBytes) {
  const minimumMemory = GiB / 4;
  if (!(claimCores >= 0.25 && claimMemoryBytes >= minimumMemory)) return null;
  const samples = units.map(unit => usage?.[unit]);
  if (samples.some(sample => !Number.isFinite(sample?.cpuCores) || sample.cpuCores < 0
      || !Number.isFinite(sample?.peakRssBytes) || sample.peakRssBytes <= 0))
    return { workers: 1, cpu: 0.25, memory: minimumMemory, serialReason: 'missing-unit-usage' };
  const cpu = Math.max(0.25, Math.ceil(Math.max(...samples.map(sample => sample.cpuCores)) * 1.5 * 4) / 4);
  const memory = Math.max(minimumMemory, Math.ceil(Math.max(...samples.map(sample => sample.peakRssBytes)) * 2));
  const workers = Math.min(64, units.length, Math.floor(claimCores / cpu), Math.floor(claimMemoryBytes / memory));
  return workers > 1 ? { workers, cpu, memory }
    : { workers: 1, cpu: 0.25, memory: minimumMemory, serialReason: 'lease-budget-width-one' };
}

export function assignUnits(units, shards, durations = {}) {
  const balanced = units.every(unit => Number.isFinite(durations[unit]?.durationSec) && durations[unit].durationSec > 0);
  const groups = Array.from({ length: shards }, () => []), loads = Array(shards).fill(0);
  const ordered = balanced ? units.toSorted((a, b) => durations[b].durationSec - durations[a].durationSec) : units;
  ordered.forEach((unit, index) => {
    const shard = balanced ? loads.indexOf(Math.min(...loads)) : index % shards;
    groups[shard].push(unit); loads[shard] += balanced ? durations[unit].durationSec : 0;
  });
  return { groups, loads, strategy: balanced ? 'longest-first' : 'round-robin' };
}

export function workerBatch(opts, units, history, overhead) {
  const measured = units.every(unit => Number.isFinite(history[unit]?.durationSec) && history[unit].durationSec > 0);
  const width = measured ? Math.min(opts.workers, units.length) : 1;
  const critical = Array.from({ length: width }, (_, index) => {
    if (!measured) return Math.min(86400, opts.timeout * 60);
    const { groups } = assignUnits(units, index + 1, history);
    return Math.min(86400, Math.max(...groups.map(group => group.reduce((sum, unit) => sum + history[unit].durationSec, 0))));
  });
  return { critical, target: opts.targetSeconds ?? opts.timeout * 60, overhead, isolated: Boolean(opts.workerTrees),
    estimate: measured ? 'measured' : 'missing-unit-timing' };
}

export function planShards(requested, freeSlots, units, history = {}, commandKey) {
  const duration = units?.every(unit => history.units?.[unit]?.durationSec > 0)
    ? units.reduce((total, unit) => total + history.units[unit].durationSec, 0) : history.commands?.[commandKey]?.durationSec;
  let count = requested;
  if (requested === 'auto') {
    if (!freeSlots) throw Error('no free eligible slots for --shards auto; explicit N can queue');
    count = Math.min(64, freeSlots, units?.length || 64, Number.isFinite(duration) ? Math.max(1, Math.floor(duration / 120)) : 1);
    // Average time alone is insufficient when one long unit dominates.
    while (units && count > 1) {
      const plan = assignUnits(units, count, history.units);
      if (plan.strategy !== 'longest-first' || Math.min(...plan.loads) >= 120) break;
      count--;
    }
  }
  if (units && count > units.length) throw Error('--shards exceeds the number of units');
  return { count, expectedDurationSec: Number.isFinite(duration) ? duration : null,
    ...(units ? assignUnits(units, count, history.units) : { groups: Array.from({ length: count }, () => null), strategy: 'command' }) };
}

// Output is line-buffered so assignments split across SSH chunks are still masked.
function lineSink(write, values = [], intercept, strictOutput = true, initialPrivateBlock = false) {
  let pending = '', dropping = false;
  const redact = line => {
    for (const value of values) line = line.replaceAll(value, '[MASKED]');
    line = maskLogText(line).text;
    // Only the fixed counter line is safe to show; never exempt free-form warnings.
    if (/^\[cleanup-ineffective\] live-workspace=\d+ private-state=\d+ special-entry=\d+ other=\d+$/.test(line)) return line;
    if (strictOutput && (sensitive.test(line) || /ACCESS|SCRECT|KEY(?!ALIAS)|PASS|PWD|AUTH|NEXUS|MAGIC|PRIVATE/i.test(line)) && /[=:]|bearer\s/i.test(line)) return '[MASKED sensitive output]';
    return line.replace(/\bAKIA[A-Z0-9]{16}\b/g, '[MASKED access key]');
  };
  const stream = privateKeyBlockStream(text => {
      pending += text;
      let index;
      while ((index = pending.indexOf('\n')) !== -1) {
        const line = pending.slice(0, index); pending = pending.slice(index + 1);
        if (!dropping && !intercept?.(line)) write(`${redact(line)}\n`);
        dropping = false;
      }
      if (pending.length > 1024 * 1024) { if (!dropping) write('[suppressed oversized output line]\n'); pending = ''; dropping = true; }
  }, { initialActive: initialPrivateBlock });
  return {
    push(chunk) { stream.push(chunk); },
    end() { stream.end(); if (pending && !dropping) write(redact(pending)); },
    get privateBlockOpen() { return stream.active; },
  };
}

function ownChild(child) {
  const pid = child.pid;
  let active = true;
  child.once('exit', () => { active = false; });
  child.once('error', () => { if (!child.pid) active = false; });
  // The ChildProcess handle is the per-spawn identity. Never reopen it by PID.
  return sig => active && pid > 0 && child.pid === pid && child.exitCode === null
    && child.signalCode === null && child.kill(sig);
}

export function execute(file, args, { input, inputFile, outputFile, outputScope, appendOutput = false, onBytes, onStderrLine, onStdoutLine, onOutput, timeout = 60000, killGrace = 30000, state, abortSignal, cancellable = true, rawCapture = !onOutput && !outputFile, interceptStderr, interceptStdout, env = process.env, strictOutput = true, deferOutputEnd = false } = {}) {
  if (outputFile) assertMaskTarget(outputFile, { scope: outputScope });
  return new Promise(resolve => {
    // Mini2 uses this too. Normalize the local child env, not the remote payload.
    const child = spawn(file, args, { stdio: ['pipe', 'pipe', 'pipe'], env: withHomebrewEnv(env) });
    let stdout = '', stderr = '', stdoutBytes = 0, stdinBytes = 0, timedOut = false, spawnError, sinkFailed = false;
    const sink = outputFile ? fs.createWriteStream(outputFile, { mode: 0o600, flags: fs.constants.O_WRONLY | fs.constants.O_CREAT
      | fs.constants.O_NOFOLLOW | (appendOutput ? fs.constants.O_APPEND : fs.constants.O_TRUNC) }) : null;
    const rawDecoder = new StringDecoder('utf8');
    const out = lineSink(text => { if (!rawCapture) stdout = (stdout + text).slice(-2 * 1024 * 1024); onOutput?.(text, 'stdout'); }, state?.values, line => {
      const duration = onStdoutLine?.(line);
      if (Number.isFinite(duration) && duration > 0) resetTimeout(duration);
      return interceptStdout?.(line);
    }, strictOutput);
    let timer;
    const resetTimeout = duration => { clearTimeout(timer); timer = setTimeout(() => { timedOut = true; stop(); }, duration); };
    const err = lineSink(text => {
      stderr = (stderr + text).slice(-2 * 1024 * 1024); onOutput?.(text, 'stderr');
      const duration = onStderrLine?.(text);
      if (Number.isFinite(duration) && duration > 0) resetTimeout(duration);
    }, state?.values, interceptStderr, strictOutput);
    const signalChild = ownChild(child);
    if (state && cancellable) state.children.add(signalChild);
    let killTimer;
    const stop = () => { signalChild('SIGTERM'); killTimer ??= setTimeout(() => signalChild('SIGKILL'), killGrace); };
    sink?.on('error', error => { sinkFailed = true; spawnError = `output file ${error.code || 'write failure'}`; child.stdout.resume(); stop(); });
    sink?.on('drain', () => child.stdout.resume());
    resetTimeout(timeout);
    let source;
    const abort = () => { source?.destroy(); stop(); };
    child.stdin.on('error', () => {});
    child.stdout.on('data', chunk => {
      stdoutBytes += chunk.length;
      const duration = onBytes?.(chunk.length);
      if (Number.isFinite(duration) && duration > 0) resetTimeout(duration);
      if (sink) { if (!sinkFailed && !sink.write(chunk)) child.stdout.pause(); }
      else if (rawCapture) {
        stdout += rawDecoder.write(chunk);
        if (onOutput) out.push(chunk);
        if (stdout.length > 64 * 1024 * 1024) { spawnError = 'capture limit exceeded'; stop(); }
      } else out.push(chunk);
    });
    child.stderr.on('data', chunk => err.push(chunk));
    child.on('error', error => { spawnError = error.code || 'spawn failed'; });
    child.on('close', async (code, signal) => {
      clearTimeout(timer); clearTimeout(killTimer); source?.destroy();
      abortSignal?.removeEventListener('abort', abort);
      state?.children.delete(signalChild);
      const resumeOutput = deferOutputEnd && code === 255 && !spawnError && !timedOut;
      if (!resumeOutput) out.end(); err.end();
      if (rawCapture) stdout += rawDecoder.end();
      if (sink && !sinkFailed) await new Promise(done => { sink.once('error', done); sink.end(done); });
      resolve({ code: spawnError ? 1 : timedOut ? 124 : code ?? (signal === 'SIGTERM' ? 143 : 1), stdout, stdoutBytes, stdinBytes,
        ...(resumeOutput ? { stdoutSink: out } : {}), stdoutPrivateBlockOpen: out.privateBlockOpen,
        stderr: stderr || spawnError || '', error: spawnError, signal, timedOut });
    });
    if (inputFile) { source = fs.createReadStream(inputFile); source.on('data', chunk => { stdinBytes += chunk.length; }); source.on('error', error => { spawnError = `input file ${error.code || 'read failure'}`; stop(); }); source.pipe(child.stdin); }
    else { stdinBytes = input ? Buffer.byteLength(input) : 0; child.stdin.end(input); }
    if (abortSignal?.aborted) abort();
    else abortSignal?.addEventListener('abort', abort, { once: true });
    if (state?.cancel && cancellable) stop();
  });
}

function executeRes(args, options) {
  // Local res diagnostics still get value masking, but keep their surrounding text.
  const operation = () => execute(runnerRes(), args, { ...options, env: { ...process.env, RES_DIR: sharedDir(), ...options?.env }, strictOutput: false });
  return options?.state?.currentAttemptTiming?.measure('res.' + args[0], operation) || operation();
}

function checked(result, label) {
  if (result.code) throw Object.assign(Error(`${label} failed (${result.code})${result.stderr ? `: ${result.stderr.trim()}` : ''}`),
    { code: result.code, infraFailure: result.infraFailure, signal: result.signal, timedOut: result.timedOut });
  return result.stdout;
}

// The remote shell gets a whole command as one argument, and Linux allows 131,072
// bytes for one argument (MAX_ARG_STRLEN). A command can also carry another one
// (a unit list inside `run`), and the caller adds a marker or exports. Above the
// first limit, send the script and its data compressed.
const packCommandBytes = 96 * 1024, maxCommandBytes = 126 * 1024;
const unpackPython = 'import sys,json,base64,zlib; _p=json.loads(zlib.decompress(base64.b64decode(sys.argv[1]))); sys.argv[1]=_p[1]; exec(compile(_p[0],"<string>","exec"))';
export function remoteCommand(operation, python, data) {
  const encoded = Buffer.from(JSON.stringify(data)).toString('base64');
  const plain = `# devbox-run:${operation}\npython3 -c ${quote(python)} ${quote(encoded)}`;
  if (Buffer.byteLength(plain) <= packCommandBytes) return plain;
  const packed = `# devbox-run:${operation}\npython3 -c ${quote(unpackPython)} ${quote(deflateSync(JSON.stringify([python, encoded]), { level: 9 }).toString('base64'))}`;
  const bytes = Buffer.byteLength(packed);
  if (bytes > maxCommandBytes) throw Error(`the ${operation} command is too long for the remote shell: ${bytes} bytes after compression, limit ${maxCommandBytes}; put a long command or unit list in a file`);
  return packed;
}
const pythonHeader = 'import os, sys, json, base64, pathlib, time, signal\n# Source-only worktrees: never run git-lfs smudge (the bare store has no remote; boxes differ in global git-lfs setup).\nimport shutil as _sh\n_lfs=[("filter.lfs.smudge","git-lfs smudge --skip -- %f"),("filter.lfs.process","git-lfs filter-process --skip")] if _sh.which("git-lfs") else []\n_lfs.append(("filter.lfs.required","false"))\n_lfs.append(("core.hooksPath","/dev/null"))  # runner checkouts never run repo hooks (e.g. git-lfs post-checkout)\nos.environ.update({"GIT_LFS_SKIP_SMUDGE":"1","GIT_CONFIG_COUNT":str(len(_lfs))})\nif not _sh.which("git-lfs"): os.environ.update({"GIT_CONFIG_GLOBAL":"/dev/null","GIT_CONFIG_NOSYSTEM":"1"})  # no git-lfs: drop any global/system lfs driver; undefined filters are no-ops\nfor _i,(_k,_v) in enumerate(_lfs): os.environ["GIT_CONFIG_KEY_%d"%_i]=_k; os.environ["GIT_CONFIG_VALUE_%d"%_i]=_v\nd=json.loads(base64.b64decode(sys.argv[1]))\n';

const remoteRunIdentity = `ctl=pathlib.Path(d['control'])
run_id=ctl.name
def read_own(file):
    record=json.loads(file.read_text())
    if record.get('run')!=run_id: sys.exit(70)
    return record
def alive(record):
    try:
        fields=pathlib.Path('/proc/'+str(record['pid'])+'/stat').read_text().rsplit(')',1)[1].split()
        return fields[0]!='Z' and fields[19]==record['start']
    except FileNotFoundError: return False
def group_gone():
    file=ctl/'group.json'
    if not file.exists(): return True
    group=read_own(file); pgid=group['pid']
    current=pathlib.Path('/proc/'+str(pgid)+'/stat')
    try:
        if current.read_text().rsplit(')',1)[1].split()[19]!=group['start']: return True
    except FileNotFoundError: pass
    try: os.killpg(pgid,0); return False
    except ProcessLookupError: return True
`;

const inputsDiskPython = devboxDiskPython + `
def check_inputs_disk(required=0):
    mount=d.get('inputsMount')
    if not mount: return {}
    disk=probe_inputs_disk(d['root'],mount)
    if not valid_inputs_disk(disk,d['root'],mount):
        print('DEVBOX_INPUTS_MOUNT_UNAVAILABLE',file=sys.stderr,flush=True); sys.exit(72)
    if disk['inputsFreeGiB']-required<=employee_disk_reserve_gib(disk['inputsTotalGiB']):
        print('${employeeDiskMarker}',file=sys.stderr,flush=True); sys.exit(${employeeDiskExit})
    return disk
`;

const inputMapPython = `inputs_disk=check_inputs_disk()
ctl=pathlib.Path(d['control']); ctl.mkdir(parents=True,exist_ok=True)
disk=os.statvfs(d['root'])
if disk.f_bavail*disk.f_frsize<53*1073741824: sys.exit(72)
if 'records' in globals():
    for name,p in list(d['paths'].items()):
        record=next((r for r in records if r['path']==p),None)
        if record and not record['present']: d['paths'][name]=d['defaultPaths'][name]
file=ctl/'inputs.json'; temporary=ctl/'inputs.tmp'
temporary.write_text(json.dumps(d['paths'])); temporary.replace(file)
`;

export const runDataCleanupPython = `import re, stat as data_stat, subprocess
# Inspect identity, cwd and fd link names only; never argv, environment or fd contents.
def process_exists(process):
    try: process.lstat(); return True
    except (FileNotFoundError,ProcessLookupError): return False
    except OSError: return True # Inaccessibility cannot prove that a PID is dead.

def probe_link(link):
    target=os.readlink(link)
    if target.endswith(' (deleted)'): target=target[:-10]
    return pathlib.Path(target).resolve() if target.startswith('/') else None

def process_snapshot(proc_root,probe):
    # Path.glob hides directory PermissionError. Explicit enumeration must fail closed.
    try: inventory=list(proc_root.iterdir())
    except OSError as error:
        probe['inventoryErrors']+=1
        raise RuntimeError('process inventory unreadable ('+type(error).__name__+')')
    rows=[]
    for process in inventory:
        if not process.name.isdigit(): continue
        if proc_root==pathlib.Path('/proc') and process.name==str(os.getpid()): continue
        probe['scanned']+=1
        fields=None; errors=[]; comm='(unknown)'
        try:
            identity,tail=(process/'stat').read_bytes().rsplit(b')',1)
            comm=identity.partition(b'(')[2].decode('utf-8','replace')
            fields=tail.decode('ascii').split()
            if fields[0]=='Z': probe['zombiesIgnored']+=1; continue
            if int(fields[6]) & 0x00200000: continue # Kernel threads are not app workspace users.
        except (FileNotFoundError,ProcessLookupError):
            if not process_exists(process): continue
            probe['statErrors']+=1; errors.append('stat unavailable')
        except (OSError,ValueError,IndexError) as error:
            probe['statErrors']+=1; errors.append('stat unreadable ('+type(error).__name__+')')
        probe['eligible']+=1
        # A non-dumpable process can have root-owned /proc entries even for our UID.
        # Read the effective UID in status, keeping identity for receipt matching.
        try:
            uid_line=next(line for line in (process/'status').read_bytes().splitlines() if line.startswith(b'Uid:'))
            uid=int(uid_line.split()[2])
        except (OSError,StopIteration,ValueError,IndexError):
            if not process_exists(process): continue
            uid=None # Unknown ownership does not qualify for either exclusion.
        row={'pid':process.name,'fields':fields,'cwd':None,'cwdReadable':False,'paths':[],'errors':errors}
        if uid is not None and uid!=os.geteuid():
            probe['ignoredOtherUid']+=1
            row['ignored']=True
            rows.append(row); continue
        cwd=None; cwd_readable=False; cwd_hidden=False; paths=[]
        try: cwd=probe_link(process/'cwd'); cwd_readable=cwd is not None
        except (OSError,ValueError,RuntimeError) as error:
            if not process_exists(process): continue
            probe['cwdErrors']+=1
            cwd_hidden=uid==os.geteuid() and isinstance(error,PermissionError)
            if not cwd_hidden: errors.append('cwd unreadable ('+type(error).__name__+')')
            cwd_missing=isinstance(error,(FileNotFoundError,ProcessLookupError))
        else: cwd_missing=cwd is None
        fd_readable=False; fd_denied=False
        try:
            descriptors=list((process/'fd').iterdir()); fd_readable=not descriptors
        except OSError as error:
            if not process_exists(process): continue
            descriptors=[]; fd_denied=True; probe['fdErrors']+=1; errors.append('fd inventory unreadable ('+type(error).__name__+')')
        for descriptor in descriptors:
            try:
                target=probe_link(descriptor); fd_readable=True
                if target is not None: paths.append(target)
            except (FileNotFoundError,ProcessLookupError): continue # A closed descriptor no longer holds a file.
            except (OSError,ValueError,RuntimeError) as error:
                fd_denied=True; probe['fdErrors']+=1; errors.append('fd link unreadable ('+type(error).__name__+')')
        if uid==os.geteuid() and (cwd_hidden or cwd_missing) and fd_denied and not fd_readable:
            probe['ignoredUnreadableOwn']+=1
            names=probe['ignoredUnreadableOwnComms']; names[comm]=names.get(comm,0)+1
            row['ignored']=True
        row.update(cwd=cwd,cwdReadable=cwd_readable,paths=paths)
        rows.append(row)
    return rows

def group_records(root,probe):
    try: controls=list((root/'runs').iterdir())
    except FileNotFoundError: return []
    except OSError as error:
        probe['receiptInventoryErrors']+=1
        raise RuntimeError('receipt inventory unreadable ('+type(error).__name__+')')
    records=[]
    for ctl in controls:
        if not re.fullmatch(r'[0-9a-f-]{36}',ctl.name) or ctl.is_symlink(): continue
        file=ctl/'group.json'
        try:
            info=file.lstat()
            if data_stat.S_ISLNK(info.st_mode): raise ValueError('receipt symlink')
            record=json.loads(file.read_text())
            if not isinstance(record,dict): record={}
        except FileNotFoundError: continue # The process scan covers the publication window.
        except (OSError,ValueError): probe['receiptErrors']+=1; record={}
        value=record.get('workspace'); scope=None
        if isinstance(value,str) and pathlib.Path(value).is_absolute():
            try: scope=pathlib.Path(value).resolve()
            except (OSError,ValueError,RuntimeError): pass
        records.append({'pid':record.get('pid'),'start':record.get('start'),'scope':scope,'scopeUnknown':scope is None})
    return records

def workspace_process_live(workspace,root,rows,records,probe):
    def inside(target,base): return target is not None and (target==base or target.is_relative_to(base))
    roots={root.resolve()}
    # Numbered workspace layout also identifies another workspace's affiliation,
    # including a registered secondary tree represented by a receipt.
    for target in [workspace]+[record['scope'] for record in records if record['scope'] is not None]:
        parts=target.parts
        for i,part in enumerate(parts):
            if part=='wt' and len(parts)>=i+4 and parts[i+2].startswith('id-') and re.fullmatch(r'devbox-cn-(?:[0-9]+|light(?:-[0-9]+)?|[A-Za-z0-9][A-Za-z0-9_.-]*-[1-9][0-9]*)',parts[i+3]):
                roots.add(pathlib.Path(*parts[:i])); break
    def affiliation(target):
        if inside(target,workspace): return workspace
        if target is None: return None
        for base in roots:
            try: parts=target.relative_to(base/'wt').parts
            except ValueError: continue
            if len(parts)>=3 and parts[1].startswith('id-') and re.fullmatch(r'devbox-cn-(?:[0-9]+|light(?:-[0-9]+)?|[A-Za-z0-9][A-Za-z0-9_.-]*-[1-9][0-9]*)',parts[2]):
                return base/'wt'/pathlib.Path(*parts[:3])
        return None
    table={row['pid']:row for row in rows}; holds=False; warnings=[]
    for row in rows:
        # Cwd and open-file positives are established before any receipt identity exclusion.
        direct=inside(row['cwd'],workspace) or any(inside(target,workspace) for target in row['paths'])
        scopes=[]; record_unknown=False
        fields=row['fields']; pgid=None
        try: pgid=int(fields[2])
        except (TypeError,ValueError,IndexError): pass
        for record in records:
            pid=record['pid']
            if type(pid) is int and pid>0:
                if str(pid)!=row['pid'] and pid!=pgid: continue
                leader=table.get(str(pid)); observed=None
                try: observed=leader['fields'][19]
                except (TypeError,IndexError): pass
                start=record['start']
                if isinstance(start,str) and re.fullmatch(r'[0-9]+',start) and isinstance(observed,str) and re.fullmatch(r'[0-9]+',observed) and int(start)!=int(observed): continue
            elif record['scope'] is None: continue
            if record['scope'] is not None: scopes.append(record['scope'])
            else: record_unknown=True
        recorded=any(inside(scope,workspace) for scope in scopes)
        holds=holds or direct or recorded
        if row.get('ignored') and not record_unknown: continue
        errors=row['errors'] or (['ambiguous live receipt'] if row.get('ignored') else [])
        if not errors: continue
        affiliations={value for value in [affiliation(row['cwd'])]+[affiliation(scope) for scope in scopes] if value is not None}
        reason=', '.join(sorted(set(errors)))
        if workspace in affiliations or recorded or direct:
            probe['uncertaintyHere']+=1; holds=True
            warnings.append('workspace process evidence unreadable: '+reason)
        elif affiliations:
            probe['uncertaintyElsewhere']+=1
        elif row['cwdReadable'] and not record_unknown:
            # Readable cwd and recorded directories outside every workspace scope
            # make an inaccessible descriptor unrelated to this collector.
            probe['uncertaintyUnrelatedIgnored']+=1
        else:
            probe['uncertaintyUnattributed']+=1; holds=True
            warnings.append('unattributed process evidence unreadable: '+reason)
    if warnings: raise RuntimeError('; '.join(sorted(set(warnings))))
    return holds

def data_group_live(root,workspace,proc_root=pathlib.Path('/proc'),probe=None):
    if probe is None: probe={}
    for name in ['scanned','eligible','ignoredOtherUid','ignoredUnreadableOwn','inventoryErrors','receiptInventoryErrors','receiptErrors','zombiesIgnored','statErrors','cwdErrors','fdErrors','uncertaintyHere','uncertaintyElsewhere','uncertaintyUnrelatedIgnored','uncertaintyUnattributed']: probe.setdefault(name,0)
    probe.setdefault('ignoredUnreadableOwnComms',{})
    workspace=workspace.resolve()
    rows=process_snapshot(proc_root,probe)
    records=group_records(root,probe)
    return workspace_process_live(workspace,root,rows,records,probe)

def docker_socket_present():
    sockets=[pathlib.Path('/var/run/docker.sock')]
    endpoint=os.environ.get('DOCKER_HOST','')
    if endpoint.startswith('unix://'): sockets.append(pathlib.Path(endpoint[7:]))
    runtime=os.environ.get('XDG_RUNTIME_DIR')
    if runtime: sockets.append(pathlib.Path(runtime)/'docker.sock')
    return any(socket.is_socket() for socket in sockets)

def docker_workspace_live(workspace):
    def query(*args):
        return subprocess.check_output(['docker',*args],timeout=5,stderr=subprocess.DEVNULL)
    try:
        ids=query('ps','-q').decode('ascii').split()
        if ids:
            # Emit only JSON-escaped source paths, including names with spaces/newlines.
            sources=query('inspect','--type','container','--format','{{range .Mounts}}{{json .Source}}{{println}}{{end}}',*ids)
            for line in sources.splitlines():
                if not line.strip(): continue
                source=pathlib.Path(json.loads(line))
                if source.is_absolute():
                    mount=source.resolve()
                    if mount.is_relative_to(workspace) or workspace.is_relative_to(mount): return True
    except (OSError,subprocess.SubprocessError,ValueError,TypeError,RuntimeError):
        if docker_socket_present(): raise RuntimeError('docker-unqueryable')
    return False

DATA_CLEANUP_REASONS=('live-workspace','private-state','special-entry','other')


def quarantine_browser_data(d,root,tree_root,workspace,data_fd):
    import uuid
    original=os.stat('vak-web-runs',dir_fd=data_fd,follow_symlinks=False)
    key=str(uuid.uuid4())
    primary=root.resolve()/'archive-quarantine'
    staging=tree_root/'archive-quarantine'
    for parent in {primary,staging}:
        parent.mkdir(mode=0o700,exist_ok=True)
        parent_info=parent.lstat()
        if not data_stat.S_ISDIR(parent_info.st_mode) or parent_info.st_uid!=os.getuid() or parent_info.st_mode&0o077:
            raise RuntimeError('unsafe archive quarantine parent')
    record=primary/key; target=staging/key
    record.mkdir(mode=0o700)
    if target!=record: target.mkdir(mode=0o700)
    owner=d.get('previousOwner') or {}
    project=workspace.parts[-3]
    run=owner.get('runId')
    if not isinstance(run,str) or not re.fullmatch(r'[0-9a-f-]{36}',run) or not str(owner.get('job') or '').startswith(project+'/'):
        run=None
    receipt={'version':1,'id':key,'ownerProject':project,'ownerRun':run,'slot':d['slot'],
             'workspace':str(workspace.resolve()),'treeRoot':str(tree_root),'sourceDevice':original.st_dev,'sourceInode':original.st_ino}
    def flush(directory):
        fd=os.open(directory,os.O_RDONLY|os.O_DIRECTORY|os.O_NOFOLLOW)
        try: os.fsync(fd)
        finally: os.close(fd)
    with (record/'source.json').open('x') as f:
        json.dump(receipt,f)
        f.flush(); os.fsync(f.fileno())
    for parent in {primary,staging,record,target}: flush(parent)
    if not os.path.samestat(original,os.stat('vak-web-runs',dir_fd=data_fd,follow_symlinks=False)):
        raise RuntimeError('browser evidence changed before quarantine')
    os.rename('vak-web-runs',target/'payload',src_dir_fd=data_fd)
    os.fsync(data_fd); flush(target)
    return {'id':key,'ownerProject':project,'ownerRun':run}

class DataCleanupRefusal(RuntimeError):
    def __init__(self,reason,message):
        super().__init__(message)
        self.reason=reason

def cleanup_run_data(d,proc_root=pathlib.Path('/proc')):
    result={'entries':[],'bytes':0,'warnings':[],'warningCounts':dict.fromkeys(DATA_CLEANUP_REASONS,0),'processProbe':{}}
    def warn(error,prefix=''):
        reason=error.reason if isinstance(error,DataCleanupRefusal) else 'other'
        result['warningCounts'][reason]+=1
        result['warnings'].append(prefix+str(error))
    if d.get('env',{}).get('DEVBOX_KEEP_RUN_DATA')=='1':
        return {**result,'skipped':'DEVBOX_KEEP_RUN_DATA=1'}
    data_fd=None
    try:
        root=pathlib.Path(d['root']); workspace=pathlib.Path(d['workspace']); slot=d['slot']
        # Control records always live on the primary. Placement may put the slot on an extra root.
        control=pathlib.Path(d['control'])
        if (control.parent!=root/'runs' or not re.fullmatch(r'[0-9a-f-]{36}',control.name)
                or control.is_symlink() or control.resolve()!=root.resolve()/'runs'/control.name): raise RuntimeError('data cleanup control outside runner scope')
        parts=workspace.parts[-4:]
        if (not workspace.is_absolute() or len(workspace.parents)<4 or parts[0]!='wt' or not parts[2].startswith('id-')
                or parts[3]!=slot or not re.fullmatch(r'devbox-cn-(?:[0-9]+|light(?:-[0-9]+)?|[A-Za-z0-9][A-Za-z0-9_.-]*-[1-9][0-9]*)',slot)):
            raise RuntimeError('data cleanup workspace outside slot scope')
        tree_root=workspace.parents[3]
        extras=(d.get('treeConfig') or {}).get('extraRoots',[])
        canonical_root=tree_root.resolve()
        if tree_root not in (root,root.resolve()) and (not isinstance(extras,list) or str(tree_root) not in extras
                or tree_root==pathlib.Path('/') or tree_root!=canonical_root):
            raise RuntimeError('data cleanup workspace outside registered slot scope')
        if workspace.resolve()!=canonical_root.joinpath(*parts): raise RuntimeError('data cleanup workspace outside slot scope')
        data=workspace/'.data'
        if data.is_symlink(): raise RuntimeError('data directory symlink refused')
        if not data.exists(): return result
        base=data.resolve(strict=True)
        if base!=workspace.resolve()/'.data': raise RuntimeError('data directory outside slot scope')
        data_fd=os.open(data,os.O_RDONLY|os.O_DIRECTORY|os.O_NOFOLLOW)
        current=[value for value in [d.get('runId'),pathlib.Path(d['control']).name] if value]
        protected=set(); keep_all=False
        for record in retained_inventory(root):
            if record.get('slot')!=slot or record['expiresAt']<=time.time(): continue
            if record.get('workspace') and pathlib.Path(record['workspace']).resolve()!=workspace.resolve(): continue
            entries=record.get('dataEntries',[])
            if not isinstance(entries,list) or not all(isinstance(name,str) and name not in ('','.','..') and '/' not in name for name in entries): raise RuntimeError('invalid retained data entries')
            protected.update(entries)
            ctl=artifact_control(root,record['run']); manifest=ctl/'artifact-manifest.json'
            if manifest.is_symlink(): raise RuntimeError('artifact manifest symlink')
            if manifest.is_file():
                receipt=json.loads(manifest.read_text())
                for item in receipt.get('artifacts',[]):
                    parts=pathlib.PurePosixPath(item['name']).parts
                    if len(parts)>1 and parts[0]=='.data': protected.add(parts[1])
            elif record.get('dataEntries') is None and (ctl/'artifact-archive.tar').exists():
                keep_all=True # Legacy archives have no list of source data entries.
        if keep_all: return {**result,'skipped':'unexpired legacy retained archive'}
        inputs=pathlib.Path(d['control'])/'inputs.json'
        if inputs.is_symlink(): raise RuntimeError('input map symlink')
        paths=list(d.get('dataInputPaths',[]))
        if (workspace/'.git').exists():
            import subprocess
            tracked=subprocess.check_output(['git','-C',str(workspace),'ls-files','-z','--','.data'],timeout=5)
            for name in tracked.decode('utf-8','surrogateescape').split('\\0'):
                parts=pathlib.PurePosixPath(name).parts
                if len(parts)>1 and parts[0]=='.data': protected.add(parts[1])
        for name in d.get('untracked',[]):
            parts=pathlib.PurePosixPath(name).parts
            if len(parts)>1 and parts[0]=='.data': protected.add(parts[1])
        if inputs.is_file(): paths+=list(json.loads(inputs.read_text()).values())
        for value in paths:
            target=pathlib.Path(value).resolve()
            if target==base: return {**result,'skipped':'declared data directory input'}
            if target.is_relative_to(base): protected.add(target.relative_to(base).parts[0])
        live=data_group_live(root,workspace.resolve(),proc_root,result['processProbe'])
        if docker_workspace_live(workspace.resolve()): raise DataCleanupRefusal('live-workspace','live container mount protects workspace')
        if live: raise DataCleanupRefusal('live-workspace','live process group or workspace user protects workspace')
        private=re.compile(r'^(?:login|sessions?|cookies?|\\.env(?:\\..*)?|\\.netrc|\\.npmrc|\\.pypirc|\\.ssh|\\.aws|\\.kube|node_modules)$|\\.(?:pem|p12|pfx|key|keystore)$',re.I)
        def inspect_entry(entry):
            belongs=False
            todo=[entry]
            while todo:
                target=todo.pop(); info=target.lstat()
                parts=target.relative_to(data).parts
                if any(private.search(part) for part in parts): raise DataCleanupRefusal('private-state','private/cache state refused')
                if not target.resolve().is_relative_to(base): raise RuntimeError('symlink escape refused')
                if any(value in part for value in current for part in parts): belongs=True
                if data_stat.S_ISDIR(info.st_mode): todo+=list(target.iterdir())
                elif not (data_stat.S_ISREG(info.st_mode) or data_stat.S_ISLNK(info.st_mode)): raise DataCleanupRefusal('special-entry','special entry refused')
            return belongs
        def remove_entry(parent,name,deleted):
            info=os.stat(name,dir_fd=parent,follow_symlinks=False)
            if data_stat.S_ISDIR(info.st_mode):
                fd=os.open(name,os.O_RDONLY|os.O_DIRECTORY|os.O_NOFOLLOW,dir_fd=parent)
                try:
                    opened=os.fstat(fd)
                    if (opened.st_dev,opened.st_ino)!=(info.st_dev,info.st_ino): raise RuntimeError('entry changed during cleanup')
                    with os.scandir(fd) as children:
                        for child in list(children): remove_entry(fd,child.name,deleted)
                finally: os.close(fd)
                latest=os.stat(name,dir_fd=parent,follow_symlinks=False)
                if (latest.st_dev,latest.st_ino)!=(info.st_dev,info.st_ino): raise RuntimeError('entry changed during cleanup')
                os.rmdir(name,dir_fd=parent); deleted['removed']+=1
            elif data_stat.S_ISREG(info.st_mode) or data_stat.S_ISLNK(info.st_mode):
                os.unlink(name,dir_fd=parent); deleted['removed']+=1
                if data_stat.S_ISREG(info.st_mode): deleted['bytes']+=info.st_size
            else: raise DataCleanupRefusal('special-entry','special entry refused')
        for entry in sorted(data.iterdir()):
            if entry.name in protected: continue
            deleted={'name':entry.name,'bytes':0,'removed':0}
            try:
                before=data.stat(); opened=os.fstat(data_fd)
                if (before.st_dev,before.st_ino)!=(opened.st_dev,opened.st_ino): raise RuntimeError('data directory changed during cleanup')
                # Keep unknown and partial browser evidence out of generic removal.
                # Atomic staging does not wait for LFS and never crosses a filesystem.
                if entry.name=='vak-web-runs':
                    result.setdefault('quarantined',[]).append(quarantine_browser_data(d,root,canonical_root,workspace,data_fd))
                    continue
                if inspect_entry(entry): continue
                remove_entry(data_fd,entry.name,deleted)
                result['entries'].append(deleted); result['bytes']+=deleted['bytes']
            except Exception as error:
                if deleted['removed']:
                    result['entries'].append({**deleted,'complete':False}); result['bytes']+=deleted['bytes']
                warn(error,entry.name+': ')
    except Exception as error: warn(error)
    finally:
        if data_fd is not None:
            try: os.close(data_fd)
            except OSError: warn('data handle close failed')
    return result

def print_data_cleanup(result):
    print('DEVBOX_DATA_CLEANUP='+json.dumps(result),flush=True)
    if result.get('bytes')==0 and result.get('warnings'):
        counts=result['warningCounts']
        print('[cleanup-ineffective] '+' '.join(f'{code}={counts[code]}' for code in DATA_CLEANUP_REASONS),flush=True)
`;

const pinnedObjectsPython = `
def require_pinned_objects(repo,commit,kind):
    env={**os.environ,'GIT_NO_LAZY_FETCH':'1','GIT_TERMINAL_PROMPT':'0'}
    missing=False
    with subprocess.Popen(['git','--git-dir='+str(repo),'-c','protocol.allow=never','rev-list','--objects','--missing=print',commit],
                          env=env,stdout=subprocess.PIPE,stderr=subprocess.DEVNULL,text=True) as graph:
        for line in graph.stdout:
            if line.startswith('?'): missing=True
        if graph.wait() or missing:
            raise ValueError(kind+' donor has incomplete pinned objects; refusing to borrow: '+commit+' in '+str(repo))
`;

const writeBackPython = fs.readFileSync(path.join(here, 'lib/devbox_write_back.py'), 'utf8') + '\n';
const unitWorkerCode = pythonHeader + fs.readFileSync(path.join(here, 'lib/devbox-unit-workers.py'), 'utf8');
const unitWorkersScript = unitWorkerCode + '\nrun(d)\n';

const devboxBootstrap = 'if [ -f "$HOME/devbox-env.sh" ]; then . "$HOME/devbox-env.sh"; else export PATH="$HOME/.local/node/bin:$HOME/.local/bin:$PATH"; fi';
const toolchainsPython = `import shutil, subprocess

def probe_toolchains():
    tools={}
    for tool in ['clang++','clang','c++']:
        try:
            result=subprocess.run(['bash','-lc',${JSON.stringify(devboxBootstrap)}+'\\n'+
                'p=$(type -P "$1") || exit 127; printf "\\\\nDEVBOX_TOOL=%s\\\\n" "$p"; exec "$p" --version',
                'devbox-toolchain-probe',tool], stdin=subprocess.DEVNULL, stdout=subprocess.PIPE,
                stderr=subprocess.DEVNULL, text=True, errors='replace', timeout=2)
            lines=result.stdout.rpartition('\\nDEVBOX_TOOL=')[2].splitlines()
            tools[tool]={'path':lines[0],'version':lines[1][:256] if len(lines)>1 and result.returncode==0 else None} if lines else None
        except (OSError,subprocess.TimeoutExpired): tools[tool]=None
    return tools
`;

export const remoteScripts = {
  ...Object.fromEntries(Object.entries(coldRemoteOps).map(([op, body]) => [op, pythonHeader + coldArchivePython + body + '\n'])),
  toolchains: pythonHeader + toolchainsPython + `tools=probe_toolchains()
receipt={'tools':tools}
if d.get('diagnostic') and not (tools['clang++'] or {}).get('version'):
    home=pathlib.Path.home()
    candidates=[home/'vak-tools'/'bin'/'clang++',home/'.local'/'bin'/'clang++']
    candidates+=list(pathlib.Path('/usr/bin').glob('clang++-*'))
    candidates+=list(pathlib.Path('/usr/lib').glob('llvm-*/bin/clang++'))
    receipt['installedCandidates']=[str(p) for p in candidates if p.is_file() and os.access(p,os.X_OK)]
    receipt['packageManager']=next((name for name in ['apt-get','dnf','yum'] if shutil.which(name)),None)
    if receipt['packageManager']=='apt-get':
        try:
            policy=subprocess.check_output(['apt-cache','policy','clang','clang-14'],text=True,timeout=3,stderr=subprocess.DEVNULL)
            receipt['aptPackage']=[line.strip() for line in policy.splitlines() if line in ('clang:', 'clang-14:') or line.strip().startswith(('Installed:', 'Candidate:'))]
        except (OSError,subprocess.SubprocessError): pass
print(json.dumps(receipt))
`,
  'upload-probe': pythonHeader + uploadProbePython,
  'cleanup-pending': pythonHeader + containerPython + cleanupEvidencePython,
  'list-retained': pythonHeader + retentionPython + `print(json.dumps(retained_inventory(d['root'])))\n`,
  'retire-artifacts': pythonHeader + retentionPython + `ctl=artifact_control(d['root'],d['receipt'])\nprint(json.dumps({'receipt':d['receipt'],'retiredBytes':retire_payload(ctl),'remainingBytes':payload_bytes(ctl)}))\n`,
  'expire-artifacts': pythonHeader + retentionPython + `print(json.dumps({'reclaimedBytes':expire_payloads(d['root'])}))\n`,
  'retained-disk': pythonHeader + retentionPython + `totals={}\nfor r in retained_inventory(d['root']):\n    if r.get('slot'): totals[r['slot']]=totals.get(r['slot'],0)+r['bytes']\nprint(json.dumps(totals))\n`,
  'input-map': pythonHeader + inputsDiskPython + inputMapPython,
  'inputs-ready': pythonHeader + inputsDiskPython + inputPython.replace('print(json.dumps(records))', '') + inputMapPython + `print(json.dumps({'records':records,'free':disk.f_bavail*disk.f_frsize,'map':str(file),**inputs_disk}))\n`,
  inputs: pythonHeader + inputsDiskPython + inputPython,
  'input-exists': pythonHeader + inputsDiskPython + inputPython.slice(0, inputPython.indexOf('records=[]')) + `print(json.dumps([{'name':item['name'],'path':item['path'],'exists':safe(item['path']).exists()} for item in d['inputs']]))\n`,
  seed: pythonHeader + inputsDiskPython + seedPython,
  metrics: pythonHeader + devboxDiskPython + `load1,load5=map(float,pathlib.Path('/proc/loadavg').read_text().split()[:2])
mem=next(int(line.split()[1])/1048576 for line in pathlib.Path('/proc/meminfo').read_text().splitlines() if line.startswith('MemAvailable:'))
root=d.get('root')
if root is None:
    # Periodic sampling does not provision a workspace or run a separate root probe.
    data=pathlib.Path('/data00')
    candidates=[data/'home'/d['user']/'devbox-run',data/d['user']/'devbox-run',pathlib.Path.home()/'devbox-run']
    root=next((candidate for candidate in candidates if candidate.is_dir()),None)
    if root is None: raise RuntimeError('no existing workspace root')
disk=os.statvfs(root)
io={'io_some_avg10':None,'io_some_avg60':None,'io_full_avg10':None}
try:
    for line in pathlib.Path('/proc/pressure/io').read_text().splitlines():
        fields=line.split()
        if not fields: continue
        for field in fields[1:]:
            name,sep,value=field.partition('=')
            metric='io_'+fields[0]+'_'+name
            if sep and metric in io:
                reading=float(value)
                if 0 <= reading <= 100: io[metric]=reading
except (OSError,ValueError): pass
print(json.dumps({'cores':os.cpu_count(),'load1':load1,'load5':load5,'memAvailableGiB':mem,'freeGiB':disk.f_bavail*disk.f_frsize/1073741824,'diskTotalGiB':disk.f_blocks*disk.f_frsize/1073741824,**probe_inputs_disk(root,d.get('inputsMount')),**io}))
`,
  probe: pythonHeader + devboxDiskPython + `import subprocess, datetime, tempfile
data=pathlib.Path('/data00'); home=pathlib.Path(os.path.expanduser('~'))
candidates=[pathlib.Path(d['root'])] if d.get('root') else ([data/'home'/d['user']/'devbox-run',data/d['user']/'devbox-run'] if data.is_dir() else [])+[home/'devbox-run']
root=None
for candidate in candidates:
    try:
        candidate.mkdir(parents=True,exist_ok=True)
        with tempfile.TemporaryFile(dir=candidate): pass
        root=d.get('root') or str(candidate); break
    except OSError: continue
if root is None: raise RuntimeError('no writable workspace root')
v=os.statvfs(root)
mount=subprocess.check_output(['df','-P',root],text=True).splitlines()[-1].split()[-1]
mem=next(int(x.split()[1])/1048576 for x in pathlib.Path('/proc/meminfo').read_text().splitlines() if x.startswith('MemTotal:'))
print(json.dumps({'root':root,'user':d['user'],'os':os.uname().sysname.lower(),'arch':os.uname().machine,'fs':mount,'freeGiB':v.f_bavail*v.f_frsize/1073741824,'totalGiB':v.f_blocks*v.f_frsize/1073741824,'cores':os.cpu_count(),'memGiB':mem,'probedAt':datetime.datetime.now(datetime.timezone.utc).isoformat(),**probe_inputs_disk(root,d.get('inputsMount'))}))
`,
  store: pythonHeader + `import subprocess, fcntl, re
root=pathlib.Path(d['root']); key=d['key']; parent=root/'repos'/d['project']
index=root/'store-index'; index.mkdir(exist_ok=True); record=index/key
with open(str(record)+'.lock','a') as lock:
    fcntl.flock(lock,fcntl.LOCK_EX)
    if record.exists():
        name=record.read_text()
    else:
        name=key
        # Old stores had no identity field. Adopt only in the explicit project
        # namespace and only with a matching commit, keeping all worktree links.
        if parent.is_dir() and d['legacy']:
            candidates=sorted(parent.iterdir(), key=lambda p: (p.name!=d['legacy'],p.name))
            for repo in candidates:
                if repo.name.startswith('id-') or repo.is_symlink() or not (repo/'HEAD').is_file(): continue
                probe=subprocess.run(['git','--git-dir='+str(repo),'cat-file','--batch-check=%(objecttype)'],
                                     input='\\n'.join(d['anchors'])+'\\n',text=True,capture_output=True,check=True)
                if 'commit' in probe.stdout.splitlines():
                    name=repo.name; break
        tmp=record.with_suffix('.tmp'); tmp.write_text(name); tmp.replace(record)
    if not re.fullmatch(r'[A-Za-z0-9_.-]+',name) or name in ('.','..'): raise ValueError('invalid store name')
    print(name)
`,
  // Which repositories have used this project's store, read from its slot receipts: {origin: [root commits]}.
  'store-origins': pythonHeader + 'import subprocess\n' + slotScopePython + `
root=pathlib.Path(d['root']); record=root/'store-index'/d['key']; found={}
name=record.read_text() if record.is_file() else d['key']
if not name or '/' in name or name in ('.','..'): raise ValueError('invalid store index')
for tree in [root,*map(pathlib.Path,(d.get('treeConfig') or {}).get('extraRoots',[]))]:
    for meta in (tree/'wt'/d['project']/name).glob('*/.devbox-run.json'):
        if meta.is_symlink(): continue
        try: old=json.loads(meta.read_text())
        except ValueError: continue # A preparation is writing it now.
        origin=old.get('origin')
        if not origin or found.get(origin): continue
        found[origin]=[]
        try: rows=slot_git(meta.parent,'log','--max-parents=0','--format=%H %s',slot_last_commit(meta.parent,old),'--').decode(errors='replace').splitlines()
        except subprocess.CalledProcessError: continue
        # The snapshot of a shallow or partial clone has no history.
        found[origin]=[row.split()[0] for row in rows if ' devbox snapshot of ' not in row]
print(json.dumps(found))
`,
  submodule: pythonHeader + 'import subprocess\n' + pinnedObjectsPython + slotHygienePython + `
ws,repo=slot_paths(d); parent=ws; gd=slot_gitdir(ws,repo)
for ancestor in d.get('ancestors',[]):
    parent=slot_child(parent,ancestor); gd=slot_gitdir(parent,repo,gd)
if parent!=ws/d['parent']: raise ValueError('unverified submodule parent: '+str(ws/d['parent']))
rel=d['relative']; store=d['repository']; child=slot_child(parent,rel)
if (child/'.git').exists(): slot_gitdir(child,repo,gd)
env={**os.environ,'GIT_ALLOW_PROTOCOL':'file','GIT_TERMINAL_PROMPT':'0','GIT_NO_LAZY_FETCH':'1'}
def git(args):
    return subprocess.check_output(['git','-C',str(parent),*args],env=env)
name=d['name']
if git(['config','--file','.gitmodules','--get','submodule.'+name+'.path']).decode().rstrip('\\n')!=rel: raise ValueError('submodule mapping differs from pin')
pin=d['commit']+'^{commit}'
def has_pin(args):
    return subprocess.run(['git',*args,'cat-file','-e',pin],env=env,
                          stdout=subprocess.DEVNULL,stderr=subprocess.DEVNULL).returncode==0
if not has_pin(['--git-dir='+store]):
    raise ValueError('submodule store missing pin: '+d['commit']+' in '+store)
# A commit header alone does not make a reference donor complete. Do not let
# an incomplete/partial store supply alternates to a newly initialized clone.
require_pinned_objects(store,d['commit'],'submodule reference')
# --reference only affects new clones. Legacy slot clones can still borrow
# from an older store, so import the exact pin locally without changing config.
child=parent/rel
if (child/'.git').exists() and not has_pin(['-C',str(child)]):
    try:
        git(['-C',rel,'-c','gc.auto=0','fetch','--no-tags','--no-recurse-submodules',
             '--no-write-fetch-head',store,d['commit']+':refs/devbox-run/'+d['commit']])
    except subprocess.CalledProcessError as error:
        raise RuntimeError('submodule slot pin import failed: '+d['commit']+' from '+store+' into '+str(child)) from error
    if not has_pin(['-C',str(child)]):
        raise ValueError('submodule slot missing imported pin: '+d['commit']+' in '+str(child))
# Explicitly walk one level at a time so every nested clone has a local URL.
force=['--force'] if (child/'.git').exists() and git(['-C',rel,'rev-parse','HEAD']).decode().strip()!=d['commit'] else []
git(['-c','submodule.'+name+'.url='+store,'submodule','update','--init','--checkout',*force,'--no-fetch','--reference',store,'--',rel])
slot_gitdir(child,repo,gd)
slot_clean_module(child,d['commit'])
if git(['-C',rel,'rev-parse','HEAD']).decode().strip()!=d['commit']: raise ValueError('submodule pin mismatch: '+str(child))
`,
  inspect: pythonHeader + 'import subprocess\n' + slotScopePython + `
root=pathlib.Path(d['root']); root.mkdir(parents=True,exist_ok=True)
ctl=pathlib.Path(d['control']); ctl.mkdir(parents=True,exist_ok=True)
disk=os.statvfs(root)
def inspect(item):
    repo=pathlib.Path(item['repository']); known=[]; present=False
    if repo.exists():
        present=subprocess.run(['git','--git-dir='+str(repo),'cat-file','-e',item['commit']+'^{commit}'],stdout=subprocess.DEVNULL,stderr=subprocess.DEVNULL).returncode==0
        if not present: known=subprocess.check_output(['git','--git-dir='+str(repo),'for-each-ref','--format=%(objectname)'],text=True).splitlines()
    return {'known':known,'present':present}
result={'free':disk.f_bavail*disk.f_frsize,**inspect(d),'modules':[inspect(item) for item in d.get('modules',[])],'sameRefClean':False}
ws=pathlib.Path(d.get('workspace','/'))
if 'workspace' in d and 'slot' in d and not d.get('relative'):
    target,store=slot_paths(d); meta=target/'.devbox-run.json'
    if meta.is_symlink(): raise ValueError('symlink slot receipt: '+str(meta))
    old=json.loads(meta.read_text()) if meta.is_file() else {}
    previous=d.get('previousOwner') or {}
    if old.get('job') and old['job']!=previous.get('job'): previous={}
    result['previousOwner']={field:old.get(field) or previous.get(field) for field in ('job','runId','holder')}
def clean(tree,commit):
    if not (tree/'.git').exists(): return False
    try:
        left=lambda:max(.001,clean_deadline-time.monotonic())
        head=subprocess.check_output(['git','-C',str(tree),'rev-parse','HEAD'],text=True,timeout=left()).strip()
        status=subprocess.check_output(['git','-C',str(tree),'status','--porcelain','-z','--untracked-files=all','--ignore-submodules=none'],timeout=left())
        empty=subprocess.check_output(['git','-C',str(tree),'clean','-nd','--'],timeout=left())
        return head==commit and not status and not empty
    except (subprocess.SubprocessError,OSError): return False
slot_deadline=clean_deadline=time.monotonic()+min(10,max(.001,d.get('cleanTimeoutSec',10)))
if d.get('reuseAllowed') and result['present'] and all(item['present'] for item in result['modules']):
    # Prove ownership before recursive git status (which may refresh indexes).
    # An unsafe fast path falls through to checkout's attributed refusal.
    def owned(tree,gd):
        for rel,_ in slot_links(tree):
            child=slot_child(tree,rel)
            if (child/'.git').exists(): owned(child,slot_gitdir(child,store,gd))
    if (ws/'.git').exists():
        try:
            owned(target,slot_gitdir(target,store))
            result['sameRefClean']=clean(ws,d['commit']) and all(clean(ws/item['parent']/item['relative'],item['commit']) for item in d.get('modules',[]))
        except (ValueError,OSError,subprocess.SubprocessError): pass
    if result['sameRefClean']:
        result['sameRefClean']=old.get('repository')==d['repository'] and old.get('slot')==d['slot'] and not old.get('untracked')
        if result['sameRefClean']:
            meta.write_text(json.dumps({'slot':d['slot'],'repository':d['repository'],'lastUsed':time.time(),'untracked':[],'job':d['job'],'holder':d['holder'],'runId':d['runId'],'affinity':d.get('affinity'),'origin':d.get('archiveOrigin'),'commit':d['commit']}))
            for name in ['gradle','npm','pnpm','ccache','pip','toolchains']: (root/'shared'/name).mkdir(parents=True,exist_ok=True)
print(json.dumps(result))
`,
  bundle: pythonHeader + `import subprocess, fcntl, shutil
repo=pathlib.Path(d['repository']); repo.parent.mkdir(parents=True,exist_ok=True)
bundle=pathlib.Path(d['control'])/'incoming.bundle'
try:
    with bundle.open('wb') as out: shutil.copyfileobj(sys.stdin.buffer,out)
    with open(str(repo)+'.lock','a') as lock:
        fcntl.flock(lock,fcntl.LOCK_EX)
        if not repo.exists(): subprocess.run(['git','init','--bare',str(repo)],check=True,stdout=subprocess.DEVNULL)
        subprocess.run(['git','-c','gc.auto=0','--git-dir='+str(repo),'fetch','--no-write-fetch-head',str(bundle),'refs/heads/export:refs/devbox-run/'+d['commit']],check=True,stdout=subprocess.DEVNULL)
finally: bundle.unlink(missing_ok=True)
`,
  checkout: pythonHeader + 'import subprocess, fcntl, shutil\n' + pinnedObjectsPython + slotHygienePython + `
ws,repo=slot_paths(d)
meta=ws/'.devbox-run.json'
if d.get('repair') and not (ws.exists() and any(ws.iterdir())): sys.exit(0) # A removed checkout has no leftovers.
with open(str(repo)+'.lock','a') as lock:
    fcntl.flock(lock,fcntl.LOCK_EX)
    if d.get('repair'):
        # Same cleaning as before a run, at the last commit that was prepared here. HEAD can be the commit that failed.
        slot_gitdir(ws,repo)
        if meta.is_symlink(): raise ValueError('unsafe slot receipt or gitfile: '+str(ws))
        kept=json.loads(meta.read_text()) if meta.is_file() else {}
        d['commit']=slot_last_commit(ws,kept)
        d.update({name:kept.get(name) for name in ('affinity','job','holder','runId')},archiveOrigin=kept.get('origin'),
                 previousOwner={name:kept.get(name) for name in ('job','runId','holder')})
    require_pinned_objects(repo,d['commit'],'worktree')
    if subprocess.check_output(['git','--git-dir='+str(repo),'ls-tree',d['commit'],'--','.devbox-run.json']):
        raise ValueError('reserved slot receipt tracked in snapshot: '+str(meta))
    if meta.is_symlink() or (ws/'.git').is_symlink(): raise ValueError('unsafe slot receipt or gitfile: '+str(ws))
    if (ws/'.git').exists():
        gd=slot_gitdir(ws,repo); old=json.loads(meta.read_text()) if meta.is_file() else {}
        if old:
            # The gitdir was verified above. An earlier registered root can
            # still name that same store through a mount or symlink.
            previous=old.get('repository')
            same_store=False
            if old.get('slot')==d['slot'] and isinstance(previous,str) and pathlib.Path(previous).is_absolute():
                try: same_store=pathlib.Path(previous).samefile(repo)
                except (OSError,ValueError): pass
            if not same_store: raise ValueError('foreign checkout receipt: '+str(ws))
        # Capture both layouts before reset. A previously flattened engine may
        # still have its own gitfile even though the old index has no gitlink.
        trees={ws:gd}; saved=[]; untracked=[]; retire=[]
        def inspect_children(tree,target,retiring=False):
            old_links=dict(slot_links(tree)); new_links=dict(slot_links(tree,target)) if target else {}
            for rel in sorted(old_links.keys() | new_links.keys()):
                child=slot_child(tree,rel)
                if not (child/'.git').exists(): continue
                trees[child]=slot_gitdir(child,repo,trees[tree]); next_pin=new_links.get(rel)
                available=next_pin and subprocess.run(['git','-C',str(child),'cat-file','-e',next_pin+'^{commit}'],stdout=subprocess.DEVNULL,stderr=subprocess.DEVNULL).returncode==0
                retire_child=retiring or (target and not next_pin)
                inspect_children(child,next_pin if available else None,retire_child)
                if retire_child:
                    if not (child/'.git').is_file(): raise ValueError('cannot retire embedded repository: '+str(child))
                    retire.append(child/'.git')
        inspect_children(ws,d['commit'])
        origin=old.get('origin') if old.get('origin')==d.get('archiveOrigin') else None
        # Verified LFS files leave the checkout first, so the nested pass, the reset and the dirty check never see them.
        for tree in trees:
            hydrated=slot_archive(tree,ws,d,saved,untracked,origin)
            if tree==ws: slot_lfs_keep(ws,gd,hydrated)
        planned={ws/item['parent']/item['relative'] for item in d.get('modules',[])}
        if saved or untracked:
            owner=d.get('previousOwner') or {}
            print(json.dumps({'previousJob':owner.get('job') or 'unknown (legacy slot receipt)','previousOwner':owner,'patches':saved,'untracked':untracked}),flush=True)
        # Before the reset, which can otherwise write into or delete from a nested checkout.
        slot_clear_nested(trees,ws,d,planned)
        # Only detach obsolete runner gitfiles. Their gitdirs, refs and stashes
        # remain in the slot's own administration directory for future pins.
        for marker in retire: marker.unlink()
        for name in old.get('untracked',[]):
            parts=pathlib.PurePosixPath(name).parts
            if not parts or name.startswith('/') or '..' in parts or '.git' in parts or '.devbox-run.json' in parts: raise RuntimeError('invalid overlay path')
            if parts[0]=='.data': continue # Let scoped run-data cleanup apply its protections.
            target=ws
            for part in parts:
                target=target/part
                if target.is_symlink(): target.unlink(); break
            else:
                if target.is_file(): target.unlink()
        slot_git(ws,'reset','--hard',d['commit'])
        # BC-117: drop untracked leftovers of earlier runs (not ignored build caches) so each run sees only its own overlay.
        slot_clean(ws,*SLOT_KEEP)
        # The new commit can change ignore rules or retire a module, which exposes further repositories.
        if slot_clear_nested([ws],ws,d,planned): slot_clean(ws,*SLOT_KEEP)
        def restore_existing(tree,parent_gd):
            for rel,pin in slot_links(tree):
                child=slot_child(tree,rel)
                if child in planned or not (child/'.git').exists(): continue
                child_gd=slot_gitdir(child,repo,parent_gd); slot_clean_module(child,pin)
                restore_existing(child,child_gd)
        restore_existing(ws,gd)
        nested_warn(ws)
        slot_refuse_dirty('slot still dirty',ws,slot_leftovers(ws))
    else:
        if ws.exists() and any(ws.iterdir()): raise ValueError('unowned partial checkout: '+str(ws))
        ws.parent.mkdir(parents=True,exist_ok=True)
        subprocess.run(['git','--git-dir='+str(repo),'worktree','add','--detach',str(ws),d['commit']],check=True,stdout=subprocess.DEVNULL)
    if d.get('lfsFiles'): print('DEVBOX_LFS='+json.dumps(slot_lfs_place(ws,slot_gitdir(ws,repo),d['lfsFiles'])),flush=True)
    meta.write_text(json.dumps({'slot':d['slot'],'repository':d['repository'],'lastUsed':time.time(),'untracked':d['untracked'],'job':d.get('job','unknown'),'holder':d['holder'],'runId':d['runId'],'affinity':d.get('affinity'),'origin':d.get('archiveOrigin'),'commit':d['commit']}))
    exclude=pathlib.Path(subprocess.check_output(['git','-C',str(ws),'rev-parse','--path-format=absolute','--git-path','info/exclude'],text=True).strip())
    exclude.parent.mkdir(parents=True,exist_ok=True)
    previous=exclude.read_bytes() if exclude.exists() else b''
    if b'/.devbox-run.json' not in previous.splitlines():
        with exclude.open('ab') as out:
            if previous and not previous.endswith(b'\\n'): out.write(b'\\n')
            out.write(b'/.devbox-run.json\\n')
for name in ['gradle','npm','pnpm','ccache','pip','toolchains']:
    (pathlib.Path(d['root'])/'shared'/name).mkdir(parents=True,exist_ok=True)
`,
  inventory: pythonHeader + `root=pathlib.Path(d['root']); cutoff=time.time()-d['days']*86400; rows=[]
for meta in (root/'wt').glob('*/*/*/.devbox-run.json'):
    if meta.is_symlink() or not meta.resolve().is_relative_to(root.resolve()): continue
    row=json.loads(meta.read_text())
    if row.get('lastUsed',time.time())<cutoff:
        rows.append({'slot':row['slot'],'workspace':str(meta.parent),'repository':row['repository'],'lastUsed':row['lastUsed']})
print(json.dumps(rows))
`,
  'warm-path': pythonHeader + `root=pathlib.Path(d['root']); record=root/'store-index'/d['key']
name=record.read_text() if record.is_file() else d['key']
if not name or '/' in name or name in ('.','..'): raise RuntimeError('invalid store index')
ws=root/'wt'/d['project']/name/d['slot']
meta=ws/'.devbox-run.json'
valid=(ws/'.git').is_file() and meta.is_file()
if valid and d.get('affinity'): valid=json.loads(meta.read_text()).get('affinity')==d['affinity']
print(json.dumps(str(ws) if valid else None))
`,
  workspaces: pythonHeader + `root=pathlib.Path(d['root']); record=root/'store-index'/d['key']
name=record.read_text() if record.is_file() else d['key']
if not name or '/' in name or name in ('.','..'): raise RuntimeError('invalid store index')
print(json.dumps([slot for slot in d['slots'] if (root/'wt'/d['project']/name/slot/'.git').is_file()]))
`,
  recent: pythonHeader + `root=pathlib.Path(d['root']); recent={}
for meta in (root/'wt'/d['project']).glob('*/*/.devbox-run.json'):
    if meta.is_symlink() or not meta.resolve().is_relative_to(root.resolve()): continue
    row=json.loads(meta.read_text()); slot=row.get('slot')
    if slot: recent[slot]=max(recent.get(slot,0),row.get('lastUsed',0))
print(json.dumps(recent))
`,
  units: unitWorkerCode + `\nsys.exit(run_serial(d))\n`,
  timings: pythonHeader + `ctl=pathlib.Path(d['control']); records={'units':[]}
file=ctl/'units.json'
if file.exists():
    records=json.loads(file.read_text())
    if records.get('run')!=ctl.name: raise RuntimeError('unit timing run mismatch')
print(json.dumps(records))
`,
  gc: pythonHeader + treeGitRetentionPython + `import subprocess, fcntl, shutil, re
root=pathlib.Path(d['root']); ws=pathlib.Path(d['workspace']); repo=pathlib.Path(d['repository'])
before=os.statvfs(root); before=before.f_bavail*before.f_frsize
if not ws.resolve().is_relative_to((root/'wt').resolve()) or not repo.resolve().is_relative_to((root/'repos').resolve()): raise RuntimeError('GC path outside runner root')
meta=ws/'.devbox-run.json'
branch={}
with open(str(repo)+'.lock','a') as lock:
    fcntl.flock(lock,fcntl.LOCK_EX)
    if meta.exists():
        row=json.loads(meta.read_text())
        if row['slot']!=d['slot'] or row['lastUsed']>=time.time()-d['days']*86400: sys.exit(0)
        git=['git','--no-optional-locks','--no-replace-objects','-C',str(ws)]
        index=subprocess.check_output(git+['ls-files','-v','-z']).split(b'\\0')
        skipped=tree_git_retention_reason(git,repo.resolve(),index)
        if skipped:
            tree_gc_receipt(d,{'skipped':skipped})
            sys.exit(0)
        branch=tree_checked_out_branch(git)
        subprocess.run(['git','--git-dir='+str(repo),'worktree','remove','--force',str(ws)],check=True)
    subprocess.run(['git','--git-dir='+str(repo),'worktree','prune'],check=True)
    subprocess.run(['git','-c','gc.autoDetach=false','--git-dir='+str(repo),'gc','--auto'],check=True)
if d.get('docker') and shutil.which('docker'):
    subprocess.run(['docker','image','prune','--force'],check=True)
after=os.statvfs(root)
print(json.dumps({'reclaimedBytes':after.f_bavail*after.f_frsize-before,**branch}))
`,
  maintenance: pythonHeader + retentionPython + containerPython + `import subprocess, fcntl, shutil
root=pathlib.Path(d['root']); before=os.statvfs(root); before=before.f_bavail*before.f_frsize
expire_payloads(root)
for repo in (root/'repos').glob('*/*'):
    if not repo.is_dir() or repo.is_symlink() or not (repo/'HEAD').is_file(): continue
    with open(str(repo)+'.lock','a') as lock:
        fcntl.flock(lock,fcntl.LOCK_EX)
        subprocess.run(['git','--git-dir='+str(repo),'worktree','prune'],check=True)
        subprocess.run(['git','-c','gc.autoDetach=false','--git-dir='+str(repo),'gc','--auto'],check=True)
if shutil.which('docker'): subprocess.run(['docker','image','prune','--force'],check=True)
after=os.statvfs(root); audit={}
# Report only. Nobody has proven who owns an old stopped container.
try:
    stale=stale_containers(time.monotonic()+10)
    if stale: audit={'staleContainers':stale}
except Exception as error: audit={'staleContainersError':str(error)}
print(json.dumps({'reclaimedBytes':after.f_bavail*after.f_frsize-before,**audit}))
`,
  lfs: pythonHeader + 'import subprocess, fcntl, tarfile\n' + slotHygienePython + `
ws,repo=slot_paths(d); wanted={item['oid']:item['size'] for item in d['lfsFiles']}
with open(str(repo)+'.lock','a') as lock:
    fcntl.flock(lock,fcntl.LOCK_EX)
    gd=slot_gitdir(ws,repo); keep=slot_lfs_store(gd)
    with tarfile.open(fileobj=sys.stdin.buffer,mode='r|gz') as archive:
        for member in archive:
            if not member.isreg() or wanted.get(member.name)!=member.size: raise ValueError('unexpected LFS content: '+member.name)
            with (keep/(member.name+'.partial')).open('wb') as out: shutil.copyfileobj(archive.extractfile(member),out,1048576)
            os.replace(keep/(member.name+'.partial'),keep/member.name)
    missing=slot_lfs_place(ws,gd,d['lfsFiles'])
    if missing: raise ValueError('LFS content failed verification: '+', '.join(missing))
`,
  patch: pythonHeader + `import subprocess
os.chdir(d['workspace'])
sys.exit(subprocess.run(['git','apply','--index','--binary','--whitespace=nowarn','-'], input=sys.stdin.buffer.read()).returncode)
`,
  // The SSH-owned supervisor is a Linux subreaper OUTSIDE the command group.
  // It continuously reaps adopted children and owns cancellation/start arbitration.
  run: unitWorkerCode + retentionPython + runDataCleanupPython + runTmpdirPython + vakInstallPython + inputsDiskPython + writeBackPython + `import ctypes, resource, subprocess, shlex, shutil
if d.get('root'):
    if not d.get('cleanupOnly'): check_inputs_disk()
    disk=os.statvfs(d.get('workspace') or d['root'])
    free=disk.f_bavail*disk.f_frsize/GIB
    floor=employee_disk_reserve_gib(disk.f_blocks*disk.f_frsize/GIB)
    if floor is not None and free<=floor:
        print('${employeeDiskMarker}',file=sys.stderr,flush=True); sys.exit(${employeeDiskExit})
    root_disk=os.statvfs(d['root'])
    if root_disk.f_bavail*root_disk.f_frsize<53*GIB:
        print('DEVBOX_LAUNCH_DISK_GUARD',file=sys.stderr,flush=True); sys.exit(72)
ctl=pathlib.Path(d['control']); cancelled=False
# The streaming SSH process follows a detached, bounded supervisor. Only the
# supervisor owns the command group; a lost stream cannot cancel its command.
if d.get('stream'):
    output=ctl/'output.log'
    fd=os.open(output,os.O_WRONLY|os.O_CREAT|os.O_EXCL,0o600)
    child=os.fork()
    if child:
        os.close(fd)
        try:
            with open(output,'rb') as log:
                last_usage=None
                while True:
                    try:
                        usage=(ctl/'usage.json').read_text()
                        if usage!=last_usage:
                            print('DEVBOX_LIVE_USAGE='+usage,file=sys.stderr,flush=True)
                            last_usage=usage
                    except FileNotFoundError: pass
                    chunk=log.read(65536)
                    if chunk: os.write(1,chunk); continue
                    done=ctl/'done.json'
                    if done.exists():
                        record=json.loads(done.read_text())
                        if record.get('run')!=ctl.name: sys.exit(70)
                        os.waitpid(child,0)
                        sys.exit(record['exit'])
                    time.sleep(.05)
        except (BrokenPipeError,ConnectionError): sys.exit(255)
    os.setsid()
    os.dup2(fd,1); os.dup2(fd,2); os.close(fd)
def cancel(signum, frame):
    global cancelled
    cancelled=True
for sig in (signal.SIGTERM, signal.SIGINT, signal.SIGHUP): signal.signal(sig,cancel)
libc=ctypes.CDLL(None, use_errno=True)
if libc.prctl(36,1,0,0,0) != 0: raise OSError(ctypes.get_errno(),'subreaper unavailable')
run_id=ctl.name
def stat(pid):
    try: return pathlib.Path('/proc/'+str(pid)+'/stat').read_text().rsplit(')',1)[1].split()
    except ProcessLookupError: return None
    except FileNotFoundError: return None
def save(name, data):
    tmp=ctl/(name+'.tmp'); tmp.write_text(json.dumps(dict(data,run=run_id))); tmp.replace(ctl/name)
save('owner.json',{'pid':os.getpid(),'start':stat(os.getpid())[19]})
if d.get('stream') and not cancelled and not (ctl/'cancel').exists():
    data_cleanup=cleanup_run_data(d)
    print_data_cleanup(data_cleanup)
    try: save('data-cleanup.json',data_cleanup)
    except Exception: print('devbox-run: data cleanup receipt warning',file=sys.stderr,flush=True)
proc=None; leader_start=None; result=1; command_start=None
memory_over_since=None; peak_rss=0; peak_cpu=0; scope_receipt=ctl/'scope.json'; scoped=False; write_back=None
def adopted():
    ids=pathlib.Path('/proc/'+str(os.getpid())+'/task/'+str(os.getpid())+'/children').read_text().split()
    return [int(pid) for pid in ids if not proc or int(pid)!=proc.pid]
def reap():
    for pid in adopted():
        try: os.waitpid(pid,os.WNOHANG)
        except ChildProcessError: pass
def exited():
    # Observe completion but keep the leader waitable until the LAST group signal.
    # Its PID/PGID cannot be reused while our child remains unreaped.
    return os.waitid(os.P_PID,proc.pid,os.WEXITED|os.WNOHANG|os.WNOWAIT)
def signal_owned(pid,start,sig,group=False):
    fields=stat(pid)
    if not fields or fields[19]!=start or int(fields[1])!=os.getpid(): return
    if group and int(fields[2])!=pid: return
    try:
        if group: os.killpg(pid,sig)
        else: os.kill(pid,sig)
    except ProcessLookupError: pass
def stop_group(sig):
    if proc: signal_owned(proc.pid,leader_start,sig,True)
    # Detached descendants become our direct, waitable children on adoption.
    for pid in adopted():
        fields=stat(pid)
        if fields: signal_owned(pid,fields[19],sig)
try:
    if cancelled or (ctl/'cancel').exists(): result=143
    else:
        if d.get('validateVakInstall'): validate_vak_install(d['workspace'])
        d['env']={**d['env'],'TMPDIR':create_run_tmpdir(ctl),'${containerLabelVariable}':'${containerLabelKey}='+ctl.name}
        bootstrap='${devboxBootstrap}'
        exports='; '.join('export '+key+'='+shlex.quote(value) for key,value in d['env'].items())
        parallel=('export GRADLE_OPTS="'+'\u0024{GRADLE_OPTS:+\u0024GRADLE_OPTS }-Dorg.gradle.workers.max='+str(d['cpus'])+'"') if d.get('cpus') else ''
        shell=bootstrap+'\\n'+exports+'\\n'+parallel+'\\n'+d['command']
        argv=[shutil.which('bash'),'-lc',shell]
        if d.get('memoryBytes') and shutil.which('systemd-run'):
            scope='devbox-'+ctl.name+'.scope'
            weight_cores=d.get('cpuWeightCores',d.get('cpus',1))
            if probe(scope_command(scope+'-probe.scope',weight_cores,d['memoryBytes'])+['/bin/true']):
                argv=scope_command(scope,weight_cores,d['memoryBytes'],scope_receipt)+argv
                scoped=True
        before_usage=resource.getrusage(resource.RUSAGE_CHILDREN)
        # The login shell must not look like the top one. On an explicit exit it reads
        # ~/.bash_logout, and Debian's clears the console at level 1; without a terminal
        # that fails, and under set -e the job's own exit 0 became 1.
        proc=subprocess.Popen(argv, start_new_session=True, cwd=d['workspace'], env={**os.environ,**d['env'],'SHLVL':'1'}, stdin=subprocess.DEVNULL)
        command_start=time.monotonic(); deadline=command_start+d['seconds']
        usage_at=command_start; usage_cpu=0
        leader_start=stat(proc.pid)[19]
        save('group.json',{'pid':proc.pid,'start':leader_start,'workspace':d['workspace'],'slot':d['slot']})
        if d.get('commandMarker'): print(d['commandMarker'],flush=True)
        if d.get('root') and not d.get('cleanupOnly'):
            try:
                write_back=WriteBack(d['root'],[d['workspace'],d['env']['TMPDIR']]); write_back.start()
            except Exception as error: print('devbox-run: paced write-back unavailable: '+str(error),file=sys.stderr,flush=True)
        while True:
            reap(); status=exited()
            if status:
                result=status.si_status if status.si_code==os.CLD_EXITED else 128+status.si_status
                break
            if cancelled or (ctl/'cancel').exists(): result=143; break
            now=time.monotonic()
            if d.get('memoryBytes') or now-usage_at>=5:
                rss, cpu_seconds = process_tree_usage(proc.pid)
                peak_rss=max(peak_rss,rss)
                if now-usage_at>=5:
                    cores=max(0,(cpu_seconds-usage_cpu)/(now-usage_at))
                    peak_cpu=max(peak_cpu,cores)
                    if rss>0 and d.get('measureClaim'):
                        try: save('usage.json',{'cores':cores,'rssBytes':rss})
                        except OSError: pass
                    usage_at=now; usage_cpu=cpu_seconds
            if d.get('memoryBytes'):
                if rss<=d['memoryBytes']: memory_over_since=None
                elif memory_over_since is None: memory_over_since=now
                elif now-memory_over_since>=RSS_GRACE_SECONDS:
                    print('devbox-run: lease memory guard exceeded',file=sys.stderr,flush=True)
                    result=137; break
            if time.monotonic()>=deadline: result=124; break
            time.sleep(.05)
finally:
    if write_back: write_back.stopping.set()
    stop_group(signal.SIGTERM)
    limit=time.monotonic()+10
    while time.monotonic()<limit:
        reap()
        if (not proc or exited()) and not adopted(): break
        if time.monotonic()>limit-8: stop_group(signal.SIGKILL)
        time.sleep(.05)
    reap()
    gone=(not proc or exited() is not None) and not adopted()
    if gone and proc: proc.wait()
    if write_back: write_back=write_back.close()
    if command_start is not None:
        usage=resource.getrusage(resource.RUSAGE_CHILDREN)
        peak_cpu=max(peak_cpu,(usage.ru_utime-before_usage.ru_utime+usage.ru_stime-before_usage.ru_stime)/max(.001,time.monotonic()-command_start))
        peak_rss=max(peak_rss,usage.ru_maxrss*1024)
    if gone:
        try: cleanup_run_tmpdir(ctl)
        except Exception as error:
            print('devbox-run: TMPDIR cleanup refused: '+str(error),file=sys.stderr,flush=True); result=70
    runtime_resources={'mode':'unverified' if scoped else 'rss-fallback' if d.get('memoryBytes') else 'none'}
    try:
        if scoped and scope_receipt.exists(): runtime_resources=json.loads(scope_receipt.read_text())
    except (OSError, ValueError): pass
    if write_back:
        runtime_resources['writeBack']=write_back
        if write_back['flushedBytes'] or write_back['skippedBytes'] or write_back.get('error'): print(write_back_line(write_back),file=sys.stderr,flush=True)
    observed_usage={'cores':peak_cpu,'rssBytes':peak_rss} if command_start is not None else None
    save('done.json',{'gone':gone,'exit':result if gone else 70,'peakRssBytes':peak_rss,'commandDurationSec':time.monotonic()-command_start if command_start is not None else 0,'runtimeResources':runtime_resources,'observedUsage':observed_usage})
sys.exit(result if gone else 70)
`,
  'dead-slot': pythonHeader + containerPython + `import re, subprocess
if not re.fullmatch(r'devbox-cn-(?:[0-9]+|light(?:-[0-9]+)?|[A-Za-z0-9][A-Za-z0-9_.-]*-[1-9][0-9]*)',d['slot']): sys.exit(70)
root=pathlib.Path(d['root'])
# Every project/store path for this named slot, including legacy holders.
paths=list((root/'wt').glob('*/*/'+d['slot']))
if len(paths)>1024: sys.exit(70)
paths=[str(p.resolve()) for p in paths]
if d.get('workspace'): paths.append(d['workspace'])
limit=time.monotonic()+4
listing=subprocess.run(['ps','-axo','pid=,state=,args='],capture_output=True,text=True,timeout=2)
if listing.returncode: sys.exit(70)
arguments={}
for line in listing.stdout.splitlines():
    fields=line.strip().split(None,2)
    if len(fields)==3 and fields[0].isdigit() and not fields[1].startswith('Z'): arguments[int(fields[0])]=fields[2]
count=0
for proc in pathlib.Path('/proc').iterdir():
    if time.monotonic()>limit: sys.exit(70)
    if not proc.name.isdigit() or int(proc.name)==os.getpid(): continue
    try:
        fields=(proc/'stat').read_text().rsplit(')',1)[1].split()
        if fields[0]=='Z': continue
        args=arguments.get(int(proc.name),'')
        try: cwd=os.readlink(proc/'cwd')
        except PermissionError: cwd=''  # All-process ps arguments remain available.
    except FileNotFoundError: continue
    except (PermissionError,OSError): sys.exit(70)
    if any(cwd==p or cwd.startswith(p+'/') or re.search(r'(?<![\\w/.-])'+re.escape(p)+r'(?=/|[\\s\\x00\\x22\\x27]|$)',args) for p in paths): count+=1
try: containers=sum(row['state'] in ('running','paused','restarting') and any(container_mounts(row,p) for p in paths) for row in container_rows(time.monotonic()+3))
except Exception: sys.exit(70)
print(json.dumps({'clean':count==0 and containers==0,'count':count,'containers':containers,'worktrees':len(paths)}))
`,
  reconnect: pythonHeader + remoteRunIdentity + runTmpdirPython + containerPython + `def containers_checked():
    try: left=len(containers_left(ctl,4))
    except Exception: left=None
    if left!=0: print('containers-left'); sys.exit(0) # The cleanup operation removes them.
    containers_clear(ctl)
done=ctl/'done.json'; owner=ctl/'owner.json'; group=ctl/'group.json'
if done.exists() and read_own(done)['gone'] and group_gone():
    containers_checked(); cleanup_run_tmpdir(ctl)
    receipt=read_own(done)
    resources=receipt.get('runtimeResources'); usage=receipt.get('observedUsage')
    if resources: print('DEVBOX_RUNTIME_RESOURCES='+json.dumps(resources), file=sys.stderr)
    if usage: print('DEVBOX_OBSERVED_USAGE='+json.dumps(usage), file=sys.stderr)
    print('group-gone')
elif owner.exists() and alive(read_own(owner)) or group.exists() and not group_gone():
    print('group-running')
elif group.exists() and owner.exists() and not done.exists():
    containers_checked(); cleanup_run_tmpdir(ctl)
    print('group-gone')
else: sys.exit(70)
`,
  result: pythonHeader + remoteRunIdentity + `import base64
done=ctl/'done.json'; limit=time.monotonic()+d.get('seconds',0)
while not done.exists() and time.monotonic()<limit:
    time.sleep(.1)
record=read_own(done) if done.exists() else None
if record and (type(record.get('exit')) is not int or not 0<=record['exit']<=255): sys.exit(70)
output=ctl/'output.log'
offset=d.get('offset',0)
if type(offset) is not int or offset<0: sys.exit(70)
tail=b''
if output.exists():
    with open(output,'rb') as log:
        log.seek(offset); tail=log.read(1024*1024)
print(json.dumps({'exit':record['exit'] if record else None,'tail':base64.b64encode(tail).decode(),'offset':offset+len(tail),'more':output.exists() and output.stat().st_size>offset+len(tail)}))
`,
  cleanup: pythonHeader + remoteRunIdentity + runTmpdirPython + containerPython + `ctl.mkdir(parents=True, exist_ok=True)
for file in ('owner.json','group.json','done.json'):
    if (ctl/file).exists(): read_own(ctl/file)
(ctl/'cancel').touch()
group=read_own(ctl/'group.json') if (ctl/'group.json').exists() else None
owner=read_own(ctl/'owner.json') if (ctl/'owner.json').exists() else None
pgid=group['pid'] if group else None
def members():
    if not group: return []
    try:
        fields=pathlib.Path('/proc/'+str(pgid)+'/stat').read_text().rsplit(')',1)[1].split()
        if fields[19]!=group['start']: return []
    except (FileNotFoundError,ProcessLookupError): pass
    found=[]
    # glob probes stat before yielding, outside the handler for exiting PIDs.
    for proc in pathlib.Path('/proc').iterdir():
        if not proc.name.isdigit(): continue
        try: fields=(proc/'stat').read_text().rsplit(')',1)[1].split()
        except (FileNotFoundError,ProcessLookupError): continue
        if fields[0]!='Z' and int(fields[2])==pgid:
            # A command group always owns its session. Refuse unrelated/reused IDs.
            if int(fields[3])!=pgid or int(fields[19])<int(group['start']): raise RuntimeError('group identity mismatch')
            found.append(int(proc.name))
    return found
def status():
    group_count=len(members()); owner_alive=bool(owner and alive(owner))
    return {'run':run_id,'pgid':pgid,'count':group_count+int(owner_alive),'groupCount':group_count,'ownerAlive':owner_alive}
def report(value): print('DEVBOX_CLEANUP='+json.dumps(value),file=sys.stderr,flush=True)
def signal_group(sig):
    if members():
        try: os.killpg(pgid,sig)
        except ProcessLookupError: pass
# Cleanup uses an independent connection. Signal the recorded group directly;
# the cancellation file alone cannot reach a dead or unresponsive supervisor.
signal_group(signal.SIGTERM)
if owner and alive(owner):
    try: os.kill(owner['pid'],signal.SIGTERM)
    except ProcessLookupError: pass
limit=time.monotonic()+20
while time.monotonic()<limit:
    # Re-read arbitration records: a supervisor may publish owner/group after cancel.
    owner=read_own(ctl/'owner.json') if (ctl/'owner.json').exists() else owner
    group=read_own(ctl/'group.json') if (ctl/'group.json').exists() else group
    pgid=group['pid'] if group else None
    value=status()
    if not value['count'] and not value['ownerAlive']:
        # Only now can no process of this job start another container.
        value.update(remove_run_containers(ctl,min(limit+10,time.monotonic()+15)))
        if value['containers']!=0 or value.get('containerError'): report(value); sys.exit(70)
        cleanup_run_tmpdir(ctl)
        done=ctl/'done.json'
        receipt=read_own(done) if done.exists() else {}
        resources=receipt.get('runtimeResources'); usage=receipt.get('observedUsage')
        if resources: print('DEVBOX_RUNTIME_RESOURCES='+json.dumps(resources), file=sys.stderr)
        if usage: print('DEVBOX_OBSERVED_USAGE='+json.dumps(usage), file=sys.stderr)
        report(value); print('group-gone'); sys.exit(0)
    if time.monotonic()>limit-18: signal_group(signal.SIGKILL)
    time.sleep(.1)
report(status())
sys.exit(70)
`,
  'fetch-artifact': pythonHeader + retainedArtifactPython,
  'artifact-range': pythonHeader + artifactRangePython,
  'artifact-release': pythonHeader + artifactRangePython.slice(0, artifactRangePython.indexOf('offset=d')) + `(ctl/'artifact-archive.tar').unlink()\n(ctl/'artifact-archive.json').unlink()\n`,
  artifacts: pythonHeader + retentionPython + `import glob, tarfile, hashlib, stat
collection_started=time.monotonic(); transfer_seconds=0
os.chdir(d['workspace']); names=set()
for pattern in d['patterns']:
    if pathlib.PurePosixPath(pattern).is_absolute() or '..' in pathlib.PurePosixPath(pattern).parts: raise RuntimeError('artifact pattern must be workspace-relative')
for pattern in d['patterns']:
    matches=glob.glob(pattern,recursive=True)
    if not matches: print('artifact pattern had no matches',file=sys.stderr); sys.exit(66)
    for name in matches:
        p=pathlib.Path(name)
        if p.is_dir(): names.update(x.as_posix() for x in p.rglob('*') if x.is_file() or x.is_symlink())
        else: names.add(p.as_posix())
for name in names:
    p=pathlib.Path(name)
    if p.is_symlink() or not p.resolve().is_relative_to(pathlib.Path.cwd()): raise RuntimeError('artifact leaves workspace')
    if not p.is_file(): raise RuntimeError('artifact special file refused')
    if any(x in ('.git','.ssh','.aws','.kube','.npmrc','.netrc') or x=='.env' or x.startswith('.env.') for x in p.parts) or p.suffix.lower() in ('.pem','.p12','.pfx','.key','.keystore'): raise RuntimeError('credential-related artifact refused')
class DigestOutput:
    def __init__(self,destination): self.digest=hashlib.sha256(); self.destination=destination
    def write(self,payload):
        global transfer_seconds
        self.digest.update(payload)
        started=time.monotonic()
        try: return self.destination.write(payload)
        finally: transfer_seconds+=time.monotonic()-started
if d.get('fetch')=='manifest':
    ctl=pathlib.Path(d['control']); root=pathlib.Path(d['root'])
    if ctl.parent!=root/'runs' or ctl.is_symlink() or not ctl.resolve().is_relative_to(root.resolve()/'runs'):
        raise RuntimeError('artifact receipt outside runner root')
    total=sum(pathlib.Path(name).stat().st_size for name in names)
    disk=os.statvfs(root)
    reserved=sum(r['bytes'] for r in retained_inventory(root) if r.get('slot')==d['slot'])
    if disk.f_bavail*disk.f_frsize-total-reserved<53*1073741824: raise RuntimeError('artifact retention disk reservation guard')
    if any(part.lower() in {'login','session','sessions','cookie','cookies','.netrc','.npmrc','.pypirc','.ssh','.aws','.kube','.env','.git'} for name in names for part in (ctl/'artifacts'/name).parts):
        raise RuntimeError('artifact manifest name contains private-state component')
    retention=begin_retention(d)
    retention.update({'workspace':d['workspace'],'dataEntries':sorted({pathlib.PurePosixPath(name).parts[1] for name in names if len(pathlib.PurePosixPath(name).parts)>1 and pathlib.PurePosixPath(name).parts[0]=='.data'})})
    temporary=ctl/'artifact-retention.tmp'; temporary.write_text(json.dumps(retention)); temporary.replace(ctl/'artifact-retention.json')
    retained=ctl/'artifacts'; retained.mkdir(mode=0o700)
    records=[]
    try:
      for name in sorted(names):
        parts=pathlib.PurePosixPath(name).parts
        if not parts or name.startswith('/') or any(part in ('.','..') for part in parts): raise RuntimeError('invalid artifact name')
        target=retained/name; target.parent.mkdir(parents=True,exist_ok=True)
        fd=os.open(name,os.O_RDONLY|os.O_NOFOLLOW)
        with os.fdopen(fd,'rb') as source, target.open('xb') as dest:
            if not stat.S_ISREG(os.fstat(source.fileno()).st_mode): raise RuntimeError('artifact special file refused')
            os.chmod(target,0o600); h=hashlib.sha256(); size=0
            while True:
                chunk=source.read(1048576)
                if not chunk: break
                dest.write(chunk); h.update(chunk); size+=len(chunk)
        records.append({'name':name,'size':size,'sha256':h.hexdigest()})
    except BaseException:
        shutil.rmtree(retained); (ctl/'artifact-retention.json').unlink(missing_ok=True); raise
    receipt={**retention,'control':str(ctl),'artifacts':records}
    (ctl/'artifact-manifest.json').write_text(json.dumps(receipt))
    print(json.dumps(receipt))
    print('DEVBOX_ARTIFACT_COLLECTION='+json.dumps({'seconds':time.monotonic()-collection_started}),file=sys.stderr,flush=True)
    sys.exit(0)
ctl=pathlib.Path(d['control']); root=pathlib.Path(d['root'])
disk=os.statvfs(root)
reserved=sum(r['bytes'] for r in retained_inventory(root) if r.get('slot')==d['slot'])
total=sum(pathlib.Path(name).stat().st_size for name in names)
space=disk.f_bavail*disk.f_frsize-total-10485760-reserved>=53*1073741824
staged=space and (total>=32*1048576 or d.get('forceStage',False))
reason='low disk' if not space else 'small set'
if d.get('forceStage') and not staged:
    print('archive cannot be staged (low disk)',file=sys.stderr); sys.exit(75)
if staged:
    retention=begin_retention(d)
    retention.update({'workspace':d['workspace'],'dataEntries':sorted({pathlib.PurePosixPath(name).parts[1] for name in names if len(pathlib.PurePosixPath(name).parts)>1 and pathlib.PurePosixPath(name).parts[0]=='.data'})})
    temporary=ctl/'artifact-retention.tmp'; temporary.write_text(json.dumps(retention)); temporary.replace(ctl/'artifact-retention.json')
    destination=(ctl/'artifact-archive.tar').open('xb'); os.chmod(ctl/'artifact-archive.tar',0o600)
else: destination=sys.stdout.buffer
output=DigestOutput(destination)
with tarfile.open(fileobj=output,mode='w|',bufsize=1048576) as tar:
    entries=[(name,tar.gettarinfo(name,arcname=name)) for name in sorted(names)]
    size=sum(len(info.tobuf(tar.format,tar.encoding,tar.errors))+((info.size+511)//512)*512 for name,info in entries)+1024
    size=((size+10239)//10240)*10240
    if not staged:
        print('DEVBOX_ARTIFACT_SIZE='+json.dumps({'size':size,'reason':reason}),file=sys.stderr,flush=True)
    for name,info in entries:
        if info.isreg():
            with open(name,'rb') as source: tar.addfile(info,source)
        else: tar.addfile(info)
destination.flush()
if staged:
    destination.close()
    receipt={**retention,'control':str(ctl),'size':(ctl/'artifact-archive.tar').stat().st_size,'sha256':output.digest.hexdigest()}
    (ctl/'artifact-archive.json').write_text(json.dumps(receipt))
    print(json.dumps(receipt))
    print('DEVBOX_ARTIFACT_PLAN='+json.dumps(receipt),file=sys.stderr,flush=True)
print('DEVBOX_ARTIFACT_SHA256='+output.digest.hexdigest(),file=sys.stderr,flush=True)
print('DEVBOX_ARTIFACT_COLLECTION='+json.dumps({'seconds':max(0,time.monotonic()-collection_started-(0 if staged else transfer_seconds))}),file=sys.stderr,flush=True)
`,
};

async function ssh(row, operation, data, opts = {}) {
  const call = () => sshCall(row, operation, data, opts);
  return opts.state?.currentAttemptTiming?.measure('ssh.' + operation, call) || call();
}

async function sshCall(row, operation, data, opts = {}) {
  if (row.inputsMount) data = { ...data, inputsMount: validateRegisteredRoot(row.inputsMount) };
  if (data.root && !Object.hasOwn(data, 'treeConfig')) {
    const settings = opts.state ? opts.state.treeSettings ||= treeSettings(sharedDir()) : treeSettings(sharedDir());
    if (settings[row.host]) data = { ...data, treeConfig: settings[row.host] };
  }
  if (opts.state) opts.state.sshMux ||= { degraded: false, fallbackCount: 0 };
  if (opts.state?.sshStartDelay && !opts.state.sshStarted) {
    opts.state.sshStarted = true;
    await pause(opts.state.sshStartDelay);
  }
  const base = operation === 'upload'
    ? `# devbox-run:upload\nmkdir -p ${quote(data.workspace)} && tar -xf - -C ${quote(data.workspace)}`
    : remoteCommand(operation, treeScript(operation, remoteScripts[operation], pythonHeader, data), data);
  let muxRetried = false;
  for (let retry = 0; ; retry++) {
    const timeout = opts.deadline === undefined ? opts.timeout : Math.min(opts.timeout ?? Infinity, opts.deadline - Date.now());
    if (opts.deadline !== undefined && timeout <= 0) return { code:124, timedOut:true, stdout:'', stderr:'SSH deadline expired' };
    let started = false;
    const marker = `DEVBOX_STARTED_${randomUUID()}`;
    const command = base.replace('\n', `\nprintf '%s\\n' ${quote(marker)} >&2\n`);
    const result = await execute('ssh', ['-o', 'BatchMode=yes', '-o', 'ServerAliveInterval=15', '-o', 'ServerAliveCountMax=4', '-o', 'ConnectTimeout=15', '-o', 'ForwardAgent=no', '-o', 'GSSAPIDelegateCredentials=no', ...controlOptions(operation, opts.state), ...(['upload-probe', 'seed', 'artifacts', 'fetch-artifact', 'artifact-range'].includes(operation) ? ['-o', 'Compression=no', '-o', 'Ciphers=^aes128-gcm@openssh.com'] : []), row.target, command], {
      ...opts, timeout, interceptStderr: line => { if (line === marker) { started = true; return true; } return opts.interceptStderr?.(line); },
    });
    opts.state?.currentAttemptTiming?.addBytes(result.stdinBytes || 0, result.stdoutBytes || 0);
    if (opts.state?.sshControlDir) (opts.state.sshTargets ||= new Map()).set(row.target, row);
    if (muxFailure(result)) {
      const mux = opts.state?.sshMux;
      if (mux) mux.degraded = true;
      if (!muxRetried && muxRetrySafe(operation, started) && !opts.abortSignal?.aborted && !(opts.state?.cancel && opts.cancellable !== false)) {
        muxRetried = true;
        if (mux) mux.fallbackCount++;
        const receipt = { sshMuxFallback: true, sshMuxFallbackCount: mux?.fallbackCount || 1 };
        if (opts.state?.currentAttempt) Object.assign(opts.state.currentAttempt, receipt);
        if (opts.state?.currentAttemptTiming) Object.assign(opts.state.currentAttemptTiming.data, receipt);
        console.error(`devbox-run: SSH mux transport failed during ${operation}; retrying once independently`);
        result.stdoutSink?.end();
        retry--;
        continue;
      }
      return { ...result, sshStarted: started, transportFailure: true, ...(operation !== 'run' ? { infraFailure: true } : {}) };
    }
    const transient = result.code === 255 && !started && /Permission denied \(gssapi-with-mic\)|Connection closed\b/i.test(result.stderr);
    if (opts.noRetry || operation === 'metrics' || !transient || opts.abortSignal?.aborted || (opts.state?.cancel && opts.cancellable !== false)) return { ...result, sshStarted: started };
    result.stdoutSink?.end();
    if (retry === 3) return { ...result, infraFailure: true, stderr: `SSH establishment failed after 4 attempts: ${result.stderr}` };
    await pause(2000 + Math.floor(Math.random() * 8001));
  }
}

export async function archiveCompletedRun(row, data, { config, state, out, maskScope, shared = sharedDir(), sweep = true, justVerified = false, includeRows = false }) {
  const deadline = Date.now() + 180000;
  const transport = (op, payload, opts) => ssh(row, op, { root: data.root, control: data.control, ...payload }, {
    state, deadline, timeout: 30000, noRetry: true, ...opts
  });
  const runCommand = (bin, args, { extraEnv, ...opts } = {}) => {
    const remaining = deadline - Date.now();
    if (remaining <= 0) return { code: 124 };
    const env = { ...process.env, GIT_NO_LAZY_FETCH: '1', GIT_TERMINAL_PROMPT: '0', COPYFILE_DISABLE: '1', ...extraEnv };
    for (const name of ['GIT_DIR', 'GIT_WORK_TREE', 'GIT_COMMON_DIR', 'GIT_OBJECT_DIRECTORY', 'GIT_ALTERNATE_OBJECT_DIRECTORIES', 'GIT_LFS_SKIP_SMUDGE']) delete env[name];
    if (!extraEnv?.GIT_INDEX_FILE) delete env.GIT_INDEX_FILE;
    return execute(bin, args, { state, ...opts, env, timeout: Math.min(remaining, opts.timeout || 30000), killGrace: 1000 });
  };
  const args = { host: row.host, shared, control: data.control, config, scope: maskScope, scratch: out, ssh: transport, runCommand, includeRows };
  const result = await archiveRun(args);
  if (!state?.cancel && (sweep || justVerified && result.indexed)) Object.assign(result, await retireColdArchive({ ...args, justVerified }));
  return result;
}

// Cleanup/reconnect stdout is the exact group status; optional evidence travels on stderr.
function recordRuntimeResources(attempt, stderr) {
  const value = /^DEVBOX_RUNTIME_RESOURCES=(.+)$/m.exec(stderr)?.[1];
  try { if (value) attempt.runtimeResources = JSON.parse(value); } catch { /* Optional readback was incomplete. */ }
  const usage = /^DEVBOX_OBSERVED_USAGE=(.+)$/m.exec(stderr)?.[1];
  try { if (usage) attempt.observedUsage = JSON.parse(usage); } catch { /* Optional readback was incomplete. */ }
}

// A stop that leaves a lease held because remote cleanup is unconfirmed. Distinct
// from the run's own codes (143, 124, ...) and from other stop failures (70).
export const cleanupUnconfirmedExit = 76;
const cleanupDelays = [0, 2000, 5000, 10000];
const stopCommand = (out, runId) => `${quote(process.execPath)} ${quote(script)} stop --out ${quote(path.resolve(out))} --run-id ${runId}`;

// The lease stays held throughout; only a confirmed cleanup lets a caller return it.
async function retryCleanup(confirm, budgetMs) {
  const deadline = Date.now() + budgetMs;
  for (let tries = 1; ; tries++) {
    try { return await confirm(Math.min(35000, deadline - Date.now())); }
    catch (error) {
      if (error.final || tries === cleanupDelays.length || Date.now() + cleanupDelays[tries] + 8000 > deadline)
        throw Object.assign(error, { cleanupTries: tries });
      await pause(cleanupDelays[tries]);
    }
  }
}

function holdsLease(slot, run) {
  const hold = readHold({ slot })?.fields;
  return Boolean(hold && run?.by && hold.by === run.by && hold.pid === String(run.pid));
}

function reportKeptLeases(kept, command) {
  for (const { lease, host, slot } of kept)
    console.error(`KEPT LEASE: lease=${lease} host=${host} slot=${slot} remote cleanup unconfirmed; finish with: ${command}`);
}

// A shard that died without a report leaves only its active receipt.
function keptLeases(out, runId, shards) {
  return shards.flatMap(({ shard, attempts, expiredBudget }) => {
    let receipt = attempts?.at(-1);
    if (attempts) { if (!receipt?.cleanupUnconfirmed) return []; }
    else {
      try { receipt = JSON.parse(fs.readFileSync(path.join(out, `active-${shard}.json`), 'utf8')); } catch { return []; }
      if (receipt.runId !== runId) return [];
    }
    const { slot, retainedRun: run } = receipt;
    return holdsLease(slot, run) ? [{ shard, lease: run.by, host: run.target.split('@').at(-1), slot,
      ...(expiredBudget ? { expiredBudget } : {}) }] : [];
  });
}

async function reconnectRun(row, data, state, attempt, requireAccess = false) {
  for (const delay of [0, 1000, 2000]) {
    if (delay) await pause(delay);
    const result = await ssh(row, 'reconnect', { control: data.control }, { state, cancellable: false, timeout: 8000, noRetry: true });
    const status = result.stdout.trim();
    if (result.code === 0 && ['group-gone', 'group-running', 'containers-left'].includes(status)) {
      if (status === 'group-gone') recordRuntimeResources(attempt, result.stderr);
      return status;
    }
    if (/permission denied|gssapi|authentication failed/i.test(result.stderr)) {
      if (requireAccess) throw Error('BLOCKED: SSH authentication error during dead-slot confirmation');
      break;
    }
  }
  return 'unknown';
}

async function closeControlConnections(state) {
  if (!state.sshControlDir) return;
  for (const target of state.sshTargets?.keys() || []) for (const socket of state.sshControlPaths || []) {
    await execute('ssh', ['-o', 'BatchMode=yes', '-o', 'ControlPath=' + socket, '-O', 'exit', target],
      { state, cancellable: false, timeout: 10000 });
  }
  fs.rmSync(state.sshControlDir, { recursive: true, force: true });
  delete state.sshControlDir; state.sshTargets?.clear(); state.sshControlPaths?.clear();
}

function validateArchivePlan(row, data, plan) {
  if (!Number.isSafeInteger(plan.size) || plan.size <= 0 || !/^[a-f0-9]{64}$/.test(plan.sha256)
      || plan.run !== path.posix.basename(data.control) || plan.commit !== data.commit || plan.slot !== row.slot) throw Error('invalid archive plan');
}

function artifactProgress(emit, shard, value, detail = '') {
  emit(`[shard ${shard}] artifact ${detail}${value.resuming ? 'resume ' + value.resumeCount + ': ' : ''}received=${value.receivedBytes}/${value.bytes} bytes (${(value.receivedBytes / value.bytes * 100).toFixed(1)}%) ${value.averageMBps.toFixed(2)} MB/s\n`);
}

async function collectArtifacts(row, data, out, state, opts, emit) {
  let announced, received = 0, startedAt = performance.now(), timer;
  const stats = () => ({ method: 'direct', resumable: false, reason: announced.reason, bytes: announced.size,
    receivedBytes: received, averageMBps: received / 1e6 / Math.max(0.001, (performance.now() - startedAt) / 1000),
    resumeCount: 0, restartCount: 0, timeoutSec: artifactTimeoutMs(announced.size, opts.artifactTimeout) / 1000 });
  const progress = () => artifactProgress(emit, opts.shard, stats(),
    announced.reason === 'low disk' ? 'not resumable (low disk): ' : 'direct (small set): ');
  try {
    const transferState = { ...state, cancel: state.cancel === 124 ? 0 : state.cancel };
    const fetched = await ssh(row, 'artifacts', data, { outputFile: out, outputScope: opts.maskScope, state: transferState,
      timeout: opts.fetchTimeout * 60000, noRetry: true,
      onBytes: bytes => { received += bytes; },
      onStderrLine: line => {
        const record = /^DEVBOX_ARTIFACT_SIZE=(\{[^\n]*\})/.exec(line);
        if (!record || announced) return;
        const value = JSON.parse(record[1]);
        if (!Number.isSafeInteger(value.size) || value.size <= 0 || !['low disk', 'small set'].includes(value.reason)) return;
        announced = value;
        if (!received) startedAt = performance.now();
        progress(); timer = setInterval(progress, 30000);
        return artifactTimeoutMs(value.size, opts.artifactTimeout);
      },
    });
    return { ...fetched, ...(announced ? { direct: { ...stats(), startedAt } } : {}) };
  } finally {
    clearInterval(timer);
    if (announced) state.currentAttemptTiming.data.transferOut = stats();
  }
}

async function fetchArchiveRanges(row, data, plan, out, streams, state, capMinutes, emit, shard, outputScope, resume = {}) {
  validateArchivePlan(row, data, plan);
  emit(`[shard ${shard}] artifact archive bytes=${plan.size} streams=${streams} timeoutCap=${capMinutes} min\n`);
  await readArchive(plan, out, { streams, capMinutes, ...resume,
    readRange: async ({ offset, length, ...options }) => {
      if (state.cancel && state.cancel !== 124) return { code: state.cancel, fatal: true };
      // Timed-out commands still return their logs; user/parent cancellation stops transfer children.
      const transferState = { ...state, cancel: state.cancel === 124 ? 0 : state.cancel };
      const result = await ssh(row, 'artifact-range', { ...data, sha256: plan.sha256, offset, length },
        { ...options, outputScope, appendOutput: true, state: transferState, noRetry: true });
      return { ...result, fatal: Boolean(state.cancel && state.cancel !== 124)
        || /Permission denied|Authentication failed|No supported authentication/i.test(result.stderr) };
    },
    onProgress: value => artifactProgress(emit, shard, value),
    onStats: value => { state.currentAttemptTiming.data.transferOut = { ...value, resumable: true }; },
  });
  const released = await ssh(row, 'artifact-release', { ...data, sha256: plan.sha256 },
    { state, cancellable: false, timeout: 30000 });
  return released;
}

async function recoverRunResult(row, data, state, offset, emit, privateBlockOpen = false, stdoutSink) {
  const tail = stdoutSink || lineSink(emit, state.values, undefined, true, privateBlockOpen);
  const deadline = Date.now() + 27000;
  let exit = null;
  try {
    for (const delay of [0, 1000, 2000]) {
      if (delay) await pause(delay);
      const result = await ssh(row, 'result', { control: data.control, offset, seconds: 7 },
        { state, cancellable: false, timeout: 8000, noRetry: true });
      if (result.code) continue;
      try {
        const record = JSON.parse(result.stdout);
        if (!Number.isSafeInteger(record.offset) || record.offset < offset || typeof record.tail !== 'string') continue;
        const bytes = Buffer.from(record.tail, 'base64');
        if (record.offset !== offset + bytes.length) continue;
        tail.push(bytes); offset = record.offset;
        if (Number.isInteger(record.exit) && record.exit >= 0 && record.exit <= 255) exit = record.exit;
        // Drain a large tail in bounded pages without repeating delivered bytes.
        for (let page = 0; record.more && page < 63 && Date.now() < deadline; page++) {
          const fetched = await ssh(row, 'result', { control: data.control, offset },
            { state, cancellable: false, timeout: Math.min(8000, deadline - Date.now()), noRetry: true });
          if (fetched.code) break;
          const next = JSON.parse(fetched.stdout), chunk = Buffer.from(next.tail, 'base64');
          if (next.offset !== offset + chunk.length) break;
          tail.push(chunk); offset = next.offset; record.more = next.more;
        }
        if (exit !== null) return exit;
      } catch { /* A partial or unreadable receipt is retried on a fresh connection. */ }
    }
    return null;
  } finally { tail.end(); }
}

export function readHold(row) {
  try {
    const text = fs.readFileSync(path.join(lockPath(sharedDir(), row.slot), 'info'), 'utf8');
    return { text, fields: Object.fromEntries(text.trimEnd().split('\n').filter(line => line.includes('\t')).map(line => line.split('\t'))) };
  } catch (error) { if (error.code === 'ENOENT') return null; throw error; }
}
export function oldDeadHold(hold, now = Date.now(), minAge = 900) {
  if (!hold || hold.fields.host !== os.hostname() || !/^[1-9]\d*$/.test(hold.fields.pid || '')
      || !/^[1-9]\d*$/.test(hold.fields.start || '') || !hold.fields.by
      || now / 1000 - Number(hold.fields.start) <= minAge) return false;
  try { process.kill(Number(hold.fields.pid), 0); return false; }
  catch (error) { return error.code === 'ESRCH'; }
}
function sameHolder(a, b) {
  return ['by','pid','host','start'].every(key => a?.[key] === b?.[key]);
}
function heavyStaleEnabled() {
  try {
    const fd = fs.openSync(path.join(sharedDir(), 'machine.conf'), fs.constants.O_RDONLY | fs.constants.O_NONBLOCK);
    try {
      if (!fs.fstatSync(fd).isFile()) return false;
      const text = fs.readFileSync(fd, 'utf8');
      const matches = [...text.matchAll(/^[ \t]*DEVBOX_HEAVY_STALE_RECLAIM[ \t]*=[ \t]*([^\n]*)/gm)];
      return text.endsWith('\n') && matches.length === 1 && matches[0][1].trim() === '1';
    } finally { fs.closeSync(fd); }
  } catch { return false; }
}
export async function confirmDeadSlot(row, state, unretainedHold, { minAge = 900 } = {}) {
  const hold = readHold(row);
  if (!oldDeadHold(hold, Date.now(), minAge)) return null;
  if (unretainedHold && (hold.text !== unretainedHold.text || hold.fields.remote_cleanup_required
      || fs.existsSync(path.join(sharedDir(), 'devbox-cleanup-pending', row.slot + '.json')))) return null;
  const killGrace = unretainedHold ? 1000 : undefined;
  const root = await hostRoot(row, state, { deadline: Date.now() + 15000, killGrace });
  let record;
  try { record = JSON.parse(fs.readFileSync(path.join(sharedDir(), 'devbox-run-holds', row.slot + '.json'), 'utf8')); }
  catch (error) { if (error.code !== 'ENOENT') throw error; }
  if (record && (record.slot !== row.slot || !sameHolder(record.holder, hold.fields))) record = null;
  if (record?.control) {
    if (!record.control.startsWith(root + '/runs/') || !/^[0-9a-f-]{36}$/.test(path.posix.basename(record.control))) throw Error('invalid held run identity');
    const pending = await ssh(row,'cleanup-pending',{root,control:record.control},{state,timeout:8000,noRetry:true,killGrace});
    if (pending.code || JSON.parse(pending.stdout).clean !== true) return null;
  } else if (hold.fields.remote_cleanup_required) return null;
  const evidence = await ssh(row, 'dead-slot', { root, slot: row.slot, workspace: record?.workspace },
    { state, timeout: 8000, noRetry: true, killGrace });
  if (evidence.code !== 0) {
    if (/permission denied|gssapi|authentication failed/i.test(evidence.stderr)) throw Error('BLOCKED: SSH authentication error during dead-slot confirmation');
    return null;
  }
  const verified = JSON.parse(evidence.stdout);
  if (verified.clean !== true || verified.count !== 0) return null;
  const current = readHold(row);
  if (!oldDeadHold(current, Date.now(), minAge) || current.text !== hold.text) return null;
  const dir = path.join(sharedDir(), 'devbox-stale-confirmations'); fs.mkdirSync(dir, { recursive: true });
  writeJSON(path.join(dir, row.slot + '.json'), { slot: row.slot, digest: createHash('sha256').update(hold.text).digest('hex'),
    at: Date.now() / 1000, clean: true, target: row.target });
  return { ...hold, ...verified };
}
export async function releaseDeadSlot(slot) {
  const row = [...readRegistry(sharedDir(), 'devbox-cn'), ...readRegistry(sharedDir(), 'devbox-cn-light')].find(row => row.slot === slot);
  if (!row?.target) throw Error('release-dead requires an open registered devbox slot with user@ip');
  const confirmed = await confirmDeadSlot(row);
  if (!confirmed) throw Error('BLOCKED: local holder death/age or remote cleanup unconfirmed; retaining ' + slot);
  await returnConfirmedDead(slot, confirmed);
  console.log(`returned ${slot}: local PID ${confirmed.fields.pid} dead, hold >15 minutes, remote worktrees=${confirmed.worktrees} processes=0, recorded group gone when available`);
}

export async function returnConfirmedDead(slot, confirmed, unretained = false) {
  const args = [unretained ? 'release-dead-unretained' : 'release-dead', slot,
    '--by', confirmed.fields.by, '--pid', confirmed.fields.pid];
  const result = unretained
    ? await execute(bundledRes, args, {
      env: { ...process.env, RES_DIR: sharedDir() }, strictOutput: false, timeout: 10000, killGrace: 1000 })
    : await executeRes(args);
  checked(result, 'dead slot return');
}

function writeJSON(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const temp = `${file}.${process.pid}.${randomUUID()}.tmp`;
  fs.writeFileSync(temp, `${JSON.stringify(value, null, 2)}\n`, { mode: 0o600 }); fs.renameSync(temp, file);
}

function normalizedOrigin(raw, repo) {
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(raw)) {
    let url;
    try { url = new URL(raw); } catch { throw Error('invalid origin URL'); }
    if (url.protocol === 'file:') return path.resolve(decodeURIComponent(url.pathname)).replace(/\.git\/?$/, '');
    return url.host.toLowerCase() + '/' + url.pathname.replace(/^\/+|\/+$/g, '').replace(/\.git$/, '');
  }
  const scp = /^(?:[^@/]+@)?([^/:]+):(.+)$/.exec(raw);
  return scp ? scp[1].toLowerCase() + '/' + scp[2].replace(/^\/+|\/+$/g, '').replace(/\.git$/, '')
    : path.resolve(repo, raw).replace(/\.git$/, '');
}

export function submoduleOrigin(raw, parentOrigin, repo) {
  if (!/^\.\.?\//.test(raw)) return raw;
  parentOrigin ||= repo;
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(parentOrigin))
    return new URL(raw, parentOrigin.replace(/\/+$/, '') + '/').href;
  const scp = /^((?:[^@/]+@)?[^/:]+:)(.+)$/.exec(parentOrigin);
  return scp ? scp[1] + path.posix.normalize(path.posix.join(scp[2], raw))
    : path.resolve(repo, parentOrigin, raw);
}

function repositoryId(identity) {
  return 'id-' + createHash('sha256').update(identity).digest('hex');
}

async function checkoutIdentity(repo, state) {
  const result = await execute('git', ['-C', repo, 'rev-parse', '--path-format=absolute', '--git-common-dir'], { state });
  const common = fs.realpathSync(checked(result, 'Git common directory').trim());
  const origin = await execute('git', ['-C', repo, 'config', '--get', 'remote.origin.url'], { state, rawCapture: true });
  if (origin.code === 1) return { id: repositoryId('local:' + common), normalized: null };
  if (origin.code !== 0) throw Error('cannot resolve repository identity');
  const normalized = normalizedOrigin(origin.stdout.trim(), path.dirname(common));
  return { id: repositoryId('origin:' + normalized), normalized };
}

export async function storeIdentity(repo, project, state, originOverride) {
  if (project) return repositoryId('project:' + project);
  if (originOverride !== undefined) return repositoryId('origin:' + normalizedOrigin(originOverride, repo));
  return (await checkoutIdentity(repo, state)).id;
}

// A project name selects one source store and one checkout for each slot, so all its runs must use one repository.
// Under another repository's commit the ignore rules differ and earlier output turns into leftovers.
const projectOriginFile = () => path.join(sharedDir(), 'devbox-project-origins.json');

// Before the first record, the slot receipts tell which repository a project already uses.
async function receiptOrigins(opts, state) {
  const found = {}, deadline = Date.now() + 30000, skip = quarantinedHosts(sharedDir());
  const rows = [...readRegistry(sharedDir(), 'devbox-cn'), ...readRegistry(sharedDir(), 'devbox-cn-light')].filter(row => row.target && !skip.has(row.host));
  await Promise.all([...new Map(rows.map(row => [row.host, row])).values()].map(async row => {
    try {
      const root = await hostRoot(row, state, { deadline });
      const origins = JSON.parse(checked(await ssh(row, 'store-origins', { root, project: opts.project, key: opts.snapshot.storeKey }, { state, deadline }), 'project origins'));
      for (const [origin, roots] of Object.entries(origins)) found[origin] = [...new Set([...found[origin] || [], ...roots])];
    } catch (error) { console.warn(`cannot read the earlier repositories of project ${opts.project} on ${row.host}: ${error.message}`); }
  }));
  return Object.keys(found).length ? found : undefined;
}

async function checkProjectOrigin(opts, state) {
  const { storeKey, scanOrigin, sourceCommit, commit } = opts.snapshot;
  if (storeKey !== repositoryId('project:' + opts.project)) return; // The store is keyed by the origin itself.
  const origin = scanOrigin && !path.isAbsolute(scanOrigin) ? scanOrigin : null; // A local path does not name a repository.
  let known;
  try { known = JSON.parse(fs.readFileSync(projectOriginFile(), 'utf8'))[storeKey]?.origins; } catch (error) { if (error.code !== 'ENOENT') throw error; }
  if (known?.[origin]?.length) return;
  if (!known && origin) known = await receiptOrigins(opts, state);
  const git = args => execute('git', ['-C', opts.repo, ...args], { state, env: offlineGitEnv(process.env) });
  const shallow = checked(await git(['rev-parse', '--is-shallow-repository']), 'source history').trim() === 'true';
  const roots = shallow ? [] : checked(await git(['rev-list', '--max-parents=0', sourceCommit || commit, '--']), 'source root commits').trim().split('\n');
  if (known && !Object.hasOwn(known, origin)) {
    // Forks and renamed or moved remotes have another origin, but the same first commit.
    const knownRoots = Object.values(known).flat(), proven = roots.length && knownRoots.length;
    if (!roots.some(root => knownRoots.includes(root)) && (origin || proven)) {
      await mergeState(projectOriginFile(), storeKey, { project: opts.project, origins: known }, state);
      throw Error(`--repo ${opts.repo} has ${origin ? `origin ${origin}` : 'no network origin'}, but project ${JSON.stringify(opts.project)} uses the source store and slot checkouts of ${Object.keys(known).join(', ')}; `
        + (proven ? 'the two share no history. ' : `shared history cannot be proved${shallow ? ' from a shallow clone (git fetch --unshallow)' : ''}. `)
        + `Nothing was changed. Use a separate --project name for this repository, or pass the right --repo. If the project moved to a new history, add the new origin to its entry in ${projectOriginFile()}`);
    }
  }
  if (origin) opts.projectOrigins = { ...known, [origin]: roots };
}

async function scanTransfer(snapshot, scope, bases, state, env = process.env) {
  const transferChecker = path.join(here, 'lib/devbox-transfer-check.mjs');
  const args = [transferChecker, '--repo', snapshot.sourceRepo, '--commit', snapshot.commit, '--mode', snapshot.mode,
    '--repo-id', snapshot.scanId, '--scope', scope, '--cache-dir', cacheDir(), ...bases.flatMap(oid => ['--base', oid])];
  if (snapshot.mini2Source) args.push('--mini2-source');
  if (snapshot.seed) args.push('--seed-sha256',snapshot.seed.sha256,...(snapshot.seed.name ? ['--seed-name',snapshot.seed.name] : []));
  const admission = await execute(process.execPath, args, { state, timeout: 300000, env });
  if (!admission.code) return;
  const progress = admission.stderr.match(/scanProgress phase=\S+ blobsDiscovered=\d+ blobsProcessed=\d+ cacheHits=\d+/g)?.at(-1);
  if (admission.code === 124) {
    const error = Error(`pre-transfer credential scan timed out after 300s${progress ? `: ${progress}` : ''}`);
    error.code = 124; throw error;
  }
  let findings;
  try { findings = JSON.parse(admission.stdout); }
  catch { findings = [{ path: '[source scan]', key: 'SCAN_UNAVAILABLE', count: 1 }]; }
  const details = findings.map(hit => {
    const finding = `${JSON.stringify(hit.path)} key=${hit.key} count=${hit.count}`;
    if (!hit.allowRepoIds?.length) return finding;
    const origin = snapshot.scanOrigin == null ? 'no origin configured' : `origin ${JSON.stringify(snapshot.scanOrigin)}`;
    return `${finding} (repo identity mismatch: allow entry is for ${hit.allowRepoIds.join(', ')}; this run is ${snapshot.scanId} with ${origin}. Fix the clone's origin)`;
  });
  throw Error('pre-transfer credential gate refused: ' + details.join('; ')
    + `${progress && findings.some(hit => hit.key === 'SCAN_UNAVAILABLE') ? ` (${progress})` : ''}`
    + '. Use a source-only export with those fields blanked, or a repo-level allow entry in references/devbox-run.md for proven non-secrets.');
}

const offlineGitEnv = env => ({ ...env, GIT_NO_LAZY_FETCH: '1', GIT_ALLOW_PROTOCOL: '', GIT_TERMINAL_PROMPT: '0' });

function withObjectAlternates(env, dirs) {
  if (!dirs.length) return env;
  return { ...env, GIT_ALTERNATE_OBJECT_DIRECTORIES:
    [env.GIT_ALTERNATE_OBJECT_DIRECTORIES, ...dirs.map(dir => JSON.stringify(dir))].filter(Boolean).join(path.delimiter) };
}

async function partialObjectStores(repo, state, env) {
  const query = args => execute('git', args, { state, env: offlineGitEnv(env) });
  const markerArgs = ['config', '--local', '--no-includes', '--name-only', '--get-regexp', '^(remote\\..*\\.promisor|extensions\\.partialclone)$'];
  const primary = await query(['-C', repo, ...markerArgs]);
  if (![0, 1].includes(primary.code)) throw Error('cannot inspect Git donor configuration; refusing to borrow objects');
  let source = primary.code === 0;
  let donor = false;
  // Git resolves relative and quoted alternates, their recursive chains and
  // GIT_ALTERNATE_OBJECT_DIRECTORIES without copying any source configuration.
  const inventory = await query(['-C', repo, 'count-objects', '-v']);
  const objects = await query(['-C', repo, 'rev-parse', '--path-format=absolute', '--git-path', 'objects']);
  if (inventory.code || objects.code) throw Error('cannot inspect Git donor object directories; refusing to borrow objects');
  const sourceObjects = objects.stdout.trim();
  const dirs = new Set([sourceObjects, ...inventory.stdout.split('\n').filter(line => line.startsWith('alternate: ')).map(line => line.slice(11))]);
  for (const dir of dirs) {
    let marked = false;
    try {
      marked = fs.readdirSync(path.join(dir, 'pack')).some(file => file.endsWith('.promisor'));
    } catch (error) { if (error.code !== 'ENOENT') throw Error('cannot inspect Git donor packs; refusing to borrow objects'); }
    if (dir === sourceObjects) source ||= marked;
    else {
      if (!marked && path.basename(dir) === 'objects') {
        const config = await query(['--git-dir', path.dirname(dir), ...markerArgs]);
        marked = config.code === 0;
      }
      donor ||= marked;
    }
  }
  return { source, donor };
}

async function missingObjects(repo, root, state, env) {
  let missing = 0;
  const graph = await execute('git', ['-C', repo, 'rev-list', '--objects', '--no-object-names', '--missing=print', root], {
    state, env: offlineGitEnv(env), timeout: 300000, rawCapture: false,
    onStdoutLine: line => { if (/^\?[a-f0-9]+$/.test(line)) missing++; }, interceptStdout: () => true,
  });
  return { code: graph.code, missing };
}

export async function assertCompleteObjectDonors(repo, commit, state, env = process.env) {
  const { source, donor } = await partialObjectStores(repo, state, env);
  if (source || donor) await assertCompleteHistory(repo, commit, state, env);
}

async function assertCompleteHistory(repo, commit, state, env) {
  const { code, missing } = await missingObjects(repo, commit, state, env);
  if (code || missing) {
    const error = Error(`partial clone donor has incomplete pinned objects (${missing} missing); refusing to borrow for ${commit}. Hydrate a task-owned full clone/borrower with normal Git, verify rev-list --objects --missing=print, then retry; source refs/config/objects were not changed.`);
    error.code = code || 1;
    throw error;
  }
}

function hydrationSource(url, repo) {
  if (!url || /[\r\n]/.test(url)) return null;
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(url)) {
    try {
      const parsed = new URL(url);
      if (parsed.password || (parsed.protocol !== 'ssh:' && parsed.username) || parsed.search || parsed.hash) return null;
      if (parsed.protocol === 'file:') return { local: fileURLToPath(parsed) };
    } catch { return null; }
  }
  return /^[^/]+:/.test(url) ? { remote: url } : { local: path.resolve(repo, url) };
}

async function resolveHydrationSource(repo, commit, state, env, sourceGit) {
  const readURL = async (git, remote) => {
    const result = await git(['remote', 'get-url', '--', remote]);
    return result.code ? '' : result.stdout.trim();
  };
  let url = await readURL(sourceGit, 'origin');
  const visited = new Set();
  const offline = offlineGitEnv(env);
  // Follow at most three local repositories. Use Git to resolve .git files
  // and bare repositories without accidentally discovering a parent checkout.
  for (let depth = 0; depth <= 3 && !state?.cancel; depth++) {
    const source = hydrationSource(url, repo);
    if (!source || source.remote) return source;
    if (depth === 3) return null;
    repo = source.local;
    const resolve = candidate => execute('git', ['rev-parse', '--resolve-git-dir', candidate], { state, env: offline });
    let dir = await resolve(path.join(repo, '.git'));
    if (dir.code) dir = await resolve(repo);
    if (dir.code) return null;
    const gitDir = fs.realpathSync(dir.stdout.trim());
    if (visited.has(gitDir)) return null;
    visited.add(gitDir);

    const localGit = args => execute('git', ['--git-dir', gitDir, ...args], { state, env: offline });
    const shallow = await localGit(['rev-parse', '--is-shallow-repository']);
    if (shallow.code) return null;
    if (shallow.stdout.trim() === 'false') {
      const graph = await missingObjects(gitDir, commit, state, offline);
      if (!graph.code && !graph.missing) return source;
    }
    const config = ['config', '--local', '--no-includes'];
    const promisors = await localGit([...config, '--type=bool', '--get-regexp', '^remote\\..*\\.promisor$']);
    const extension = await localGit([...config, '--get', 'extensions.partialClone']);
    if (![0, 1].includes(promisors.code) || ![0, 1].includes(extension.code)) return null;
    const promisor = /^remote\.(.+)\.promisor true$/m.exec(promisors.stdout)?.[1] || extension.stdout.trim();
    if (!promisor && !(await partialObjectStores(gitDir, state, offline)).source) return null;
    url = await readURL(localGit, promisor || 'origin');
  }
  return null;
}

async function hydrateSubmodulePin(repo, commit, temp, state, env) {
  // An unfiltered fetch into an empty store works even when the server will
  // not serve individual missing blob IDs.
  const local = args => execute('git', ['-C', repo, ...args], { state, env });
  const localVars = await local(['rev-parse', '--local-env-vars']);
  if (localVars.code) return null;
  const isolated = { ...process.env, GIT_TERMINAL_PROMPT: '0', GIT_NO_LAZY_FETCH: '1' };
  for (const name of localVars.stdout.trim().split('\n')) delete isolated[name];
  const allowed = ['file', 'ssh', 'https', 'http', 'git'].filter(protocol =>
    process.env.GIT_ALLOW_PROTOCOL === undefined || process.env.GIT_ALLOW_PROTOCOL.split(':').includes(protocol));
  isolated.GIT_ALLOW_PROTOCOL = allowed.join(':');

  const source = await resolveHydrationSource(repo, commit, state, isolated, local);
  if (!source || (source.local && !allowed.includes('file'))) return null;

  const borrower = path.join(temp, 'hydrated.git');
  const init = await execute('git', ['init', '--bare', '--template=',
    '--object-format=' + (commit.length === 64 ? 'sha256' : 'sha1'), borrower],
    { state, env: offlineGitEnv(isolated) });
  if (init.code) return null;
  const fetch = await execute('git', ['--git-dir', borrower, 'fetch', '--no-filter', '--no-tags',
    '--no-recurse-submodules', '--no-auto-maintenance', '--no-write-fetch-head', '--', source.local ?? source.remote, commit],
    { state, env: source.local ? { ...isolated, GIT_ALLOW_PROTOCOL: 'file' } : isolated, timeout: 300000 });
  if (fetch.code) {
    if (/authentication failed|permission denied \(publickey|could not read (username|password)|http.*(?:401|403)/i.test(fetch.stderr))
      throw Error('BLOCKED: Git authentication failed while hydrating the pinned submodule on the main mini.');
    return null;
  }
  const graph = await missingObjects(borrower, commit, state, isolated);
  return graph.code || graph.missing ? null : path.join(borrower, 'objects');
}

export async function squashSnapshotCommit(exportRepo, sourceCommit, tree, state, runner) {
  const identity = { ...process.env,
    GIT_AUTHOR_NAME: runner, GIT_AUTHOR_EMAIL: runner + '@invalid', GIT_AUTHOR_DATE: '@0 +0000',
    GIT_COMMITTER_NAME: runner, GIT_COMMITTER_EMAIL: runner + '@invalid', GIT_COMMITTER_DATE: '@0 +0000' };
  const name = runner.replace(/-run$/, '');
  return checked(await execute('git', ['--git-dir', exportRepo, '-c', 'commit.gpgsign=false', 'commit-tree',
    tree, '-m', name + ' snapshot of ' + sourceCommit], { state, env: offlineGitEnv(identity) }), 'snapshot commit').trim();
}

function worktreeLfsEnv(env, mode) {
  if (mode !== 'worktree') return env;
  // Command-scoped settings also reach the source scanners' Git subprocesses.
  // Preserve other filters and any inherited command-scoped configuration.
  const scoped = { ...env, GIT_OPTIONAL_LOCKS: '0' };
  const rawCount = scoped.GIT_CONFIG_COUNT;
  let count = rawCount === undefined ? 0 : Number(rawCount);
  if ((rawCount !== undefined && !/^\d+$/.test(rawCount)) || !Number.isSafeInteger(count + 3) || count < 0) throw Error('invalid GIT_CONFIG_COUNT');
  for (const [name, value] of [['filter.lfs.clean', ''], ['filter.lfs.process', ''], ['filter.lfs.required', 'false']]) {
    scoped[`GIT_CONFIG_KEY_${count}`] = name;
    scoped[`GIT_CONFIG_VALUE_${count++}`] = value;
  }
  scoped.GIT_CONFIG_COUNT = String(count);
  // Git gives -c parameters higher priority than GIT_CONFIG_COUNT entries.
  if (scoped.GIT_CONFIG_PARAMETERS) scoped.GIT_CONFIG_PARAMETERS += " 'filter.lfs.clean=' 'filter.lfs.process=' 'filter.lfs.required=false'";
  return scoped;
}

// Hydrated files that still have exactly the content their committed pointer names. The slot can keep these
// between runs, so they travel as a list instead of a binary patch. The copies (clones on APFS) are what is
// hashed and sent, so a later edit in the worktree cannot change them.
async function unchangedLfsFiles(repo, commit, names, temp, state, env) {
  const files = [], dir = path.join(temp, 'lfs');
  let room = 16384; // The list is part of an SSH command line.
  for (const name of names) {
    const entry = checked(await execute('git', ['-C', repo, 'ls-tree', '-z', commit, '--', ':(top,literal)' + name], { state, env }), 'LFS tree entry');
    const [, mode, blob] = /^(100644|100755) blob ([a-f0-9]+)\t/.exec(entry) || [];
    if (!blob || Number(checked(await execute('git', ['-C', repo, 'cat-file', '-s', blob], { state, env }), 'LFS pointer size')) > 256) continue;
    const pointer = checked(await execute('git', ['-C', repo, 'cat-file', 'blob', blob], { state, env, rawCapture: true }), 'LFS pointer');
    const [, oid, size] = /^version https:\/\/git-lfs\.github\.com\/spec\/v1\noid sha256:([a-f0-9]{64})\nsize (0|[1-9][0-9]{0,14})\n$/.exec(pointer) || [];
    const file = { path: name, oid, size: Number(size), mode };
    room -= JSON.stringify(file).length;
    if (!oid || file.size <= 256 || room < 0) continue;
    const source = path.join(repo, name), info = fs.lstatSync(source, { throwIfNoEntry: false });
    if (!info?.isFile() || info.size !== file.size || Boolean(info.mode & 0o100) !== (mode === '100755')) continue;
    const copy = path.join(dir, randomUUID());
    fs.mkdirSync(dir, { recursive: true });
    fs.copyFileSync(source, copy, fs.constants.COPYFILE_FICLONE);
    const hash = createHash('sha256');
    for await (const chunk of fs.createReadStream(copy)) hash.update(chunk);
    if (hash.digest('hex') !== oid) { fs.unlinkSync(copy); continue; }
    fs.renameSync(copy, path.join(dir, oid));
    files.push(file);
  }
  return files;
}

export async function snapshot(opts, temp, state, ancestors = new Set(), parentObjects = []) {
  const pinnedSubmodule = ancestors.size > 0 && /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(opts.ref);
  let scanAlternates = parentObjects;
  let gitEnv = worktreeLfsEnv(offlineGitEnv(withObjectAlternates(process.env, scanAlternates)), opts.ref);
  const git = async args => checked(await execute('git', ['-C', opts.repo, ...args], { state, rawCapture: true, env: gitEnv }), 'git snapshot');
  const top = (await git(['rev-parse', '--show-toplevel'])).trim();
  if (fs.realpathSync(top) !== opts.repo) throw Error('--repo must be the repository root');
  const commit = pinnedSubmodule ? opts.ref
    : (await git(['rev-parse', '--verify', '--end-of-options', `${opts.ref === 'worktree' ? 'HEAD' : opts.ref}^{commit}`])).trim();
  let indexFlags = [];
  const lfsPaths = new Set();
  if (opts.ref === 'worktree') {
    indexFlags = (await git(['ls-files', '-v', '-z'])).split('\0').filter(Boolean)
      .map(row => ({ name: row.slice(2), skip: row[0].toUpperCase() === 'S', assume: row[0] !== row[0].toUpperCase() }));
    const entries = (await git(['ls-files', '--stage', '-z'])).split('\0').filter(Boolean);
    const names = entries.map(entry => entry.slice(entry.indexOf('\t') + 1));
    const attrs = checked(await execute('git', ['-C', opts.repo, 'check-attr', '-z', '--stdin', 'filter'],
      { input: names.length ? names.join('\0') + '\0' : '', state, env: gitEnv }), 'LFS attributes').split('\0');
    for (let i = 0; i + 2 < attrs.length; i += 3) if (attrs[i + 2] === 'lfs') lfsPaths.add(attrs[i]);
    if (lfsPaths.size) {
      const index = (await git(['rev-parse', '--path-format=absolute', '--git-path', 'index'])).trim();
      const privateIndex = path.join(temp, 'worktree.index');
      fs.copyFileSync(index, privateIndex);
      gitEnv = { ...gitEnv, GIT_INDEX_FILE: privateIndex };
      // Same blobs/stages, zero stat data: Git must compare hydrated bytes even
      // when the source index cached them as matching their LFS pointer blob.
      const changed = entries.filter(entry => lfsPaths.has(entry.slice(entry.indexOf('\t') + 1)));
      checked(await execute('git', ['-C', opts.repo, 'update-index', '-z', '--index-info'],
        { input: changed.join('\0') + '\0', state, env: gitEnv }), 'private LFS index');
      for (const [flag, field] of [['--skip-worktree', 'skip'], ['--assume-unchanged', 'assume']]) {
        const flagged = indexFlags.filter(row => row[field] && lfsPaths.has(row.name)).map(row => row.name);
        if (flagged.length) checked(await execute('git', ['-C', opts.repo, 'update-index', flag, '-z', '--stdin'],
          { input: flagged.join('\0') + '\0', state, env: gitEnv }), 'private LFS index flags');
      }
    }
  }
  const shallow = (await git(['rev-parse', '--is-shallow-repository'])).trim() === 'true';
  if (shallow && ancestors.size) {
    throw Error(`shallow submodule at ${JSON.stringify(opts.repo)}. On the main mini, complete its history with: git -C ${quote(opts.repo)} fetch --unshallow`);
  }
  const partial = await partialObjectStores(opts.repo, state, gitEnv);
  // Submodules retain their gitlink IDs, and mini2 handles its own conversion.
  const squash = !ancestors.size && !opts.mini2Source && (shallow || partial.source);
  let tree;
  if (squash) {
    tree = (await git(['rev-parse', commit + '^{tree}'])).trim();
    const { code, missing } = await missingObjects(opts.repo, tree, state, gitEnv);
    if (code || missing) {
      const problem = code ? 'could not enumerate all tree objects' : missing + ' missing objects';
      const repoArg = quote(opts.repo);
      const refetch = `git -C ${repoArg} fetch --refetch --no-filter --no-tags --no-recurse-submodules origin ${commit}`;
      const fetchObjects = `GIT_ALLOW_PROTOCOL= GIT_NO_LAZY_FETCH=1 git -C ${repoArg} rev-list --objects --no-object-names --missing=print ${tree} | sed -n 's/^?//p' | xargs -n 128 git -C ${repoArg} fetch --no-write-fetch-head --no-tags --no-recurse-submodules origin`;
      const hint = missing ? `Fetch the missing object IDs on the main mini: ${fetchObjects}\nIf the origin rejects object-ID fetches, try refetching the selected commit: ${refetch}`
        : `On the main mini, try refetching the selected commit: ${refetch}`;
      const error = Error(`snapshot tree for ${commit} is incomplete (${problem}). ${hint}`);
      error.code = code || 1;
      throw error;
    }
  } else if (partial.source || partial.donor) {
    try {
      await assertCompleteHistory(opts.repo, commit, state, gitEnv);
    } catch (error) {
      if (!pinnedSubmodule || opts.mini2Source || state.cancel) throw error;
      const hydrated = await hydrateSubmodulePin(opts.repo, commit, temp, state, gitEnv);
      if (!hydrated) throw error;
      scanAlternates = [...parentObjects, hydrated];
      gitEnv = worktreeLfsEnv(offlineGitEnv(withObjectAlternates(process.env, scanAlternates)), opts.ref);
      await assertCompleteHistory(opts.repo, commit, state, gitEnv);
    }
  }
  if (pinnedSubmodule && (await git(['rev-parse', '--verify', commit + '^{commit}'])).trim() !== commit)
    throw Error('submodule pin is not a commit: ' + commit);
  const storeKey = await storeIdentity(opts.repo, opts.project, state, opts.identityOrigin);
  if (ancestors.has(storeKey + commit)) throw Error('recursive submodule cycle');
  opts.project ||= storeKey;
  const branch = opts.ref === 'HEAD' || opts.ref === 'worktree' ? (await git(['rev-parse', '--abbrev-ref', 'HEAD'])).trim() : opts.ref;
  opts.legacyAffinity = opts.affinity || `${storeKey}+${branch}`;
  opts.refFamily = branch;
  opts.affinity = opts.affinity ? `${storeKey}+${branch}+${opts.affinity}` : `${storeKey}+${branch}`;
  let files = (await git(['ls-tree', '-rz', '--name-only', commit])).split('\0').filter(Boolean);
  let mode = opts.ref, untracked = [], changed = [];
  // --submodules ships the selected commit's pins separately. Otherwise retain
  // gitlink changes, but do not ask Git to run status inside submodules.
  const diffOptions = [opts.submodules ? '--ignore-submodules=all' : '--ignore-submodules=dirty',
    '--submodule=short', '--no-ext-diff', '--no-textconv'];
  if (opts.ref === 'worktree') {
    const worktreeGit = (args, label) => execute('git', ['-C', opts.repo, ...args], { state, env: gitEnv })
      .then(result => checked(result, label));
    untracked = (await worktreeGit(['ls-files', '--others', '--exclude-standard', '-z'], 'worktree untracked discovery')).split('\0').filter(Boolean)
      // macOS AppleDouble/.DS_Store files are Finder metadata, never sources (BC-117).
      .filter(file => !/(?:^|\/)(?:\._[^/]*|\.DS_Store)$/.test(file));
    if (untracked.some(name => name.endsWith('/'))) throw Error('nested untracked repositories cannot be archived');
    changed = (await worktreeGit(['diff', '--name-only', '-z', ...diffOptions, commit], 'worktree change detection')).split('\0').filter(Boolean);
    if (!changed.length && !untracked.length) {
      // Still scan staged blobs if unstaged edits restore the HEAD contents.
      const staged = await worktreeGit(['diff', '--cached', '--name-only', '-z', '--ignore-submodules=dirty', commit], 'worktree staged change detection');
      if (!staged) mode = 'HEAD';
    }
    files.push(...untracked, ...changed);
  }
  files = [...new Set(files)];
  if (files.some(name => sensitiveFile.test(name))) throw Error('snapshot contains credential-related paths; use a source-only ref/worktree');
  if (untracked.some(name => path.basename(name).toLowerCase() === '.npmrc')) throw Error('untracked .npmrc refused');
  if (!squash && (await git(['rev-list', '--full-history', '--max-count=1', commit, '--', ...privateHistoryPaths])).trim())
    throw Error('bundle history contains credential-related paths; use a source-only history');
  const { id: transferId, normalized: scanOrigin } = await checkoutIdentity(opts.repo, state);
  await scanTransfer({ sourceRepo: opts.repo, commit, mode, scanId: transferId, scanOrigin, mini2Source: opts.mini2Source },
    'snapshot', [], state, gitEnv);
  const checker = path.join(here, 'lib/devbox-source-check.py');
  const checkerArgs = [checker, opts.repo, commit, mode];
  if (opts.mini2Source) checkerArgs.push('--mini2-source');
  if (squash) checkerArgs.push('--tree-only');
  const verdict = await execute('python3', checkerArgs, { state, timeout: 300000, env: gitEnv });
  if (verdict.code && verdict.stdout.trim()) {
    const [file, key] = JSON.parse(verdict.stdout);
    throw Error('credential setting refused in ' + JSON.stringify(file) + ' (' + key + ')');
  }
  checked(verdict, 'source content check');
  const lfsCheck = path.join(here, 'lib/devbox-lfs-check.py');
  const lfs = JSON.parse(checked(await execute('python3', [lfsCheck, opts.repo, commit, opts.ref],
    { input: JSON.stringify({ files, ignored: indexFlags.filter(row => row.skip || row.assume).map(row => row.name) }), state, timeout: 300000, env: gitEnv }), 'Git LFS content check'));
  const pointerPaths = result => result.paths.map(file => JSON.stringify(file)).join(', ') + (result.count > result.paths.length ? ` (and ${result.count - result.paths.length} more)` : '');
  if (lfs.count) {
    if (opts.lfsSubmodulePath) console.warn(`Git LFS pointer(s) in pinned submodule ${JSON.stringify(opts.lfsSubmodulePath)} at ${commit}: ${pointerPaths(lfs)}. Transferring committed pointer text as before; hydrated submodule worktree edits are outside this snapshot. Pin a commit containing file content if the build needs these files.`);
    // Committed blobs of LFS paths are always pointer text, so an exact ref (HEAD or a SHA) ships them as before with a warning.
    // Only a worktree transfer is expected to carry hydrated bytes.
    else if (opts.ref !== 'worktree') console.warn(`Git LFS pointer text in ${opts.ref} at ${commit}: ${pointerPaths(lfs)}. Transferring committed pointer text as before; use --ref worktree with hydrated files when the build needs file content.`);
    else if (opts.allowLfsPointers) console.warn(`Git LFS pointer text allowed by --allow-lfs-pointers in ${opts.ref}: ${pointerPaths(lfs)}.`);
    else throw Error(`unhydrated Git LFS pointer(s) in ${opts.ref}: ${pointerPaths(lfs)}. Hydrate these files locally and use --ref worktree, or select a ref containing file content. Use --allow-lfs-pointers only when committed pointer text is intentional.`);
  }
  if (lfs.ignored.count) console.warn(`Git LFS pointer(s) in committed paths excluded by skip-worktree/assume-unchanged: ${pointerPaths(lfs.ignored)}. Preserving index flags and transferring committed pointer text.`);
  if (shallow && !squash) throw Error('a complete source history is required to create an incremental bundle');
  if (files.includes('.devbox-run.json')) throw Error('reserved runner manifest path in source');
  const exportRepo = path.join(temp, 'export.git');
  checked(await execute('git', ['init', '--bare', exportRepo], { state }), 'bundle staging repository');
  const objects = fs.realpathSync((await git(['rev-parse', '--path-format=absolute', '--git-path', 'objects'])).trim());
  const objectDirs = [...new Set([objects, ...scanAlternates])];
  // Some locally assembled module stores borrow blobs from their superproject.
  // Make that fallback explicit in staging, never by repairing the source store.
  fs.writeFileSync(path.join(exportRepo, 'objects/info/alternates'), `${objectDirs.join('\n')}\n`);
  const exportCommit = squash ? await squashSnapshotCommit(exportRepo, commit, tree, state, 'devbox-run') : commit;
  checked(await execute('git', ['--git-dir', exportRepo, 'update-ref', 'refs/heads/export', exportCommit], { state }), 'bundle export ref');
  let patchFile, extra;
  const lfsFiles = opts.mini2Source || ancestors.size ? []
    : await unchangedLfsFiles(opts.repo, commit, changed.filter(name => lfsPaths.has(name)), temp, state, gitEnv);
  if (changed.length > lfsFiles.length) {
    patchFile = path.join(temp, 'worktree.patch');
    // Large hydrated LFS files can take time to compress before emitting bytes.
    // Bound idle time rather than the total duration of a progressing patch.
    const idleMs = 300000;
    const result = await execute('git', ['-C', opts.repo, 'diff', '--binary', ...diffOptions, commit,
      ...(lfsFiles.length ? ['--', '.', ...lfsFiles.map(file => ':(top,literal,exclude)' + file.path)] : [])],
      { outputFile: patchFile, state, env: gitEnv, timeout: idleMs, onBytes: () => idleMs });
    checked(result, result.timedOut ? 'worktree binary diff stalled (no patch output for 5 minutes)' : 'worktree binary diff');
  }
  if (untracked.length) {
    const list = path.join(temp, 'untracked.list'); fs.writeFileSync(list, `${untracked.join('\0')}\0`);
    extra = path.join(temp, 'untracked.tar');
    checked(await execute('tar', ['-C', opts.repo, '--null', '-T', list, '-cf', extra], { state, timeout: 300000, env: { ...process.env, COPYFILE_DISABLE: '1' } }), 'untracked archive');
  }
  const modules = [];
  if (opts.submodules) {
    const links = (await git(['ls-tree', '-rz', commit])).split('\0').filter(entry => entry.startsWith('160000 commit '));
    if (links.length) {
      const config = await git(['config', '--no-includes', '--blob', commit + ':.gitmodules', '-z', '--get-regexp', '^submodule\\..*\\.path$']);
      const names = new Map(config.split('\0').filter(Boolean).map(pair => {
        const i = pair.indexOf('\n');
        return [pair.slice(i + 1), pair.slice(10, i - 5)];
      }));
      for (const entry of links) {
        const tab = entry.indexOf('\t'), relative = entry.slice(tab + 1), ref = entry.slice(14, tab);
        const name = names.get(relative);
        if (!name || !relative || relative.split('/').some(part => !part || ['.', '..', '.git'].includes(part))) throw Error('invalid pinned submodule path');
        const repo = path.join(opts.repo, relative);
        if (!fs.existsSync(repo) || fs.realpathSync(repo) !== repo || !fs.existsSync(path.join(repo, '.git'))) throw Error('initialize local submodule: ' + relative);
        const declared = (await git(['config', '--no-includes', '--blob', commit + ':.gitmodules', '--get', 'submodule.' + name + '.url'])).trim();
        if (!declared) throw Error('pinned submodule URL is empty: ' + relative);
        // A source worktree may clone from a local mirror. Identity follows the
        // pinned declaration, not that worktree-specific remote.origin override.
        let parentOrigin = opts.identityOrigin;
        if (parentOrigin === undefined && /^\.\.?\//.test(declared)) {
          const configured = await execute('git', ['-C', opts.repo, 'config', '--get', 'remote.origin.url'], { state, env: gitEnv });
          if (configured.code === 0) parentOrigin = configured.stdout.trim();
          else if (configured.code === 1) parentOrigin = opts.repo;
          else checked(configured, 'parent submodule origin');
        }
        const identityOrigin = submoduleOrigin(declared, parentOrigin, opts.repo);
        const child = await snapshot({ lfsSubmodulePath: path.posix.join(opts.lfsSubmodulePath || '', relative), allowLfsPointers: Boolean(opts.allowLfsPointers), repo, ref, submodules: true, identityOrigin }, fs.mkdtempSync(path.join(temp, 'mod-')), state, new Set([...ancestors, storeKey + commit]), objectDirs);
        const { modules: nested, ...transfer } = child;
        modules.push({ ...transfer, name, relative, parent: '', ancestors: [] }, ...nested.map(m => ({ ...m, parent: path.posix.join(relative, m.parent), ancestors: [relative, ...m.ancestors] })));
      }
    }
  }
  const anchors = squash ? [exportCommit] : (await git(['rev-list', '--first-parent', '--max-count=64', commit])).trim().split('\n');
  const transferFiles = new Set(files);
  for (const mod of modules) {
    if (!mod.parent) transferFiles.delete(mod.relative);
    for (const file of mod.files) transferFiles.add(path.posix.join(mod.parent, mod.relative, file));
  }
  return { commit: exportCommit, ...(squash ? { sourceCommit: commit, snapshotCommit: exportCommit } : {}),
    anchors, storeKey, modules, untracked, files: [...transferFiles], exportRepo, patchFile, lfsFiles, extra, temp,
    sourceRepo: opts.repo, mode, scanId: transferId, scanOrigin, scanAlternates, mini2Source: opts.mini2Source,
    allowLfsPointers: Boolean(opts.allowLfsPointers), lfsPointers: lfs };
}

function bundleDiagnostics(snapshot, args) {
  const safeEnv = new Set(['TMPDIR', 'GIT_DIR', 'GIT_COMMON_DIR', 'GIT_WORK_TREE', 'GIT_OBJECT_DIRECTORY', 'GIT_ALTERNATE_OBJECT_DIRECTORIES', 'GIT_CONFIG_GLOBAL', 'GIT_CONFIG_SYSTEM', 'GIT_CONFIG_NOSYSTEM', 'GIT_CONFIG_COUNT']);
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => key === 'TMPDIR' || key.startsWith('GIT_'))
    .map(([key, value]) => [key, safeEnv.has(key) && !sensitive.test(value) ? value : '[set; value omitted]']));
  const alternateFile = path.join(snapshot.exportRepo, 'objects/info/alternates');
  const alternates = [];
  const seen = new Set();
  function inspect(file, depth = 0) {
    if (seen.has(file) || depth > 8) return;
    seen.add(file);
    try {
      const entries = fs.readFileSync(file, 'utf8').trim().split('\n').filter(Boolean);
      alternates.push({ file, entries });
      for (const entry of entries) inspect(path.join(path.resolve(path.dirname(path.dirname(file)), entry), 'info/alternates'), depth + 1);
    } catch (error) { if (error.code !== 'ENOENT') alternates.push({ file, error: error.code }); }
  }
  inspect(alternateFile);
  const gitPath = withHomebrewPath(process.env.PATH).split(path.delimiter).map(dir => path.join(dir, 'git')).find(file => {
    try { fs.accessSync(file, fs.constants.X_OK); return true; } catch { return false; }
  });
  return { command: ['git', '--git-dir', snapshot.exportRepo, ...args], gitPath: gitPath || 'unresolved',
    sourceRepo: snapshot.sourceRepo || null, cwd: process.cwd(), env, alternates };
}

export async function makeBundle(snapshot, known, state) {
  const git = args => execute('git', ['--git-dir', snapshot.exportRepo, ...args], {
    state, timeout: 300000, ...(snapshot.snapshotCommit ? { env: offlineGitEnv(process.env) } : {}),
  });
  const bases = [];
  for (const oid of new Set(snapshot.snapshotCommit ? [] : known)) {
    if (!/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(oid)) continue;
    if (state.cancel) throw Object.assign(Error('bundle cancelled'), { code: state.cancel });
    if ((await git(['cat-file', '-e', oid + '^{commit}'])).code) continue;
    if ((await git(['merge-base', '--is-ancestor', oid, snapshot.commit])).code === 0) bases.push('^' + oid);
  }
  // A readable commit header does not guarantee pack-objects can walk its tree.
  // Try fewer prerequisites, then a self-contained pack. Never retry cancellation.
  const plans = bases.length ? [bases] : [];
  if (bases.length > 1) plans.push(bases.slice(0, Math.floor(bases.length / 2)));
  plans.push([]);
  for (const exclusions of plans) {
    if (snapshot.scanId) {
      const scanEnv = withObjectAlternates(process.env, snapshot.scanAlternates || []);
      const shipped = snapshot.snapshotCommit ? { ...snapshot, sourceRepo: snapshot.exportRepo } : snapshot;
      await scanTransfer(shipped, 'history', exclusions.map(oid => oid.slice(1)), state,
        snapshot.snapshotCommit ? offlineGitEnv(scanEnv) : scanEnv);
    }
    const file = path.join(snapshot.temp, 'transfer-' + randomUUID() + '.bundle');
    const args = ['bundle', 'create', file, 'refs/heads/export', ...exclusions];
    const result = await git(args);
    if (!result.code) return file;
    fs.rmSync(file, { force: true });
    const diagnostics = { ...bundleDiagnostics(snapshot, args), exit: result.code };
    state.onBundleFailure?.(diagnostics);
    if (state.cancel || !exclusions.length || result.code === 124) {
      try { checked(result, exclusions.length ? 'incremental bundle' : 'full bundle'); }
      catch (error) {
        error.bundleDiagnostics = diagnostics;
        error.message += '\nbundleDiagnostics=' + JSON.stringify(error.bundleDiagnostics);
        throw error;
      }
    }
  }
}

// Local short critical sections merge shared JSON without losing another shard's host/key.
export async function withStateLock(file, operation, maxAttempts = 1500, state, deadline) {
  const lock = `${file}.lock`, owner = path.join(lock, 'owner');
  for (let attempt = 0; ; attempt++) {
    if (state?.cancel) throw Object.assign(Error('cancelled while waiting for state lock'), { code: state.cancel });
    if (deadline !== undefined && Date.now() >= deadline) throw Object.assign(Error(`state lock deadline expired: ${lock}`), { code:124 });
    try { fs.mkdirSync(lock); break; }
    catch (error) {
      if (error.code !== 'EEXIST') throw error;
      // BC-145: a holder that died (killed runner) must not block later runs.
      let holder = null, age = 0;
      try { holder = Number(fs.readFileSync(owner, 'utf8')); } catch { /* owner not written yet */ }
      try { age = Date.now() - fs.statSync(lock).mtimeMs; } catch { continue; }
      let dead = false;
      if (Number.isInteger(holder) && holder > 0) { try { process.kill(holder, 0); } catch (e) { dead = e.code === 'ESRCH'; } }
      else dead = age > 30000;
      if (dead) { try { fs.rmSync(lock, { recursive: true, force: true }); } catch { /* another waiter removed it */ } continue; }
      if (attempt >= maxAttempts) throw Error(`state lock busy: ${lock} held by pid ${holder ?? 'unknown'} for ${Math.round(age / 1000)}s`);
      await pause(Math.min(50, (deadline ?? Infinity) - Date.now()));
    }
  }
  try { fs.writeFileSync(owner, String(process.pid)); } catch { /* best effort */ }
  try {
    if (state?.cancel) throw Object.assign(Error('cancelled while waiting for state lock'), { code: state.cancel });
    return await operation();
  } finally { fs.rmSync(lock, { recursive: true, force: true }); }
}

async function mergeState(file, key, value, state, deadline) {
  return withStateLock(file, () => {
    let data = {}; try { data = JSON.parse(fs.readFileSync(file, 'utf8')); } catch (error) { if (error.code !== 'ENOENT') throw error; }
    data[key] = value; writeJSON(file, data);
  }, undefined, state, deadline);
}

export async function refreshToolchains(rows, state, { diagnostic = false } = {}) {
  const file = path.join(sharedDir(), 'devbox-toolchains.json');
  const hosts = new Map(rows.filter(row => row.target && row.policy === 'open' && !row.resolverOnly).map(row => [row.host, row]));
  const current = host => {
    try { return JSON.parse(fs.readFileSync(file, 'utf8'))[host]; } catch { return null; }
  };
  return Promise.all([...hosts].sort(([a], [b]) => a.localeCompare(b)).map(async ([host, row]) => {
    const probe = async () => {
      const cached = diagnostic ? null : current(host);
      const age = Date.now() / 1000 - cached?.probedAt;
      if (cached?.target === row.target && age >= 0 && age < 3600) return { host, ...cached };
      const result = await ssh(row, 'toolchains', { diagnostic }, { state, timeout: 12000, noRetry: true, killGrace: 1000 });
      if (result.code) return { host, exit: result.code };
      const { tools, packageManager, installedCandidates, aptPackage } = JSON.parse(result.stdout);
      if (!['clang++', 'clang', 'c++'].every(tool => Object.hasOwn(tools, tool) && (tools[tool] === null
          || typeof tools[tool]?.path === 'string' && path.posix.isAbsolute(tools[tool].path)
          && (tools[tool].version === null || typeof tools[tool].version === 'string')))) throw Error('invalid toolchain probe');
      const fact = { target: row.target, probedAt: Date.now() / 1000, tools };
      if (!diagnostic) await mergeState(file, host, fact, state);
      return diagnostic ? { host, tools, packageManager, installedCandidates, aptPackage } : { host, ...fact };
    };
    try {
      return diagnostic ? await probe() : await withStateLock(path.join(sharedDir(), `devbox-toolchains-${host}`), probe, 260, state);
    } catch { return { host, exit: 1 }; } // Unknown never grants a capability.
  }));
}

function dynamicMetricHosts() {
  try {
    const fd = fs.openSync(path.join(sharedDir(), 'machine.conf'), fs.constants.O_RDONLY | fs.constants.O_NONBLOCK);
    let conf;
    try {
      if (!fs.fstatSync(fd).isFile()) return new Set();
      conf = fs.readFileSync(fd, 'utf8');
    } finally { fs.closeSync(fd); }
    const values = key => [...conf.matchAll(new RegExp(`^[ \\t]*${key}[ \\t]*=[ \\t]*([^\\n]*)`, 'gm'))].map(match => match[1].trim());
    const enabled = values('DEVBOX_DYNAMIC_ADMISSION'), hosts = values('DEVBOX_DYNAMIC_HOSTS');
    return new Set(conf.endsWith('\n') && enabled.length === 1 && enabled[0] === '1' && hosts.length === 1 ? hosts[0].split(',') : []);
  } catch { return new Set(); }
}

export async function refreshHostMetrics(rows, state, { force = false, timeout = 15000, periodic = false, profile } = {}) {
  if (state.cancel || timeout <= 0) return;
  const enabled = periodic ? new Set() : dynamicMetricHosts();
  const hosts = new Map(rows.filter(row => periodic || row.dynamic || enabled.has(row.host)).map(row => [row.host, row]));
  const samples = periodic ? {} : sharedHostSamples(sharedDir(), "linux", [...hosts.keys()]);
  await Promise.all([...hosts].map(async ([host, row]) => {
    const file = path.join(sharedDir(), 'devbox-metrics', `${host}.json`);
    const requestedAt = Date.now() / 1000;
    const layoutMatches = value => !row.inputsMount || (value?.diskRoot === row.registeredRoot && value?.inputsMount === row.inputsMount);
    const valid = value => layoutMatches(value) && Number.isInteger(value?.cores) && value.cores > 0
      && [value.load5, value.memAvailableGiB, value.freeGiB].every(item => Number.isFinite(item) && item >= 0);
    const currentSample = () => {
      try {
        const value = JSON.parse(fs.readFileSync(file, 'utf8'));
        return valid(value) && Number.isFinite(value.at) && value.at <= Date.now() / 1000 ? value : null;
      } catch { return null; }
    };
    const fresh = () => {
      const current = currentSample();
      return (!profile || (Number.isFinite(current?.load1) && ['io_some_avg10', 'io_some_avg60', 'io_full_avg10'].every(name => Number.isFinite(current?.[name]))))
        && (current?.at ?? -Infinity) >= requestedAt - (periodic ? 3600 : force ? 0 : 60);
    };
    try {
      if ((!periodic && samples[host] && layoutMatches(samples[host]) && (!profile || requestedAt - samples[host].at < 60)) || fresh()) {
        // Fresh admission metrics don't renew the independent hardware probe.
        if (row.dynamic && !periodic) await hostRoot(row, state, { deadline: requestedAt * 1000 + timeout });
        return;
      }
      fs.mkdirSync(path.dirname(file), { recursive: true });
      await withStateLock(file, async () => {
        const deadline = requestedAt * 1000 + timeout;
        if (state.cancel || deadline <= Date.now() || ((periodic || !row.dynamic) && fresh())) return;
        try {
          const root = periodic ? validateRegisteredRoot(row.registeredRoot) : await hostRoot(row, state, { deadline });
          if (state.cancel || deadline <= Date.now() || fresh()) return;
          const at = Date.now() / 1000;
          const result = await ssh(row, 'metrics', periodic ? { root, user: row.user } : { root },
            { state, timeout: deadline - Date.now(), ...(periodic ? { noRetry: true, killGrace: 1000 } : {}) });
          const { cores, load1, load5, memAvailableGiB, freeGiB, diskTotalGiB, ...readings } = JSON.parse(checked(result, 'host sample'));
          const sample = { at, cores, load1, load5, memAvailableGiB, freeGiB };
          if (Number.isFinite(diskTotalGiB) && diskTotalGiB > 0) sample.diskTotalGiB = diskTotalGiB;
          if (row.inputsMount) {
            for (const name of ['diskRoot', 'inputsMount']) sample[name] = readings[name];
            for (const name of ['inputsFreeGiB', 'inputsTotalGiB']) {
              if (Number.isFinite(readings[name]) && readings[name] >= 0) sample[name] = readings[name];
            }
          }
          for (const name of ['io_some_avg10', 'io_some_avg60', 'io_full_avg10']) {
            const reading = readings[name];
            sample[name] = Number.isFinite(reading) && reading >= 0 && reading <= 100 ? reading : null;
          }
          if (!valid(sample)) throw Error('invalid host sample');
          writeJSON(file, sample);
        } catch (error) {
          if (!periodic) throw error;
          writeJSON(file, { ...currentSample(), sampleFailedAt: Date.now() / 1000 });
        }
      }, Math.floor(timeout / 50), state);
    } catch {
      if (periodic) console.error(`devbox lease sweep: could not update sample cache for ${host}`);
      // Admission handles an unavailable sample using the registered static slots.
    }
  }));
}

function validateRegisteredRoot(registeredRoot) {
  if (registeredRoot != null && (typeof registeredRoot !== 'string' || !/^\/[A-Za-z0-9_./-]+$/.test(registeredRoot) || path.posix.normalize(registeredRoot) !== registeredRoot || registeredRoot === '/' || registeredRoot.split('/').some(part => ['.', '..', '.ssh', '.claude'].includes(part)))) throw Error('invalid registered runner root');
  return registeredRoot;
}

export async function hostRoot(row, state, options = {}) {
  // A registered root pins the workspace and probe filesystem, not the facts.
  const registeredRoot = validateRegisteredRoot(row.registeredRoot);
  const cached = state?.hostRoots?.get(row.host);
  if (cached?.user === row.user && cached.registeredRoot === registeredRoot && cached.inputsMount === row.inputsMount && cached.until > Date.now()) return cached.root;
  const operation = () => resolveHostRoot(row, state, options);
  const root = await (state?.currentAttemptTiming?.measure('hostRoot', operation) || operation());
  if (state) (state.hostRoots ||= new Map()).set(row.host, { root, user: row.user, registeredRoot, inputsMount: row.inputsMount, until: Date.now() + 60000 });
  return root;
}

function discoveredRoot(root) {
  return typeof root === 'string' && root.startsWith('/') && root.endsWith('/devbox-run') && !root.includes('\0') && !root.split('/').includes('..');
}

async function resolveHostRoot(row, state, { deadline, killGrace } = {}) {
  const cacheFile = path.join(cacheDir(), 'devbox-hosts.json');
  return withStateLock(path.join(cacheDir(), `devbox-probe-${row.host}`), async () => {
  let cache = {}; try { cache = JSON.parse(fs.readFileSync(cacheFile, 'utf8')); } catch (error) { if (error.code !== 'ENOENT') throw error; }
  let entry = cache[row.host];
  const usable = entry?.user === row.user && Number.isInteger(entry.cores) && entry.cores > 0
    && (row.registeredRoot != null || discoveredRoot(entry.root));
  const age = Date.now() - Date.parse(entry?.probedAt);
  const layoutMatches = !row.inputsMount || entry?.inputsMount === row.inputsMount && Number.isFinite(entry?.inputsFreeGiB);
  const fresh = layoutMatches && Number.isFinite(age) && age >= 0 && age < 3600000 && (!row.registeredRoot || entry.root === row.registeredRoot);
  if (!usable || !fresh && !(entry.retryProbeAfter > Date.now())) {
    const timeout = Math.min(usable ? 10000 : 60000, deadline === undefined ? Infinity : deadline - Date.now());
    if (timeout <= 0) {
      if (usable) return row.registeredRoot || entry.root;
      throw Object.assign(Error('root probe deadline expired'), { code:124 });
    }
    try {
      const probed = JSON.parse(checked(await ssh(row, 'probe', { user: row.user, root: row.registeredRoot ?? undefined }, { state, timeout, deadline, killGrace, noRetry: usable || deadline !== undefined }), 'root probe').trim());
      if (probed.user !== row.user || !Number.isInteger(probed.cores) || probed.cores < 1
          || !Number.isFinite(Date.parse(probed.probedAt))
          || (row.registeredRoot ? probed.root !== row.registeredRoot : !discoveredRoot(probed.root))) throw Error('invalid host probe facts');
      entry = probed;
      await mergeState(cacheFile, row.host, entry, state, deadline);
    } catch (error) {
      if (!usable || state.cancel || /permission denied|gssapi|authentication failed/i.test(error.message)) throw error;
      // Keep last-known hardware/root without renewing the observation age.
      entry = { ...entry, retryProbeAfter: Date.now() + 60000 };
      await mergeState(cacheFile, row.host, entry, state, deadline);
      console.error(`devbox-run: stale host probe ${row.host}; refresh unavailable, retaining last-known facts`);
    }
  }
  return row.registeredRoot || entry.root;
  }, deadline === undefined ? undefined : Infinity, state, deadline);
}

export async function prepareSeeds(opts, temp, state, runGit = execute) {
  for (const input of opts.inputs) {
    if (!input.seed) continue;
    const local = path.resolve(opts.repo, input.seed);
    if (input.seed.startsWith('cmd:') || !fs.existsSync(local) && /\s/.test(input.seed)) {
      input.seedCommand = input.seed.replace(/^cmd:/, '');
      if (transferFindings(input.seedCommand, { dsl: true }).length) throw Error(`pre-transfer credential gate refused seed command for ${input.name}`);
      continue;
    }
    if (!fs.existsSync(local)) throw Error(`seed source missing for ${input.name}`);
    const isFile=fs.lstatSync(local).isFile();
    if(input.archiveHash && !isFile) throw Error('archiveHash applies only to file seeds');
    const files = [];
    const inspect = file => {
      const scopedPath=file===opts.repo || file.startsWith(opts.repo+path.sep) ? path.relative(opts.repo,file) : file;
      if (sensitiveFile.test(file) || /(?:^|\/)(?:cookies?|sessions?|login|\.npmrc|\.claude|\.trae|Library)(?:\/|$)/i.test(scopedPath)) throw Error(`private seed path refused for ${input.name}`);
      const stat = fs.lstatSync(file);
      if (stat.isSymbolicLink() || (!stat.isFile() && !stat.isDirectory())) throw Error('seed symlink/special file refused');
      if (stat.isDirectory()) for (const name of fs.readdirSync(file)) inspect(path.join(file,name));
      else files.push(file);
    };
    inspect(local);
    const seedRepo=path.join(temp,`seed-${input.name}`); fs.mkdirSync(seedRepo);
    const content=path.join(seedRepo,'content'); fs.cpSync(local,content,{recursive:true});
    files.length=0; inspect(content);
    const actual=await fingerprint(content), seedAllow=seedAllowEntries(), seedFindings=[];
    for (const file of files) {
      const bytes = fs.readFileSync(file);
      if (bytes.subarray(0,6).toString() === 'bplist') throw Error('binary plist seed needs a source-only export');
      if (bytes.includes(0)) continue;
      // Name the file (relative to the seed) and the matched key so callers can tell a real secret from a false positive; never the value.
      const relative=isFile ? path.basename(local) : path.relative(content,file).split(path.sep).join('/');
      for (const hit of transferFindings(bytes.toString('utf8'), { dsl: /\.(?:gradle|kts|js|mjs|ts)$/.test(relative) }))
        if (!seedFindingAllowed(seedAllow,actual.hash,relative,hit)) seedFindings.push(`${JSON.stringify(relative)} key=${hit.key} count=${hit.count}`);
    }
    if (seedFindings.length) throw Error(`pre-transfer credential gate refused seed contents for ${input.name}: `
      + seedFindings.slice(0, 20).join('; ') + (seedFindings.length > 20 ? `; +${seedFindings.length - 20} more` : '')
      + '. Blank those fields in the seed, or add a repo-level allow entry in references/devbox-run.md for proven non-secrets.');
    if (actual.hash !== (input.archiveHash || input.hash) || input.sizeGiB > 0 && actual.bytes > input.sizeGiB * GiB) throw Error(`seed hash/size mismatch for ${input.name}`);
    const git = async (command, args, { config = [], timeout = 60_000 } = {}) => {
      const result = await runGit('git', ['-C', seedRepo, ...config, command, ...args], { state, timeout });
      const label = `seed snapshot for ${input.name}: git ${command}`;
      return checked(result, result.timedOut ? `${label} (timed out after ${timeout / 1000}s)` : label);
    };
    await git('init', ['-q']);
    // Large blobs go directly into a pack; loose-object compression alone is not enough.
    const timeout = Math.min(300_000, 60_000 + 5_000 * Math.ceil(actual.bytes / 100_000_000));
    await git('add', ['-f', '--', 'content'], { timeout, config: [
      '-c', 'core.compression=0', '-c', 'pack.compression=0', '-c', 'core.looseCompression=0',
    ] });
    await git('commit', ['-qm', 'Input seed'], { config: [
      '-c', 'user.name=Devbox input', '-c', 'user.email=devbox@example.invalid',
    ] });
    const commit = (await git('rev-parse', ['HEAD'])).trim();
    await scanTransfer({sourceRepo:seedRepo,commit,mode:'HEAD',scanId:'id-'+createHash('sha256').update('seed:'+actual.hash).digest('hex'),seed:{sha256:actual.hash,...(isFile ? {name:path.basename(local)} : {})}},'all',[],state);
    if(isFile) input.archiveHash ||= actual.hash;
    input.seedFile = path.join(temp, `seed-${input.name}.tar`);
    checked(await execute('tar',['-cf',input.seedFile,'-C',seedRepo,'content'],{state,env:{...process.env,COPYFILE_DISABLE:'1'}}), 'seed archive');
    input.seedBytes = fs.statSync(input.seedFile).size;
  }
}

function inputUsesCache(root, input) {
  return !input.path || input.path.startsWith(`${root}/inputs/`);
}
function inputPath(root,input) { return input.path || (input.archiveHash ? `${root}/inputs/.archive-cache/${input.archiveHash}` : `${root}/inputs/${input.name}/${input.hash}`); }
function indexedArchiveHash(input, entry) {
  if (input.archiveHash) return input.archiveHash;
  // A seedless take can reuse a file put in the archive store by an earlier
  // seeded call. Use the receipt as a layout hint, never as a filesystem root.
  if (!input.path && input.hash !== 'none' && typeof entry?.path === 'string'
      && entry.path.endsWith(`/inputs/.archive-cache/${input.hash}`)) return input.hash;
}
function uploadRates() { try {return JSON.parse(fs.readFileSync(path.join(cacheDir(),'devbox-upload-rates.json'),'utf8'));} catch(error) {if(error.code!=='ENOENT')throw error;return {};} }
async function recordUploadRate(host, sample, state) {
  const file=path.join(cacheDir(),'devbox-upload-rates.json');
  return withStateLock(file,()=>{
    const rates=uploadRates(), previous=rates[host];
    const samples=[...(previous?.samples || (previous ? [previous] : [])),sample]
      .filter(value=>Number.isFinite(value.at) && value.at<=sample.at && sample.at-value.at<=900 && Number.isFinite(value.MBps) && value.MBps>0)
      .slice(-5).map(({at,MBps,bytes,seconds})=>({at,MBps,bytes,seconds}));
    rates[host]={...sample,MBps:median(samples.map(value=>value.MBps)),samples};
    writeJSON(file,rates);
  },undefined,state);
}

const missingInputRecovery = 'For a reproducible input, rerun with the same hash, rebuildable=yes and seed=SOURCE, or reseed idle hosts with devbox-run.mjs prewarm and that declaration. For host-bound state, restore the exact input on an eligible host.';

function requireInputHost(plan) {
  const scores=Object.values(plan.slots);
  if (scores.some(value=>value.eligible)) return;
  if (scores.length && scores.every(score => score.uploadBudget)) {
    const refusals = new Map();
    for (const score of scores) if (!refusals.has(score.host))
      refusals.set(score.host, `${score.hardReasons.join('; ')}; ${score.uploadBudget.map(describeUploadBudget).join('; ')}`);
    throw uploadBudgetError('upload estimate exceeds budget on all eligible hosts', refusals);
  }
  const reasons = [...new Set(scores.flatMap(score => score.hardReasons))];
  const recovery = reasons.some(reason => reason.startsWith('missing non-rebuildable input ')) ? `; ${missingInputRecovery}` : '';
  throw Error('no eligible host: '+reasons.join('; ')+recovery);
}

function uploadBudgetError(reason, refusals) {
  const details = [...refusals].map(([host, message]) => `${host}: ${message}`).join('; ');
  return Object.assign(Error(`${reason}: ${details}`), { code:75, uploadBudgetRefusal:true });
}

const verifiedInput = (entry, input, now, ttlSec) => entry && (!input.path || entry.path === input.path)
  && Number.isFinite(entry.verifiedAt) && 0 <= now - entry.verifiedAt && now - entry.verifiedAt < ttlSec;

function scopedWarmPath(workspace, roots, project, slot) {
  return typeof workspace === 'string' && roots.some(root => {
    const prefix = `${root}/wt/${project}/`;
    if (!workspace.startsWith(prefix)) return false;
    const [store, id, ...rest] = workspace.slice(prefix.length).split('/');
    return store && store !== '.' && store !== '..' && id === slot && !rest.length;
  });
}

async function verifyInputs(row, inputs, opts, state, { force=false, timeout=60000, prepare, readOnly=false, deadline, killGrace=1000 }={}) {
  const settings = opts.inputSettings || inputSettings(sharedDir());
  const file = indexFile(cacheDir(),row.host); fs.mkdirSync(path.dirname(file),{recursive:true});
  // Verification holds the lock across SSH hashing; other shards wait for it (up to 20 min) and then reuse the fresh index.
  return withStateLock(file, async () => {
    const index = readIndex(cacheDir(),row.host), now=Date.now()/1000;
    const sshOptions = deadline === undefined ? {state,timeout} : {state,deadline,noRetry:true,killGrace};
    const root = prepare?.data.root || await hostRoot(row,state,{deadline:deadline ?? Date.now()+timeout,killGrace:sshOptions.killGrace});
    const warmRoots = [root, ...(state.treeSettings?.[row.host]?.extraRoots || [])];
    const probes=[];
    let droppedWarmPath = false;
    for (const input of inputs) {
      const key=inputKey(input)+(input.warm?'+'+row.slot:'');
      let entry=index.inputs[key];
      // Cache records prove freshness, not location. A host can switch its registered
      // runner root while its index still contains paths through the old alias.
      const archiveHash = indexedArchiveHash(input, entry);
      const target = input.warm ? entry?.path : inputPath(root, { ...input, archiveHash });
      const currentPath = input.warm ? scopedWarmPath(target, warmRoots, opts.project, row.slot) : entry?.path === target;
      if (!force && currentPath && verifiedInput(entry,input,now,settings.ttlSec)) continue;
      if (input.warm && !currentPath) {
        if (!entry) {
          let affinities={}; try { affinities=JSON.parse(fs.readFileSync(path.join(cacheDir(),'devbox-affinity.json'),'utf8')); } catch(error) {if(error.code!=='ENOENT')throw error;}
          const previous=affinities[opts.affinity] || (opts.warmCost !== undefined ? affinities[opts.legacyAffinity] : undefined);
          if(previous?.host!==row.host || previous?.slot!==row.slot || !Number.isFinite(Date.parse(previous.time)) || Date.parse(previous.time)>Date.now()+1000) continue;
          entry={legacyAffinityAt:Date.parse(previous.time)/1000};
        }
        // Discover the slot's workspace under its current roots, not through the old
        // index path. Without a workspace this optional input is simply cold.
        const workspace=JSON.parse(checked(await ssh(row,'warm-path',{root,project:opts.project,key:opts.snapshot.storeKey,slot:row.slot},sshOptions),'warm workspace verification'));
        if (!workspace) {
          droppedWarmPath ||= Object.hasOwn(index.inputs, key);
          delete index.inputs[key];
          continue;
        }
        entry={...entry,path:workspace};
      }
      probes.push({...input,archiveHash,key,path:input.warm ? entry.path : target,...(entry?.legacyAffinityAt?{legacyAffinityAt:entry.legacyAffinityAt}:{})});
    }
    if (probes.length || prepare) {
      const paths = prepare ? Object.fromEntries(prepare.inputs.map(input => [input.name,
        inputPath(root, { ...input, archiveHash: indexedArchiveHash(input, index.inputs[inputKey(input)]) })])) : undefined;
      const result=await ssh(row,prepare ? 'inputs-ready' : 'inputs',{root,inputs:probes,affinity:opts.affinity,
        ...(prepare ? { control: prepare.data.control, paths, defaultPaths: Object.fromEntries(prepare.inputs.map(input => [input.name, inputPath(root, input)])) } : {}),
        ...(readOnly ? { readOnly:true } : {}),
        legacyAffinity:opts.warmCost !== undefined ? opts.legacyAffinity : undefined},sshOptions);
      const response=JSON.parse(checked(result,'input verification'));
      const records=prepare ? response.records : response;
      if (prepare) prepare.result=response;
      for (const record of records) {
        if (!probes.some(input=>input.key===record.key)) throw Error('unexpected input verification record');
        const measuredInput = probes.find(input=>input.key===record.key);
        state.currentAttemptTiming?.addInput(measuredInput.name, 'verifySec', record.verificationSec || 0);
        if (record.present) index.inputs[record.key]={path:record.path,bytes:record.bytes,verifiedAt:Date.now()/1000,...(probes.find(input=>input.key===record.key).legacyAffinityAt?{legacyAffinityAt:probes.find(input=>input.key===record.key).legacyAffinityAt}:{})};
        else delete index.inputs[record.key];
      }
    }
    if (probes.length || prepare || droppedWarmPath) writeJSON(file,index);
    return index;
  }, 24000, state, deadline);
}
async function inputPlan(opts,rows,state) {
  const settings=opts.inputSettings || inputSettings(sharedDir()), indices={}, holds={}, durations={};
  const timings=readTimings(opts.snapshot.storeKey);
  // BC-147: host-level inputs are verified once per host (hosts in parallel), not once per slot;
  // only per-slot warm inputs are checked for the remaining slots of a host.
  const byHost=new Map(); for (const row of rows) byHost.set(row.host,[...(byHost.get(row.host) || []),row]);
  await Promise.all([...byHost.values()].map(async hostRows => {
    let first=true;
    for (const row of hostRows) {
      const wanted=first ? opts.placementInputs : opts.placementInputs.filter(input=>input.warm);
      if (first || wanted.length) {
        try { indices[row.host]=await verifyInputs(row,wanted,opts,state,{timeout:Math.min(15000,opts.deadline-Date.now())}); }
        catch (error) {
          if (!row.inputsMount || ![72, employeeDiskExit].includes(error.code)) throw error;
          indices[row.host] = null; break; // Let res reject this mount; keep other hosts eligible.
        }
      }
      first=false;
    }
  }));
  for (const row of rows) {
    try { holds[row.slot]=Object.fromEntries(fs.readFileSync(path.join(lockPath(sharedDir(),row.slot),'info'),'utf8').trim().split('\n').map(line=>line.split('\t'))); }
    catch(error) { if(error.code!=='ENOENT') throw error; }
    durations[row.slot]=timings.slots?.[row.slot]?.durationSec;
  }
  const history=timings.commands?.[opts.commandKey]?.placement || {};
  for(const input of opts.placementInputs)if(input.warm) input.costSec=warmCost(history,opts.warmCost) ?? input.costSec;
  const table=placement(rows,opts.placementInputs,indices,history,{...settings,holds,durations,uploadRates:uploadRates(),deadlineSec:Math.max(0,(opts.deadline-Date.now())/1000)});
  const bySlot = new Map(rows.map(row => [row.slot, row]));
  const slots = Object.fromEntries(table.map(value => {
    const row = bySlot.get(value.slot);
    const missing = uniqueInputs(opts.placementInputs.filter(input => !input.warm && value.missing.includes(input.name)));
    const extraDiskGiB = missing.reduce((sum, input) => sum + input.sizeGiB, 0);
    const inputsDiskGiB = row.inputsMount ? missing.filter(input => inputUsesCache(row.registeredRoot, input))
      .reduce((sum, input) => sum + input.sizeGiB, 0) : 0;
    const unavailable = indices[row.host] === null;
    return [value.slot, { ...value, extraDiskGiB, inputsDiskGiB, ...(unavailable ? {
      eligible: false, hardReasons: [...value.hardReasons, 'registered input disk unavailable or below reserve'],
    } : {}) }];
  }));
  return {version:1,at:Date.now()/1000,waitCapSec:settings.maxWaitSec,
    workspaceWarmth:opts.placementInputs.some(input=>input.warm),slots};
}
async function seedInputs(row,data,opts,attempt,state,emit,remaining,recordRun) {
  const settings=opts.inputSettings || inputSettings(sharedDir());
  const prepare={data,inputs:opts.inputs};
  const index=await verifyInputs(row,[...opts.inputs,...(opts.placementInputs || []).filter(input=>input.warm)],opts,state,{force:true,timeout:remaining(),prepare});
  attempt.seeds=[];
  attempt.cachedSeeds=opts.inputs.filter(input=>input.archiveHash && index.inputs[inputKey(input)]).map(input=>({name:input.name,archiveHash:input.archiveHash,path:index.inputs[inputKey(input)].path}));
  attempt.unseededInputs=[];
  attempt.missingInputs=[...(attempt.missingInputs || []).filter(name=>name.startsWith('warm.')),...opts.inputs.filter(input=>!index.inputs[inputKey(input)]).map(input=>input.name)];
  const missing = uniqueInputs(opts.inputs.filter(input => !index.inputs[inputKey(input)]));
  const missingGiB = missing.reduce((sum, input) => sum + input.sizeGiB, 0);
  const cacheGiB = row.inputsMount ? missing.filter(input => inputUsesCache(data.root, input))
    .reduce((sum, input) => sum + input.sizeGiB, 0) : 0;
  const disk = prepare.result;
  if (disk.free / GiB - (missingGiB - cacheGiB) < 53) throw Object.assign(Error('input workspace disk guard'), { code:72 });
  if (row.inputsMount && !(disk.inputsFreeGiB - cacheGiB > Math.max(2, Math.ceil(disk.inputsTotalGiB * GiB / 10) / GiB)))
    throw Object.assign(Error('input cache employee disk reserve'), { code: employeeDiskExit });
  for (const input of opts.inputs) {
    if (index.inputs[inputKey(input)]) continue;
    if (!input.rebuildable) throw Error(`missing non-rebuildable input ${input.name} after acquisition; ${missingInputRecovery}`);
    const target=inputPath(data.root,input);
    const seedCost=input.seedCommand !== undefined ? observedCost(input,readTimings(opts.snapshot.storeKey).commands?.[opts.commandKey]?.placement) : 0;
    if (!input.seed || input.seedCommand !== undefined && seedCost>settings.seedMaxSec && !opts.prewarm) {
      const message=input.seed
        ? `input ${input.name}: seed command skipped (cost ${seedCost}s > limit ${settings.seedMaxSec}s); the remote command must create ${target}; use --prewarm to seed first`
        : `input ${input.name}: no seed; the remote command must create ${target}`;
      attempt.unseededInputs.push({name:input.name,path:target,message});
      emit(`[shard ${opts.shard}] ${message}\n`);
      state.currentAttemptTiming?.missingRebuild(input.name); continue;
    }
    if (input.path) throw Error('seed destinations must use the runner input store');
    const seedOperation=async()=>{
    if(input.archiveHash) {
      const current=await verifyInputs(row,[input],opts,state,{force:true,timeout:remaining()});
      if(current.inputs[inputKey(input)]) {
        index.inputs[inputKey(input)]=current.inputs[inputKey(input)];
        attempt.seedMapChanged=true;
        attempt.cachedSeeds.push({name:input.name,archiveHash:input.archiveHash,path:target});
        emit(`[shard ${opts.shard}] reused archive cache ${input.archiveHash}\n`); return;
      }
    }
    let estimate = input.seedFile ? uploadEstimate(input,uploadRates()[row.host]) : null;
    if (input.seedBytes >= uploadProbeThreshold && !estimate) {
      try {attempt.rateProbe=await measureUpload(row,data.root,state,{timeout:Math.min(45000,remaining())});}
      catch(error) {
        attempt.rateProbe=error.probeReceipt;
        if(/permission denied|gssapi|authentication failed/i.test(error.message) || error.probeReceipt?.cleanup?.clean!==true) throw error;
        throw Object.assign(Error('bounded upload probe failed; reselecting before large input transfer'),{inputTransferDeadline:true,code:75});
      }
      estimate = uploadEstimate(input,{ at:Date.now()/1000, MBps:attempt.rateProbe.upload.MBps });
    }
    const remainingSec = remaining()/1000;
    const refuse = (reason, detail) => Object.assign(Error(`${reason}; ${describeUploadBudget(detail)}`),
      { code:75, inputTransferDeadline:true, uploadBudgetRefusal:true });
    if(estimate && estimate.estimateSec >= remainingSec)
      throw refuse('seed upload estimate exceeds remaining input budget', { ...estimate, remainingSec });
    const started=performance.now();
    let verified;
    try {
    if (input.seedFile) {
      const timeout = remaining(), archiveBytes = input.seedBytes;
      const abort = new AbortController(), watch = watchSeedUpload(archiveBytes,remaining,{plannedMBps:estimate?.MBps});
      let receiver, overBudget, result;
      const timer = setInterval(() => {
        if (state.cancel || overBudget) return;
        overBudget = watch.check();
        if (overBudget) abort.abort();
      }, 1000);
      try {
        result = await ssh(row,'seed',{root:data.root,path:target,hash:input.hash,archiveHash:input.archiveHash,sizeGiB:input.sizeGiB},{
          inputFile:input.seedFile,state,timeout,abortSignal:abort.signal,
          onStderrLine: line => {
            const progress = seedProgress(line);
            if (progress) { receiver = progress; watch.observe(progress); }
          },
        });
      } finally { clearInterval(timer); }
      const durationSec = (performance.now()-started)/1000;
      if (overBudget && result.code && !state.cancel) {
        // Killing SSH can race the receiver's atomic publish. Only a live hash
        // readback (not sender bytes or the last progress line) proves success.
        const deadline = Date.now() + Math.min(120000, remaining());
        try {
          const index = await verifyInputs(row,[input],opts,state,{force:true,deadline,killGrace:0});
          if (index.inputs[inputKey(input)]?.path === target) verified = index;
        } catch { /* Unconfirmed; keep the budget refusal. */ }
      }
      if (!result.code || verified) overBudget = null;
      const transfer = { name:input.name, archiveBytes, streamedBytes:result.stdinBytes || 0, durationSec,
        averageMBps:(result.stdinBytes || 0)/1e6/Math.max(durationSec,0.001), timeoutSec:timeout/1000,
        exit:overBudget ? 75 : verified ? 0 : result.code, ...(receiver ? { receiver } : {}),
        ...(overBudget ? { budgetRefusal:overBudget } : {}), ...(verified ? { publishRecovered:true } : {}) };
      (attempt.seedTransfers ||= []).push(transfer);
      if(!result.code && transfer.streamedBytes>=1024*1024 && durationSec>=1) await recordUploadRate(row.host,{at:Date.now()/1000,MBps:transfer.averageMBps,bytes:transfer.streamedBytes,seconds:durationSec},state);
      emit(`[shard ${opts.shard}] input seed transfer ${JSON.stringify(transfer)}\n`);
      if (overBudget) throw refuse('seed upload stopped: estimated remaining transfer exceeds budget',
        { ...overBudget, name:input.name });
      if (transfer.exit) checked(result,'input seed');
    }
    else {
      const job=`mkdir -p ${quote(path.posix.dirname(target))} && DEVBOX_INPUT_PATH=${quote(target)} bash -c ${quote(input.seedCommand)}`;
      attempt.seedStarted=true;
      const result=await ssh(row,'run',{...data,command:job,env:{},seconds:remaining()/1000},{state,timeout:remaining(),onOutput:emit});
      state.currentAttemptTiming?.addInput(input.name, 'rebuildSec', (performance.now()-started)/1000);
      const cleanup=await ssh(row,'cleanup',{...data,started:true},{state,cancellable:false,timeout:35000});
      if (cleanup.code || !cleanup.stdout.includes('group-gone')) throw Error('seed command cleanup unconfirmed');
      checked(result,'input seed command');
      attempt.seedStarted=false;
      // Each supervisor control directory is single-use.
      data.control=`${data.root}/runs/${randomUUID()}`;
      recordRun();
      checked(await ssh(row,'inspect',{...data,reuseAllowed:false},{state,timeout:remaining()}),'post-seed preparation');
    }
    verified ||= await verifyInputs(row,[input],opts,state,{force:true,timeout:remaining()});
    if (!verified.inputs[inputKey(input)]) throw Error(`seed hash/size mismatch for ${input.name}`);
    const seed={name:input.name,key:inputKey(input),durationSec:(performance.now()-started)/1000,path:target};
    attempt.seeds.push(seed); emit(`[shard ${opts.shard}] seeded ${input.name}; hash verified\n`);
    } finally { state.currentAttemptTiming?.addInput(input.name, 'seedSec', (performance.now()-started)/1000); }
    };
    if(input.archiveHash) {
      const lockFile=path.join(cacheDir(),'devbox-seed-locks',row.host+'-'+input.archiveHash);
      fs.mkdirSync(path.dirname(lockFile),{recursive:true});
      const waiting=performance.now();
      await withStateLock(lockFile,async()=>{attempt.seedCacheWaitSec=(attempt.seedCacheWaitSec || 0)+(performance.now()-waiting)/1000; await seedOperation();},Math.max(1,Math.floor(remaining()/50)),state);
    } else await seedOperation();
  }
  const paths=Object.fromEntries(opts.inputs.map(input=>[input.name,index.inputs[inputKey(input)]?.path || inputPath(data.root,input)]));
  const inputMap=path.join(data.control,'inputs.json');
  if (attempt.seeds.length || attempt.seedMapChanged) checked(await ssh(row,'input-map',{...data,paths},{state,timeout:remaining()}),'post-seed input path map and disk check');
  attempt.inputPaths=paths; return inputMap;
}

async function reportUncreatedInputs(row,data,opts,attempt,state,emit) {
  try {
    const inputs=attempt.unseededInputs.map(({name,path})=>({name,path}));
    // Check existence, not hash validity: a created but invalid input is not an absent one.
    const records=JSON.parse(checked(await ssh(row,'input-exists',{root:data.root,inputs},{state,cancellable:false,timeout:30000}),'input existence check'));
    attempt.uncreatedInputs=records.filter(record=>!record.exists).map(({name,path})=>{
      const message=`input ${name} was never created at ${path}`;
      emit(`[shard ${opts.shard}] ${message}\n`);
      return {name,path,message};
    });
  } catch (error) {
    attempt.inputExistenceError=error.message;
    emit(`[shard ${opts.shard}] input existence check: ${error.message}\n`);
  }
}

function timingFile(repoId) { return path.join(cacheDir(), 'timings', `${repoId}.json`); }

function readTimings(repoId) {
  try { return JSON.parse(fs.readFileSync(timingFile(repoId), 'utf8')); }
  catch (error) { if (error.code !== 'ENOENT') throw error; return { version: 1, units: {}, commands: {} }; }
}

async function recordTimings(repoId, commandKey, shards, costClass) {
  const file = timingFile(repoId);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  await withStateLock(file, () => {
    const history = readTimings(repoId); history.units ||= {}; history.commands ||= {}; history.slots ||= {}; history.version = 1;
    const update = (map, key, durationSec) => {
      if (!Number.isFinite(durationSec) || durationSec <= 0) return;
      const previous = map[key], samples = previous?.samples || 0;
      map[key] = { ...previous, durationSec: ((previous?.durationSec || 0) * samples + durationSec) / (samples + 1), samples: samples + 1, updatedAt: new Date().toISOString() };
    };
    for (const shard of shards) {
      const units = new Map();
      for (const attempt of shard.attempts || []) for (const record of attempt.unitTimings || []) {
        if (!record.exit) units.set(record.unit, record.durationSec);
      }
      for (const [unit, duration] of units) update(history.units, unit, duration);
    }
    for (const shard of shards) for (const attempt of shard.attempts || []) {
      const command=history.commands[commandKey] ||= {};
      const thermal=command.placement ||= {cold:[],warm:[],inputs:{}};
      const usage = Object.setPrototypeOf(command.unitUsage ||= {}, null);
      for (const sample of attempt.unitTimings || []) {
        if (sample.exit || !Number.isFinite(sample.cpuCores) || sample.cpuCores < 0
            || !Number.isFinite(sample.peakRssBytes) || sample.peakRssBytes <= 0) continue;
        const previous = usage[sample.unit] || {};
        usage[sample.unit] = {
          cpuCores: Math.max(previous.cpuCores || 0, sample.cpuCores),
          peakRssBytes: Math.max(previous.peakRssBytes || 0, sample.peakRssBytes),
        };
      }
      for (const seed of attempt.seeds || []) {
        const observations=thermal.inputs[seed.key] ||= []; observations.push(seed.durationSec); if(observations.length>21) observations.shift();
      }
      if (attempt.exit || !attempt.returned || !attempt.commandDurationSec) continue;
      if (costClass && attempt.commandStarted && !attempt.retainedRun) {
        const { cores, rssBytes: rss } = attempt.observedUsage || {};
        const costs = command.costs ||= {};
        costs[costClass] = recentUsage([...(costs[costClass] ?? []), { at: Date.now(), cores, memory: rss / GiB }]);
      }
      update(history.slots,attempt.slot,attempt.commandDurationSec);
      if (attempt.leaseDurationSec > attempt.commandDurationSec) {
        const overhead = command.overhead ||= [];
        overhead.push(attempt.leaseDurationSec - attempt.commandDurationSec + (attempt.unitSourcePreparationSec || 0));
        if (overhead.length > 21) overhead.shift();
      }
      if (attempt.leaseDurationSec > 0) {
        const leases = command.leaseDurations ||= [];
        leases.push(attempt.leaseDurationSec);
        if (leases.length > 21) leases.shift();
      }
      const samples=thermal[attempt.warmWorkspace?'warm':'cold'] ||= [];
      samples.push(attempt.commandDurationSec); if(samples.length>21) samples.shift();
      const cacheClass=attempt.warmWorkspace?'warm':'cold';
      const missing=attempt.missingInputs.filter(name=>attempt.declaredInputKeys?.[name] && !(attempt.seeds || []).some(seed=>seed.name===name));
      const base=thermal.baselines ||= {cold:[],warm:[]};
      const runs=thermal.rebuildRuns ||= {};
      if (!missing.length && !(attempt.seeds || []).length) {
        base[cacheClass].push(attempt.commandDurationSec); if(base[cacheClass].length>21) base[cacheClass].shift();
      } else if (missing.length===1) {
        const key=attempt.declaredInputKeys[missing[0]];
        const values=runs[key+'+'+cacheClass] ||= []; values.push(attempt.commandDurationSec); if(values.length>21) values.shift();
        if(base[cacheClass].length>=3) thermal.inputs[key]=values.map(value=>Math.max(0,value-median(base[cacheClass])));
      }

      if (attempt.warmWorkspace && thermal.cold.length && thermal.warm.length>=3) command.rebuildCostSec=warmCost(thermal);
    }
    if (shards.length && shards.every(shard => !shard.exit && !shard.skipped)) {
      update(history.commands, commandKey, shards.reduce((total, shard) => total + (shard.attempts.at(-1).commandDurationSec || 0), 0));
    }
    writeJSON(file, history);
  });
}

async function planPrewarm(opts, state) {
  const rows = runRows(opts).filter(row => eligibleSlot(opts, row));
  if (opts.host !== undefined) {
    if (!registryRows(sharedDir()).some(row => row.host === opts.host))
      throw Error(`unknown prewarm host ${opts.host}: no registered mapped slot`);
    if (!rows.length)
      throw Error(`ineligible prewarm host ${opts.host}: no open slot satisfies required capabilities and exclusions`);
  }
  if (!rows.length) throw Error('no open slot provides all required capabilities');
  if (rows.some(row => !row.target)) throw Error('open pool registry row lacks an unambiguous user@ip description');
  const dir = sharedDir(), blocked = quarantinedHosts(dir), dirty = dirtySlots(opts, rows), hasInputs = opts.inputs.length > 0;
  const cacheOnly = hasInputs && opts.command.trim() === 'true';
  for (const mark of dirty) console.log(dirtyNotice(mark));
  const byHost = [...new Map(rows.map(row => [row.host, row]))];
  const cached = new Set(), checks = new Map(), plans = [];
  const settings = opts.inputSettings || inputSettings(dir);
  if (hasInputs) await Promise.all(byHost.map(async ([host, row]) => {
    if (state.cancel || blocked.has(host)) return;
    const isCached = index => opts.inputs.every(input => verifiedInput(index.inputs[inputKey(input)], input, Date.now()/1000, settings.ttlSec));
    try {
      const index = await verifyInputs(row, opts.inputs, opts, state, { force:true, readOnly:true, deadline:Date.now()+10000 });
      if (isCached(index)) cached.add(host);
    } catch (error) { checks.set(host, error.code === 124 ? 'cache verification timed out' : `cache verification failed: ${error.message}`); }
  }));
  const idle = host => !quarantinedHosts(dir).has(host) && !heldSlots(dir, host).length;
  const waitingSince = performance.now(), waitMs = Math.min(opts.waitIdle || 0, opts.queueTimeout) * 60000;
  const needsWork = host => !cacheOnly || !cached.has(host);
  const candidates = () => byHost.filter(([host]) => needsWork(host) && idle(host));
  let ready = candidates(), waitedMs = 0;
  while (!ready.length && !state.cancel && byHost.some(([host]) => needsWork(host) && !quarantinedHosts(dir).has(host))) {
    const left = waitMs - (performance.now() - waitingSince);
    if (left <= 0) break;
    await pause(Math.min(1000, left));
    waitedMs = performance.now() - waitingSince;
    ready = candidates();
  }
  for (const [host, row] of ready) {
    if (state.cancel || !idle(host)) continue;
    const root = await hostRoot(row, state);
    const recent = JSON.parse(checked(await ssh(row, 'recent', { root, project: opts.project }, { state }), 'prewarm slot history'));
    const candidates = rows.filter(member => member.host === host && freeSlot(dir, member) && !dirty.some(mark => mark.slot === member.slot))
      .sort((a, b) => Number(b.slot.includes('light')) - Number(a.slot.includes('light')) || (recent[b.slot] || 0) - (recent[a.slot] || 0) || a.slot.localeCompare(b.slot));
    if (candidates.length && idle(host)) plans.push({ host, slots:candidates.map(member => member.slot) });
  }
  const blockedAfter = quarantinedHosts(dir);
  const planned = new Set(plans.map(plan => plan.host));
  const hosts = byHost.map(([host]) => {
    const cacheCheck = checks.get(host), record = { host, ...(cacheCheck ? {cacheCheck} : {}) };
    if (planned.has(host)) return { ...record, outcome:'planned' };
    if (blockedAfter.has(host)) return { ...record, outcome:'quarantined', reason:'host is quarantined' };
    if (cached.has(host)) return { host, outcome:'already-cached', reason:'all requested inputs already cached and verified'
      + (cacheOnly ? '' : '; host was not idle for the command') };
    const timeout = waitMs > 0 && waitedMs >= waitMs - 1 && !ready.length;
    return { ...record, outcome:timeout ? 'wait-idle-timeout' : 'busy',
      reason:(timeout ? 'host did not become idle within the --wait-idle/queue budget' : 'host was not idle')
        + (cacheCheck ? `; ${cacheCheck}` : '') };
  });
  return { plans, hosts, hasInputs, cacheOnly, waitedMs };
}

function prewarmOutcome(prewarm, shards, exit) {
  const results = new Map(prewarm.plans.map(({host}, index) => [host, shards[index]]));
  const seededHosts = [], warmedHosts = [], alreadyCachedHosts = [];
  const hosts = prewarm.hosts.map(record => {
    const shard = results.get(record.host), attempt = shard?.attempts?.at(-1);
    if (shard?.attempts?.some(value => value.seeds?.length)) seededHosts.push(record.host);
    if (record.outcome !== 'planned') {
      if (record.outcome === 'already-cached') alreadyCachedHosts.push(record.host);
      return record;
    }
    const { host } = record;
    if (shard?.skipped) return { ...record, outcome:'skipped', reason:attempt?.prewarmSkipReason || 'slot became unavailable' };
    if (!shard || shard.exit) return { ...record, outcome:'failed', reason:attempt?.error || attempt?.returnError || attempt?.message || shard?.error || 'no shard result' };
    if (!prewarm.cacheOnly) warmedHosts.push(host);
    if (seededHosts.includes(host)) return { ...record, outcome:'seeded', reason:'new inputs seeded and verified' };
    if (!prewarm.hasInputs) return { ...record, outcome:'warmed', reason:'prewarm command completed' };
    if (!attempt?.unseededInputs?.length) {
      alreadyCachedHosts.push(host);
      return { ...record, outcome:'already-cached', reason:'all requested inputs already cached and verified' };
    }
    return { ...record, outcome:'inputs-missing', reason:'no inputs seeded: ' + attempt.unseededInputs.map(input => input.name).join(', ') };
  });
  const eligible = hosts.filter(host => host.outcome !== 'quarantined');
  const receipt = { seededHostCount:seededHosts.length, seededHosts, alreadyCachedHosts, warmedHosts, idleWaitSec:prewarm.waitedMs/1000, hosts };
  const command = warmedHosts.length ? `; completed command on ${warmedHosts.join(', ')}` : '';
  if (!exit && eligible.length && eligible.every(host => host.outcome === 'already-cached'))
    return { receipt, outcome:'already-cached', exit:0, message:`prewarm: already cached on ${alreadyCachedHosts.join(', ')}${command || (prewarm.cacheOnly ? '' : '; prewarm command did not run')}` };
  if (!exit && !seededHosts.length && (prewarm.hasInputs || !warmedHosts.length)) {
    const reasons = hosts.map(({host, reason}) => `${host}: ${reason}`).join('; ') || 'no eligible hosts';
    return { receipt, outcome:'nothing-seeded', exit:75, message:`prewarm: nothing seeded (${reasons}); retry when an eligible host is idle or use --wait-idle MIN` };
  }
  return { receipt, exit, message:`prewarm: seeded ${seededHosts.length} host(s)${seededHosts.length ? `: ${seededHosts.join(', ')}` : ''}${command}${alreadyCachedHosts.length ? `; already cached: ${alreadyCachedHosts.join(', ')}` : ''}` };
}

const workspaceDiskGuardGiB = 53;
const requiredGcBudgetMs = 180000;
const gcRecoveryReserveMs = 45000; // child termination, verified cleanup, lease return, and disk readback
const dirtyGcTtlMs = 60 * 60 * 1000;

const childStatus = result => ({ exit: result.code, signal: result.signal ?? null, timedOut: Boolean(result.timedOut) });

function readDirtyGcCache(file) {
  try { return new Map(Object.entries(JSON.parse(fs.readFileSync(file, 'utf8')))); }
  catch { return new Map(); } // Hints only; absent or corrupt state never changes retention checks.
}

async function saveDirtyGcCache(file, updates, state, deadline) {
  if (!updates.size) return;
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    await withStateLock(file, () => {
      const cache = readDirtyGcCache(file);
      for (const [id, entry] of updates) cache.set(id, entry);
      const cutoff = Date.now() - dirtyGcTtlMs;
      const recent = [...cache].filter(([, entry]) => entry?.at > cutoff).sort((a, b) => b[1].at - a[1].at);
      writeJSON(file, Object.fromEntries(recent.slice(0, 2048)));
    }, Infinity, state, Math.min(deadline ?? Infinity, Date.now() + 100));
  } catch {} // Never block disk recovery on an advisory cache write.
}

async function collectGarbage({ rows, days = 7, host, state, emit = text => process.stdout.write(text), skipSlot, deadline, enough }) {
  let reclaimed = 0, failures = 0;
  const required = deadline !== undefined;
  const workDeadline = required ? deadline - gcRecoveryReserveMs : Infinity;
  const work = required ? { state, deadline: workDeadline, killGrace: 1000, noRetry: true } : { state };
  const returnOpts = { state, cancellable: false, timeout: required ? 5000 : 30000, ...(required ? { killGrace: 1000 } : {}) };
  const expired = () => Date.now() >= workDeadline;
  for (const row of [...new Map(rows.filter(row => row.target && (!host || row.host === host)).map(row => [row.host, row])).values()]) {
    if (state.cancel || expired()) break;
    const root = await hostRoot(row, state, work);
    const inventory = JSON.parse(checked(await ssh(row, 'inventory', { root, days }, work), 'GC inventory'));
    const members = new Map(rows.filter(member => member.host === row.host).map(member => [member.slot, member]));
    const cacheFile = path.join(cacheDir(), 'devbox-gc-dirty', createHash('sha256').update(`${row.host}\0${root}`).digest('hex') + '.json');
    const cached = required ? readDirtyGcCache(cacheFile) : new Map(), updates = new Map();
    // Cheap inventory metadata only. Do not stat/du or run Git to rank candidates.
    const jobs = inventory.filter(item => !required || !item.treeRoot || item.treeRoot === root)
      .sort((a, b) => (a.lastUsed ?? 0) - (b.lastUsed ?? 0));
    const available = [...members.values()].filter(member => member.slot !== skipSlot && freeSlot(sharedDir(), member));
    const maintenance = available.find(member => member.slot.includes('light')) || available[0];
    if (maintenance) jobs.push({ slot: maintenance.slot, maintenance: true });
    try {
      for (const item of jobs) {
        if (state.cancel || expired()) break;
        if (item.slot === skipSlot) continue;
        const member = members.get(item.slot);
        const receipt = { slot: item.slot, tree: gcTreeId(item.workspace) };
        const skipped = reason => emit(JSON.stringify({ ...receipt, skipped: reason }) + '\n');
        const failed = (reason, result) => {
          failures++;
          if (reason) emit(JSON.stringify({ ...receipt, failed: reason, ...childStatus(result) }) + '\n');
        };
        if (!member) { skipped('slot not mapped'); continue; }
        const id = item.workspace && Number.isFinite(item.lastUsed) ? createHash('sha256').update(item.workspace).digest('hex') : undefined;
        const prior = id && cached.get(id);
        if (prior?.lastUsed === item.lastUsed && prior?.at > Date.now() - dirtyGcTtlMs) { skipped('recently checked: uncommitted edits'); continue; }
        if (!freeSlot(sharedDir(), member)) { skipped('slot busy'); continue; }
        const by = `devbox-gc-${process.pid}-${randomUUID()}`;
        const take = await executeRes(['take', member.slot, '--by', by, '--project', 'devbox-run', '--task', 'gc', '--for', 'expired worktree cleanup', '--maintenance', '--pid', String(process.pid)],
          required ? { state, timeout: Math.max(1, Math.min(10000, workDeadline - Date.now())), killGrace: 1000 } : { state });
        if (take.code === 2 || take.code === 3) { skipped('slot busy or admission closed'); continue; }
        const returnSlot = label => executeRes(['return', member.slot, '--by', by], returnOpts).then(result => checked(result, label));
        if (take.code) {
          if (ownedHold(member, by)) await returnSlot('interrupted GC return');
          if (!required) checked(take, 'GC slot acquisition');
          failed('GC slot acquisition failed', take); continue;
        }
        let clean = true, freed = 0;
        try {
          if (state.cancel || expired()) continue;
          const config = (state.treeSettings ||= treeSettings(sharedDir()))[row.host];
          const data = { root, ...item, slot: member.slot, days, docker: false, ...(config ? { treeConfig: config } : {}) };
          const control = `${root}/gc/${randomUUID()}`;
          // Inventory is rechecked by gc AFTER leasing. GC itself gets the same supervisor.
          const prep = await ssh(row, 'inspect', { root, control, reuseAllowed: false, repository: item.repository || `${root}/repos/.gc-unused`, commit: '0'.repeat(40) }, work);
          if (prep.code) { failed('GC preparation failed', prep); continue; }
          if (state.cancel || expired()) continue;
          const op = item.maintenance ? 'maintenance' : 'gc';
          const seconds = Math.min(120, Math.max(1, Math.floor((workDeadline - Date.now()) / 1000) - 2));
          // A lost SSH stream does not establish shutdown. Keep the lease unless cleanup proves it.
          clean = false;
          const result = await ssh(row, 'run', { workspace: root, control, slot: member.slot, cleanupOnly: true, command: remoteCommand(op, treeScript(op, remoteScripts[op], pythonHeader, data), data), env: {}, seconds }, { ...work, timeout: 140000, onOutput: emit });
          let reportedFailure = false;
          for (const line of result.stdout.split('\n')) {
            try {
              const record = JSON.parse(line);
              freed += record.reclaimedBytes || 0;
              reportedFailure ||= typeof record.failed === 'string';
              if (id && record.skipped === 'uncommitted edits') updates.set(id, { lastUsed: item.lastUsed, at: Date.now() });
            } catch {}
          }
          reclaimed += freed;
          if (result.code && (!reportedFailure || result.code !== 1 || result.signal || result.timedOut))
            failed(item.maintenance ? 'maintenance failed' : 'tree check or removal failed', result);
          else if (reportedFailure) failed();
          const cleanup = await ssh(row, 'cleanup', { control, started: true }, { ...returnOpts, timeout: required ? 25000 : 35000, noRetry: required });
          clean = cleanup.code === 0 && cleanup.stdout.includes('group-gone');
          if (!clean) {
            failed('GC cleanup unconfirmed', cleanup);
            throw Error(`BLOCKED: GC cleanup unconfirmed; retaining ${member.slot}`);
          }
        } finally {
          if (clean) await returnSlot('GC slot return');
        }
        if (freed > 0 && !state.cancel && await enough?.(reclaimed)) break;
      }
    } finally { await saveDirtyGcCache(cacheFile, updates, state, deadline); }
  }
  emit(`reclaimedGiB=${(reclaimed / GiB).toFixed(3)}\n`);
  if (failures) emit(`failedJobs=${failures}\n`);
  return { failures, timedOut: expired() };
}

// Clean every marked checkout of one slot under that slot's own lease.
async function repairSlot(slot, state) {
  const marks = Object.values(dirtyMarks()).filter(mark => mark.slot === slot);
  if (!marks.length) { console.log(`${slot}: no checkout is marked dirty; nothing to repair`); return 0; }
  // The listing has only the next free lease name of a dynamic host. Resolve this exact name.
  const row = devboxLeaseRows().find(item => item.slot === slot) || resolveSlot(sharedDir(), slot);
  const by = `devbox-repair-${process.pid}-${randomUUID()}`;
  const returnSlot = async () => checked(await executeRes(['return', slot, '--by', by], { state, cancellable: false, timeout: 30000 }), 'repair slot return');
  const take = await executeRes(['take', slot, '--by', by, '--project', 'devbox-run', '--task', 'repair-slot', '--for', 'dirty slot repair',
    '--maintenance', '--pid', String(process.pid)], { state });
  if (take.code) {
    if (ownedHold(row, by)) await returnSlot();
    if (take.code !== 2 && take.code !== 3) checked(take, 'repair slot acquisition');
    console.error(`${slot}: slot busy or admission closed; nothing was changed`); return 1;
  }
  let clean = true, failures = 0;
  try {
    for (const mark of marks) {
      if (state.cancel) break;
      if (mark.host !== row.host) {
        console.error(`${slot}: ${mark.workspace} is on ${mark.host}, but the slot is now on ${row.host}; not repaired`); failures++; continue;
      }
      const config = (state.treeSettings ||= treeSettings(sharedDir()))[row.host], control = `${mark.root}/runs/${randomUUID()}`;
      const data = { repair: true, root: mark.root, workspace: mark.workspace, repository: mark.repository, slot, control, modules: [], untracked: [],
        ...(mark.treeRoot ? { treeRoot: mark.treeRoot } : {}), ...(config ? { treeConfig: config } : {}) };
      checked(await ssh(row, 'inspect', { root: mark.root, control, reuseAllowed: false, repository: mark.repository, commit: '0'.repeat(40) }, { state }), 'repair preparation');
      // The same transport and release proof as an ordinary run's checkout.
      clean = false;
      const result = await ssh(row, 'checkout', data, { state, timeout: 1800000 });
      const cleanup = await ssh(row, 'cleanup', { ...data, started: false }, { state, cancellable: false, timeout: 35000 });
      clean = cleanup.code === 0 && cleanup.stdout.includes('group-gone');
      const { nested, dirty, quarantine } = slotReport(result.stdout);
      for (const item of nested) console.log(`${slot}: ${nestedLine(item)}`);
      if (quarantine) console.log(`${slot}: ${quarantineLine(row.host, quarantine)}`);
      if (!clean) throw Error(`BLOCKED: repair cleanup unconfirmed; retaining ${slot}`);
      if (result.code) {
        failures++;
        if (dirty) await setDirtyMark(mark.workspace, mark.host, { ...mark, ...dirty }, state);
        console.error(`${slot}: still dirty: ${mark.workspace}${dirty ? `; ${leftText(dirty)}` : `: ${result.stderr.trim().split('\n').at(-1)}`}`);
      } else {
        await setDirtyMark(mark.workspace, mark.host, null, state);
        console.log(`${slot}: repaired ${mark.workspace}; placement can use it again`);
      }
    }
  } finally { if (clean) await returnSlot(); }
  return state.cancel || (failures ? 1 : 0);
}

function ownedHold(row, by, pid = process.pid) {
  const hold = readHold(row)?.fields;
  return hold?.by === by && hold.pid === String(pid) ? hold : undefined;
}

function workspaceDiskNeed(opts, row, attempt, diskCosts, inspection, by, pid) {
  // The lease already splits the workspace and any separately mounted input cache.
  const claim = ownedHold(row, by, pid)?.claim_disk;
  if (claim !== undefined && claim !== '' && Number.isFinite(Number(claim)) && Number(claim) >= 0) return Number(claim);
  const input = attempt.inputPlan?.slots[row.slot];
  const extra = (input?.extraDiskGiB ?? 0) - (row.inputsMount ? input?.inputsDiskGiB ?? 0 : 0);
  return Number(opts.diskGib ?? diskCosts[row.slot] ?? (inspection.sameRefClean ? 0 : opts.pool === 'devbox-cn-light' ? 2 : 20)) + extra;
}

async function requiredDiskGc({ row, data, inspection, neededGiB, state, attempt, emit }) {
  const deadline = Date.now() + requiredGcBudgetMs;
  const disk = attempt.diskGc = { host: row.host, neededGiB, freeGiB: inspection.free / GiB, budgetSec: requiredGcBudgetMs / 1000 };
  const initialFree = inspection.free;
  const recheck = async () => {
    if (state.cancel) throw Object.assign(Error('cancelled'), { code: state.cancel });
    inspection = JSON.parse(checked(await ssh(row, 'inspect', { ...data, reuseAllowed: false },
      { state, deadline, timeout: 8000, killGrace: 1000, noRetry: true }), 'disk recheck'));
    disk.freeGiB = inspection.free / GiB;
    return disk.freeGiB >= neededGiB;
  };
  const space = () => `${row.host}: free=${disk.freeGiB.toFixed(3)} GiB needed=${neededGiB.toFixed(3)} GiB`;
  emit(`required disk GC on ${space()} (budget ${disk.budgetSec}s)\n`);
  let result, error;
  try {
    result = await collectGarbage({ rows: [...readRegistry(sharedDir(), 'devbox-cn'), ...readRegistry(sharedDir(), 'devbox-cn-light')],
      host: row.host, state, emit, skipSlot: row.slot, deadline, enough: bytes => initialFree + bytes >= neededGiB * GiB && recheck() });
    if ((disk.freeGiB >= neededGiB || await recheck()) && Date.now() < deadline && !state.cancel) {
      disk.status = 'reclaimed';
      return inspection;
    }
  } catch (e) { error = e; }
  disk.status = result?.timedOut || error?.timedOut || Date.now() >= deadline ? 'timed-out' : error ? 'failed' : 'insufficient';
  if (error && Number.isInteger(error.code)) disk.child = childStatus(error);
  attempt.diskGuard = true;
  const reason = disk.status === 'timed-out' ? 'required disk GC budget exhausted' : error ? 'required disk GC failed' : 'disk guard refused after GC';
  throw Object.assign(Error(`${reason} on ${space()}${error ? `; ${error.message}${disk.child ? ` ${JSON.stringify(disk.child)}` : ''}` : ''}`), { code: 72 });
}

function cancellationState(values = []) {
  const state = { children: new Set(), cancel: 0, values: values.filter(value => value.length >= 6).sort((a, b) => b.length - a.length) };
  state.stop = code => { state.cancel ||= code; for (const signalChild of state.children) signalChild('SIGTERM'); };
  return state;
}

// Queue/preparation time is cumulative across retries; each command gets a fresh budget.
export function runBudgets(opts, stop, now = Date.now, schedule = setTimeout, unschedule = clearTimeout) {
  let queueLeft = opts.queueTimeout * 60000, queueSince, timer, expiredBudget;
  const expire = budget => { expiredBudget = budget; stop(budget === 'queue-transfer' ? 125 : 124); };
  const clear = () => { unschedule(timer); timer = undefined; };
  const finish = () => {
    if (queueSince !== undefined) { queueLeft -= now() - queueSince; queueSince = undefined; }
    clear();
  };
  const pauseQueue = () => {
    if (expiredBudget) return false;
    finish();
    if (queueLeft <= 0) { expire('queue-transfer'); return false; }
    return true;
  };
  return {
    get expiredBudget() { return expiredBudget; },
    pauseQueue,
    queue() {
      clear(); queueSince = now();
      timer = schedule(() => expire('queue-transfer'), Math.max(0, queueLeft));
      return queueSince + queueLeft;
    },
    remaining() { return Math.max(1, queueLeft - (queueSince === undefined ? 0 : now() - queueSince)); },
    command() {
      if (!pauseQueue()) return false;
      // The remote supervisor enforces the exact command deadline. Allow it to reap
      // children and publish its recorded exit before the local watchdog fires.
      timer = schedule(() => expire('command'), opts.timeout * 60000 + 15000);
      return true;
    },
    finish,
  };
}

export function commandOutcome(exit, expiredBudget, signal, started = true) {
  if (expiredBudget === 'queue-transfer') return { outcome: 'queue-transfer-timeout', expiredBudget,
    message: 'queue/transfer limit reached; command did not get its budget' };
  if ((started && exit === 124) || expiredBudget === 'command') return { outcome: 'command-timeout', expiredBudget: 'command', message: 'command timed out (--timeout command budget)' };
  if (signal || [129, 130, 143].includes(exit)) return { outcome: 'cancelled', message: `command cancelled (exit=${exit}${signal ? ` signal=${signal}` : ''})` };
  if (!started && exit !== 0) return { outcome: 'preparation-failed', message: `command did not start; preparation exit=${exit}` };
  return { outcome: exit === 0 ? 'success' : 'command-failed', message: exit === 0 ? 'command succeeded (exit=0)' : `command failed (exit=${exit})` };
}

async function shard(opts) {
  const state = cancellationState(Object.values(opts.env));
  state.treeSettings = treeSettings(sharedDir());
  state.sshStartDelay = (opts.shard - 1) * (500 + Math.floor(Math.random() * 1001));
  const signals = { SIGINT: 130, SIGTERM: 143, SIGHUP: 129 };
  for (const [signal, code] of Object.entries(signals)) process.on(signal, () => state.stop(code));
  const parentWatch = setInterval(() => { try { process.kill(opts.parentPid, 0); } catch { state.stop(143); } }, 1000);
  const started = Date.now();
  const budgets = runBudgets(opts, code => state.stop(code));
  const command = opts.command.replaceAll('{shards}', String(opts.shards)).replaceAll('{shard}', String(opts.shard));
  const localBy = `${opts.task}-s${opts.shard}-${process.pid}`;
  let assigned = opts.assignedLease;
  let by = assigned?.by || localBy;
  let holdPid = assigned ? (assigned.pid ?? opts.parentPid) : process.pid;
  // Every control directory this shard ever used, for stop to check after the
  // slot is returned. The parent created the file, so a missing one is lost evidence.
  const activeFile = path.join(opts.out, `active-${opts.shard}.json`);
  const active = { runId: opts.runId, shard: opts.shard, owner: processIdentity(process.pid), runs: [] };
  writeJSON(activeFile, active);
  const recordRun = (row, data) => {
    const hold = readHold(row);
    if (!hold || hold.fields.by !== by || hold.fields.pid !== String(holdPid)) throw Error('slot ownership changed before remote preparation');
    writeJSON(path.join(sharedDir(), 'devbox-run-holds', row.slot + '.json'), { runId: opts.runId, slot: row.slot, holder: hold.fields, workspace: data.workspace, control: data.control });
    // Refresh on seed supervisor rotation as well as initial preparation.
    const run = { control: data.control, root: data.root, target: row.target, by, pid: holdPid };
    const previous = active.runs.at(-1);
    // Rotation inside one attempt follows a seed command that ran to completion.
    if (previous?.attempt === attempts.length) previous.started = true;
    active.runs.push({ attempt: attempts.length, slot: row.slot, ...run });
    writeJSON(activeFile, Object.assign(active, { slot: row.slot, retainedRun: run }));
  };
  const log = path.join(opts.out, `shard-${opts.shard}.log`);
  const fd = fs.openSync(log, 'wx', 0o600);
  let logFailed = false;
  process.stdout.on('error', () => state.stop(143));
  const emit = line => {
    if (!logFailed) try { fs.writeSync(fd, line); } catch { logFailed = true; state.stop(74); }
    if (!process.stdout.destroyed) process.stdout.write(line);
  };
  const attempts = []; let firstFailure = 0, diskRetries = 0, reruns = 0, avoid, employeeDiskRetry;
  const failedSlots = new Set(), diskHosts = new Set(), transferRefusals = new Map(), uploadBudgetRefusals = new Map();
  const noUploadFit = () => uploadBudgetError('upload estimate exceeds budget on all measured eligible hosts; no other host with a known fit or immediately available for a probe', uploadBudgetRefusals);
  let softExclusionsDropped = opts.batchSoftExclusionsDropped;
  const remaining = () => budgets.remaining();
  const stateFile = path.join(opts.out, `shard-${opts.shard}-state.json`);
  const resEvents = [];
  const liveState = runState(fields => {
    try { writeJSON(stateFile, { shard: opts.shard, ...fields, reportedSlot: state.reportedSlot || fields.slot || null, resEvents }); }
    catch { state.stop(74); }
  });
  liveState.phase('slotWaitAdmission');
  const stateHeartbeat = setInterval(() => liveState.heartbeat(), 15000);
  const runRes = (args, cleanup = false, abortSignal) => executeRes(args, {
    state, abortSignal, cancellable: !cleanup, timeout: cleanup ? 30000 : remaining(), rawCapture: true,
    interceptStdout: line => {
      if (line.startsWith('placement=') && state.currentAttempt) {
        try { (state.currentAttempt.placementDecisions ||= []).push(JSON.parse(line.slice(10))); } catch { state.stop(74); }
      }
      const slot = /^slot=(devbox-cn-(?:\d+|light(?:-\d+)?|[A-Za-z0-9][A-Za-z0-9_.-]*-[1-9]\d*))$/.exec(line)?.[1];
      if (slot) state.reportedSlot = slot;
      return false;
    },
    onOutput: (text, stream) => {
      const time = new Date().toISOString(), message = text.trimEnd();
      const kind = /^slot=/.test(message) ? 'slot' : /\b(waiter-start|rollback|return|ack)\b/.exec(message)?.[1] || 'progress';
      const event = { time, operation: args[0], stream, kind, message: message.slice(0, 2000) };
      resEvents.push(event);
      if (resEvents.length > 500) resEvents.splice(10, 1);
      emit(`[${time}] [shard ${opts.shard}] res ${args[0]} ${stream}: ${message}\n`);
      try {
        liveState.heartbeat();
      } catch { state.stop(74); }
    },
  });
  async function release(slot) {
    const treeLease = state.treeLeases?.get(slot);
    if (treeLease) {
      try { checked(await ssh(treeLease.row, 'tree-release', { root: treeLease.root, slot, owner: treeLease.owner },
        { state, cancellable: false, timeout: 10000 }), 'tree reservation return'); }
      catch { emit(`[shard ${opts.shard}] tree reservation release unconfirmed for ${slot}; conservative reserve retained\n`); }
      state.treeLeases.delete(slot);
    }
    checked(await runRes(['return', slot, '--by', by], true), `return ${slot}`);
    if (opts.unitWorkers && readHold({slot})?.fields.by === by) throw Error('lease return readback still shows this owner');
  }
  try {
    while (!state.cancel || assigned) {
      opts.deadline = budgets.queue();
      const attempt = { slot: assigned?.slot || null, host: null, exit: 1, durationSec: 0, log, returned: false };
      const toolchain = toolchainFailure();
      let employeeDiskReported = false;
      const observeCommandOutput = line => {
        if (line.trimEnd() === employeeDiskMarker) employeeDiskReported = true;
        toolchain.observe(line);
        emit(line);
      };
      const attemptStart = Date.now(); let row, data, acquiredAt, prepared = false, launched = false, clean = true, ownsParentSlot = false;
      liveState.update({ admittedAt: null, commandStartedAt: null, slot: assigned?.slot || null });
      liveState.phase('slotWaitAdmission');
      const phases = attemptTiming(undefined, phase => liveState.phase(phase)); state.currentAttemptTiming = phases;
      attempt.phaseTimings = phases.data;
      for (const input of opts.inputs) phases.addInput(input.name, 'verifySec', 0);
      attempts.push(attempt); state.currentAttempt=attempt;
      state.onBundleFailure = diagnostics => {
        (attempt.bundleFailures ||= []).push(diagnostics);
        emit(`[shard ${opts.shard}] bundleFailure=${JSON.stringify(diagnostics)}\n`);
      };
      try {
        let rows = runRows(opts);
        if (!rows.length) throw Error('no open slots in pool');
        const eligible = item => (!(opts.unitWorkers || opts.profile) || item.dynamic) && hasCapabilities(opts, item) && (!opts.prewarmSlots || opts.prewarmSlots.includes(item.slot));
        const callerAllows = item => softExclusionsDropped || eligibleSlot(opts, item);
        rows = rows.filter(eligible);
        if (!rows.length) throw Error('no open slot provides all required capabilities');
        const legacyWorkers = opts.unitWorkers ? runRows(opts).filter(item => !item.dynamic).map(item => item.slot) : [];
        const retryHosts = new Set([...diskHosts, ...uploadBudgetRefusals.keys(), ...[...transferRefusals].filter(([,count])=>count>=2).map(([host])=>host)]);
        // An assigned lease is not a placement choice; its checkout reports the leftovers again or clears the mark.
        const dirty = assigned ? [] : dirtySlots(opts, rows);
        const mayRetry = item => !failedSlots.has(item.slot) && !retryHosts.has(item.host) && !isDirtySlot(dirty, item);
        for (const mark of dirty) emit(`[shard ${opts.shard}] ${dirtyNotice(mark)}\n`);
        if (avoid && rows.some(item => item.host !== avoid.host && callerAllows(item) && mayRetry(item))) retryHosts.add(avoid.host);
        const internalChoices = rows.filter(mayRetry);
        const choices = internalChoices.filter(callerAllows);
        // Only unreasoned exclusions can be dropped by res while waiting.
        const canDropExclusions = opts.splitExclusions && !opts.prewarm && !opts.excludeReason;
        const possible = canDropExclusions ? internalChoices : choices;
        // Bad descriptions must not cause a lease or an implicit local-user SSH login.
        if (possible.some(item => !item.target)) throw Error('open pool registry row lacks an unambiguous user@ip description');
        if (!possible.length) {
          if (uploadBudgetRefusals.size) throw uploadBudgetError('upload estimate exceeds budget on all eligible hosts', uploadBudgetRefusals);
          throw Object.assign(Error(transferRefusals.size ? 'input transfer retry limit reached on all eligible hosts' : 'no open slot meets the requested placement constraints'
            + (dirty.length ? `; dirty slots need repair: ${dirty.map(mark => repairCommand(mark.slot)).join(' ; ')}` : '')),{code:transferRefusals.size ? 75 : 1});
        }
        const diskCosts = {};
        if (assigned) {
          row = choices.find(item => item.slot === assigned.slot && item.host === assigned.host);
          const hold = row && readHold(row);
          if (!hold || hold.fields.by !== by || hold.fields.pid !== String(holdPid)
              || (opts.parentSlot && (hold.fields.project !== opts.project || hold.fields.task !== opts.task))) {
            if (opts.parentSlot) { attempt.slot = null; clean = false; }
            throw Error('parent or group lease ownership or eligibility changed before preparation');
          }
          if (opts.parentSlot) {
            fs.writeFileSync(opts.handoffFile, '', { flag: 'wx', mode: 0o600 });
            ownsParentSlot = true;
          }
          if (opts.batchInputs) {
            attempt.inputPlan = { slots: { [row.slot]: opts.batchInputs[row.host] } };
          }
          if (state.cancel) throw Object.assign(Error('cancelled'), { code: state.cancel });
        } else {
          let affinities = {}; try { affinities = JSON.parse(fs.readFileSync(path.join(cacheDir(), 'devbox-affinity.json'), 'utf8')); } catch (error) { if (error.code !== 'ENOENT') throw error; }
          let affinity = affinities[opts.affinity];
          if (!sameProject(affinity?.project, opts.project) || affinity?.repository !== opts.snapshot.storeKey || affinity?.refFamily !== opts.refFamily) affinity = undefined;
          if (affinity) {
            const candidate = possible.find(item => item.slot === affinity.slot && item.host === affinity.host);
            if (candidate) {
              const root = await hostRoot(candidate, state, { deadline: opts.deadline });
              const workspace = JSON.parse(checked(await ssh(candidate, 'warm-path', { root, project: opts.project,
                key: opts.snapshot.storeKey, slot: candidate.slot, affinity: opts.affinity }, { state, timeout: Math.min(10000, remaining()) }), 'affinity workspace verification'));
              if (!workspace) {
                const file = path.join(cacheDir(), 'devbox-affinity.json');
                await withStateLock(file, () => {
                  const current = JSON.parse(fs.readFileSync(file, 'utf8'));
                  if (current[opts.affinity]?.time === affinity.time && current[opts.affinity]?.slot === affinity.slot) {
                    current[opts.affinity] = { ...current[opts.affinity], verifiedWorkspace: false }; writeJSON(file, current);
                  }
                }, undefined, state);
                affinity = undefined;
              }
            } else affinity = undefined;
          }
          const affinitySlot = opts.preferSlot || affinity?.slot;
          const preferred = avoid ? (possible.find(item => item.host !== avoid.host) || possible[0]).host : opts.preferHost || affinity?.host;
          const common = ['--by', by, '--project', opts.project, '--task', opts.task, '--for', opts.for ?? opts.task, '--pid', String(holdPid)];
          const placementFile=path.join(opts.out,`shard-${opts.shard}-placement.json`);
          const inputRows=()=>runRows(opts).filter(eligible).filter(mayRetry).filter(item=>(canDropExclusions || callerAllows(item)) && !quarantinedHosts(sharedDir()).has(item.host));
          const refresh = async () => {
            try { opts.inputSettings=inputSettings(sharedDir()); attempt.inputConfigWarned=false; }
            catch(error) {
              if(!opts.inputSettings) throw error;
              if(!attempt.inputConfigWarned) emit(`[shard ${opts.shard}] invalid machine.conf reload; keeping last-good input settings\n`);
              attempt.inputConfigWarned=true;
            }
            await phases.measure('metricsRefresh', () => refreshHostMetrics(possible, state, { timeout: Math.min(15000, remaining()), profile: opts.profile }));
            if (opts.pool === 'devbox-cn' && heavyStaleEnabled()) {
              for (const candidate of possible) {
                if (state.cancel || remaining() < 15000) break;
                try { await confirmDeadSlot(candidate, state); }
                catch (error) {
                  if (/permission denied|gssapi|authentication failed/i.test(error.message)) throw error;
                  emit(`[shard ${opts.shard}] stale cleanup unconfirmed for ${candidate.slot}; retaining hold\n`);
                }
              }
            }
            if (opts.placementInputs.length) {
              const plan=await phases.measure('inputPlacement', () => inputPlan(opts,inputRows(),state));
              attempt.inputPlan=plan;
              if (!Object.values(plan.slots).some(value=>value.eligible)) emit(`[shard ${opts.shard}] input placement=${JSON.stringify(plan)}\n`);
              if (!Object.keys(plan.slots).length && uploadBudgetRefusals.size) throw noUploadFit();
              requireInputHost(plan);
              writeJSON(placementFile,plan);
            }
          };
          await refresh();
          const treeInventory = {};
          for (const [host, candidate] of new Map(possible.filter(item => state.treeSettings[item.host]).map(item => [item.host, item]))) {
            const root = await hostRoot(candidate, state, { deadline: opts.deadline });
            treeInventory[host] = JSON.parse(checked(await ssh(candidate, 'tree-list', { root,
              slots: possible.filter(item => item.host === host).map(item => item.slot) }, { state, timeout: remaining() }), 'tree affinity inventory'));
          }
          const treeHint = !opts.preferSlot && treePreference(choices.filter(item => state.treeSettings[item.host] && !dirty.some(mark => mark.slot === item.slot)
            && freeSlot(sharedDir(), item) && !quarantinedHosts(sharedDir()).has(item.host)), treeInventory, opts.project, opts.snapshot.storeKey, preferred);
          if (treeHint) {
            attempt.treeAffinity = { ...treeHint, applied: opts.preferSlotSupported };
            emit(`[shard ${opts.shard}] tree affinity=${JSON.stringify(attempt.treeAffinity)} (soft res hint)\n`);
          }
          if (opts.diskCostsSupported) for (const [host, candidate] of new Map(possible.map(item => [item.host, item]))) {
            const root = await hostRoot(candidate, state, { deadline: opts.deadline });
            const present = treeInventory[host]
              ? treeInventory[host].filter(item => sameProject(item.project, opts.project) && item.store === opts.snapshot.storeKey).map(item => item.slot)
              : JSON.parse(checked(await ssh(candidate, 'workspaces', { root, project: opts.project, key: opts.snapshot.storeKey,
                slots: possible.filter(item => item.host === host).map(item => item.slot) }, { state, timeout: remaining() }), 'workspace disk inventory'));
            for (const slot of present) if (possible.some(item => item.host === host && item.slot === slot)) diskCosts[slot] = 0;
            const retained = JSON.parse(checked(await ssh(candidate, 'retained-disk', { root }, { state, timeout: remaining() }), 'retained disk inventory'));
            for (const [slot, bytes] of Object.entries(retained)) if (bytes > 0 && possible.some(item => item.host === host && item.slot === slot))
              diskCosts[slot] = (diskCosts[slot] ?? 20) + bytes / GiB;
          }
          const diskCostFile = path.join(opts.out, `shard-${opts.shard}-disk-costs.json`);
          if (opts.diskCostsSupported) writeJSON(diskCostFile, diskCosts);
          const diskArgs = opts.diskCostsSupported ? ['--disk-gib-file', diskCostFile] : [];
          attempt.diskCosts = diskCosts;
          const weightArgs = ['cores', 'memGib', 'diskGib'].flatMap(name => opts[name] === undefined ? [] : ['--' + name.replace(/[A-Z]/g, c => '-' + c.toLowerCase()), String(opts[name])]);
          // Once a measured transfer cannot fit, still try an idle alternate,
          // but do not queue blindly when all remaining cold links need a probe.
          const unknownOnly = () => uploadBudgetRefusals.size > 0 && !Object.values(attempt.inputPlan?.slots || {})
            .some(score => score.eligible && !score.unmeasuredUpload);
          const immediateOnly = Boolean(employeeDiskRetry) || unknownOnly();
          const args = ['wait-pool', opts.pool, ...weightArgs, ...common, '--timeout', immediateOnly ? '0' : String(remaining() / 60000), ...diskArgs, ...(opts.placementInputs.length ? ['--placement-file',placementFile] : []), ...(opts.priority ? ['--priority', opts.priority] : []), ...(opts.profile ? ['--profile', opts.profile] : [])];
          if (opts.leaseEstimateSupported) {
            const timing = readTimings(opts.snapshot.storeKey).commands?.[opts.commandKey];
            const measured = median(timing?.leaseDurations || []);
            const estimate = measured || median([...(timing?.placement?.cold || []), ...(timing?.placement?.warm || [])]);
            if (estimate > 0) args.push('--expected-seconds', String(Math.min(86400, Math.ceil(estimate))));
          }
          if (opts.warmFamilySupported) args.push('--warm-family', opts.refFamily);
          const callerSlots = softExclusionsDropped ? [] : opts.excludeSlot;
          const callerHosts = softExclusionsDropped ? [] : opts.excludeHost;
          if (opts.splitExclusions) {
            const refused = [...new Set([...failedSlots, ...dirty.map(mark => mark.slot), ...legacyWorkers])];
            if (refused.length) args.push('--hard-exclude-slot', refused.join(','));
            if (retryHosts.size) args.push('--hard-exclude-host', [...retryHosts].join(','));
            if ((callerSlots.length || callerHosts.length) && opts.excludeReason) args.push('--exclude-reason', opts.excludeReason);
          }
          const skipSlots = opts.splitExclusions ? callerSlots : [...new Set([...callerSlots, ...failedSlots, ...dirty.map(mark => mark.slot)])];
          const skipHosts = opts.splitExclusions ? callerHosts : [...new Set([...callerHosts, ...retryHosts])];
          if (opts.excludeSlotSupported && skipSlots.length) args.push('--exclude-slot', skipSlots.join(','));
          if (opts.excludeHostSupported && skipHosts.length) args.push('--exclude-host', skipHosts.join(','));
          if (preferred && opts.preferSupported) args.push('--prefer-host', preferred);
          if (opts.needSupported && opts.need.length) args.push('--need', opts.need.join(','));
          const usable = item => !dirty.some(mark => mark.slot === item.slot);
          const warm = choices.find(item => usable(item) && item.slot === affinitySlot && (opts.preferSlot || item.host === preferred));
          if (opts.preferSlotSupported && (opts.preferSlot || treeHint || warm)) args.push('--prefer-slot', opts.preferSlot || treeHint?.slot || warm.slot);
          let acquire;
          const preferredSlots = opts.preferSlotSupported ? [] : warm ? [warm] : !opts.preferSupported ? choices.filter(item => usable(item) && item.host === preferred) : [];
          if (opts.prewarm) {
            const candidates = opts.prewarmSlots.map(slot => choices.find(item => item.slot === slot)).filter(Boolean);
            let skipReason = 'no slot was admitted by res';
            for (const candidate of candidates) {
              if (quarantinedHosts(sharedDir()).has(candidate.host)) { skipReason = 'host became quarantined'; break; }
              if (heldSlots(sharedDir(), candidate.host).length) { skipReason = 'host became busy'; break; }
              const inputScore=attempt.inputPlan?.slots[candidate.slot];
              if (inputScore && !inputScore.eligible) continue;
              const prewarmArgs = [...diskArgs, ...(inputScore ? ['--extra-disk-gib', String(inputScore.extraDiskGiB)] : []),
                ...(candidate.inputsMount && inputScore?.inputsDiskGiB ? ['--extra-inputs-disk-gib', String(inputScore.inputsDiskGiB)] : [])];
              const take = await runRes(['take', candidate.slot, ...weightArgs, ...common, ...prewarmArgs]);
              if (!take.code) { acquire = { ...take, stdout: `slot=${candidate.slot}\n` }; break; }
              if (take.code !== 2 && take.code !== 3) checked(take, 'prewarm slot acquisition');
            }
            if (!acquire) { attempt.skipped = true; attempt.exit = 0; attempt.prewarmSkipReason = skipReason; emit(`[shard ${opts.shard}] prewarm skipped: ${skipReason}\n`); break; }
          } else if (!opts.profile && !opts.priority && !avoid && !opts.placementInputs.length) for (const candidate of preferredSlots) {
            const take = await runRes(['take', candidate.slot, ...weightArgs, ...common, ...diskArgs]);
            if (!take.code) { acquire = { ...take, stdout: `slot=${candidate.slot}\n` }; break; }
            if (take.code !== 2 && take.code !== 3) checked(take, 'affinity slot acquisition');
          }
          let placementError;
          if (!acquire) {
            let refreshing;
            const abort = new AbortController();
            const timer = immediateOnly ? null : setInterval(() => {
              if (!refreshing) refreshing = refresh().then(() => { if (unknownOnly()) throw noUploadFit(); })
                .catch(error => {
                  attempt.placementError = error.message;
                  if (error.uploadBudgetRefusal) { placementError = error; abort.abort(); }
                  else state.stop(74);
                }).finally(() => { refreshing = null; });
            }, heavyStaleEnabled() ? 30000 : 60000);
            try { acquire = await runRes(args, false, abort.signal); }
            finally { clearInterval(timer); await refreshing; }
          }
          const dropped = /^softExclusionsDropped=(\{.*\})$/m.exec(acquire.stdout);
          if (opts.splitExclusions && dropped) softExclusionsDropped = attempt.softExclusionsDropped = JSON.parse(dropped[1]);
          const match = /^slot=(\S+)$/m.exec(acquire.stdout);
          if (match) attempt.slot = match[1];
          if (acquire.code && placementError) throw placementError;
          if (immediateOnly && !employeeDiskRetry && acquire.code === 2) throw noUploadFit();
          checked(acquire, 'slot acquisition');
          if (!attempt.slot) throw Error('res did not return slot=');
          rows = runRows(opts);
          row = rows.find(item => item.slot === attempt.slot);
          if (!row?.target) throw Error('acquired slot is no longer an open mapped pool member');
          if (!eligible(row) || !callerAllows(row) || !mayRetry(row)) {
            await release(row.slot); attempt.slot = null;
            if (opts.unitWorkers || opts.profile) throw Error('admitted lease no longer satisfies its placement constraints');
            if (opts.prewarm) { attempt.returned = true; attempt.skipped = true; attempt.exit = 0; attempt.prewarmSkipReason = 'slot became ineligible'; break; }
            if (immediateOnly && !employeeDiskRetry) throw noUploadFit();
            // Old controllers have no preference/exclusion flag. Keep arbitration in res.
            row = choices.find(item => avoid && item.host !== avoid.host) || choices[0];
            if (!row) throw Error('no alternate slot meets the requested placement constraints');
            const result = await runRes(['wait', row.slot, ...common, ...diskArgs, '--timeout', employeeDiskRetry ? '0' : String(remaining() / 60000)]);
            if (!result.code) attempt.slot = row.slot;
            checked(result, 'alternate slot acquisition');
          }
        }
        if (opts.profile) {
          const hold = readHold(row)?.fields;
          if (!hold || hold.by !== by || hold.pid !== String(holdPid) || hold.claim_profile !== opts.profile || hold.admitted !== '1')
            throw Error('res did not confirm the requested admission profile on the owned lease');
          attempt.profile = opts.profile;
        }
        attempt.host = row.host;
        acquiredAt = Date.now();
        attempt.admittedAt = new Date(acquiredAt).toISOString();
        liveState.admitted(row.slot);
        phases.phase('sourceTransferIn');
        attempt.missingInputs=attempt.inputPlan?.slots[row.slot]?.missing || [];
        attempt.declaredInputKeys=Object.fromEntries(opts.inputs.map(input=>[input.name,inputKey(input)]));
        if (opts.prewarm) {
          const skipReason = quarantinedHosts(sharedDir()).has(row.host) ? 'host became quarantined'
            : heldSlots(sharedDir(), row.host).some(member => member.slot !== row.slot) ? 'host became busy' : null;
          if (skipReason) {
            attempt.skipped = true; attempt.exit = 0; attempt.prewarmSkipReason = skipReason;
            emit(`[shard ${opts.shard}] prewarm skipped: ${skipReason}\n`); break;
          }
        }
        if (state.cancel) throw Object.assign(Error('cancelled'), { code: state.cancel });
        emit(`[shard ${opts.shard}] slot=${row.slot} host=${row.host}\n`);
        const root = await hostRoot(row, state);
        const storeName = checked(await ssh(row, 'store', { root, project: opts.project, key: opts.snapshot.storeKey, legacy: opts.repoName, anchors: opts.snapshot.anchors }, { state }), 'resolve shared store').trim();
        let workspace = `${root}/wt/${opts.project}/${storeName}/${row.slot}`;
        const repository = `${root}/repos/${opts.project}/${storeName}`;
        attempt.repository = repository;
        let tree;
        if (state.treeSettings[row.host] && storeName.startsWith('id-')) {
          const own = readHold(row);
          if (!own || own.fields.by !== by || own.fields.pid !== String(holdPid)) throw Error('slot ownership changed before tree placement');
          const heldTreeOwners = Object.fromEntries(heldSlots(sharedDir(), row.host).map(member => {
            const hold = readHold(member);
            return [member.slot, hold ? createHash('sha256').update(hold.text).digest('hex') : null];
          }));
          (state.treeLeases ||= new Map()).set(row.slot, { row, root, owner: heldTreeOwners[row.slot] });
          tree = JSON.parse(checked(await phases.measure('treePlacement', () => ssh(row, 'tree-place', { root,
            project: opts.project, store: storeName, slot: row.slot, heldTreeOwners }, { state, timeout: remaining() })), 'tree placement'));
          workspace = tree.workspace;
          Object.assign(attempt, tree); Object.assign(phases.data, tree);
          emit(`[shard ${opts.shard}] tree placement=${JSON.stringify(tree)}\n`);
        }
        data = { root, workspace, repository, slot: row.slot, runId: opts.runId, ...(tree || state.treeSettings[row.host] ? { treeConfig: tree ? state.treeSettings[row.host] : null, ...tree } : {}), dataInputPaths: opts.inputs.filter(input=>input.path).map(input=>input.path), job: `${opts.project}/${opts.task}`, affinity:opts.affinity, holder:by, slotRepository:repository, previousOwner:previousWorkspaceOwner(row,workspace), control: `${root}/runs/${randomUUID()}`, commit: opts.snapshot.commit, untracked: opts.snapshot.untracked };
        data.archiveOrigin = companyOrigin(opts.snapshot.scanOrigin);
        data.modules = opts.snapshot.modules.map(mod => ({ repository: `${root}/repos/submodules/${mod.storeKey}`, commit: mod.commit, parent: mod.parent, relative: mod.relative }));
        const lfsFiles = opts.snapshot.lfsFiles || [];
        data.reuseAllowed = !opts.snapshot.extra && !lfsFiles.length && !(opts.snapshot.patchFile && fs.statSync(opts.snapshot.patchFile).size) && !opts.snapshot.untracked.length;
        recordRun(row, data);
        let inspection = JSON.parse(checked(await phases.measure('inspect', () => ssh(row, 'inspect', data, { state, timeout: Math.min(60000, remaining()) })), 'workspace inspection'));
        data.previousOwner = inspection.previousOwner || data.previousOwner;
        const previous = data.previousOwner || {};
        const provenance = `previous job=${previous.job || 'unknown'} run=${previous.runId || 'unknown'} holder=${previous.holder || 'unknown'}`;
        const neededGiB = workspaceDiskGuardGiB + workspaceDiskNeed(opts, row, attempt, diskCosts, inspection, by, holdPid);
        if (inspection.free < neededGiB * GiB) {
          if (!budgets.pauseQueue()) throw Object.assign(Error('queue/transfer limit reached before required disk GC'), { code: 125 });
          inspection = await phases.measure('requiredDiskGc', () => requiredDiskGc({ row, data, inspection, neededGiB, state, attempt, emit }));
          opts.deadline = budgets.queue();
        } else if (inspection.free < 73 * GiB) {
          // Opportunistic cleanup must not delay a request that already fits.
          emit(`[shard ${opts.shard}] opportunistic disk GC skipped on ${row.host}: free=${(inspection.free / GiB).toFixed(3)} GiB needed=${neededGiB.toFixed(3)} GiB\n`);
        }
        attempt.warmWorkspace=opts.placementInputs.some(input=>input.warm) ? !attempt.missingInputs.some(name=>name.startsWith('warm.')) : inspection.present && Object.hasOwn(diskCosts,row.slot);
        prepared = true;
        attempt.checkoutSkipped = Boolean(inspection.sameRefClean);
        for (let uploadTry = 0; ; uploadTry++) {
          try {
            if (uploadTry) inspection = JSON.parse(checked(await ssh(row, 'inspect', data, { state }), 'retry inspection'));
            const feed = async (source, target, info, counter, verifyPin = false) => {
              const upload = async known => {
                const bundle = await phases.measure('bundleCreation', () => makeBundle(source, known, state));
                attempt[counter] = (attempt[counter] || 0) + fs.statSync(bundle).size;
                try { checked(await phases.measure('bundleUpload', () => ssh(row, 'bundle', target, { inputFile: bundle, state, timeout: remaining() })), 'bundle upload'); }
                finally { fs.unlinkSync(bundle); }
              };
              if (!info.present) await upload(info.known);
              if (!verifyPin) return;
              const present = async () => JSON.parse(checked(await phases.measure('submodulePinVerify',
                () => ssh(row, 'inspect', { ...target, reuseAllowed: false }, { state, timeout: remaining() })), 'submodule store verification')).present;
              if (await present()) return;
              attempt.submoduleFullRefeeds = (attempt.submoduleFullRefeeds || 0) + 1;
              emit(`[shard ${opts.shard}] submodule store missing ${source.commit}; sending one full bundle\n`);
              await upload([]);
              if (!await present()) throw Error('submodule store missing pin after full refeed: ' + source.commit + ' in ' + target.repository);
            };
            await feed(opts.snapshot, data, inspection, 'bundleBytes');
            if (inspection.sameRefClean) break;
            // Report what was moved or removed even when a later step of the preparation fails.
            const checkPreparation = async (result, label) => {
              const { hygiene, nested, dirty, quarantine, missingLfs } = slotReport(result.stdout);
              if (hygiene) { attempt.slotHygiene = hygiene; emit(`[shard ${opts.shard}] slot hygiene=${JSON.stringify(hygiene)}\n`); }
              if (nested.length) (attempt.nestedRepositories ||= []).push(...nested);
              for (const item of nested) emit(`[shard ${opts.shard}] ${nestedLine(item)}\n`);
              if (quarantine) emit(`[shard ${opts.shard}] ${quarantineLine(row.host, quarantine)}\n`);
              if (!result.code || !dirty) { checked(result, label); return missingLfs; }
              await setDirtyMark(workspace, row.host, { slot: row.slot, project: opts.project, storeKey: opts.snapshot.storeKey,
                root, repository, ...(tree ? { treeRoot: tree.treeRoot } : {}), ...dirty, runId: opts.runId }, state);
              attempt.dirtySlot = { slot: row.slot, workspace, ...dirty, repair: repairCommand(row.slot) };
              throw Object.assign(Error(`${label} failed (${result.code}): slot still dirty; ${leftText(dirty)}; placement now skips this slot for ${opts.project}; repair: ${repairCommand(row.slot)}`), { code: result.code });
            };
            const missing = await checkPreparation(await phases.measure('checkout', () => ssh(row, 'checkout', lfsFiles.length ? { ...data, lfsFiles } : data, { state, timeout: remaining() })), `worktree checkout ${workspace} (${provenance})`);
            if (opts.snapshot.patchFile && fs.statSync(opts.snapshot.patchFile).size) checked(await phases.measure('patch', () => ssh(row, 'patch', data, { inputFile: opts.snapshot.patchFile, state, timeout: remaining() })), 'worktree patch');
            if (lfsFiles.length) {
              const sent = lfsFiles.filter(file => missing.includes(file.oid));
              const bytes = files => files.reduce((sum, file) => sum + file.size, 0);
              attempt.lfs = { files: lfsFiles.length, bytes: bytes(lfsFiles), sentFiles: sent.length, sentBytes: bytes(sent) };
              emit(`[shard ${opts.shard}] LFS content: ${lfsFiles.length - sent.length} files kept in the slot (${bytes(lfsFiles) - bytes(sent)} bytes), ${sent.length} sent (${bytes(sent)} bytes)\n`);
              if (sent.length) {
                const archive = path.join(opts.snapshot.temp, `lfs-${randomUUID()}.tar.gz`);
                try {
                  checked(await execute('tar', ['-C', path.join(opts.snapshot.temp, 'lfs'), '-czf', archive, ...new Set(missing)], { state, timeout: Math.min(600000, remaining()), env: { ...process.env, COPYFILE_DISABLE: '1' } }), 'LFS content archive');
                  checked(await phases.measure('lfsContent', () => ssh(row, 'lfs', { ...data, lfsFiles: sent }, { inputFile: archive, state, timeout: remaining() })), 'LFS content upload');
                } finally { fs.rmSync(archive, { force: true }); }
              }
            }
            if (opts.snapshot.extra) checked(await phases.measure('overlay', () => ssh(row, 'upload', data, { inputFile: opts.snapshot.extra, state, timeout: remaining() })), 'untracked upload');
            for (const mod of opts.snapshot.modules) {
              const target = { ...data, repository: `${root}/repos/submodules/${mod.storeKey}`, commit: mod.commit,
                relative: mod.relative, parent: mod.parent, name: mod.name, ancestors: mod.ancestors };
              const info = inspection.modules[opts.snapshot.modules.indexOf(mod)];
              await feed(mod, target, info, 'submoduleBundleBytes', true);
              await checkPreparation(await phases.measure('submoduleCheckout', () => ssh(row, 'submodule', target, { state, timeout: remaining() })), `offline submodule update ${path.posix.join(workspace,mod.parent,mod.relative)} (${provenance})`);
            }
            break;
          } catch (error) {
            if (state.cancel || uploadTry || !/broken pipe|message authentication code incorrect|corrupted mac/i.test(error.message)) throw error;
            emit(`[shard ${opts.shard}] retrying interrupted upload on a fresh connection\n`);
            await closeControlConnections(state);
          }
        }
        if (dirtyMarks()[`${row.host}:${workspace}`]) await setDirtyMark(workspace, row.host, null, state);
        // Transfers can consume substantial space; check again before launching work.
        const ready = inspection.sameRefClean ? inspection : JSON.parse(checked(await phases.measure('postUploadInspect', () => ssh(row, 'inspect', { ...data, reuseAllowed: false }, { state, timeout: Math.min(60000, remaining()) })), 'post-upload disk check'));
        if (ready.free < 53 * GiB) {
          attempt.diskGuard = true;
          emit(`[shard ${opts.shard}] disk guard refused ${row.host} after upload: need 53 GiB free\n`);
          throw Object.assign(Error('post-upload workspace disk guard'), { code: 72 });
        }
        if (opts.projectOrigins) await mergeState(projectOriginFile(), opts.snapshot.storeKey, { project: opts.project, origins: opts.projectOrigins }, state);
        await mergeState(path.join(cacheDir(), 'devbox-affinity.json'), opts.affinity, { host: row.host, slot: row.slot,
          project: opts.project, repository: opts.snapshot.storeKey, refFamily: opts.refFamily, verifiedWorkspace: true, time: new Date().toISOString() },state);
        if (state.cancel) throw Object.assign(Error('cancelled'), { code: state.cancel });
        const hosts = JSON.parse(fs.readFileSync(path.join(cacheDir(), 'devbox-hosts.json'), 'utf8'));
        Object.assign(attempt, cpuBudget(sharedDir(), row.host, hosts[row.host]?.cores));
        if (row.dynamic) {
          const hold = readHold(row);
          const claimed = Number(hold?.fields.claim_cores);
          if (!Number.isFinite(claimed) || claimed <= 0) throw Error('dynamic lease lacks declared CPU reservation');
          attempt.cpus = Math.max(1, Math.min(attempt.hostCores, Math.floor(claimed)));
        }
        emit(`[shard ${opts.shard}] cpus=${attempt.cpus} cores=${attempt.hostCores} heavyHolders=${attempt.heavyHolders}\n`);
        phases.phase('inputPreparation');
        const inputMap=opts.inputs.length ? await seedInputs(row,data,opts,attempt,state,emit,remaining,() => recordRun(row, data)) : null;
        const hold = row.dynamic ? readHold(row) : null;
        const ownsClaim = hold?.fields.by === by && hold.fields.pid === String(holdPid);
        const claimCores = ownsClaim ? Number(hold.fields.claim_cores) : 0;
        const claimMemoryBytes = ownsClaim ? Math.floor(Number(hold.fields.claim_mem) * GiB) : 0;
        const memoryBytes = generousMemoryBytes(claimMemoryBytes, ownsClaim ? hold.fields : {});
        attempt.memoryBytes = memoryBytes;
        const cpuWeightCores = ownsClaim ? claimCores : attempt.cpus;
        if (ownsClaim) attempt.resourceReservation = {
          cores: claimCores, memoryBytes: claimMemoryBytes,
          availableMemoryGiB: Number(hold.fields.memory_available_gib), memoryGrantGiB: Number(hold.fields.memory_grant_gib),
        };
        let budget;
        let serialReason = opts.unitSerialReason;
        if (opts.unitWorkers) {
          const cpu = Number(opts.workerCores), memory = Math.floor(Number(opts.workerMemory) * GiB);
          if (!(claimCores >= cpu * opts.unitWorkers - 1e-8) || !(claimMemoryBytes + 1 >= memory * opts.unitWorkers))
            throw Error('unit CPU and memory ceilings exceed the measured lease');
          budget = { workers: opts.unitWorkers, cpu, memory };
        } else if (opts.units?.length && !serialReason) {
          if (row.dynamic && ownsClaim) budget = autoUnitBudget(opts.units, opts.unitUsage, claimCores, claimMemoryBytes);
          if (!budget) serialReason = row.dynamic ? 'lease-budget-unavailable' : 'legacy-lease';
        }
        if (opts.units && !budget) attempt.unitExecution = { mode: 'serial', width: 1, reason: serialReason };
        let job = opts.units ? remoteCommand('units', remoteScripts.units, {
          control: data.control, command, units: opts.units, execution: attempt.unitExecution,
        }) : command;
        if (budget) {
          const { workers, cpu, memory: reservedMemoryBytes } = budget;
          const memory = generousMemoryBytes(reservedMemoryBytes, ownsClaim ? hold.fields : {});
          attempt.workerBudget = { workers, cpuQuota: cpu, reservedMemoryBytes, memoryBytes: memory };
          job = remoteCommand('unit-workers', unitWorkersScript, {
            ...budget, memory, control: data.control, workspace, command, units: opts.units,
            toolchains: `${root}/shared/toolchains`, inputMap, env: opts.env, isolated: Boolean(opts.workerTrees),
            untracked: [...opts.snapshot.untracked, ...opts.snapshot.modules.flatMap(mod =>
              mod.untracked.map(file => path.posix.join(mod.parent, mod.relative, file)))],
          });
        }
        if (opts.prewarm) job = `nice -n 10 bash -c ${quote(job)}`;
        launched = true;
        const caches = { GRADLE_USER_HOME: `${root}/shared/gradle`, npm_config_cache: `${root}/shared/npm`, PNPM_STORE_DIR: `${root}/shared/pnpm`, CCACHE_DIR: `${root}/shared/ccache`, CCACHE_MAXSIZE: '20G', PIP_CACHE_DIR: `${root}/shared/pip`, DEVBOX_TOOLCHAINS: `${root}/shared/toolchains` };
        const commandStart = Date.now();
        liveState.update({ status: 'launching' });
        const controlId = path.posix.basename(data.control);
        const commandMarker = `DEVBOX_COMMAND_STARTED_${controlId}`;
        const measureClaim = ownsClaim && !opts.parentSlot;
        let firstObservedAt;
        const observeUsage = line => {
          if (!line.startsWith('DEVBOX_LIVE_USAGE=')) return false;
          try {
            const { run, cores, rssBytes } = JSON.parse(line.slice('DEVBOX_LIVE_USAGE='.length));
            if (measureClaim && run === controlId && Number.isFinite(cores) && cores >= 0
                && Number.isSafeInteger(rssBytes) && rssBytes > 0) {
              const at = Date.now() / 1000;
              firstObservedAt ??= at;
              const { by, pid, host, start } = hold.fields;
              writeJSON(path.join(sharedDir(), 'devbox-live-usage', row.slot + '.json'), {
                at, firstObservedAt, cores, rssBytes, owner: { slot: row.slot, by, pid, host, start },
              });
            }
          } catch { /* Lost evidence leaves the admission estimate intact. */ }
          return true;
        };
        const result = await ssh(row, 'run', { ...data, memoryBytes, cpuWeightCores, stream: true, command: job, commandMarker, measureClaim, cpus: attempt.cpus, validateVakInstall: opts.validateVakInstall, env: { ...caches, ...opts.env, ...cpuEnvironment(attempt.cpus), DEVBOX_MEMORY_BYTES: String(memoryBytes), DEVBOX_RUN_RECEIPT: `${workspace}/.devbox-run.json`, ...(inputMap?{DEVBOX_INPUTS_FILE:inputMap,DEVBOX_INPUTS_DIR:`${root}/inputs`}:{}) }, seconds: opts.timeout * 60 }, {
          state, timeout: remaining(), deferOutputEnd: true, interceptStderr: observeUsage,
          onOutput: observeCommandOutput,
          onStdoutLine: line => {
            if (line !== commandMarker || attempt.commandStarted) return;
            if (!budgets.command()) return;
            attempt.commandStarted = true;
            active.runs.at(-1).started = true;
            try { writeJSON(activeFile, active); } catch { state.stop(74); }
            attempt.commandStartedAt = new Date().toISOString();
            attempt.admissionToCommandSec = (Date.now() - acquiredAt) / 1000;
            liveState.started();
            attempt.commandBudgetSec = opts.timeout * 60;
            phases.phase('remoteCommand');
            return opts.timeout * 60000 + 15000;
          },
          interceptStdout: line => {
            if (line === commandMarker) return true;
            const cleanup = /^DEVBOX_DATA_CLEANUP=(\{[^\n]*\})$/.exec(line);
            if (cleanup) {
              try { const record = JSON.parse(cleanup[1]); if (Array.isArray(record.entries) && Number.isFinite(record.bytes) && record.bytes >= 0) attempt.dataCleanup = record; } catch { /* Cleanup telemetry cannot fail a command. */ }
              return true;
            }
            return false;
          },
        });
        attempt.commandDurationSec = (Date.now() - commandStart) / 1000;
        const loginFailure = result.code === 255 && !result.sshStarted && /permission denied|gssapi|authentication failed/i.test(result.stderr);
        // OpenSSH also exits 255 when our own stop signals it. That is not a drop:
        // the remote group is still running and must be cancelled, not just observed.
        const stopped = state.cancel && !budgets.expiredBudget;
        if (result.code === 255 && !loginFailure && !stopped) { attempt.sshDropped = true; attempt.sshExit = result.code; }
        attempt.exit = state.cancel || result.code;
        attempt.commandExit = result.code;
        if (result.signal) attempt.commandSignal = result.signal;
        if (result.code === 72 && /(?:^|\n)DEVBOX_LAUNCH_DISK_GUARD(?:\n|$)/.test(result.stderr)) attempt.diskGuard = true;
        if (attempt.sshDropped) {
          const recoveredExit = await recoverRunResult(row, data, state, result.stdoutBytes, observeCommandOutput,
            result.stdoutPrivateBlockOpen, result.stdoutSink);
          if (recoveredExit !== null) {
            attempt.exit = state.cancel || recoveredExit;
            attempt.commandExit = recoveredExit;
            attempt.sshDropRecovered = true;
            emit(`[shard ${opts.shard}] SSH drop recovered: recorded remote exit=${recoveredExit}\n`);
          } else {
            attempt.reason = 'ssh-drop-unconfirmed';
            emit(`[shard ${opts.shard}] ssh-drop-unconfirmed: recorded remote exit unavailable\n`);
          }
        }
        if (result.infraFailure) attempt.infraFailure = true;
        else if (loginFailure) attempt.authenticationBlocked = true;
      } catch (error) {
        attempt.exit = state.cancel || error.code || 1; attempt.error = error.message;
        if (error.bundleDiagnostics) attempt.bundleDiagnostics = error.bundleDiagnostics;
        if (error.uploadBudgetRefusal) attempt.uploadBudgetRefusal=true;
        if (error.infraFailure) attempt.infraFailure = true;
        else if (error.inputTransferDeadline) attempt.inputTransferDeadline=true;
        else if (/permission denied|gssapi|authentication failed/i.test(error.message)) attempt.authenticationBlocked = true;
        emit(`[shard ${opts.shard}] ${error.message}\n`);
      } finally {
        // Execution has ended; readback has its own bounded connection budgets.
        budgets.finish();
        Object.assign(attempt, commandOutcome(state.cancel || (attempt.commandExit ?? attempt.exit), budgets.expiredBudget, attempt.commandSignal, launched));
        if (!state.cancel && !budgets.expiredBudget && employeeDiskReported && attempt.commandExit === employeeDiskExit) {
          Object.assign(attempt, { outcome: 'infra', reason: employeeDiskInfra,
            message: 'infrastructure: employee disk reserve' });
        } else if (!state.cancel && attempt.outcome === 'command-failed' && attempt.commandExit !== undefined
            && (!attempt.sshDropped || attempt.sshDropRecovered)) {
          const failure = toolchain.reason(attempt.commandExit);
          if (failure) Object.assign(attempt, failure, { outcome: 'infra',
            message: `infrastructure: missing toolchain executable (${failure.toolchain.tools.join(', ')}; ENOENT)` });
        }
        // A recovered receipt establishes command execution even if its start marker
        // was lost with the stream. Deadline status always outranks transport status.
        if (budgets.expiredBudget) attempt.exit = budgets.expiredBudget === 'queue-transfer' ? 125 : 124;
        emit(`[shard ${opts.shard}] ${attempt.message}\n`);
        phases.phase('cleanup');
        if (data && prepared) {
          clean = false; // Only the evidence below may release a prepared slot.
          if (attempt.sshDropped) {
            const recovery = await reconnectRun(row, data, state, attempt);
            clean = recovery === 'group-gone';
            attempt.sshRecovery = recovery;
            if (clean) emit(`[shard ${opts.shard}] SSH reconnected and confirmed remote cleanup\n`);
            else {
              attempt.remoteJobStillRunning = recovery === 'group-running';
              attempt.retainedRun = { control: data.control, root: data.root, target: row.target, by, pid: holdPid };
              attempt.stopCommand = stopCommand(opts.out, opts.runId);
            }
          }
          // An unexpected drop leaves a live job alone; a stopped run must be cancelled.
          if (!clean && !attempt.authenticationBlocked && (!attempt.sshDropped || state.cancel || attempt.sshRecovery === 'containers-left')) {
            try {
              // Callers wait 90 seconds for a signalled runner to finish this.
              await retryCleanup(async timeout => {
                const cleanup = await ssh(row, 'cleanup', { ...data, started: launched || attempt.seedStarted },
                  { cancellable: false, state, timeout, noRetry: true });
                attempt.containerCleanup = notableContainers(cleanupEvidence(cleanup.stderr, path.posix.basename(data.control)));
                if (attempt.containerCleanup) emit(`[shard ${opts.shard}] containers=${JSON.stringify(attempt.containerCleanup)}\n`);
                if (cleanup.code !== 0 || !cleanup.stdout.includes('group-gone')) throw Error('remote cleanup unconfirmed');
                recordRuntimeResources(attempt, cleanup.stderr);
              }, attempt.sshDropped ? 30000 : 60000);
              clean = true;
              for (const key of ['remoteJobStillRunning', 'retainedRun', 'stopCommand']) delete attempt[key];
            } catch (error) { attempt.cleanupTries = error.cleanupTries; }
          }
          if (!clean) {
            attempt.retainedRun ||= { control: data.control, root: data.root, target: row.target, by, pid: holdPid };
            attempt.stopCommand ||= stopCommand(opts.out, opts.runId);
            attempt.cleanupUnconfirmed = true;
            attempt.exit ||= 70;
            try {
              await recordCleanupPending(row,data,opts.runId);
              attempt.cleanupPending = path.join(sharedDir(),'devbox-cleanup-pending',row.slot+'.json');
            } catch (error) {
              attempt.pendingMarkerError = error.message;
              emit(`[shard ${opts.shard}] BLOCKED: cleanup pending marker could not be saved; retain owned hold: ${error.message}\n`);
            }
            if (opts.retainRemoteSupported) {
              const retained = await runRes(['retain-remote', attempt.slot, '--by', by, '--pid', String(holdPid)], true);
              if (retained.code) {
                attempt.retentionError = retained.stderr.trim() || `res exit ${retained.code}`;
                emit(`[shard ${opts.shard}] could not protect held slot from stale reclaim: ${attempt.retentionError}\n`);
              }
            }
            if (attempt.retainedRun) {
              try {
                writeJSON(path.join(opts.out, `retained-${opts.shard}.json`), { runId: opts.runId, slot: attempt.slot, retainedRun: attempt.retainedRun });
              } catch (error) {
                attempt.receiptError = error.code || 'write failed';
                emit(`[shard ${opts.shard}] immediate stop receipt unavailable; see the final summary\n`);
              }
            }
            const message = (attempt.remoteJobStillRunning ? 'remote job still running' : 'remote cleanup unconfirmed') + containerReason(attempt.containerCleanup);
            emit(`[shard ${opts.shard}] BLOCKED: ${message}; retaining ${attempt.slot}${attempt.stopCommand ? `; to stop: ${attempt.stopCommand}` : ''}\n`);
          }
          if (clean && launched && attempt.unseededInputs?.length) {
            phases.phase('inputPreparation');
            await reportUncreatedInputs(row,data,opts,attempt,state,emit);
          }
          if (clean && launched && !attempt.exit) {
            phases.phase('inputPreparation');
            try {
              if (opts.inputs.length) await verifyInputs(row,opts.inputs,opts,state,{force:true,timeout:30000});
              const warm=warmInput(opts.project,opts.snapshot.storeKey,opts.affinity,0);
              const file=indexFile(cacheDir(),row.host); fs.mkdirSync(path.dirname(file),{recursive:true});
              await withStateLock(file,()=>{
                const index=readIndex(cacheDir(),row.host);
                // Successful command + clean supervisor establishes this slot's warm receipt.
                index.inputs[inputKey(warm)+'+'+row.slot]={path:data.workspace,verifiedAt:Date.now()/1000};
                writeJSON(file,index);
              });
            } catch(error) { attempt.exit ||= 74; attempt.inputIndexError=error.message; emit(`[shard ${opts.shard}] input index: ${error.message}\n`); }
          }
          if (clean && launched && opts.units) {
            phases.phase('transferOut');
            const timings = await ssh(row, 'timings', data, { cancellable: false, state, timeout: 30000 });
            try {
              const receipt = JSON.parse(checked(timings, 'unit timing fetch'));
              attempt.unitTimings = receipt.units;
              if (receipt.execution) attempt.unitExecution = receipt.execution;
              if (receipt.execution?.mode === 'serial') delete attempt.workerBudget;
              if (receipt.execution?.mode !== 'serial' && Number.isFinite(receipt.sourcePreparationSec) && receipt.sourcePreparationSec >= 0)
                attempt.unitSourcePreparationSec = receipt.sourcePreparationSec;
              if (!Array.isArray(attempt.unitTimings)) throw Error('invalid unit timing records');
              attempt.unitTimings = attempt.unitTimings.filter(record => opts.units.includes(record.unit));
              if (!attempt.exit && new Set(attempt.unitTimings.map(record => record.unit)).size !== opts.units.length)
                throw Error('group completed without a receipt for every unit');
            } catch (error) { attempt.exit ||= 74; attempt.timingError = error.message; emit(`[shard ${opts.shard}] ${error.message}\n`); }
          }
          if (clean && opts.artifacts.length) {
            phases.phase('transferOut');
            const manifestOnly = opts.artifactFetch === 'manifest' && (attempt.outcome === 'success' || opts.retainOnFail);
            if (opts.artifactFetch === 'manifest' && !manifestOnly) {
              attempt.artifactFetchFallback = 'all';
              emit(`[shard ${opts.shard}] ${attempt.message}: manifest retention skipped; fetching artifacts normally\n`);
            }
            const streams = Math.min(opts.artifactStreams, Math.max(1, Math.floor(8 / opts.shards)));
            const archive = path.join(opts.out, `shard-${opts.shard}-attempt-${attempts.length}.${manifestOnly ? 'manifest.json' : 'tar'}`);
            const collectionData = { ...data, host: row.host, fetch: manifestOnly ? 'manifest' : 'all', retainHours: opts.retainHours, streams, patterns: opts.artifacts };
            let fetched = await collectArtifacts(row, collectionData, archive, state, opts, emit);
            if (fetched.direct) attempt.artifactTransport = { method: 'direct-ssh', streams: 1,
              bytes: fetched.direct.bytes, resumable: false, reason: fetched.direct.reason };
            let resume;
            const verifyDirect = async result => {
              if (!result.direct || result.code) return;
              const expected = /DEVBOX_ARTIFACT_SHA256=([a-f0-9]{64})/.exec(result.stderr)?.[1];
              if (fs.statSync(archive).size === result.direct.bytes && expected && await fileDigest(archive) === expected) attempt.artifactSha256 = expected;
              else { result.code = 74; attempt.artifactIntegrityError = 'direct archive size/SHA-256 mismatch'; }
            };
            await verifyDirect(fetched);
            if (fetched.direct?.reason === 'low disk' && fetched.code === 74) {
              const first = fetched.direct;
              fs.rmSync(archive, { force: true });
              emit(`[shard ${opts.shard}] low-disk archive digest mismatch; restarting direct stream once\n`);
              fetched = await collectArtifacts(row, collectionData, archive, state, opts, emit);
              await verifyDirect(fetched);
              const stats = state.currentAttemptTiming.data.transferOut;
              stats.restartCount = 1;
              stats.averageMBps = (first.receivedBytes + stats.receivedBytes) / 1e6 / Math.max(0.001, (performance.now() - first.startedAt) / 1000);
              if (fetched.code === 74) { fs.rmSync(archive, { force: true }); stats.receivedBytes = 0; }
              else if (!fetched.code) delete attempt.artifactIntegrityError;
            }
            if (fetched.direct && fetched.code && fetched.direct.reason === 'small set'
                && !(state.cancel && state.cancel !== 124) && !/Permission denied|Authentication failed/i.test(fetched.stderr)) {
              resume = { initialBytes: fs.statSync(archive).size, initialResumes: 1, startedAt: fetched.direct.startedAt };
              emit(`[shard ${opts.shard}] small artifact stream broke; staging for resume from offset=${resume.initialBytes}\n`);
              const planFile = archive + '.staging.json';
              try { fetched = await collectArtifacts(row, { ...collectionData, forceStage: true }, planFile, state, opts, emit); }
              finally { fs.rmSync(planFile, { force: true }); }
            }
            const planRecord = /DEVBOX_ARTIFACT_PLAN=(\{[^\n]*\})/.exec(fetched.stderr);
            let recoveryManifest;
            if (!fetched.code && planRecord && !manifestOnly) {
              try {
                const plan = JSON.parse(planRecord[1]);
                validateArchivePlan(row, data, plan);
                attempt.artifactReceipt = plan;
                recoveryManifest = archive.replace(/\.tar$/, '.manifest.json');
                writeJSON(recoveryManifest, { ...plan, archive: true,
                  artifacts: [{ name: 'artifact-archive.tar', size: plan.size, sha256: plan.sha256 }] });
                const actualStreams = !resume && plan.size >= 64 * 1048576 ? streams : 1;
                attempt.artifactTransport = { method: actualStreams > 1 ? 'parallel-ssh' : 'resumable-ssh', streams: actualStreams, bytes: plan.size };
                const released = await fetchArchiveRanges(row, data, plan, archive, actualStreams, state, opts.artifactTimeout, emit, opts.shard, opts.maskScope, resume);
                attempt.artifactSha256 = plan.sha256;
                if (resume) { attempt.artifactDirectRecovered = true; delete attempt.artifactIntegrityError; }
                if (released.code) {
                  attempt.artifactReleaseError = `verified archive cleanup failed (${released.code})`;
                  attempt.artifactsRetained = { host: row.host, slot: row.slot, control: data.control };
                  attempt.artifactManifest = recoveryManifest;
                } else fs.unlinkSync(recoveryManifest);
              } catch (error) { fetched.code = error.code || 74; attempt.artifactIntegrityError = error.message; }
            }
            const collection = /DEVBOX_ARTIFACT_COLLECTION=(\{[^\n]*\})/.exec(fetched.stderr);
            if (collection) { try { phases.artifact(JSON.parse(collection[1]).seconds); } catch {} }
            if (!fetched.code && !manifestOnly) {
              if (!attempt.artifactSha256) { fetched.code = 74; attempt.artifactIntegrityError = 'missing remote archive plan'; }
            }
            if (fetched.code) {
              attempt.artifactExit = fetched.code;
              attempt.artifactsLeft = { slot: row.slot, host: row.host, workspace: data.workspace, patterns: opts.artifacts };
              if (recoveryManifest && fs.existsSync(recoveryManifest)) {
                attempt.retainedRemotely = true;
                attempt.artifactManifest = recoveryManifest;
                attempt.artifactsRetained = { host: row.host, slot: row.slot, control: data.control };
                attempt.fetchArtifactCommand = `${quote(process.execPath)} ${quote(script)} fetch-artifact --manifest ${quote(recoveryManifest)} --name artifact-archive.tar --out ${quote(archive + '.recovered.tar')} --timeout ${opts.artifactTimeout}`;
                emit(`[shard ${opts.shard}] artifact readback failed (${fetched.code}); ${attempt.message}; retainedRemotely on ${row.host} under ${data.control} for ${opts.retainHours} hours\n${attempt.fetchArtifactCommand}\n`);
              } else {
                attempt.retainedRemotely = false;
                emit(`[shard ${opts.shard}] artifact fetch failed (${fetched.code}); ${attempt.message}; artifacts not retained; files remain on ${row.slot} (${row.host}) under ${data.workspace} matching ${opts.artifacts.join(' ')} until slot reuse\n`);
              }
            }
            else if (manifestOnly) {
              attempt.artifactManifest = archive;
              attempt.artifactsRetained = { host: row.host, slot: row.slot, control: data.control };
              emit(`[shard ${opts.shard}] artifact manifest=${archive}; retained outside reusable workspace\n`);
            } else attempt.artifact = archive;
          }
        }
        if (clean && launched && !state.cancel) {
          try {
            const config = coldArchiveConfig(sharedDir());
            if ((config?.allProjects || config?.projects.includes(opts.project)) && (config.git || config.evidence)) {
              attempt.coldArchive = await phases.measure('coldArchive', () => archiveCompletedRun(row, data, {
                config, state, out: opts.out, maskScope: opts.maskScope, sweep: false
              }));
              emit(`[shard ${opts.shard}] cold archive indexed=${attempt.coldArchive.indexed} remaining=${attempt.coldArchive.remaining || 0} retiredBytes=${attempt.coldArchive.removedBytes || 0}\n`);
            }
          } catch {
            attempt.coldArchive = { failed: true };
            emit(`[shard ${opts.shard}] cold archive incomplete; unverified sources retained\n`);
          }
        }
        if (attempt.slot && clean && (!opts.parentSlot || ownsParentSlot)) {
          phases.phase('cleanup');
          try {
            await release(attempt.slot); attempt.returned = true;
            if (acquiredAt) attempt.leaseDurationSec = (Date.now() - acquiredAt) / 1000;
          } catch (error) { attempt.exit ||= 70; attempt.returnError = error.message; emit(`[shard ${opts.shard}] BLOCKED: ${error.message}\n`); }
        }
        if (launched && clean) await refreshHostMetrics([row], state, { force: true });
        // Interrupted res can acquire before publishing slot=. Recover only this PID/holder.
        if (!attempt.slot && !opts.parentSlot) {
          for (const member of runRows(opts)) {
            const info = path.join(sharedDir(), 'locks', `${member.slot}.d`, 'info');
            try {
              const fields = Object.fromEntries(fs.readFileSync(info, 'utf8').trim().split('\n').map(line => line.split('\t')));
              if (fields.by === by && fields.pid === String(holdPid)) await release(member.slot);
            } catch (error) { if (error.code !== 'ENOENT') { attempt.exit ||= 70; attempt.returnError = error.message; } }
          }
        }
        phases.phase('cleanup');
        await phases.measure('controlClose', () => closeControlConnections(state));
        attempt.durationSec = (Date.now() - attemptStart) / 1000;
        phases.finish(); state.currentAttemptTiming = null;
        emit(`[shard ${opts.shard}] attempt phases ${timingLine(attempt.phaseTimings)}\n`);
      }
      if (opts.parentSlot) break; // A placement-owned run may not acquire a replacement slot.
      assigned = undefined;
      by = localBy;
      holdPid = process.pid;
      if (attempt.exit && softExclusionsDropped) {
        const guidance = 'Soft exclusions were dropped automatically. Rerun with --exclude-reason if the host binding is required.';
        attempt.error = attempt.error ? `${attempt.error} ${guidance}` : guidance;
        emit(`[shard ${opts.shard}] ${guidance}\n`);
      }
      if (state.cancel || opts.prewarm || attempt.cleanupUnconfirmed || attempt.returnError || attempt.authenticationBlocked || attempt.infraFailure) break;
      // Retry the exact command only after the failing host has been released.
      // A second reserve response, or any result from the alternate, ends this retry.
      if (employeeDiskRetry) break;
      if (attempt.reason === employeeDiskInfra && attempt.returned) {
        employeeDiskRetry = attempt;
        diskHosts.add(row.host); avoid = row; continue;
      }
      if (attempt.diskGc && ['timed-out', 'failed'].includes(attempt.diskGc.status)) break;
      if (attempt.diskGuard && diskRetries++ === 0) { diskHosts.add(row.host); avoid = row; continue; }
      if (attempt.inputTransferDeadline && row) {
        if (attempt.uploadBudgetRefusal) uploadBudgetRefusals.set(row.host, attempt.error);
        transferRefusals.set(row.host,(transferRefusals.get(row.host) || 0)+1);
        attempt.inputTransferRefusals=transferRefusals.get(row.host);
        const remainingHosts=runRows(opts).filter(item=>(!(opts.unitWorkers || opts.profile) || item.dynamic) && hasCapabilities(opts,item)
          && (!opts.prewarmSlots || opts.prewarmSlots.includes(item.slot)) && (softExclusionsDropped || !opts.excludeReason || eligibleSlot(opts,item))
          && !diskHosts.has(item.host) && !failedSlots.has(item.slot) && !isDirtySlot(dirtySlots(opts, [item]), item) && !quarantinedHosts(sharedDir()).has(item.host));
        if (remainingHosts.every(item=>uploadBudgetRefusals.has(item.host) || (transferRefusals.get(item.host) || 0)>=2)) {
          if (uploadBudgetRefusals.size) {
            const reason = remainingHosts.every(item=>uploadBudgetRefusals.has(item.host))
              ? 'upload estimate exceeds budget on all eligible hosts' : 'upload estimate refused or bounded upload probes exhausted on all eligible hosts';
            emit(`[shard ${opts.shard}] ${uploadBudgetError(reason, uploadBudgetRefusals).message}\n`); break;
          }
          attempt.inputTransferRetryLimit=true;
          attempt.error+='; input transfer retry limit reached on all eligible hosts';
          emit(`[shard ${opts.shard}] ${attempt.error}\n`); break;
        }
        avoid=row; continue;
      }
      if (attempt.exit && !attempt.diskGuard && !attempt.uploadBudgetRefusal && opts.rerunOnFail && reruns++ === 0 && row) {
        firstFailure = attempt.exit; failedSlots.add(row.slot); avoid = row; continue;
      }
      break;
    }
    const last = attempts.at(-1);
    const flaky = Boolean(firstFailure && last?.exit === 0);
    // A measured refusal on an alternate must not hide a hard failure
    // on a host already tried (for example a disk guard).
    const alternateUnavailable = employeeDiskRetry && last !== employeeDiskRetry && last.exit &&
      (last.commandExit === undefined || last.diskGuard) && !last.cleanupUnconfirmed && !last.returnError && !last.authenticationBlocked;
    const result = alternateUnavailable ? employeeDiskRetry
      : last?.exit === 75 && last.uploadBudgetRefusal && !last.cleanupUnconfirmed && !last.returnError
        ? attempts.findLast(attempt => attempt.diskGuard || failedSlots.has(attempt.slot)) || last : last;
    let exit = state.cancel || (flaky && !opts.allowFlaky ? firstFailure : result?.exit ?? 1);
    const outcome = state.cancel ? commandOutcome(exit, budgets.expiredBudget, undefined, Boolean(last?.commandExit !== undefined)) : commandOutcome(exit, result?.expiredBudget, undefined, Boolean(result?.commandExit !== undefined));
    const decisive = flaky && !opts.allowFlaky ? attempts.find(attempt => attempt.exit === firstFailure) : result;
    const infra = !state.cancel && exit !== 0 && decisive?.outcome === 'infra' ? decisive : null;
    if (infra) outcome.outcome = 'infra';
    else if (!state.cancel && exit !== 0 && last?.outcome === 'success') outcome.outcome = 'runner-failed';
    try { liveState.update({ status: 'complete', slot: last?.slot || null, exit, outcome: outcome.outcome }); }
    catch { state.stop(74); exit = state.cancel; }
    // A state publication error is caught by the publisher to preserve cleanup.
    // It must still invalidate a command that otherwise succeeded.
    if (!exit && state.cancel) { exit = state.cancel; outcome.outcome = 'runner-failed'; }
    return { shard: opts.shard, slot: last?.slot || null, host: last?.host || null, exit, outcome: outcome.outcome, ...(outcome.expiredBudget ? { expiredBudget: outcome.expiredBudget } : {}), flaky, stateFile, resEvents, ...(last?.skipped ? { skipped: true } : {}),
      ...(last?.sshDropRecovered ? { sshDropRecovered: true } : {}),
      ...(infra ? { reason: infra.reason, toolchain: infra.toolchain } : last?.reason === 'ssh-drop-unconfirmed' ? { reason: last.reason } : {}),
      ...(opts.units ? { units: opts.units } : {}), ...(softExclusionsDropped ? { softExclusionsDropped } : {}), durationSec: (Date.now() - started) / 1000, log, attempts };
  } finally {
    budgets.finish(); clearInterval(stateHeartbeat); clearInterval(parentWatch); fs.closeSync(fd);
    await closeControlConnections(state);
    try {
      const result = redactLogFile(log, { force: true, scope: opts.maskScope });
      if (!process.stdout.destroyed) process.stdout.write(`[shard ${opts.shard}] log-redaction files=1 masked=${result.masked}\n`);
    } catch (error) {
      if (!process.stderr.destroyed) process.stderr.write(`[shard ${opts.shard}] log redaction failed (${error.message})\n`);
    }
  }
}

// At most this many stop connections per host, so sshd does not drop the rest.
const stopConnectionsPerHost = 6;

// Settle one recorded remote job: 'confirmed-gone' or 'never-launched', or throw.
// Only this run's control directory is read or signalled, never the slot's holder.
async function settleRemoteJob(row, item, result, { state, deadline, limited }) {
  const { control } = item, root = control.slice(0, control.lastIndexOf('/runs/'));
  const remote = (operation, timeout, data) => {
    if (deadline - Date.now() < 1000) throw Object.assign(Error('stop time limit reached before remote confirmation'), { final: true });
    return ssh(row, operation, { root, control, ...data }, { state, timeout, deadline, noRetry: true, killGrace: 1000 });
  };
  const probe = () => limited(async () => {
    const reply = await remote('cleanup-pending', 8000, { allowMissing: true });
    if (reply.code) throw Error(`stop process confirmation failed (SSH exit=${reply.code})`);
    const evidence = JSON.parse(reply.stdout);
    Object.assign(result, { pgid: evidence.pgid ?? result.pgid, count: evidence.count, units: evidence.units });
    recordContainers(result, evidence);
    if (evidence.run !== path.posix.basename(control) || typeof evidence.launched !== 'boolean') throw Error('invalid stop process confirmation');
    return { gone: evidence.clean === true && evidence.count === 0 && evidence.units === 0, launched: evidence.launched };
  });
  const cancel = () => limited(async () => {
    const cleanup = await remote('cleanup', 35000);
    const evidence = cleanupEvidence(cleanup.stderr, path.posix.basename(control));
    if (evidence) {
      Object.assign(result, { pgid: evidence.pgid, count: evidence.count, ownerAlive: evidence.ownerAlive });
      recordContainers(result, evidence);
    }
    if (cleanup.code !== 0 || cleanup.stdout.trim() !== 'group-gone') throw Error(`remote cleanup unconfirmed (SSH exit=${cleanup.code})${containerReason(evidence)}`);
  });
  await retryCleanup(async () => {
    let evidence = await probe();
    if (!evidence.gone) result.live = true;
    if (evidence.gone && !evidence.launched && item.started) {
      result.receiptMissing = true;
      throw Object.assign(Error('the job started, but its remote run receipt is missing'), { final: true });
    }
    // Cancelling an unlaunched control also refuses a launch still on its way.
    if (!evidence.gone || !evidence.launched) { await cancel(); evidence = await probe(); }
    if (!evidence.gone) throw Error(`remote processes/units still present${containerReason(result)}`);
    result.status = evidence.launched ? 'confirmed-gone' : 'never-launched';
  }, deadline - Date.now());
}

async function clearCleanupPending(slot, control, runId) {
  const markerFile = path.join(sharedDir(), 'devbox-cleanup-pending', slot + '.json');
  if (!fs.existsSync(markerFile)) return;
  await withStateLock(markerFile, () => {
    if (!fs.existsSync(markerFile)) return;
    const marker = JSON.parse(fs.readFileSync(markerFile, 'utf8'));
    if (marker.slot !== slot || !Array.isArray(marker.runs)) throw Error('invalid cleanup pending marker');
    marker.runs = marker.runs.filter(item => item.control !== control || item.runId !== runId);
    if (marker.runs.length) writeJSON(markerFile, marker); else fs.unlinkSync(markerFile);
  });
}

async function stopRetainedRuns(out, runId, stopId) {
  const deadline = Date.now() + stopBudgetMs();
  const rows = [...readRegistry(sharedDir(), 'devbox-cn'), ...readRegistry(sharedDir(), 'devbox-cn-light')];
  // A returned dynamic slot has no row of its own; its host must still be registered.
  const rowFor = ({ slot, target }) => rows.find(row => row.slot === slot && row.target === target)
    || (host => host && { ...host, slot })(rows.find(row => target && row.target === target));
  const state = cancellationState(), jobs = new Map(), hosts = new Map();
  const limiter = host => async operation => {
    const gate = hosts.get(host) || { active: 0, waiting: [] }; hosts.set(host, gate);
    if (gate.active >= stopConnectionsPerHost) await new Promise(resolve => gate.waiting.push(resolve));
    else gate.active++;
    try { return await operation(); }
    finally { const next = gate.waiting.shift(); if (next) next(); else gate.active--; }
  };
  const blocked = (result, error) => {
    Object.assign(result, { status: 'unconfirmed', clean: false, error });
    console.error(`BLOCKED: host=${result.host ?? 'unknown'} pgid=${result.pgid ?? 'unknown'} processes=${result.count ?? 'unknown'} slot=${result.slot ?? 'unknown'}${result.shard ? ` shard=${result.shard}` : ''}: ${error}`);
  };
  const settle = async item => {
    const row = rowFor(item);
    const result = { shard: item.shard, attempt: item.attempt, slot: item.slot, host: row?.host || item.target?.split('@').at(-1),
      control: item.control, status: 'unconfirmed', pgid: null, count: null, clean: false, returned: false };
    jobs.set(item.control, { item, result });
    let error;
    if (!row || !/^[A-Za-z0-9][A-Za-z0-9_.-]*$/.test(item.slot) || !/^\/[^\r\n]*\/devbox-run\/runs\/[0-9a-f-]{36}$/.test(item.control) || item.control.split('/').includes('..'))
      error = Error('recorded run no longer matches a registered host');
    else try {
      await settleRemoteJob(row, item, result, { state, deadline, limited: limiter(row.target) });
      await clearCleanupPending(item.slot, item.control, runId);
      result.clean = true;
    } catch (failure) {
      error = failure;
      if (error.cleanupTries) result.cleanupTries = error.cleanupTries;
      // The marker keeps new work off the slot. It needs a remote receipt to clear.
      if (!result.receiptMissing && (result.live || item.started || holdsLease(item.slot, item))) {
        try { await recordCleanupPending(row, { control: item.control, root: item.control.slice(0, item.control.lastIndexOf('/runs/')) }, runId); }
        catch (pendingError) { result.pendingMarkerError = pendingError.message; }
      }
    }
    if (error) blocked(result, error.message);
  };
  try {
    // Cancel what is known at once, then look again until the runner can no
    // longer start anything. A receipt read before that point proves nothing.
    let evidence, settled, running = [];
    for (;;) {
      settled = runnerSettled(out, runId);
      evidence = readStopEvidence(out, runId, sharedDir(), rows);
      const fresh = evidence.jobs.filter(item => !jobs.has(item.control));
      if (fresh.length) running.push(...fresh.map(settle));
      if (settled || deadline - Date.now() < 5000) break;
      await pause(500);
    }
    await Promise.all(running);
    const results = evidence.jobs.map(item => Object.assign(jobs.get(item.control).result, { shard: item.shard, attempt: item.attempt }));
    results.push(...evidence.unlaunched.map(item => ({ ...item, status: 'never-launched', clean: true, returned: false })));
    for (const { error, ...gap } of [...evidence.gaps, ...(settled ? [] : [{ error: 'the runner is still active and may still start remote work' }])]) {
      const result = { ...gap, returned: false };
      blocked(result, error); results.push(result);
    }
    // Return a lease only when every job this run put on that slot is gone.
    const kept = [];
    let returnFailed = false;
    await Promise.all([...new Set(evidence.jobs.map(item => item.slot))].map(async slot => {
      const own = evidence.jobs.find(item => item.slot === slot && holdsLease(slot, item));
      if (!own) return;
      const onSlot = results.filter(result => result.slot === slot);
      if (!settled || onSlot.some(result => !result.clean)) {
        kept.push({ lease: own.by, host: jobs.get(own.control).result.host, slot }); return;
      }
      try {
        await withStateLock(path.join(out, `stop-${runId}-${slot}`), async () => {
          const hold = readHold({ slot });
          if (!holdsLease(slot, own)) return;
          checked(await executeRes(['return', slot, '--by', own.by], { state, timeout: 20000, killGrace: 1000 }), 'retained slot return');
          if (sameHolder(readHold({ slot })?.fields, hold.fields)) throw Error('retained lease return readback failed');
          for (const result of onSlot) result.returned = true;
          console.log('confirmed remote cleanup and returned ' + slot);
        }, undefined, undefined, Date.now() + 5000);
      } catch (error) {
        returnFailed = true;
        for (const result of onSlot) result.error = error.message;
        console.error(`BLOCKED: slot=${slot}: ${error.message}; remote cleanup confirmed, lease return pending`);
      }
    }));
    const count = status => results.filter(result => result.status === status).length;
    const counts = { confirmedGone: count('confirmed-gone'), neverLaunched: count('never-launched'), unconfirmed: count('unconfirmed') };
    const exit = kept.length ? cleanupUnconfirmedExit : counts.unconfirmed || returnFailed ? 70 : 0;
    const nothingLaunched = !counts.confirmedGone && !counts.unconfirmed;
    const receipt = { runId, stopId, exit, nothingLaunched, counts, results, kept };
    writeJSON(path.join(out, `stop-${stopId}.json`), receipt);
    writeJSON(path.join(out, 'stop-result.json'), receipt);
    console.log(JSON.stringify(receipt));
    console.log(nothingLaunched ? `nothing launched: run ${runId} started no remote job`
      : `stop checked ${results.length} attempt(s): confirmed-gone=${counts.confirmedGone} never-launched=${counts.neverLaunched} unconfirmed=${counts.unconfirmed} exit=${exit}`);
    reportKeptLeases(kept, stopCommand(out, runId));
    return exit;
  } finally { await closeControlConnections(state); }
}

async function takeReadback(row, state, deadline, limit) {
  const dir = path.join(sharedDir(), 'devbox-readbacks', row.host);
  fs.mkdirSync(dir, { recursive: true });
  const id = randomUUID(), file = path.join(dir, id + '.json');
  let announced = false;
  for (;;) {
    if (state.cancel || Date.now() >= deadline) throw Object.assign(Error('artifact readback admission cancelled or timed out'), { code: state.cancel || 124 });
    const acquired = await withStateLock(dir, () => {
      let active = 0;
      for (const name of fs.readdirSync(dir).filter(name => name.endsWith('.json'))) {
        const heldFile = path.join(dir, name), holder = JSON.parse(fs.readFileSync(heldFile, 'utf8'));
        if (!Number.isInteger(holder.pid) || holder.pid <= 0 || !holder.hostname) throw Error('invalid readback holder');
        let dead = false;
        if (holder.hostname === os.hostname()) {
          try { process.kill(holder.pid, 0); } catch (error) { dead = error.code === 'ESRCH'; }
        }
        if (dead) fs.unlinkSync(heldFile); else active++;
      }
      if (active >= limit) return false;
      writeJSON(file, { id, pid: process.pid, hostname: os.hostname() });
      return true;
    }, Math.max(1, Math.floor((deadline - Date.now()) / 50)));
    if (acquired) return async () => {
      await withStateLock(dir, () => {
        const holder = JSON.parse(fs.readFileSync(file, 'utf8'));
        if (holder.id !== id || holder.pid !== process.pid || holder.hostname !== os.hostname()) throw Error('readback ownership changed');
        fs.unlinkSync(file);
      });
    };
    if (!announced) { console.error(`devbox-run: readback waiting on ${row.host} (limit=${limit})`); announced = true; }
    await pause(Math.min(200, Math.max(1, deadline - Date.now())));
  }
}

export function readbackReservedDisk(row) {
  const result = spawnSync(bundledRes, ['reserved-disk', row.slot], {
    env: withHomebrewEnv({ ...process.env, RES_DIR: sharedDir(), RULES_SHARED: sharedDir() }), encoding: 'utf8', timeout: 30000,
  });
  if (result.status !== 0) throw Error('readback reservation query failed: ' + (result.stderr || result.error?.message || result.status));
  const value = JSON.parse(result.stdout).reservedGiB;
  if (!Number.isFinite(value) || value < 0) throw Error('invalid readback disk reservations');
  return value;
}

export async function fetchArtifact(args) {
  if (args.length === 1 && ['--help', '-h'].includes(args[0])) {
    console.log('fetch-artifact --manifest FILE --name WORKSPACE_RELATIVE_NAME --out FILE [--timeout MIN]'); return 0;
  }
  const opts = { timeout: 15 }, fields = new Set(['--manifest', '--name', '--out', '--timeout']);
  const seen = new Set();
  for (let i = 0; i < args.length; i += 2) {
    if (!fields.has(args[i]) || seen.has(args[i]) || args[i + 1] === undefined) throw Error('usage: fetch-artifact --manifest FILE --name NAME --out FILE [--timeout MIN]');
    seen.add(args[i]); opts[args[i].slice(2)] = args[i + 1];
  }
  opts.timeout = Number(opts.timeout);
  if (!opts.manifest || !opts.out || !artifactName(opts.name) || sensitiveFile.test(opts.name)
      || !Number.isFinite(opts.timeout) || opts.timeout <= 0 || opts.timeout > 120) throw Error('invalid fetch-artifact arguments');
  const heavyRows = readRegistry(sharedDir(), 'devbox-cn'), lightRows = readRegistry(sharedDir(), 'devbox-cn-light');
  const rows = [...heavyRows, ...lightRows];
  const { receipt, artifact, row } = readArtifactManifest(opts.manifest, opts.name, rows);
  const sameOwner = candidate => candidate.host === row.host && candidate.target === row.target;
  const candidates = lightRows.filter(sameOwner);
  const readbackLimit = Number(process.env.DEVBOX_READBACK_LIMIT || 2);
  if (!Number.isInteger(readbackLimit) || readbackLimit < 1 || readbackLimit > 8) throw Error('DEVBOX_READBACK_LIMIT must be 1..8');
  let out = path.resolve(opts.out);
  if (worktreeFor(out)) {
    const scope = prepareRunOutput(path.dirname(out), { prefix: 'devbox-artifact-' });
    out = path.join(scope.directory, path.basename(out));
    console.error(`devbox-run: artifact output=${out}`);
  }
  const readbackId = randomUUID(), receiptFile = `${out}.readback-${readbackId}.json`;
  if (fs.existsSync(out)) throw Error('--out already exists');
  fs.mkdirSync(path.dirname(out), { recursive: true });
  const partial = out + '.' + randomUUID() + '.partial';
  const placementOpts = { placementInputs: manifest([{ name: 'retained-artifact', hash: artifact.sha256,
    rebuildable: false, cost: '0s', size: artifact.size / GiB, path: receipt.archive ? `${receipt.control}/artifact-archive.tar` : `${receipt.control}/artifacts/${artifact.name}` }]) };
  const by = `artifact-fetch-${process.pid}-${randomUUID()}`;
  const state = cancellationState();
  const stop = () => state.stop(143);
  process.once('SIGTERM', stop); process.once('SIGINT', stop);
  const parent = process.ppid;
  const watch = setInterval(() => { try { process.kill(parent, 0); } catch { state.stop(143); } }, 1000);
  const deadline = Date.now() + opts.timeout * 60000;
  const readbackReceipt = { readbackId, runId: receipt.run, host: row.host, out, receiptFile, bytes: artifact.size };
  let primaryError, releaseReadback;
  try {
    const root = await hostRoot(row, state, { deadline });
    if (receipt.control !== `${root}/runs/${receipt.run}`) throw Error('artifact manifest root differs from registered host root');
    await refreshHostMetrics(candidates, state, { timeout: Math.min(15000, Math.max(1, deadline - Date.now())) });
    // Direct takes bind the read to the exact registered host/user. Verify
    // the file after admission so hash checks also share the readback bound.
    let leasedRow;
    for (const candidate of candidates) {
      const take = await executeRes(['take', candidate.slot, '--by', by, '--project', 'orchestrator', '--task', 'fetch-artifact', '--for', 'retained artifact ' + opts.name,
        '--pid', String(process.pid), '--disk-gib', '0'], { state, timeout: Math.max(1, deadline - Date.now()) });
      if (state.cancel) throw Error('artifact lease cancelled');
      if (!take.code) { leasedRow = candidate; break; }
      if (![2, 3].includes(take.code)) checked(take, 'artifact lease');
    }
    if (leasedRow) {
      const hold = readHold(leasedRow);
      if (hold?.fields.by !== by || hold.fields.pid !== String(process.pid)) throw Error('artifact lease ownership changed');
      Object.assign(readbackReceipt, { readbackAdmission: 'light-slot', slot: leasedRow.slot });
    } else {
      releaseReadback = await takeReadback(row, state, deadline, readbackLimit);
      Object.assign(readbackReceipt, { readbackAdmission: 'bounded-no-slot', readbackLimit });
      leasedRow = row;
    }
    await verifyInputs(leasedRow, placementOpts.placementInputs, placementOpts, state,
      { force: true, timeout: Math.max(1, deadline - Date.now()) });
    // The no-slot path performs only bounded reads, but still checks live disk.
    const disk = JSON.parse(checked(await ssh(leasedRow, 'metrics', { root }, { state, timeout: Math.min(15000, Math.max(1, deadline - Date.now())) }), 'readback disk check'));
    const reservedDiskGiB = readbackReservedDisk(row);
    if (!Number.isFinite(disk.freeGiB) || disk.freeGiB - reservedDiskGiB < 53) throw Error('artifact readback disk floor: need 53 GiB free after reservations');
    Object.assign(readbackReceipt, { freeGiB: disk.freeGiB, reservedDiskGiB });
    console.error(`devbox-run: readbackAdmission=${readbackReceipt.readbackAdmission} host=${row.host}`);
    if (receipt.archive) {
      readbackReceipt.transferOut = await readArchive(artifact, partial, { capMinutes: opts.timeout,
        readRange: async ({ offset, length, timeout, ...options }) => {
          if (state.cancel || Date.now() >= deadline) return { code: state.cancel || 124, fatal: true };
          const result = await ssh(leasedRow, 'artifact-range', { ...receipt, root, sha256: artifact.sha256, offset, length },
            { ...options, state, appendOutput: true, noRetry: true, timeout: Math.min(timeout, Math.max(1, deadline - Date.now())) });
          return { ...result, fatal: Boolean(state.cancel) || Date.now() >= deadline
            || ![0, 124, 255].includes(result.code) || /permission denied|gssapi|authentication failed/i.test(result.stderr) };
        },
      });
    } else {
      checked(await ssh(leasedRow, 'fetch-artifact', { ...receipt, root, artifact },
        { state, outputFile: partial, timeout: Math.min(artifactTimeoutMs(artifact.size, opts.timeout), Math.max(1, deadline - Date.now())) }), 'artifact readback');
    }
    if (fs.statSync(partial).size !== artifact.size || await fileDigest(partial) !== artifact.sha256) throw Error('artifact size/SHA-256 mismatch');
    if (state.cancel || Date.now() >= deadline) throw Error('artifact readback cancelled or timed out before publication');
    fs.linkSync(partial, out); fs.unlinkSync(partial);
    readbackReceipt.exit = 0;
    console.log(`artifact=${out} bytes=${artifact.size} sha256=${artifact.sha256}`);
    return 0;
  } catch (error) {
    primaryError = error; readbackReceipt.exit = error.code || 1; readbackReceipt.error = error.message; throw error;
  } finally {
    clearInterval(watch); process.removeListener('SIGTERM', stop); process.removeListener('SIGINT', stop);
    const failures = [];
    const cleanup = async action => { try { await action(); } catch (error) { failures.push(error.message); } };
    await cleanup(() => { if (fs.existsSync(partial)) fs.unlinkSync(partial); });
    await cleanup(() => closeControlConnections(state));
    if (releaseReadback) await cleanup(releaseReadback);
    // Acquisition may be interrupted after res creates a hold but before it prints the slot.
    for (const candidate of rows) {
      await cleanup(async () => {
        const hold = readHold(candidate);
        if (hold?.fields.by === by && hold.fields.pid === String(process.pid))
          checked(await executeRes(['return', candidate.slot, '--by', by], { state, cancellable: false, timeout: 30000 }), 'artifact lease return');
      });
    }
    if (state.sshMux?.fallbackCount) Object.assign(readbackReceipt, { sshMuxFallback: true, sshMuxFallbackCount: state.sshMux.fallbackCount });
    if (failures.length) Object.assign(readbackReceipt, { exit: readbackReceipt.exit || 1, cleanupErrors: failures });
    await cleanup(() => fs.writeFileSync(receiptFile, JSON.stringify(readbackReceipt, null, 2) + '\n', { flag: 'wx', mode: 0o600 }));
    console.error(`devbox-run: readback receipt=${receiptFile}`);
    if (!primaryError && !failures.length) console.log(JSON.stringify(readbackReceipt));
    if (failures.length) {
      const detail = 'artifact cleanup: ' + failures.join('; ');
      if (primaryError) primaryError.message += '; ' + detail;
      else throw Error(detail);
    }
  }
}

async function recordCleanupPending(row,data,runId) {
  const file=path.join(sharedDir(),'devbox-cleanup-pending',row.slot+'.json');
  fs.mkdirSync(path.dirname(file),{recursive:true});
  await withStateLock(file,()=>{
    const previous=fs.existsSync(file) ? JSON.parse(fs.readFileSync(file,'utf8')) : {version:1,slot:row.slot,runs:[]};
    if (previous.slot !== row.slot || !Array.isArray(previous.runs)) throw Error('invalid existing cleanup pending marker');
    const record={run:path.posix.basename(data.control),runId,slot:row.slot,host:row.host,target:row.target,root:data.root,control:data.control,at:Date.now()/1000};
    if (!previous.runs.some(item=>item.run === record.run)) previous.runs.push(record);
    writeJSON(file,previous);
  });
}

export async function checkCleanupPending(slot) {
  const row=[...readRegistry(sharedDir(),'devbox-cn'),...readRegistry(sharedDir(),'devbox-cn-light')].find(row=>row.slot===slot);
  if (!row?.target) throw Error('cleanup pending requires an open registered slot');
  const file=path.join(sharedDir(),'devbox-cleanup-pending',slot+'.json');
  if (!fs.existsSync(file)) return 0;
  const state=cancellationState(), deadline=Date.now()+15000;
  try {
    return await withStateLock(file,async()=>{
      if (!fs.existsSync(file)) return 0;
      const marker=JSON.parse(fs.readFileSync(file,'utf8'));
      if (marker.version!==1 || marker.slot!==slot || !Array.isArray(marker.runs) || !marker.runs.length) throw Error('invalid cleanup pending marker');
      for (const item of marker.runs) {
        if (item.host!==row.host || item.target!==row.target || !item.root?.startsWith('/') || !item.root.endsWith('/devbox-run') || item.root.split('/').includes('..') || item.control!==`${item.root}/runs/${item.run}` || !/^[0-9a-f-]{36}$/.test(item.run))
          throw Error('cleanup pending registered host/UUID mismatch');
        const evidence=JSON.parse(checked(await ssh(row,'cleanup-pending',{root:item.root,control:item.control},
          {state,timeout:Math.max(1,Math.min(8000,deadline-Date.now())),noRetry:true}),'cleanup pending check'));
        if (evidence.run!==item.run || evidence.clean!==true || evidence.count!==0 || evidence.units!==0) {
          console.error(`cleanup pending slot=${slot} run=${item.run}: remote work still alive`); return 2;
        }
      }
      fs.unlinkSync(file);
      console.log(`cleanup pending confirmed gone slot=${slot}; marker cleared`);
      return 0;
    },Math.max(1,Math.floor((deadline-Date.now())/50)));
  } finally { await closeControlConnections(state); }
}

export async function retainedArtifacts(args, retire = false) {
  const opts = { timeout: 5 };
  for (let i = 0; i < args.length; i += 2) {
    if (!['--host','--receipt','--timeout'].includes(args[i]) || args[i+1] === undefined) throw Error('list-retained [--host IP]; retire-artifacts --receipt UUID [--host IP] [--timeout MIN]');
    opts[args[i].slice(2)] = args[i+1];
  }
  if (retire && !/^[0-9a-f-]{36}$/.test(opts.receipt || '') || !retire && opts.receipt) throw Error('--receipt must be a run UUID for retirement');
  if (!Number.isFinite(Number(opts.timeout)) || Number(opts.timeout) <= 0 || Number(opts.timeout) > 120) throw Error('invalid retention timeout');
  const rows = [...readRegistry(sharedDir(),'devbox-cn'),...readRegistry(sharedDir(),'devbox-cn-light')];
  const hosts = [...new Map(rows.filter(row => !opts.host || row.host === opts.host).map(row => [row.target,row])).values()];
  if (!hosts.length) throw Error('no open registered retention host');
  const state = cancellationState(), by = `artifact-retire-${process.pid}-${randomUUID()}`;
  const temp = fs.mkdtempSync(path.join(os.tmpdir(),'devbox-artifact-admin-'));
  const placementFile = path.join(temp,'placement.json'), deadline = Date.now()+Number(opts.timeout)*60000;
  const stop = () => state.stop(143);
  process.once('SIGTERM',stop); process.once('SIGINT',stop);
  const parent = process.ppid, watch = setInterval(() => { try { process.kill(parent,0); } catch { stop(); } },1000);
  let found = false, primaryError;
  const acquiredSlots = new Set();
  try {
    for (const row of hosts) {
      const root = await hostRoot(row,state,{deadline});
      const inventory = JSON.parse(checked(await ssh(row,'list-retained',{root},{state,timeout:Math.max(1,deadline-Date.now())}),'retained inventory'));
      if (!retire) { console.log(JSON.stringify({host:row.host,target:row.target,receipts:inventory})); continue; }
      if (!inventory.some(record => record.run === opts.receipt)) continue;
      if (found) throw Error('retained UUID exists on multiple registered hosts');
      found = true;
      const light = rows.filter(candidate => candidate.target === row.target && candidate.slot.includes('light'));
      const candidates = light.length ? light : rows.filter(candidate => candidate.target === row.target);
      const pool = light.length ? 'devbox-cn-light' : 'devbox-cn';
      const slots = Object.fromEntries(candidates.map(candidate => [candidate.slot,{eligible:true,host:row.host,waitSec:0,rebuildSec:0,totalSec:0,hardReasons:[],missing:[],extraDiskGiB:0}]));
      writeJSON(placementFile,{version:1,at:Date.now()/1000,slots});
      const acquisition = await executeRes(['wait-pool',pool,'--by',by,'--project','orchestrator','--task','retire-artifacts','--for','retire exact artifact receipt',
        '--pid',String(process.pid),'--timeout',String(Math.max(1,deadline-Date.now())/60000),'--placement-file',placementFile], {
          state, timeout:Math.max(1,deadline-Date.now()), rawCapture:true,
          interceptStdout: line => { const slot = /^slot=(\S+)$/.exec(line)?.[1]; if (slot) acquiredSlots.add(slot); return false; },
        });
      const slot = /^slot=(\S+)$/m.exec(acquisition.stdout)?.[1];
      if (slot) acquiredSlots.add(slot);
      checked(acquisition,'retirement lease');
      if (!slot) throw Error('retirement allocator did not return a lease ID');
      const leased = resolveSlot(sharedDir(), slot);
      if (leased.host !== row.host || leased.target !== row.target) throw Error('retirement lease host changed');
      const hold = leased && readHold(leased);
      if (!hold || hold.fields.by !== by || hold.fields.pid !== String(process.pid)) throw Error('retirement lease ownership changed');
      console.log(checked(await ssh(leased,'retire-artifacts',{root,receipt:opts.receipt},{state,timeout:Math.max(1,deadline-Date.now())}),'artifact retirement').trim());
      checked(await executeRes(['return',leased.slot,'--by',by],{state,cancellable:false,timeout:30000}),'retirement lease return');
      acquiredSlots.delete(leased.slot);
    }
    if (retire && !found) throw Error('retained artifact receipt not found');
    return 0;
  } catch (error) { primaryError=error; throw error; }
  finally {
    clearInterval(watch); process.removeListener('SIGTERM',stop); process.removeListener('SIGINT',stop);
    const failures=[];
    // Refresh for interrupted acquisition before slot=, and retain every exact
    // reported ID even if resolution or retirement failed after acquisition.
    let cleanupRows = rows;
    try { cleanupRows = uniqueRows([...rows, ...readRegistry(sharedDir(),'devbox-cn'), ...readRegistry(sharedDir(),'devbox-cn-light')]); }
    catch (error) { failures.push(error.message); }
    for (const slot of new Set([...acquiredSlots, ...cleanupRows.map(row => row.slot)])) try {
      const row = { slot };
      const hold=readHold(row);
      if (hold?.fields.by === by && hold.fields.pid === String(process.pid)) checked(await executeRes(['return',row.slot,'--by',by],{state,cancellable:false,timeout:30000}),'retirement lease return');
    } catch (error) { failures.push(error.message); }
    try { await closeControlConnections(state); } catch (error) { failures.push(error.message); }
    fs.rmSync(temp,{recursive:true,force:true});
    if (failures.length) { if (primaryError) primaryError.message += '; '+failures.join('; '); else throw Error(failures.join('; ')); }
  }
}

function workerLane(opts, workers) {
  const reserve = value => (Math.ceil(Number(value) * workers * 1e6) / 1e6).toFixed(6);
  return { unitWorkers: workers, workerCores: opts.cores, workerMemory: opts.memGib,
    cores: reserve(opts.cores), memGib: reserve(opts.memGib),
    diskGib: opts.diskGib };
}

async function acquireWorkerBatch(opts, state, by) {
  const deadline = Date.now() + opts.queueTimeout * 60000;
  const file = path.join(opts.out, 'batch-request.json');
  const timing = readTimings(opts.snapshot.storeKey);
  const measured = timing.commands?.[opts.commandKey]?.overhead || [];
  const request = workerBatch(opts, opts.units, timing.units || {}, median(measured) || 30);
  writeJSON(file, request);
  const placementFile = path.join(opts.out, 'batch-inputs.json');
  let inputs, placed, refreshing;
  const refresh = async () => {
    const rows = runRows(opts).filter(row => row.dynamic && hasCapabilities(opts, row)
      && (!opts.excludeReason || eligibleSlot(opts, row)));
    if (!rows.length) throw Error('workers require eligible measured host rows');
    await refreshHostMetrics(rows, state, { timeout: Math.min(15000, deadline-Date.now()) });
    if (opts.placementInputs.length) {
      inputs = await inputPlan({ ...opts, deadline }, rows, state);
      requireInputHost(inputs);
      writeJSON(placementFile, inputs);
    }
  };
  await refresh();
  const remaining = deadline - Date.now();
  if (state.cancel || remaining <= 0) throw Error('batch setup exceeded its queue budget or was cancelled');
  const dirty = dirtySlots(opts, runRows(opts));
  for (const mark of dirty) console.log(dirtyNotice(mark));
  const args = ['wait-pool', opts.pool, '--batch-file', file,
    '--by', by, '--project', opts.project, '--task', opts.task, '--for', opts.for ?? opts.task, '--pid', String(process.pid),
    '--cores', opts.cores, '--mem-gib', opts.memGib, '--disk-gib', opts.diskGib,
    '--timeout', (Math.max(1, remaining-1000)/60000).toFixed(6), '--warm-family', opts.refFamily, ...(opts.priority ? ['--priority', opts.priority] : [])];
  if (opts.leaseEstimateSupported) args.push('--expected-seconds', String(Math.min(86400,
    Math.ceil(request.critical.at(-1) + request.overhead))));
  for (const [flag, value] of [
    ['--need', opts.need.join(',')], ['--exclude-slot', opts.excludeSlot.join(',')],
    ['--exclude-host', opts.excludeHost.join(',')], ['--exclude-reason', opts.excludeReason],
    ['--hard-exclude-slot', dirty.map(mark => mark.slot).join(',')],
    ['--prefer-host', opts.preferHost], ['--prefer-slot', opts.preferSlot],
    ['--placement-file', inputs && placementFile],
  ]) if (value) args.push(flag, value);
  const abort = new AbortController();
  let placementError;
  const timer = setInterval(() => {
    if (!refreshing) refreshing = refresh().catch(error => {
      if (error.uploadBudgetRefusal) { placementError = error; abort.abort(); }
      else { console.error(error.message); state.stop(74); }
    })
      .finally(() => { refreshing = null; });
  }, 60000);
  try {
    const result = await executeRes(args, { state, timeout: remaining, rawCapture: true, abortSignal:abort.signal,
      onOutput: (line, stream) => (stream === 'stderr' ? process.stderr : process.stdout).write(line) });
    clearInterval(timer); await refreshing;
    if (result.code && placementError) throw placementError;
    const stdout = checked(result, 'batch admission');
    const match = /^batch=(.*)$/m.exec(stdout);
    if (!match) throw Error('batch admission did not return a layout');
    placed = JSON.parse(match[1]);
    if (!Array.isArray(placed.leases) || !placed.leases.length
        || placed.leases.some(lease => !Number.isInteger(lease.workers) || lease.workers < 1)
        || placed.leases.reduce((sum, lease) => sum + lease.workers, 0) !== placed.workers
        || placed.workers > request.critical.length
        || (placed.leases.length > 1 && placed.leases.some(lease => lease.workers !== 1))
        || new Set(placed.leases.map(lease => lease.slot)).size !== placed.leases.length)
      throw Error('invalid admitted layout');
    return { placed, inputs, history: timing.units || {}, deadline };
  } finally {
    clearInterval(timer);
    await refreshing;
  }
}

async function measureUpload(row,root,state,{bytes=16*1024*1024,disk=false,timeout=45000}={}) {
  const id=randomUUID(), temp=fs.mkdtempSync(path.join(os.tmpdir(),'devbox-upload-probe-')), file=path.join(temp,'probe.bin');
  const payload=Buffer.alloc(bytes,0x5a), digest=createHash('sha256').update(payload).digest('hex');
  const sample={host:row.host,id,bytes,at:new Date().toISOString()};
  let failure;
  try {
    fs.writeFileSync(file,payload,{flag:'wx',mode:0o600});
    if(disk) sample.disk=JSON.parse(checked(await ssh(row,'upload-probe',{root,id,mode:'disk',bytes},{state,timeout:30000,noRetry:true}),'probe disk write'));
    const started=performance.now();
    const result=await ssh(row,'upload-probe',{root,id,mode:'upload',bytes},{state,inputFile:file,timeout,noRetry:true});
    const wallSec=(performance.now()-started)/1000;
    sample.upload=result.code ? {bytes:result.stdinBytes || 0,exit:result.code} : JSON.parse(checked(result,'probe upload'));
    Object.assign(sample.upload,{wallSec,MBps:(result.code ? result.stdinBytes || 0 : bytes)/1e6/Math.max(wallSec,0.001)});
    checked(result,'probe upload');
    if(sample.upload.bytes!==bytes || sample.upload.sha256!==digest) throw Error('probe byte/hash mismatch');
    if(disk) sample.disk.MBps=bytes/1e6/sample.disk.seconds;
    sample.exit=0;
  } catch(error) {failure=error;sample.exit=error.code || state.cancel || 1;sample.error=error.message;}
  finally {
    try {sample.cleanup=JSON.parse(checked(await ssh(row,'upload-probe',{root,id,mode:'cleanup'},{state,cancellable:false,timeout:15000,noRetry:true}),'probe cleanup'));}
    catch(error) {sample.cleanup={clean:false,error:error.message};failure ||= error;sample.exit ||= 1;}
    fs.rmSync(temp,{recursive:true});
    sample.finishedAt=new Date().toISOString();
    if(!failure && sample.exit===0)
      await recordUploadRate(row.host,{at:Date.now()/1000,MBps:sample.upload.MBps,bytes:sample.upload.bytes,seconds:sample.upload.wallSec},state);
  }
  if(failure) {failure.probeReceipt=sample;throw failure;}
  return sample;
}

async function probeUpload(args) {
  const opts = {};
  for(let i=0;i<args.length;i+=2) {
    if(!['--host','--out','--reason','--mib'].includes(args[i]) || !args[i+1] || Object.hasOwn(opts,args[i].slice(2))) throw Error('usage: probe-upload --host IP --out DIR --reason TEXT [--mib 16..64]');
    opts[args[i].slice(2)]=args[i+1];
  }
  if(!opts.host || !opts.out || !opts.reason) throw Error('probe-upload requires host, out and reason');
  const scope=prepareRunOutput(opts.out,{prefix:'upload-probe-'}), state=cancellationState();
  const mib=Number(opts.mib || 16);
  if(!Number.isInteger(mib) || mib<16 || mib>64) throw Error('probe size must be 16..64 MiB');
  const by=`upload-probe-${process.pid}`, bytes=mib*1024*1024;
  const receipt={host:opts.host,bytes,at:new Date().toISOString(),reason:opts.reason};
  let row, root;
  const stop=()=>state.stop(143), parent=process.ppid;
  process.on('SIGTERM',stop); process.on('SIGINT',stop);
  const watch=setInterval(()=>{try{process.kill(parent,0);}catch{stop();}},1000);
  try {
    const rows=readRegistry(sharedDir(),'devbox-cn-light');
    if(!rows.some(r=>r.host===opts.host)) throw Error('probe host has no registered light capacity');
    const excluded=[...new Set(rows.map(r=>r.host))].filter(host=>host!==opts.host);
    const acquired=await executeRes(['wait-pool','devbox-cn-light','--by',by,'--project','project-orchestrator','--task','R-devbox-seed-timeout','--for',opts.reason,'--pid',String(process.pid),
      '--cores','1','--mem-gib','1','--disk-gib','0.125','--timeout','2',...(excluded.length?['--hard-exclude-host',excluded.join(','),'--exclude-reason',opts.reason]:[])],{state,timeout:125000});
    checked(acquired,'probe admission');
    const slot=/^slot=(\S+)$/m.exec(acquired.stdout)?.[1];
    row=readRegistry(sharedDir(),'devbox-cn-light').find(r=>r.slot===slot);
    if(!row || row.host!==opts.host || readHold(row)?.fields.by!==by) throw Error('probe lease ownership mismatch');
    receipt.slot=slot; root=await hostRoot(row,state);
    receipt.metrics=JSON.parse(checked(await ssh(row,'metrics',{root},{state,timeout:15000}),'probe metrics'));
    Object.assign(receipt,await measureUpload(row,root,state,{bytes,disk:true,timeout:180000}));
    receipt.exit=0;
  } catch(error) {Object.assign(receipt,error.probeReceipt || {});receipt.exit=state.cancel || error.code || 1; receipt.error=error.message; }
  finally {
    clearInterval(watch); process.removeListener('SIGTERM',stop);process.removeListener('SIGINT',stop);
    await closeControlConnections(state);
    for(const candidate of readRegistry(sharedDir(),'devbox-cn-light')) {
      const hold=readHold(candidate);
      if(hold?.fields.by===by && hold.fields.pid===String(process.pid)) {
        const returned=await executeRes(['return',candidate.slot,'--by',by],{state,cancellable:false,timeout:30000});
        if(returned.code) {receipt.returnError=returned.stderr;receipt.exit ||= 1;}
        else receipt.returned=true;
      }
    }
    writeJSON(path.join(scope.directory,'probe.json'),receipt);
  }
  console.log(JSON.stringify(receipt));return receipt.exit;
}

async function main(args) {
  if (args[0] === 'probe-toolchains' && args.length === 1) {
    const receipts = await refreshToolchains(devboxLeaseRows(), undefined, { diagnostic: true });
    if (!receipts.length) throw Error('no registered CN devbox hosts');
    for (const receipt of receipts) console.log(JSON.stringify(receipt));
    return receipts.some(receipt => receipt.exit) ? 1 : 0;
  }
  if(args[0]==='probe-upload') return probeUpload(args.slice(1));
  if (args[0] === 'check-cleanup-pending') {
    if (args.length!==3 || args[1]!=='--slot') throw Error('check-cleanup-pending --slot ID');
    return checkCleanupPending(args[2]);
  }
  if (args[0] === 'list-retained' || args[0] === 'retire-artifacts') return retainedArtifacts(args.slice(1),args[0] === 'retire-artifacts');
  if (args[0] === 'fetch-artifact') return fetchArtifact(args.slice(1));
  if (args[0] === 'input-hash') {
    if (args.length !== 2) throw Error('usage: devbox-run.mjs input-hash PATH');
    const file = path.resolve(args[1]);
    if (file.split(path.sep).some(part => /^(?:login|cookies?|sessions?|\.netrc|\.npmrc|\.pypirc|\.ssh|\.aws|\.kube|\.env(?:\..*)?|\.git)$/i.test(part)) || sensitiveFile.test(file))
      throw Error('input path contains private state');
    const kind = fs.lstatSync(file).isDirectory() ? 'directory' : 'file';
    console.log(JSON.stringify({ ...await fingerprint(file), kind })); return 0;
  }
  if (args[0] === 'release-dead') {
    if (args.length !== 3 || args[1] !== '--slot') throw Error('usage: devbox-run.mjs release-dead --slot ID');
    await releaseDeadSlot(args[2]); return 0;
  }
  if (args[0] === 'repair-slot') {
    if (args.length !== 3 || args[1] !== '--slot') throw Error('usage: devbox-run.mjs repair-slot --slot ID');
    const state = cancellationState();
    for (const [signal, code] of Object.entries({ SIGINT: 130, SIGTERM: 143, SIGHUP: 129 })) process.on(signal, () => state.stop(code));
    try { return await repairSlot(args[2], state); } finally { await closeControlConnections(state); }
  }
  if (args[0] === 'stop') {
    const [, outFlag, out, idFlag, runId] = args;
    if (args.length !== 5 || outFlag !== '--out' || idFlag !== '--run-id' || !/^[0-9a-f-]{36}$/.test(runId))
      throw Error('usage: devbox-run.mjs stop --out DIR --run-id UUID');
    if (JSON.parse(fs.readFileSync(path.join(out, 'run.json'), 'utf8')).runId !== runId)
      throw Error('run identity mismatch');
    // Even if DIR changes between check and write, a different run ignores this name.
    try { fs.writeFileSync(path.join(out, 'stop-' + runId), '', { flag: 'wx', mode: 0o600 }); }
    catch (error) { if (error.code !== 'EEXIST') throw error; }
    const stopId = randomUUID();
    console.log(`stop requested for ${runId} stopId=${stopId}`);
    return await stopRetainedRuns(out, runId, stopId);
  }
  const opts = parseArgs(args);
  if (opts.help) {
    console.log('Artifacts: --artifact-fetch all|manifest (default all); --artifact-timeout MIN (size-scaled connection cap, default 120); --artifact-streams 1..4 (default 1); --retain-hours HOURS (default 24, max 72); --retain-on-fail; fetch-artifact --manifest FILE --name NAME --out FILE [--timeout MIN]; list-retained [--host IP]; retire-artifacts --receipt UUID [--host IP]');
    console.log('Usage: devbox-run.mjs [--project P] --task T --repo PATH [--ref COMMIT|HEAD|worktree] [--pool devbox-cn|devbox-cn-light] [--priority high --for REASON] [--shards N|auto] [--units-file PATH | --commands-file JSON] [--workers N] [--serial] [--serial-units-file PATH] [--target-seconds N] [--worker-trees] [--artifact GLOB]... [--fetch-timeout MIN] [--artifact-timeout MIN] [--out DIR] [--timeout MIN] [--queue-timeout MIN|auto] [--env K=V]... [--rerun-on-fail] [--allow-flaky] [--affinity KEY] [--cores N] [--mem-gib GiB | --memory GiB] [--disk-gib GiB] [--prefer-host IP] [--prefer-slot ID] [--need CAP]... [--exclude-slot IDS] [--exclude-host IPS] [--exclude-reason TEXT] [--submodules] [--watch-pid PID] [--input MANIFEST]... [--inputs JSON] [--warm-cost DURATION] [-- COMMAND]\n       devbox-run.mjs prewarm --project P --repo PATH [--ref main] [--command COMMAND] [--wait-idle MIN] [--need CAP]... [--input MANIFEST]...\n       devbox-run.mjs probe-toolchains\n       devbox-run.mjs gc [--host IP] [--days N]\n       devbox-run.mjs repair-slot --slot ID\n       devbox-run.mjs stop --out DIR --run-id UUID\nCOMMAND supports {shard}, {shards} and {units}. --timeout bounds the remote command (default 120 min). --queue-timeout bounds cumulative queue/upload/input preparation (default max(timeout, 30) min); cleanup and artifact readback follow. See references/devbox-run.md.');
    return 0;
  }
  if (opts.gc) {
    const state = cancellationState();
    for (const [signal, code] of Object.entries({ SIGINT: 130, SIGTERM: 143, SIGHUP: 129 })) process.on(signal, () => state.stop(code));
    const parentPid = process.ppid;
    const watch = setInterval(() => { try { process.kill(parentPid, 0); } catch { state.stop(143); } }, 1000);
    try {
      const rows = [...readRegistry(sharedDir(), 'devbox-cn'), ...readRegistry(sharedDir(), 'devbox-cn-light')];
      if (opts.host && !rows.some(row => row.host === opts.host)) throw Error('GC host has no open mapped slots');
      const { failures } = await collectGarbage({ rows, days: opts.days, host: opts.host, state });
      return state.cancel || (failures ? 1 : 0);
    } finally { clearInterval(watch); await closeControlConnections(state); }
  }
  opts.maskScope = prepareRunOutput(opts.out, { prefix: 'devbox-run-output-' });
  opts.out = opts.maskScope.directory;
  const runId = opts.maskScope.runId, stopFile = path.join(opts.out, 'stop-' + runId);
  // Until `shards` is recorded, this runner has started no remote job.
  const runFile = path.join(opts.out, 'run.json');
  const runRecord = { runId, evidence: 2, runner: processIdentity(process.pid) };
  fs.writeFileSync(runFile, JSON.stringify(runRecord) + '\n', { mode: 0o600, flag: 'wx' });
  console.log('runId=' + runId);
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'devbox-run-'));
  const state = cancellationState(Object.values(opts.env));
  const workers = new Set();
  let batchBy;
  const handedOff = new Set();
  const stop = code => { state.stop(code); for (const signalChild of workers) signalChild('SIGTERM'); };
  for (const [signal, code] of Object.entries({ SIGINT: 130, SIGTERM: 143, SIGHUP: 129 })) process.on(signal, () => stop(code));
  const watchPid = Number(opts.watchPid || process.ppid);
  const watch = setInterval(() => {
    if (fs.existsSync(stopFile)) stop(143);
    else try { process.kill(watchPid, 0); } catch { stop(143); }
  }, 1000);
  try {
    if (opts.need.includes('cxx')) await refreshToolchains(runRows(opts), state);
    if (opts.parentSlot) {
      const row = runRows(opts).find(item => item.slot === opts.parentSlot && hasCapabilities(opts, item));
      const hold = row && readHold(row)?.fields;
      if (!hold || hold.by !== opts.parentBy || hold.pid !== String(process.ppid) || hold.host !== os.hostname()
          || hold.project !== opts.project || hold.task !== opts.task) throw Error('parent slot is not held by this wrapper for this task');
      opts.parentClaim = { slot: row.slot, host: row.host, pid: process.ppid };
    }
    opts.snapshot = await snapshot(opts, temp, state);
    await checkProjectOrigin(opts, state);
    await prepareSeeds(opts,temp,state);
    if (state.cancel) return state.cancel;
    if (opts.autoQueueTimeout) {
      const rates = uploadRates();
      const hosts = [...new Set(runRows(opts).filter(row => eligibleSlot(opts, row)).map(row => row.host))];
      opts.preparationBudget = preparationBudget(opts.inputs, Object.fromEntries(hosts.map(host => [host, rates[host]])));
      opts.queueTimeout = opts.preparationBudget.queueTimeoutMin;
      const budget = opts.preparationBudget;
      console.log(`Preparation budget: --queue-timeout ${opts.queueTimeout} min; archive ${budget.archiveBytes} bytes; ${budget.rateSource} rate ${Number(budget.MBps.toPrecision(3))} MB/s; estimate ${Math.ceil(budget.estimateSec)}s x ${budget.headroomFactor} + ${budget.preparationSec}s preparation; floor 20 min`);
    }
    if (opts.commandUnits) opts.units = opts.commandUnits;
    else if (opts.unitsFile) opts.units = parseUnits(fs.readFileSync(opts.unitsFile, 'utf8'));
    else if (opts.command.includes('{units}')) opts.units = parseUnits(discoverUnits(opts.snapshot.files).join('\n'));
    if (!opts.commandUnits && opts.units?.some(unit => !opts.snapshot.files.includes(unit))) throw Error('unit is absent from the source snapshot');
    if (opts.workers && !opts.units) throw Error('--workers needs at least one validated unit');
    if (opts.serialUnitsFile) {
      opts.serialUnits = parseUnits(fs.readFileSync(opts.serialUnitsFile, 'utf8'));
      if (opts.serialUnits.some(unit => !opts.units?.includes(unit))) throw Error('serial unit is absent from the unit list');
    }
    opts.unitSerialReason = serialUnitReason(opts);
    if (opts.unitSerialReason) opts.workers = undefined;
    const coordinateWorkers = opts.workers && opts.shards === 1;
    if (coordinateWorkers) batchBy = `${opts.task}-batch-${runId}`;
    opts.validateVakInstall = sameProject(opts.project, 'video-agent') && opts.snapshot.files.includes('scripts/verify-devbox-remote.mjs');
    delete opts.snapshot.files;
    const commandKey = createHash('sha256').update(JSON.stringify([opts.command, opts.units || null, Boolean(opts.prewarm)])).digest('hex');
    // Width-controlled unit batches reserve per-worker weights independently.
    // Do not mix a shard's cost with whole-command measurements.
    const costClass = !opts.profile && !opts.units && !opts.prewarm && !opts.parentSlot && opts.shards === 1
      ? createHash('sha256').update(JSON.stringify([opts.project, opts.pool, opts.cores, opts.memGib])).digest('hex') : null;
    if (costClass) {
      const measured = usageP75(readTimings(opts.snapshot.storeKey).commands?.[commandKey]?.costs?.[costClass]);
      for (const [name, estimate] of [['cores', measured.cores], ['memGib', measured.memory]]) {
        if (estimate !== undefined) opts[name] = Math.max(0.000001,
          Math.min(Number(opts[name] ?? Infinity), estimate)).toFixed(6);
      }
    }
    if (opts.units && !opts.workers && !opts.unitSerialReason)
      opts.unitUsage = readTimings(opts.snapshot.storeKey).commands?.[commandKey]?.unitUsage;
    opts.commandKey=commandKey;
    const thermal=readTimings(opts.snapshot.storeKey).commands?.[commandKey]?.placement;
    const cost=warmCost(thermal,opts.warmCost);
    opts.placementInputs=[...opts.inputs,...(cost===undefined?[]:[warmInput(opts.project,opts.snapshot.storeKey,opts.affinity,cost)])];
    const prewarm = opts.prewarm ? await planPrewarm(opts, state) : null;
    let plan;
    if (opts.prewarm) plan = { count: prewarm.plans.length, strategy: 'prewarm', groups: prewarm.plans.map(() => null) };
    else if (!coordinateWorkers) {
      const rows = runRows(opts).filter(row => eligibleSlot(opts, row) && (!opts.workers || row.dynamic));
      if (rows.some(row => !row.target)) throw Error('open pool registry row lacks an unambiguous user@ip description');
      if (opts.shards === 'auto' && rows.some(row=>row.dynamic)) await refreshHostMetrics(rows, state, { timeout: 15000 });
      const blocked = opts.shards === 'auto' ? quarantinedHosts(sharedDir()) : new Set();
      const history = readTimings(opts.snapshot.storeKey);
      const sizing = opts.workers && opts.shards === 'auto'
        ? { ...opts, ...workerLane(opts, workerBatch(opts, opts.units, history.units || {}, 0).critical.length) }
        : opts;
      const dirty = dirtySlots(opts, rows);
      const free = rows.filter(row => freeSlot(sharedDir(), row) && !blocked.has(row.host) && !isDirtySlot(dirty, row));
      plan = planShards(opts.shards, dynamicShardCapacity(free, sizing), opts.units, history, commandKey);
    }
    const requestedShards = opts.shards;
    if (plan) opts.shards = plan.count;
    if (opts.prewarm || requestedShards === 'auto') console.log(`shards=${opts.shards} strategy=${plan.strategy}`);
    if (state.cancel) return state.cancel;
    // Probe both `res help` (lists wait-pool flags without a prefix) and the legacy `wait-pool --help`.
    const helps = await Promise.all([['help'], ['wait-pool', '--help']].map(args => executeRes(args, { state })));
    // Only successful probes count; a failed probe (for example live res rejecting `wait-pool --help`)
    // must never look like a legacy res and silently drop --need/--exclude-* placement constraints.
    const helpText = helps.filter(help => help.code === 0).map(help => `${help.stdout}${help.stderr}`).join('\n');
    if (!helpText) {
      console.error('devbox-run: could not read res flags (`res help` and `res wait-pool --help` both failed); refusing to place shards without --need/--exclude-* constraints');
      return 2;
    }
    if (opts.profile && !helpText.includes('--profile browser-cold')) throw Error('--profile browser-cold requires matching res pool admission');
    if (opts.priority && !helpText.includes('--priority high')) throw Error('--priority high requires matching res pool admission');
    opts.placementSupported=helpText.includes('--placement-file');
    opts.leaseEstimateSupported=helpText.includes('--expected-seconds');
    opts.warmFamilySupported=helpText.includes('--warm-family');
    const settings=inputSettings(sharedDir()); opts.inputSettings=settings;
    if (!settings.enabled) {
      if (opts.inputs.some(input=>!input.rebuildable)) throw Error('rebuild placement disabled; non-rebuildable inputs require enabled placement');
      opts.placementInputs=[];
    }
    if (opts.inputs.length && !opts.placementSupported && settings.enabled) throw Error('input placement requires matching res with --placement-file');
    if (!opts.placementSupported) opts.placementInputs=[];
    opts.diskCostsSupported = helpText.includes('--disk-gib-file');
    opts.preferSupported = /--prefer-host\b/.test(helpText);
    opts.excludeSlotSupported = helpText.includes('--exclude-slot');
    opts.excludeHostSupported = helpText.includes('--exclude-host');
    opts.needSupported = /--need\b/.test(helpText);
    opts.preferSlotSupported = /--prefer-slot\b/.test(helpText);
    opts.retainRemoteSupported = helpText.includes('res retain-remote');
    opts.splitExclusions = helpText.includes('--exclude-reason') && helpText.includes('--hard-exclude-host') && helpText.includes('--hard-exclude-slot');
    if (!opts.splitExclusions && !opts.excludeReason && (opts.excludeSlot.length || opts.excludeHost.length))
      console.error('devbox-run: installed res treats exclusions as fixed; update res to enable soft fallback');
    let batch;
    if (opts.workers && !opts.splitExclusions) throw Error('--workers requires matching res admission flags');
    if (coordinateWorkers) {
      if (!helpText.includes('--batch-file')) throw Error('--workers requires matching res batch admission');
      batch = await acquireWorkerBatch(opts, state, batchBy);
      if (state.cancel) return state.cancel;
      const { placed } = batch;
      const history = batch.history;
      const groups = placed.leases.length > 1 ? assignUnits(opts.units, placed.leases.length, history).groups
        : [opts.units.toSorted((a, b) => (history[b]?.durationSec || 0) - (history[a]?.durationSec || 0))];
      plan = { count: placed.leases.length, strategy: placed.strategy, groups, placement: placed };
      opts.shards = plan.count;
      writeJSON(path.join(opts.out, 'batch-placement.json'), placed);
    }
    if (opts.workers && !batch) {
      const history = readTimings(opts.snapshot.storeKey).units || {};
      plan.workers = plan.groups.map(group => workerBatch(opts, group, history, 0).critical.length);
      plan.groups = plan.groups.map(group =>
        group.toSorted((a, b) => (history[b]?.durationSec || 0) - (history[a]?.durationSec || 0)));
    }
    for (let shard = 1; shard <= opts.shards; shard++)
      writeJSON(path.join(opts.out, `active-${shard}.json`), { runId, shard, owner: null, runs: [] });
    runRecord.shards = opts.shards;
    writeJSON(runFile, runRecord);
    const shards = await Promise.all(Array.from({ length: opts.shards }, (_, index) => new Promise(resolve => {
      const child = fork(script, ['--internal-shard'], { stdio: ['ignore', 'pipe', 'pipe', 'ipc'], env: withHomebrewEnv() });
      const signalChild = ownChild(child); workers.add(signalChild); let result;
      child.stdout.pipe(process.stdout); child.stderr.pipe(process.stderr);
      child.on('message', message => { result = message; });
      child.on('error', () => {});
      child.on('exit', (code, signal) => {
        workers.delete(signalChild);
        resolve(result || { shard: index + 1, slot: null, host: null, exit: code || (signal ? 143 : 1), error: 'shard process exited without cleanup report' });
      });
      const lease = batch?.placed.leases[index];
      const width = lease?.workers || plan.workers?.[index];
      const extra = width ? workerLane(opts, width) : {};
      if (lease) Object.assign(extra, { assignedLease: { ...lease, by: batchBy },
        batchSoftExclusionsDropped: batch.placed.softExclusionsDropped,
        queueTimeout: Math.max(0, batch.deadline - Date.now()) / 60000,
        batchInputs: { [lease.host]: batch.inputs?.slots[lease.slot] ??
          Object.values(batch.inputs?.slots || {}).find(entry => entry.host === lease.host && entry.eligible) },
      });
      if (lease && child.pid) handedOff.add(lease.slot);
      if (opts.parentSlot) extra.assignedLease = { ...opts.parentClaim, by: opts.parentBy };
      if (prewarm) Object.assign(extra, { prewarmSlots: prewarm.plans[index].slots,
        queueTimeout: Math.max(0, opts.queueTimeout - prewarm.waitedMs / 60000) });
      child.send({ ...opts, ...extra, runId, units: plan.groups[index], shard: index + 1, parentPid: process.pid });
      if (state.cancel) signalChild('SIGTERM');
    })));
    const firstFailed = shards.find(item => item.exit);
    // Infrastructure in one shard must not hide a different failure in another.
    const decisive = firstFailed?.outcome === 'infra' ? shards.find(item => item.exit && item.outcome !== 'infra') || firstFailed : firstFailed;
    let exit = state.cancel || firstFailed?.exit || 0;
    const warming = prewarm ? prewarmOutcome(prewarm, shards, exit) : null;
    if (warming) { exit = warming.exit; console.log(warming.message); }
    // The shipped commit may be synthetic. Use sourceCommit for the original pin when present.
    const summary = { runId, project: opts.project, task: opts.task, commit: opts.snapshot.commit,
      allowLfsPointers: Boolean(opts.allowLfsPointers), lfsPointers: opts.snapshot.lfsPointers,
      submoduleLfsPointers: opts.snapshot.modules.filter(mod => mod.lfsPointers?.count).map(mod => ({ path: path.posix.join(mod.parent, mod.relative), commit: mod.commit, pointers: mod.lfsPointers })),
      ...(opts.snapshot.snapshotCommit ? { sourceCommit: opts.snapshot.sourceCommit, snapshotCommit: opts.snapshot.snapshotCommit } : {}),
      commandHash: createHash('sha256').update(opts.command).digest('hex'),
      ...(opts.projectCommands ? { projectCommands: opts.projectCommands } : {}),
      time: new Date().toISOString(), exit, outcome: warming?.outcome || (state.cancel ? commandOutcome(exit).outcome : decisive?.outcome || commandOutcome(exit).outcome), commandTimeoutMin: opts.timeout, queueTimeoutMin: opts.queueTimeout, ...(opts.profile ? { profile: opts.profile } : {}), ...(opts.preparationBudget ? { preparationBudget: opts.preparationBudget } : {}), mode: opts.prewarm ? 'prewarm' : 'run', requestedShards, shardPlan: plan, shards,
      ...(warming ? { prewarm:warming.receipt, message:warming.message } : {}) };
    try { await recordTimings(opts.snapshot.storeKey, commandKey, shards, costClass); }
    catch (error) { summary.timingError = error.message; summary.exit = exit ||= 74; console.error(`timing history: ${error.message}`); }
    if (summary.timingError) summary.outcome = 'runner-failed';
    if (summary.outcome === 'infra') Object.assign(summary, { reason: decisive.reason, toolchain: decisive.toolchain });
    const expiredBudget = shards.find(item => item.exit === exit)?.expiredBudget;
    if (expiredBudget) summary.expiredBudget = expiredBudget;
    const kept = keptLeases(opts.out, runId, shards);
    if (kept.length) {
      summary.keptLeases = kept;
      // Only a stopped run changes its exit; other failures keep their own code.
      if (state.cancel || kept.some(item => item.expiredBudget)) {
        summary.stopExit = exit; summary.exit = exit = cleanupUnconfirmedExit;
      }
    }
    writeJSON(path.join(opts.out, 'summary.json'), summary);
    for (const item of shards.filter(item => item.flaky)) {
      fs.appendFileSync(path.join(cacheDir(), 'flaky-log.jsonl'), `${JSON.stringify({ project: opts.project, task: opts.task, commandHash: summary.commandHash, shard: item.shard, hosts: item.attempts.filter(a => !a.diskGuard).map(a => a.host), time: summary.time })}\n`, { mode: 0o600 });
    }
    console.log(`summary=${path.join(opts.out, 'summary.json')} exit=${exit}`);
    reportKeptLeases(kept, stopCommand(opts.out, runId));
    return exit;
  } finally {
    clearInterval(watch);
    try {
      if (batchBy) {
        // Cancellation can race the controller's result. Only leases that
        // never reached a shard have no possible remote preparation.
        for (const row of runRows(opts)) {
          const hold = readHold(row)?.fields;
          if (handedOff.has(row.slot) || hold?.by !== batchBy || hold.pid !== String(process.pid)) continue;
          checked(await executeRes(['return', row.slot, '--by', batchBy], { timeout: 30000, cancellable: false }), 'unstarted batch return');
          if (readHold(row)?.fields.by === batchBy) throw Error('unstarted batch return readback failed');
        }
      }
    } finally {
      await closeControlConnections(state);
      fs.rmSync(temp, { recursive: true, force: true });
      writeJSON(runFile, { ...runRecord, finished: true });
    }
  }
}

if (isMain(import.meta.url)) {
  if (process.argv[2] === '--internal-shard' && process.send) {
    process.once('message', async opts => {
      try { const result = await shard(opts); process.send(result, () => { process.disconnect(); process.exit(result.exit); }); }
      catch { process.exitCode = 1; process.disconnect(); }
    });
  } else {
    main(process.argv.slice(2)).then(code => { process.exitCode = code; }).catch(error => { console.error(`devbox-run: ${error.message}`); process.exitCode = 1; });
  }
}
