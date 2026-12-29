#!/usr/bin/env node
import { sameProject } from './lib/project-aliases.mjs';
import { isMain } from './lib/is-main.mjs';
import { appendOwnerAlert } from './lib/worker-events.mjs';
// Cable-only Darwin execution. Remote work never acquires a main-mini lane.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomUUID, createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { isDeepStrictEqual } from 'node:util';
import { execute, snapshot, makeBundle, squashSnapshotCommit } from './devbox-run.mjs';
import { redactLogFile } from './lib/log-redaction.mjs';
import { prepareRunOutput, assertMaskTarget, checkedMaskPath, scopeForDirectory } from './lib/masking-scope.mjs';
import { checkAllowlist, checkWorktree, checkUploads } from './lib/mini2-source.mjs';

import { prepareSnapshot, snapshotPin } from './lib/mini2-snapshot.mjs';

const here = path.dirname(fs.realpathSync(fileURLToPath(import.meta.url)));
const quote = value => `'${String(value).replaceAll("'", "'\\''")}'`;
function digest(file) {
  const hash = createHash('sha256');
  const buffer = Buffer.allocUnsafe(1024 * 1024);
  const fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
  try {
    let bytes;
    while ((bytes = fs.readSync(fd, buffer)) > 0) hash.update(buffer.subarray(0, bytes));
    return hash.digest('hex');
  } finally { fs.closeSync(fd); }
}
const shared = () => process.env.RES_DIR || process.env.RULES_SHARED || path.join(os.homedir(), '.claude/orchestrator/_shared');

// Squash to one parentless commit of the same tree so deleted history files never reach mini2's unencrypted disk.
export async function squashSnapshot(source, state) {
  const exportGit = async input => {
    const result = await execute('git', ['--git-dir', source.exportRepo, ...input], { state });
    if (result.code) throw Error('mini2 snapshot squash failed: git ' + input[0]);
    return result.stdout.trim();
  };
  const tree = await exportGit(['rev-parse', '--verify', source.commit + '^{tree}']);
  const commit = await squashSnapshotCommit(source.exportRepo, source.commit, tree, state, 'mini2-run');
  await exportGit(['update-ref', 'refs/heads/export', commit]);
  return commit;
}

export const remoteSource = () => 'import json\nSIM_BOOT_POLICY=json.loads('+JSON.stringify(fs.readFileSync(path.join(here,'res/simulator-costs.json'),'utf8'))+')\nSIM_DEVICE_SOURCE='+JSON.stringify(fs.readFileSync(path.join(here,'res/sim_devices.py'),'utf8'))+'\n'+['res/sim_boot_cost.py', 'res/dynamic_capacity.py', 'lib/owned_rmtree.py', 'lib/mini2_snapshot.py', 'lib/mini2_usage.py', 'lib/mini2_remote.py']
  .map(file => fs.readFileSync(path.join(here, file), 'utf8')).join('\n');
const control = path.join(here, 'res/mini2_control.py');
const write = (file, value) => {
  const temp = file + '.' + randomUUID();
  fs.writeFileSync(temp, JSON.stringify(value, null, 2) + '\n', { mode: 0o600 }); fs.renameSync(temp, file);
};

export function sshArgs(address, command, cableInterface) {
  if (!/^en[0-9]+$/.test(cableInterface) || !/^fe80:[0-9a-f:]+%en[0-9]+$/i.test(address) || address.split('%')[1] !== cableInterface) throw Error('invalid cable endpoint');
  return ['-6', '-Tax', '-oBatchMode=yes', '-oConnectTimeout=10', '-oConnectionAttempts=1',
    '-oStrictHostKeyChecking=yes', '-oUpdateHostKeys=no', '-oHostKeyAlias=Bytedances-Mac-mini.local',
    '-oHostname=' + address.replace('%', '%%'), '-oControlPath=none', '-oProxyCommand=none',
    '-oProxyJump=none', '-oClearAllForwardings=yes', '-oPermitLocalCommand=no',
    '-oServerAliveInterval=10', '-oServerAliveCountMax=2', 'bytedance@Bytedances-Mac-mini.local', command];
}

function recoveryError(reason, message) {
  return Object.assign(Error(message),{recoveryReason:reason});
}

export async function remote(operation, data, options = {}, run = execute) {
  const link = await run('python3', ['-B', path.join(here, 'res/mini2_link.py'), '--probe'], { timeout: 25000 });
  let observation;
  try { observation=JSON.parse(link.stdout); } catch { /* failed probe may carry no observation */ }
  if (link.code || observation?.link !== 'UP') {
    const linkReason = /^[a-z0-9-]+$/.test(observation?.reason ?? '') ? observation.reason
      : link.code === 124 ? 'probe-timeout' : 'probe-invalid';
    throw Object.assign(recoveryError(linkReason === 'identity-check-failed' ? linkReason : 'host-unreachable',
      `mini2 link unavailable (${linkReason})`), { linkReason });
  }
  const command = '. "$HOME/.mini2-env.sh" && exec /usr/bin/python3 -c ' + quote(remoteSource()) + ' ' + quote(operation) + ' ' + quote(JSON.stringify(data));
  const result = await run('/usr/bin/ssh', sshArgs(observation.address, command, observation.interface), { timeout: 120000, ...options });
  if (options.errorFile && result.stderr) {
    assertMaskTarget(options.errorFile, { scope: options.maskScope });
    fs.appendFileSync(options.errorFile, result.stderr, { mode: 0o600, flag: fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_APPEND | fs.constants.O_NOFOLLOW });
    redactLogFile(options.errorFile, { force: true, scope: options.maskScope });
  }
  if (result.code) {
    const artifact=result.stderr.match(/^RuntimeError: (artifact-rejected:(?:directory|unsafe-path|missing|nonregular)):/m)?.[1];
    const identity = /host key verification failed|remote host identification has changed/i.test(result.stderr);
    const reason=artifact || (identity ? 'identity-check-failed' : result.code===255?'host-unreachable':result.code===124?'recovery-timeout':'remote-operation-failed');
    throw Object.assign(recoveryError(reason,`mini2 ${operation} failed (${reason}, exit ${result.code}); inspect named masked operation log`),{exitCode:result.code});
  }
  return options.outputFile ? result : result.stdout;
}

import { sharedHostSamples } from './lib/shared-host-samples.mjs';

export async function refresh({ observeLink=true }={}) {
  const host = 'Bytedances-Mac-mini.local';
  const cached = sharedHostSamples(shared(), 'darwin', [host])[host];
  const result = cached || JSON.parse(await remote('metrics', {}));
  if (result.host !== 'Bytedances-Mac-mini.local' || result.arch !== 'arm64') throw Error('mini2 identity mismatch');
  if (!cached) write(path.join(shared(), 'mini2-metrics.json'), result);
  // Facts require actual tool execution on the same strictly verified cable path.
  const facts = JSON.parse(await remote('facts', {}));
  write(path.join(shared(), 'mini2-facts.json'), facts);
  if (observeLink) {
    const observation = await execute('python3', ['-B', path.join(here, 'res/mini2_monitor.py'), '--once', '--link-only'], { timeout: 35000 });
    if (observation.code) throw Error('mini2 link monitor refresh failed');
  }
  return { result, facts };
}

const reservedBuildSettings = new Set([
  'PRODUCT_BUNDLE_IDENTIFIER', 'DEVELOPMENT_TEAM', 'DEVELOPMENT_TEAM_ID',
  'SYMROOT', 'OBJROOT', 'DSTROOT', 'BUILD_ROOT', 'CACHE_ROOT', 'PROJECT_TEMP_ROOT',
  'DEPLOYMENT_LOCATION', 'INSTALL_PATH', 'INSTALL_ROOT', 'DWARF_DSYM_FOLDER_PATH', 'TMPDIR',
  'CLANG_MODULE_CACHE_PATH', 'SWIFT_MODULE_CACHE_PATH', 'SWIFT_MODULECACHE_PATH',
  'XCODE_XCCONFIG_FILE',
]);

function addBuildSetting(opts, assignment) {
  const separator = assignment.indexOf('=');
  const name = assignment.slice(0, separator);
  if (separator < 1 || !/^[A-Z][A-Z0-9_]*$/.test(name)) {
    throw Error('--build-setting requires NAME=VALUE with an uppercase Xcode setting name');
  }
  if (reservedBuildSettings.has(name) || name.endsWith('_DIR') ||
      name.startsWith('DERIVED_DATA') || /(?:^|_)(?:CODE_SIGN|PROVISIONING)/.test(name)) {
    throw Error('--build-setting cannot override ' + name);
  }
  opts.buildSettings ??= {};
  opts.buildSettings[name] = assignment.slice(separator + 1);
}

// The controller reports a queued claim while it waits; show it then, not after the claim ends.
export function showWaiting(line) {
  if (!/^mini2: (?:waiting|notice): /.test(line)) return false;
  console.error('mini2-run: ' + line.slice('mini2: '.length));
  return true;
}
const treePrefix = '[mini2-tree] ';
const nonnegative = value => Number.isFinite(value) && value >= 0;
const simBootPolicy = JSON.parse(fs.readFileSync(path.join(here,'res/simulator-costs.json'),'utf8'));
export function simBootAlertSuppressed(lease, warning) {
  const boot=lease.simBoot, at=warning?.at;
  if (!boot || !nonnegative(at) || boot.schema!==1 || !['warm','cold'].includes(boot.kind) ||
      !nonnegative(boot.reserveCores) || boot.reserveCores<1) return false;
  if (boot.startedAt===null) return boot.settledAt===null;
  if (!nonnegative(boot.startedAt) || boot.startedAt>at) return false;
  let end=boot.settledAt;
  if (end===null) {
    if (boot.kind==='cold') return true;
    end=boot.startedAt+simBootPolicy.warm.seconds;
  } else if (!nonnegative(end) || end<boot.startedAt+simBootPolicy[boot.kind].minimumSeconds) return false;
  // A warning must contain a full sustained-use interval after the grace period.
  return at-(warning.seconds||0)<end+simBootPolicy.alertGraceSeconds;
}
export function treeFrame(line, runId, cores) {
  if (!line.startsWith(treePrefix) || line.length > 1024) return null;
  try {
    const row = JSON.parse(line.slice(treePrefix.length));
    if (row.runId !== runId || row.cores !== cores ||
        !['at', 'cpuPercent', 'load1', 'processCount', 'simulatorCount', 'unknown'].every(name => nonnegative(row[name]))) return null;
    const { at, cpuPercent, load1, processCount, simulatorCount, unknown, warning } = row;
    return { runId, cores, at, cpuPercent, load1, processCount, simulatorCount, unknown,
      ...(nonnegative(row.rssBytes) ? {rssBytes:row.rssBytes} : {}),
      ...(nonnegative(row.simulatorRssBytes) ? {simulatorRssBytes:row.simulatorRssBytes} : {}),
      warning: warning && nonnegative(warning.at) && nonnegative(warning.cpuPercent) &&
        warning.cpuPercent > cores * 200 && nonnegative(warning.seconds) && warning.seconds >= 30
        ? { at: warning.at, cpuPercent: warning.cpuPercent, seconds: warning.seconds } : null };
  } catch { return null; }
}

export function overLeaseAlert(runId, lease, warning) {
  if (!warning || !lease.alertOwner || simBootAlertSuppressed(lease,warning)) return null;
  const taskLabel = [lease.project, lease.task].filter(Boolean).join('/');
  const text = `${lease.slot} run ${runId}${taskLabel ? ` (${taskLabel})` : ''}: tree ${warning.cpuPercent}% CPU ` +
    `on ${lease.weights[0]} leased cores for ${warning.seconds}s above 2× the reservation. See the run receipt for offenders.`;
  return appendOwnerAlert({ runId, owner: lease.alertOwner, project: lease.project, task: lease.task,
    kind: 'mini2-over-lease', text }, `mini2-over-lease:${runId}`).id;
}

export function args(argv) {
  const opts = { profile: '', timeout: 10, claimTimeout: 0, artifacts: [], need:'cmake-native' };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--') { opts.command = argv.slice(i+1).join(' '); break; }
    if (arg === '--help') return { help: true };
    if (arg === '--priority') { opts.priority = true; continue; }
    if (arg === '--idle-only') { opts.idleOnly = true; continue; }
    if (arg === '--isolated-simulators') { opts.isolatedSimulators = true; continue; }
    if (!['--repo', '--ref', '--snapshot', '--snapshot-sha256', '--project', '--task', '--out', '--by', '--qualification', '--allowlist', '--artifact', '--build-setting', '--parent-lease', '--timeout', '--claim-timeout', '--disk-gib', '--profile', '--watch-pid', '--need', '--cores', '--mem-gib', '--sim-boot', '--sim-project', '--sim-managed-project'].includes(arg)) throw Error('unknown option ' + arg);
    const value = argv[++i]; if (!value) throw Error('missing value ' + arg);
    // mini2 collects exact relative paths only; a glob would fail after the build (VAK W1122).
    if (arg === '--artifact' && /[*?[\]{}]/.test(value)) throw Error('--artifact takes an exact relative path, not a glob: ' + JSON.stringify(value));
    if (arg === '--artifact') opts.artifacts.push(value);
    else if (arg === '--build-setting') addBuildSetting(opts, value);
    else opts[arg.slice(2).replace(/-([a-z])/g, (_, c) => c.toUpperCase())] = value;
  }
  for (const required of ['project', 'task', 'by', 'command']) if (!opts[required]) throw Error('--' + required + ' required');
  if (opts.simBoot!==undefined && !['none','warm','cold'].includes(opts.simBoot)) throw Error('--sim-boot requires none, warm or cold');
  if (opts.isolatedSimulators) {
    if (opts.simProject || opts.simManagedProject || opts.parentLease || opts.idleOnly || (opts.simBoot && opts.simBoot !== 'cold'))
      throw Error('--isolated-simulators requires a new, non-idle, cold lease without a retained simulator');
    opts.simBoot = 'cold';
    opts.need = [...new Set([...opts.need.split(','), 'xcode-ios-sim-compile'])].join(',');
  }
  if (opts.simProject) {
    if (!sameProject(opts.simProject,opts.project,shared()) || (opts.simBoot && opts.simBoot!=='warm')) throw Error('--sim-project must match --project and use a warm boot');
    opts.simProject=opts.project;opts.simBoot='warm';
    opts.need=[...new Set([...opts.need.split(','),'xcode-ios-sim-compile'])].join(',');
  }
  if(opts.simManagedProject && !sameProject(opts.simManagedProject,opts.project,shared())) throw Error('--sim-managed-project must match --project');
  if (opts.snapshot || opts.snapshotSha256) {
    if (opts.repo || opts.ref || opts.allowlist) throw Error('--snapshot is exclusive with --repo, --ref and --allowlist');
    if (!opts.snapshot || !snapshotPin.test(opts.snapshotSha256 ?? '')) {
      throw Error('--snapshot and --snapshot-sha256 (64 lowercase hex digits) are required together');
    }
  } else {
    for (const required of ['repo', 'allowlist']) if (!opts[required]) throw Error('--' + required + ' required');
    opts.ref ??= 'HEAD';
  }
  if (/(?:^|[\s"'])\/[^\s"']*\bxcodebuild\b/.test(opts.command) || /-derivedDataPath\b/.test(opts.command)) {
    throw Error('Xcode commands must use the task xcodebuild wrapper through PATH');
  }
  opts.diskGiB ??= opts.profile==='heavy' || opts.need.split(',').some(cap=>cap!=='cmake-native') ? 16 : 8;
  for (const field of ['timeout', 'diskGiB', ...['cores','memGib'].filter(name=>opts[name]!==undefined)]) if (!Number.isFinite(+opts[field]) || +opts[field] <= 0) throw Error('invalid ' + field);
  if (opts.priority && (opts.idleOnly || opts.parentLease)) throw Error('--priority requires a queued claim (no parent lease or idle-only)');
  if (opts.idleOnly && (opts.parentLease || +opts.claimTimeout !== 0)) throw Error('--idle-only requires no parent lease and no claim wait');
  if (+opts.timeout > 120) throw Error('mini2 timeout capped at two hours');
  if (!Number.isFinite(+opts.claimTimeout) || +opts.claimTimeout<0 || +opts.claimTimeout>120) throw Error('invalid claim timeout');
  if (opts.repo) opts.repo = fs.realpathSync(opts.repo);
  if (opts.out) opts.out = path.resolve(opts.out);
  return opts;
}

export async function main(argv) {
  if (argv[0] === 'reconcile') return reconcile(argv.slice(1));
  if (argv[0] === 'auto-reconcile' && argv.length === 2) {
    const runId=/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(argv[1]) ? argv[1] : null;
    const expected=runId ? null : JSON.parse(argv[1]);
    const candidate=await readPendingCandidate(...(runId ? ['--run-id',runId] : [expected.slot]));
    if (expected && !isDeepStrictEqual(candidate,expected)) throw Error('retained lease identity mismatch');
    return reconcileRun(candidate.out,candidate.by,{candidate});
  }
  if (argv[0] === 'recover') {
    requireWaiverOwner();
    if (argv.length!==6 || argv[1]!=='--run' || argv[3]!=='--waive-artifacts' || argv[4]!=='--reason') {
      throw Error('recover --run UUID --waive-artifacts --reason TEXT required');
    }
    const waiverReason=checkedWaiverReason(argv[5]);
    const candidate=await readPendingCandidate('--run-id',argv[2]);
    return reconcileRun(candidate.out,candidate.by,{candidate,waiverReason});
  }
  if (argv[0] === 'recover-pending') {
    const [,slot,by,...flags]=argv;
    if (!slot || !by || (flags.length && (flags.length !== 1 || flags[0] !== '--no-artifacts'))) {
      throw Error('recover-pending SLOT HOLDER [--no-artifacts] required');
    }
    const candidate=await readPendingCandidate(slot);
    if (candidate.by !== by) throw Error('retained lease identity mismatch');
    return reconcileRun(candidate.out,by,{candidate,manual:true,noArtifacts:flags.length===1});
  }
  const opts = args(argv);
  if (opts.help) { console.log('mini2-run.mjs (--repo PATH --allowlist JSON [--ref worktree] | --snapshot JSON --snapshot-sha256 HEX) --project NAME --task NAME --by HOLDER --out DIR [--artifact FILE] [--build-setting NAME=VALUE]... [--need CAP,CAP] [--sim-boot none|warm|cold] [--watch-pid PID] [--idle-only | [--priority] [--isolated-simulators]] [--qualification FILE] -- COMMAND'); return 0; }
  const maskScope = prepareRunOutput(opts.out, { prefix: 'mini2-run-output-' });
  opts.out = maskScope.directory;
  const temp = fs.mkdtempSync(path.join(opts.out, 'snapshot-'));
  const claimCancel = path.join(temp, 'claim-cancelled');
  const state = { cancel: 0, children: new Set(), values: [] }, runId = maskScope.runId;
  let lease, clean = false, prepared = false, watch, executing = false, executionStarted = false, cancelRequest, yieldWatch, yieldRequest, resourceYield = false;
  const requestCancel = () => cancelRequest ??= remote('request_cancel', { runId, slot: lease.slot }).catch(error => ({ error: error.message }));
  const stop = () => {
    if (state.cancel) return;
    state.cancel = 143;
    if (fs.existsSync(temp)) fs.closeSync(fs.openSync(claimCancel, 'a', 0o600));
    if (executing && lease) void requestCancel();
    else for (const child of state.children) child('SIGTERM');
  };
  process.on('SIGTERM', stop); process.on('SIGINT', stop); process.on('SIGHUP', stop);
  if (opts.watchPid) {
    const pid = Number(opts.watchPid); if (!Number.isInteger(pid) || pid <= 1) throw Error('invalid watched PID');
    watch = setInterval(() => { try { process.kill(pid, 0); } catch { stop(); } }, 1000);
  }
  const ctl = async input => {
    const result = await execute('python3', ['-B', control, ...input], { state,
      interceptStderr: showWaiting,
      timeout: input[0]==='wait-pool' ? Math.max(30000,(+opts.claimTimeout*60+5)*1000) : 30000,
      cancellable: !['return', 'retain-remote', 'wait-pool', 'bind'].includes(input[0]) });
    if (result.code) throw Error(result.stderr || 'mini2 controller failed');
    return result.stdout;
  };
  const evidence = { runId, at: new Date().toISOString(), host: 'Bytedances-Mac-mini.local' };
  if (opts.buildSettings) evidence.buildSettings = opts.buildSettings;
  const operation = (name, data, options={}) => remote(name,data,{maskScope,errorFile:path.join(opts.out,'operation-error.log'),...options});
  try {
    let uploads, snapshotCommit;
    if (opts.snapshot) {
      const staged = await prepareSnapshot(opts, temp, execute, state);
      evidence.snapshot = staged.evidence;
      evidence.uploads = staged.uploadList;
      if (+opts.diskGiB <= staged.stagingDiskGiB) {
        throw Error(`mini2 snapshot needs more than ${staged.stagingDiskGiB.toFixed(2)} GiB for staging; include build output in --disk-gib`);
      }
      uploads = staged.uploads;
    } else {
      // Reject forbidden paths before reading or packaging source.
      const git=async arguments_ => {
        const result=await execute('git',['-C',opts.repo,...arguments_],{state});
        if(result.code) throw Error('mini2 source inventory failed');
        return result.stdout;
      };
      const commit=(await git(['rev-parse','--verify','--end-of-options',`${opts.ref==='worktree'?'HEAD':opts.ref}^{commit}`])).trim();
      const entries=(await git(['ls-tree','-rz','--full-tree',commit])).split('\0').filter(Boolean).map(line=>{
        const tab=line.indexOf('\t'); return {name:line.slice(tab+1),mode:line.slice(0,6)};
      });
      // mini2 receives a parentless snapshot of this tree (below), never the repository history.
      const history=[];
      const untracked=opts.ref==='worktree'?(await git(['ls-files','--others','--exclude-standard','-z'])).split('\0').filter(Boolean):[];
      const allowed=JSON.parse(fs.readFileSync(opts.allowlist,'utf8'));
      checkAllowlist(allowed,entries,history,untracked);
      if (opts.ref==='worktree') {
        const index=(await git(['ls-files','--stage','-z'])).split('\0').filter(Boolean).map(line=>{
          const tab=line.indexOf('\t'); return {name:line.slice(tab+1),mode:line.slice(0,6)};
        });
        const changed=(await git(['diff','--name-only','-z','--no-ext-diff','--no-textconv','HEAD'])).split('\0').filter(Boolean);
        checkAllowlist(allowed,index,changed);
        checkWorktree(opts.repo,[...new Set([...index.map(row=>row.name),...changed])]);
      }
      // The mini2 upload check below validates symlink targets in the finished payload.
      const source = await snapshot({ ...opts, mini2Source: true }, temp, state);
      if (source.extra || source.modules.length) throw Error('Darwin qualification supports tracked source and tracked worktree patches only');
      snapshotCommit = await squashSnapshot(source, state);
      const bundle = await makeBundle(source, [], state);
      // An empty patch makes the remote `git apply` exit 128 before launch (VAK W1081/W1142); send none.
      const patchFile = source.patchFile && fs.statSync(source.patchFile).size ? source.patchFile : undefined;
      uploads = { 'source.bundle': bundle, ...(patchFile ? { 'worktree.patch': patchFile } : {}) };
      await checkUploads({ allowed, bundle, patchFile, commit: snapshotCommit, temp, execute, state });
      evidence.commit = snapshotCommit; evidence.sourceCommit = source.commit;
      evidence.uploads = Object.fromEntries(Object.entries(uploads).map(([name,file]) => [name, { bytes: fs.statSync(file).size, sha256: digest(file) }]));
    }
    write(path.join(opts.out, 'upload-list.json'), evidence.uploads);
    await refresh();
    if (opts.parentLease) {
      const held = JSON.parse(await ctl(['holder', opts.parentLease]));
      if (held.pid !== process.ppid || held.by !== opts.by || !sameProject(held.project, opts.project, shared()) ||
          held.task !== opts.task || held.dispatch !== 'unbound' || held.slot !== opts.parentLease ||
          held.weights[2] !== +opts.diskGiB) throw Error('placed lease ownership or cost mismatch');
      if (opts.simBoot!==undefined && (held.simBoot?.kind ?? 'none')!==opts.simBoot) throw Error('placed lease was not priced for --sim-boot '+opts.simBoot);
      lease = held;
    } else {
      if (state.cancel) throw Error('cancelled before admission');
      lease = JSON.parse(await ctl(['wait-pool', 'mini2', '--by', opts.by, '--project', opts.project, '--task', opts.task,
        '--for', 'unsigned Darwin build', '--pid', String(process.pid), ...(opts.profile?['--profile', opts.profile]:[]), '--disk-gib', String(opts.diskGiB),
        '--timeout',String(opts.claimTimeout), '--cancel-file', claimCancel, ...(opts.idleOnly ? ['--idle-only'] : []), ...(opts.priority ? ['--priority'] : []),
        ...(opts.isolatedSimulators ? ['--isolated-simulators'] : []),
        '--need', opts.need, ...(opts.simBoot!==undefined?['--sim-boot',opts.simBoot]:[]), ...['cores','memGib'].flatMap(name=>opts[name]===undefined?[]:[name==='cores'?'--cores':'--mem-gib',String(opts[name])]), ...(opts.qualification ? ['--qualification', opts.qualification] : [])])).lease;
    }
    await ctl(['bind', lease.slot, '--by', opts.by, '--generation', lease.generation, '--run-id', runId, '--out', opts.out]);
    if (state.cancel) throw Error('cancelled before preparation');
    const data = { runId, slot: lease.slot, dynamic: lease.dynamic, limits: lease.limits, cores: lease.weights[0],
      ...(lease.simBoot ? {simBoot:lease.simBoot,simBootStartsOnExecute:!!opts.simBoot && opts.simBoot!=='none'} : {}),
      ...(lease.maxBootedSimulators ? {maxBootedSimulators:lease.maxBootedSimulators} : {}),
      ...(lease.refuseSimBoot ? {refuseSimBoot:true} : {}),
      ...(lease.idleOnly ? {idleOnly:true} : {}),
      ...(lease.isolatedSimulators ? {isolatedSimulators:true} : {}),
      ...(lease.loadBasis ? {loadBasis:lease.loadBasis} : {}),
      ...(opts.snapshot ? { snapshot: evidence.snapshot } : { commit: snapshotCommit }), command: opts.command, diskGiB: lease.weights[2], timeoutSec: +opts.timeout*60,
      ...(opts.buildSettings ? { buildSettings: opts.buildSettings } : {}),
      ...(opts.simProject ? {simProject:opts.simProject} : {}),
      ...(opts.simManagedProject ? {simManagedProject:opts.project} : {}),
      uploads: Object.fromEntries(Object.entries(evidence.uploads).map(([name, value]) => [name, value.sha256])) };
    write(path.join(opts.out, 'intent.json'), { ...data, lease, requestedArtifacts:opts.artifacts });
    const syncStart = performance.now();
    prepared = true; // Lost prepare replies must retain the hold too.
    await operation('prepare', data, { state });
    if (opts.idleOnly) {
      const marker = path.join(shared(), 'locks', `${lease.slot}.d`, 'yield-requested');
      yieldWatch = setInterval(() => { if (fs.existsSync(marker)) { resourceYield = true; stop(); } }, 250);
    }
    for (const [file, inputFile] of Object.entries(uploads)) await operation('receive', { ...data, file }, { state, inputFile, timeout: 600000 });
    if (opts.simBoot && opts.simBoot!=='none') {
      lease=JSON.parse(await ctl(['sim-boot-start',lease.slot,'--by',opts.by,'--generation',lease.generation]));
      write(path.join(opts.out,'intent.json'),{...data,lease,requestedArtifacts:opts.artifacts});
    }
    evidence.syncSec = (performance.now()-syncStart)/1000;
    const operationLog = path.join(opts.out, 'operation.log');
    const alert = warning => {
      if (!warning || evidence.overLeaseAlertId) return;
      try { evidence.overLeaseAlertId = overLeaseAlert(runId, lease, warning); }
      catch { evidence.overLeaseAlertDelivery = 'FAILED'; return; }
      evidence.overLeaseAlertDelivery = evidence.overLeaseAlertId ? 'DELIVERED' : 'UNCONFIGURED';
    };
    const interceptStderr = line => {
      if (!line.startsWith(treePrefix)) return false;
      const row = treeFrame(line, runId, lease.weights[0]);
      if (row) {
        try {
          write(path.join(opts.out, 'tree-usage.json'), {...row, generation:lease.generation, observedAt: Date.now()/1000});
        } catch { evidence.liveTreeUsageWrite = 'FAILED'; }
        alert(row.warning);
      }
      return true;
    };
    const terminal = await terminalAfterExecute(async () => {
      executing = true; executionStarted = true;
      try { await operation('execute', data, { state, outputFile: operationLog, interceptStderr, timeout: (+opts.timeout*60+(opts.snapshot ? 600 : 150))*1000 }); }
      finally { executing = false; if (fs.existsSync(operationLog)) redactLogFile(operationLog, { force: true, scope: maskScope }); }
    }, operation, runId, evidence, () => state.cancel);
    evidence.receipt = terminal.receipt;
    alert(terminal.receipt.treeUsage?.warning);
    if (!isDeepStrictEqual(terminal.receipt.buildSettings, opts.buildSettings)) {
      throw Error('mini2 build settings receipt mismatch');
    }
    printNestedSandboxHint(terminal.receipt);
    printSimBootHint(terminal.receipt, lease);
    if (opts.snapshot && (!terminal.receipt.offline ||
        Object.entries(evidence.snapshot).some(([key, value]) => terminal.receipt.snapshot?.[key] !== value))) {
      throw Error('mini2 snapshot or network isolation receipt mismatch');
    }
    const result = terminal.receipt.exit === 0 ? JSON.parse(await operation('collect', { runId, artifacts: opts.artifacts })) : terminal;
    evidence.artifacts = result.artifacts;
    const log = path.join(opts.out, 'build.log');
    try { await operation('fetch', { runId, file: 'build.log' }, { outputFile: log }); }
    finally { if (fs.existsSync(log)) redactLogFile(log, { force: true, scope: maskScope }); }
    for (const artifact of result.artifacts) {
      const file = path.join(opts.out, 'artifacts', artifact.path);
      if (path.relative(path.join(opts.out, 'artifacts'), file).startsWith('..')) throw Error('invalid retained artifact');
      fs.mkdirSync(path.dirname(file), { recursive: true });
      await operation('fetch', { runId, file: 'work/' + artifact.path }, { outputFile: file, strictOutput: false });
      if (fs.statSync(file).size !== artifact.size || digest(file) !== artifact.sha256) throw Error('artifact identity mismatch');
    }
    const receipt = JSON.parse(await operation('finish', { runId, artifactsVerified: true }));
    if (receipt.runId !== runId || typeof receipt.clean !== 'boolean') throw Error('cleanup receipt mismatch');
    evidence.cleanup = receipt;
    if (!receipt.clean) throw Error('retained: cleanup unproved after reconciliation');
    write(path.join(opts.out, 'clean.json'), { ...receipt, generation: lease.generation });
    await verifySimShutdown(data,operation);
    await ctl(['return', lease.slot, '--by', opts.by, '--receipt', path.join(opts.out, 'clean.json')]);
    clean = true;
    return evidence.receipt.exit;
  } catch (error) {
    evidence.error = error.message;
    evidence.recoveryReason = error.recoveryReason;
    evidence.linkReason = error.linkReason;
    console.error('mini2-run: ' + error.message);
    if (!lease && !state.cancel && /mini2 admission closed:/.test(error.message)) {
      console.error('mini2-run: NOT RUN reason=resource-busy');
      return 75;
    }
    return 1;
  } finally {
    if (lease && !clean && executionStarted) {
      try {
        if (cancelRequest) await cancelRequest;
        const terminal = await cancelAndCollect((...args) => remote(...args), runId, lease.slot);
        evidence.receipt = terminal.receipt;
        if (terminal.receipt.cleanupReady !== true) throw Error('terminal cleanup is unverified');
        const receipt = JSON.parse(await remote('finish', { runId, artifactsVerified: true }));
        if (receipt.runId !== runId || receipt.clean !== true) throw Error('cancel cleanup mismatch');
        write(path.join(opts.out, 'clean.json'), { ...receipt, generation: lease.generation });
        await ctl(['return', lease.slot, '--by', opts.by, '--receipt', path.join(opts.out, 'clean.json')]);
        clean = true;
      } catch (error) { evidence.cancelCleanupError = error.message; }
    }
    clearInterval(yieldWatch);
    if (yieldRequest) await yieldRequest;
    if (lease && !clean && !evidence.receipt) {
      try {
        const receipt = prepared ? JSON.parse(await remote('clean', { runId, artifactsVerified: false, neverLaunchedOnly:true })) : { runId, clean: true, neverDispatched: true };
        if (receipt.runId !== runId || !receipt.clean) throw Error('cleanup mismatch');
        write(path.join(opts.out, 'clean.json'), { ...receipt, generation: lease.generation });
        await ctl(['return', lease.slot, '--by', opts.by, '--receipt', path.join(opts.out, 'clean.json')]);
        clean = true;
      } catch { /* Remote intent remains owned until explicit reconciliation. */ }
    }
    if (lease && !clean) {
      // Even a missing launch/receipt remains owned. No timeout reclaims it.
      await ctl(['retain-remote', lease.slot, '--by', opts.by, '--note', evidence.recoveryReason || 'cleanup-unconfirmed']).catch(() => {});
    }
    evidence.clean = clean; evidence.resourceYield = resourceYield; write(path.join(opts.out, 'summary.json'), evidence);
    clearInterval(watch); clearInterval(yieldWatch); process.off('SIGTERM', stop); process.off('SIGINT', stop); process.off('SIGHUP', stop);
    fs.rmSync(temp, { recursive: true, force: true });
    if (resourceYield) {
      if (clean) { console.error('mini2-run: NOT RUN reason=resource-busy'); return 75; }
      console.error('mini2-run: resource yield cleanup UNVERIFIED; reservation retained');
      return 1;
    }
  }
}

export async function cancelAndCollect(operation, runId, slot, { timeoutMs = 120_000, pollMs = 250 } = {}) {
  const requested = JSON.parse(await operation('request_cancel', { runId, slot }));
  if (requested.runId !== runId || requested.requested !== true) throw Error('cancel identity mismatch');
  const until = Date.now() + timeoutMs;
  let last;
  do {
    try {
      const terminal = JSON.parse(await operation('collect', { runId, artifacts: [] }));
      if (terminal.receipt?.runId !== runId || !Number.isInteger(terminal.receipt.exit)) throw Error('terminal receipt mismatch');
      return terminal;
    } catch (error) { last = error; }
    if (Date.now() >= until) break;
    await new Promise(resolve => setTimeout(resolve, pollMs));
  } while (true);
  throw Error(`cancel terminal evidence unavailable: ${last?.message ?? 'no receipt'}`);
}

export async function terminalAfterExecute(launch, operation, runId, evidence, cancelled) {
  let transport;
  try { await launch(); }
  catch (error) {
    if (error.exitCode !== 255 || cancelled()) throw error;
    transport=error;
    evidence.executeTransportExit=255;
  }
  let terminal;
  try {
    terminal=JSON.parse(await operation('collect',{runId,artifacts:[]}));
    if (terminal.receipt?.runId !== runId || !Number.isInteger(terminal.receipt.exit)) throw Error('terminal receipt mismatch');
  } catch (error) { throw transport || error; }
  return terminal;
}

async function readPendingCandidate(...selector) {
  const result=await execute('python3',['-B',control,'pending-candidate',...selector]);
  if (result.code) throw recoveryError('holder-unverified','no matching dead dispatched mini2 holder');
  return JSON.parse(result.stdout);
}

const rulesOwner='9850afbb-edd7-492b-b885-913ccbf40020';
export function requireWaiverOwner(env=process.env) {
  // Same owner-session boundary as the resource controller's Dora recovery.
  if (env.ORCHESTRATOR_OWNER!==rulesOwner || env.CODEX_WORKER_OWNER || env.CODEX_WORKER_NAME || env.CODEX_WORKER_TASK_DIR) {
    throw Error('mini2 artifact waiver requires the rules owner session, not a worker');
  }
  return rulesOwner;
}

function checkedWaiverReason(reason) {
  if (typeof reason!=='string' || !reason.trim() || reason.length>500 || /[\x00-\x1f\x7f]/.test(reason)) {
    throw Error('artifact waiver requires a nonempty single-line reason (maximum 500 characters)');
  }
  return reason.trim();
}

export async function reconcile(argv) {
  if (argv[0] !== '--out' || argv[2] !== '--by' || !argv[1] || !argv[3] ||
      (argv.length !== 4 && (argv.length !== 6 || argv[4] !== '--dead-pid' || !/^[1-9]\d*$/.test(argv[5])))) {
    throw Error('reconcile --out DIR --by HOLDER [--dead-pid PID] required');
  }
  const [, directory, , by, , pid] = argv;
  if (!pid) return reconcileRun(directory, by);
  const out = checkedMaskPath(directory), file = path.join(out, 'intent.json');
  let intent;
  if (fs.lstatSync(file, { throwIfNoEntry: false })?.isFile()) intent = JSON.parse(fs.readFileSync(file, 'utf8'));
  if (intent && (intent.lease.by !== by || intent.lease.pid !== Number(pid))) throw Error('suite runner receipt identity mismatch');
  const candidate = await readPendingCandidate('--by', by, '--pid', pid, '--out', out,
    ...(intent ? ['--run-id', intent.runId, '--generation', intent.lease.generation] : []));
  return candidate ? reconcileRun(out, by, { candidate, stopOwned: true }) : 0;
}

export async function reconcileRun(directory, by, { candidate, manual=false, noArtifacts=false, waiverReason, stopOwned=false, runRemote=remote, runControl=execute }={}) {
  const approver=waiverReason===undefined?null:requireWaiverOwner();
  const out=checkedMaskPath(directory);
  const read = name => {
    const file=path.join(out,name);
    if (!fs.lstatSync(file).isFile()) throw Error('invalid reconciliation evidence file');
    return JSON.parse(fs.readFileSync(file,'utf8'));
  };
  const intent=read('intent.json');
  const scope=scopeForDirectory(out,intent.runId);
  assertMaskTarget(out,{scope});
  let summary;
  try { summary=read('summary.json'); }
  catch (error) { if (!candidate || error.code !== 'ENOENT') throw error; summary={runId:intent.runId}; }
  if (intent.lease.by !== by || intent.runId !== summary.runId) throw Error('reconciliation identity mismatch');
  const slot=intent.lease.slot || 'mini2-exec-1';
  if (candidate && (candidate.slot !== slot || candidate.generation !== intent.lease.generation || candidate.runId !== intent.runId)) {
    throw Error('retained lease identity mismatch');
  }
  if (summary.clean === true && !candidate && !approver) return 0;
  const waiverFile=path.join(out,'artifact-waiver.json');
  if (approver) {
    if (!candidate) throw Error('artifact waiver requires the exact pending holder');
    return recoverWaivedRun({out,scope,slot,by,intent,summary,waiverFile,approver,
      reason:checkedWaiverReason(waiverReason),runRemote,runControl});
  }
  if (fs.lstatSync(waiverFile,{throwIfNoEntry:false})) {
    throw recoveryError('owner-waiver-pending','artifact waiver must be completed by the rules owner');
  }
  if (candidate) return recoverPendingRun({out,scope,slot,by,intent,summary,manual,noArtifacts,stopOwned,runRemote,runControl});
  let collected;
  try { collected=JSON.parse(await runRemote('collect',{runId:intent.runId,artifacts:[]})); }
  catch (error) {
    let receipt;
    try { receipt=JSON.parse(await runRemote('clean',{runId:intent.runId,artifactsVerified:false,neverLaunchedOnly:true})); }
    catch {
      const [state]=JSON.parse(await runRemote('inspect',{runs:[{runId:intent.runId,slot}],probe:false}));
      if (state?.state !== 'launched') throw error;
      const exact=await readPendingCandidate(slot);
      if (exact.runId!==intent.runId || exact.generation!==intent.lease.generation || exact.by!==by) throw Error('aborted lease identity mismatch');
      return recoverPendingRun({out,scope,slot,by,intent,summary,manual:true,noArtifacts:false,stopOwned,runRemote,runControl});
    }
    if (receipt.runId!==intent.runId || receipt.clean!==true || receipt.neverLaunched!==true) throw error;
    return returnReconciled(out,scope,slot,by,intent,summary,receipt,runControl,{neverLaunched:true});
  }
  const terminal=collected.receipt;
  printNestedSandboxHint(terminal);
  printSimBootHint(terminal, intent.lease);
  const log=path.join(out,'build.log');
  try { await runRemote('fetch',{runId:intent.runId,file:'build.log'},{outputFile:log,outputScope:scope}); }
  finally { if(fs.existsSync(log)) redactLogFile(log,{force:true,scope}); }
  if (terminal.exit === 0) {
    if (!Array.isArray(summary.artifacts)) throw Error('artifact retention incomplete: the run exited 0 but artifact collection failed'
      + (summary.error ? ' (' + summary.error + ')' : '') + '; retain the named outputs under out/artifacts with summary.artifacts, then reconcile');
    for (const artifact of summary.artifacts) {
      const file=path.resolve(out,'artifacts',artifact.path);
      if (!file.startsWith(path.join(out,'artifacts')+path.sep) || fs.realpathSync(file)!==file ||
          !fs.lstatSync(file).isFile() || digest(file)!==artifact.sha256) throw Error('artifact retention mismatch');
    }
  }
  const receipt=JSON.parse(await runRemote('reconcile',{runId:intent.runId,artifactsVerified:true}));
  if(receipt.runId!==intent.runId || receipt.clean!==true || receipt.artifactWaiver) throw Error('cleanup receipt mismatch');
  return returnReconciled(out,scope,slot,by,intent,summary,receipt,runControl);
}

async function recoverWaivedRun({out,scope,slot,by,intent,summary,waiverFile,approver,reason,runRemote,runControl}) {
  const {runId}=intent;
  const generation=intent.lease.generation;
  const query={runs:[{runId,slot}]};
  const [before]=JSON.parse(await runRemote('inspect',{...query,probe:false}));
  if (before?.runId!==runId || !['terminal','clean'].includes(before.state) ||
      !Number.isInteger(before.terminal?.exit) || before.terminal.cleanupReady!==true ||
      before.terminal.failure!==null || !before.terminal.boot) throw Error('waiver requires a clean terminal run on the original boot');
  assertMaskTarget(waiverFile,{scope});
  const fields={runId,slot,generation,approver,reason,boot:before.terminal.boot};
  const proposed={...fields,at:new Date().toISOString()};
  const temp=waiverFile+'.'+randomUUID();
  try {
    fs.writeFileSync(temp,JSON.stringify(proposed)+'\n',{mode:0o600,flag:'wx'});
    try { fs.linkSync(temp,waiverFile); }
    catch (error) { if (error.code!=='EEXIST') throw error; }
  } finally { fs.rmSync(temp,{force:true}); }
  const fd=fs.openSync(waiverFile,fs.constants.O_RDONLY|fs.constants.O_NOFOLLOW|fs.constants.O_NONBLOCK);
  let waiver;
  try {
    const info=fs.fstatSync(fd);
    if (!info.isFile() || info.uid!==process.getuid() || (info.mode & 0o077) || info.size>4096) throw Error('unsafe artifact waiver evidence');
    waiver=JSON.parse(fs.readFileSync(fd,'utf8'));
  } finally { fs.closeSync(fd); }
  if (!Number.isFinite(Date.parse(waiver.at)) || !isDeepStrictEqual(waiver,{...fields,at:waiver.at})) {
    throw Error('existing artifact waiver does not match this approval');
  }
  const cleaned=JSON.parse(await runRemote('waive_cleanup',{runId,slot,boot:fields.boot,waiver}));
  if (cleaned?.runId!==runId || cleaned.clean!==true || !isDeepStrictEqual(cleaned.artifactWaiver,waiver)) throw Error('waiver cleanup receipt mismatch');
  // Separate SSH readback after the deleting operation, before charging the lease return.
  const [after]=JSON.parse(await runRemote('inspect',query));
  if (after?.runId!==runId || after.state!=='clean' || !isDeepStrictEqual(after.receipt,cleaned) ||
      after.boot!==fields.boot || after.terminal?.boot!==fields.boot || after.terminal.exit!==before.terminal.exit ||
      after.sameBoot!==true || after.scratch?.length!==0 || after.openFiles?.status!=='clear' ||
      !['leader','supervisor'].every(role=>after.recorded?.[role]?.alive===false)) throw Error('independent waiver cleanup readback failed');
  const evidence={artifactWaiver:waiver,waiverReadback:{at:new Date().toISOString(),boot:after.boot,terminal:after.terminal,scratch:[]}};
  // Persist the independent proof while the pending hold still exists.
  write(path.join(out,'summary.json'),{...summary,...evidence});
  return returnReconciled(out,scope,slot,by,intent,summary,cleaned,runControl,evidence,'return-pending');
}

async function recoverPendingRun({out,scope,slot,by,intent,summary,manual,noArtifacts,stopOwned=false,runRemote,runControl}) {
  const {runId}=intent;
  const request=async (operation,data) => JSON.parse(await runRemote(operation,data,
    manual?{maskScope:scope,errorFile:path.join(out,'recovery-error.log')}:undefined));
  const query={runs:[{runId,slot}],probe:false};
  const inspect = async () => {
    const [state]=await request('inspect',query);
    if (state?.runId !== runId) throw Error('remote run identity mismatch');
    return state;
  };
  let remoteState=await inspect();
  if (stopOwned && remoteState.state === 'launched') {
    await cancelAndCollect(runRemote, runId, slot, { timeoutMs: 30_000 });
    remoteState=await inspect();
  }
  const resume = (receipt, evidence=summary) => {
    if (receipt?.runId !== runId || receipt.clean !== true) throw Error('cleanup receipt mismatch');
    return returnReconciled(out,scope,slot,by,intent,evidence,receipt,runControl,
      manual?{}:{autoReconciled:true},'return-pending');
  };
  if (remoteState.state === 'clean') {
    if (remoteState.receipt?.artifactWaiver) throw recoveryError('owner-waiver-pending','waiver receipt requires owner readback');
    if (remoteState.scratch?.length !== 0) throw Error('clean receipt with remaining scratch');
    return resume(remoteState.receipt);
  }
  if (remoteState.state === 'prepared') {
    const receipt=await request('clean',{runId,slot,artifactsVerified:false,neverLaunchedOnly:true});
    if (receipt?.neverLaunched !== true) throw Error('unconfirmed pre-launch cleanup');
    return resume(receipt);
  }
  if (remoteState.state === 'launched') {
    if (!Array.isArray(intent.requestedArtifacts) || intent.requestedArtifacts.length ||
        (summary.artifacts !== undefined && (!Array.isArray(summary.artifacts) || summary.artifacts.length))) {
      throw recoveryError('artifact-request-unknown','aborted recovery cannot waive requested or unknown artifacts');
    }
    const log=path.join(out,'aborted-build.log');
    try { await runRemote('fetch',{runId,file:'build.log'},{outputFile:log,outputScope:scope,maskScope:scope}); }
    finally { if (fs.existsSync(log)) redactLogFile(log,{force:true,scope}); }
    const receipt=await request('recover_aborted',{runId,slot,artifactRequestEmpty:true});
    const [after]=await request('inspect',{runs:[{runId,slot}]});
    if (after?.state!=='clean' || after.sameBoot!==true || after.scratch?.length!==0 ||
        after.openFiles?.status!=='clear' || !isDeepStrictEqual(after.receipt,receipt) ||
        !['leader','supervisor'].every(role=>after.recorded?.[role]?.alive===false) ||
        receipt.abortedWithoutTerminal!==true || receipt.terminalExit!==null) {
      throw Error('aborted cleanup readback failed');
    }
    return resume(receipt,{...summary,abortedWithoutTerminal:true,terminalExit:null,artifacts:[]});
  }
  if (remoteState.state === 'missing') {
    // A prior successful cleanup may have lost its local return reply before
    // remote evidence was retired. Absence alone is never a clean receipt.
    const file=path.join(out,'reconciled.json');
    if (!fs.lstatSync(file,{throwIfNoEntry:false})?.isFile()) {
      throw recoveryError('no-receipt','remote terminal evidence missing; reservation retained');
    }
    const receipt=JSON.parse(fs.readFileSync(file,'utf8'));
    if (receipt.runId!==runId || receipt.clean!==true || receipt.artifactWaiver) {
      throw recoveryError('no-receipt','matching cleanup evidence missing; reservation retained');
    }
    if (receipt.neverLaunched!==true) {
      if (summary.receipt?.runId!==runId || !Number.isInteger(summary.receipt.exit) || !Array.isArray(summary.artifacts)) {
        throw recoveryError('no-receipt','retained terminal evidence missing; reservation retained');
      }
      if (summary.receipt.exit===0) {
        if (!isDeepStrictEqual(summary.artifacts.map(item=>item.path),intent.requestedArtifacts)) throw Error('artifact list mismatch');
        for (const artifact of summary.artifacts) {
          const file=path.resolve(out,'artifacts',artifact.path);
          if (!file.startsWith(path.join(out,'artifacts')+path.sep) || fs.realpathSync(file)!==file ||
              !fs.lstatSync(file).isFile() || digest(file)!==artifact.sha256) throw Error('artifact retention mismatch');
        }
      }
    }
    return resume(receipt);
  }
  if (remoteState.state !== 'terminal') throw recoveryError('no-receipt','remote terminal evidence missing; reservation retained');
  const terminal=remoteState.terminal;
  const retryTerminal = !manual && terminal.cleanupReady !== true &&
    ['process-identity-changed','process-or-metric-evidence-unavailable'].includes(terminal.failure) && Number.isInteger(terminal.exit);
  if (!manual && terminal.cleanupReady !== true && !retryTerminal) {
    throw recoveryError('cleanup-not-ready','remote terminal cleanup requires manual reconciliation');
  }
  const recordedNames=intent.requestedArtifacts ?? summary.artifacts?.map(item=>item.path);
  if (noArtifacts && (recordedNames?.length || summary.recoveryReason?.startsWith('artifact-rejected:') ||
      (!recordedNames && /^mini2 collect failed\b/.test(summary.error ?? '')))) throw Error('cannot waive recorded artifacts');
  const names=terminal.exit === 0 ? (recordedNames ?? (noArtifacts ? [] : undefined)) : [];
  if (!Array.isArray(names)) throw recoveryError('artifact-request-unknown','original artifact request unknown; reservation retained');
  const {receipt,artifacts}=await request('collect',{runId,artifacts:names});
  if (receipt?.runId !== runId || receipt.exit !== terminal.exit ||
      !isDeepStrictEqual(receipt.buildSettings,intent.buildSettings) ||
      (intent.snapshot && (!receipt.offline || Object.entries(intent.snapshot).some(([key,value]) => receipt.snapshot?.[key] !== value))) ||
      (!intent.snapshot && intent.commit && receipt.commit !== intent.commit)) throw Error('terminal receipt mismatch');
  if (!Array.isArray(artifacts) || !isDeepStrictEqual(artifacts.map(item=>item.path),names)) throw Error('artifact list mismatch');
  if (Array.isArray(summary.artifacts) && summary.artifacts.some(prior =>
    !artifacts.some(item => item.path===prior.path && item.sha256===prior.sha256))) throw Error('artifact receipt changed');
  const fetch=async (name,file,verify,{log=false}={}) => {
    const temp=file+'.'+randomUUID()+(log?'.log':'');
    if (fs.realpathSync(path.dirname(file)) !== path.dirname(file)) throw Error('unsafe artifact path');
    try {
      try { await runRemote('fetch',{runId,file:name},{outputFile:temp,outputScope:scope,strictOutput:log}); }
      finally { if (log && fs.existsSync(temp)) redactLogFile(temp,{force:true,scope}); }
      if (!verify(temp)) throw Error('artifact retention mismatch');
      try { fs.linkSync(temp,file); }
      catch (error) { if (error.code !== 'EEXIST' || !fs.lstatSync(file).isFile() || !verify(file,temp)) throw error; }
    } finally { fs.rmSync(temp,{force:true}); }
  };
  const log=path.join(out,fs.existsSync(path.join(out,'build.log'))?'recovered-build.log':'build.log');
  await fetch('build.log',log,(file,temp)=>!temp || digest(file)===digest(temp),{log:true});
  const artifactRoot=path.join(out,'artifacts');
  for (const artifact of artifacts) {
    const file=path.resolve(artifactRoot,artifact.path);
    if (!file.startsWith(artifactRoot+path.sep) || path.relative(artifactRoot,file)!==artifact.path) throw Error('invalid artifact path');
    // Do not mkdir through symlinks in the retained output tree.
    for (let parent=out, i=0, parts=['artifacts',...artifact.path.split('/').slice(0,-1)]; i<parts.length; i++) {
      parent=path.join(parent,parts[i]);
      try { fs.mkdirSync(parent); } catch (error) { if (error.code!=='EEXIST') throw error; }
      if (!fs.lstatSync(parent).isDirectory()) throw Error('unsafe artifact directory');
    }
    await fetch('work/'+artifact.path,file,f=>fs.lstatSync(f).isFile() && fs.statSync(f).size===artifact.size && digest(f)===artifact.sha256);
  }
  // Persist outputs before any remote deletion, so a lost cleanup reply can be retried.
  const retained={...summary,receipt,artifacts};
  write(path.join(out,'summary.json'),retained);
  const cleanup=terminal.cleanupReady === true
    ? await request('finish',{runId,artifactsVerified:true})
    : await request('reconcile',{runId,artifactsVerified:true,...(!manual?{automatic:true}:{}),...(retryTerminal?{retryTerminal:true}:{})});
  return resume(cleanup,retained);
}

function printNestedSandboxHint(receipt) {
  if (receipt.nestedSandboxDenied) {
    console.error('mini2 snapshot: macOS blocked a nested sandbox. For an Xcode script phase, set ENABLE_USER_SCRIPT_SANDBOXING=NO if the project permits it.');
  }
}

// heavy-build.sh claims with its own purpose text, so a later reconcile names the right setting too.
export function printSimBootHint(receipt, lease) {
  if (!receipt.simBootRefused) return;
  const heavy=lease?.purpose?.startsWith('full-package build');
  const setting=kind => heavy ? 'HEAVY_BUILD_SIM_BOOT='+kind : '--sim-boot '+kind;
  console.error(`${heavy ? 'heavy-build' : 'mini2-run'}: stopped a simulator boot that the request did not declare. ` +
    `Set ${setting('cold')} if the run creates its simulator, or ${setting('warm')} if it boots an existing one` +
    `${heavy ? ' (with HEAVY_BUILD_NEED=xcode-ios-sim-compile)' : ' (with --need xcode-ios-sim-compile)'}.`);
}

async function returnReconciled(out,scope,slot,by,intent,summary,receipt,runControl,extra={},action='return') {
  await verifySimShutdown(intent,remote);
  const file=path.join(out,'reconciled.json');
  assertMaskTarget(file,{scope});
  write(file,{...receipt,...(extra.waiverReadback?{waiverReadback:extra.waiverReadback}:{}),generation:intent.lease.generation});
  const result=await runControl('python3',['-B',control,action,slot,'--by',by,'--receipt',file]);
  if (result.code) {
    // The exact generation may already have been returned by another reconcile.
    const held=await runControl('python3',['-B',control,'holder',slot]);
    if (held.code || JSON.parse(held.stdout).generation === intent.lease.generation) throw Error('lease return failed');
  }
  write(path.join(out,'summary.json'),{...summary,clean:true,reconciled:true,...extra,...(receipt.autoReconciled?{autoReconciled:true}:{})});
  return 0;
}

async function verifySimShutdown(intent,runRemote) {
  const project=intent.simProject||intent.simManagedProject;
  if(!project) return;
  const rows=JSON.parse(await runRemote('sim-list',{project}));
  if(rows.length!==1 || rows[0].state!=='Shutdown') throw recoveryError('simulator-not-shutdown','retained simulator shutdown is unverified; reservation retained');
}

if (isMain(import.meta.url)) {
  main(process.argv.slice(2)).then(code => { process.exitCode = code; }).catch(error => {
    if (process.argv[2]==='auto-reconcile') {
      console.log(JSON.stringify({reason:error.recoveryReason || (error.code==='ENOENT'?'local-evidence-missing':'cleanup-unconfirmed')}));
    } else console.error(error.message);
    process.exitCode=1;
  });
}
