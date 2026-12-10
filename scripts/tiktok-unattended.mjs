#!/usr/bin/env node
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { maskLogText } from './lib/nightly-audit.mjs';
import { fileDigest, unattendedBranch, unattendedDevice } from './lib/tiktok-unattended-proof.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const activeChildren = new Set();
let interrupted = false;
const deviceCLI = path.join(here, 'device.mjs'), res = path.join(here, 'res/res');
export const stages = ['prepare', 'mr', 'build', 'wait', 'fetch', 'verify', 'install', 'grant', 'launch'];
const bools = new Set(['dry-run', 'help']);
const flags = new Set(['platform', 'repo', 'base', 'patches', 'task', 'state', 'out', 'group', 'project-id',
  'codebase-repo', 'target', 'dependency', 'carrier-mr', 'carrier-repo', 'chat-id', 'timeout', 'poll-seconds',
  'device', 'bundle', 'name', 'project', 'by', 'patch-repo', 'host-branch', 'host-build', 'sdk-version', 'build-configuration', 'job-name', 'marker', 'android-build-config']);
const immutable = ['platform', 'repo', 'base', 'patches', 'task', 'group', 'project-id', 'codebase-repo', 'target',
  'dependency', 'carrier-mr', 'carrier-repo', 'chat-id', 'device', 'bundle', 'name', 'project', 'patch-repo', 'host-branch', 'host-build', 'sdk-version', 'build-configuration', 'job-name', 'marker', 'android-build-config'];
const simple = (value, label) => {
  if (typeof value !== 'string' || !value || /[\s\x00-\x1f]/.test(value) || value.startsWith('-')) throw Error(`invalid ${label}`);
  return value;
};
const ref = value => {
  simple(value, 'branch');
  if (!/^[A-Za-z0-9][A-Za-z0-9._/-]*$/.test(value) || /\.\.|\/\/|@\{|\.lock(?:\/|$)/.test(value) || /[/.]$/.test(value)) throw Error('invalid branch');
  return value;
};
const inside = (root, file) => {
  const rel = path.relative(root, file);
  return rel && !rel.startsWith('..') && !path.isAbsolute(rel);
};
const positive = (raw, fallback, max) => {
  const number = raw === undefined ? fallback : Number(raw);
  if (!Number.isFinite(number) || number <= 0 || number > max) throw Error('invalid timeout/poll interval');
  return number;
};
const quote = value => `'${String(value).replaceAll("'", "'\\''")}'`;
const objects = value => {
  if (!value || typeof value !== 'object') return [];
  return Array.isArray(value) ? value.flatMap(objects) : [value, ...Object.values(value).flatMap(objects)];
};
const data = value => value?.data ?? value?.result ?? value;
const id = (value, label) => {
  if (!/^[1-9]\d*$/.test(String(value ?? ''))) throw Error(`missing/invalid ${label}`);
  return String(value);
};
const expand = value => {
  if (typeof value === 'string') { try { return expand(JSON.parse(value)); } catch { return value; } }
  if (Array.isArray(value)) return value.map(expand);
  if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, expand(v)]));
  return value;
};
const texts = value => typeof value === 'string' ? value : value && typeof value === 'object' ? Object.values(value).map(texts).join('\n') : '';

export function parseArgs(argv) {
  const [command, ...args] = argv, options = {};
  if (!stages.includes(command) && !['run', '--help', '-h'].includes(command)) throw Error('choose a pipeline subcommand or run');
  if (['--help', '-h'].includes(command)) return { command: 'run', options: { help: true } };
  for (let i = 0; i < args.length; i++) {
    const name = args[i].slice(2);
    if (!args[i].startsWith('--') || !bools.has(name) && !flags.has(name)) throw Error(`unknown option ${args[i]}`);
    if (bools.has(name)) options[name] = true;
    else {
      const value = args[++i];
      if (value === undefined || value.startsWith('--') || /[\x00-\x1f]/.test(value)) throw Error(`missing/invalid --${name}`);
      if (['dependency', 'sdk-version', 'marker', 'android-build-config'].includes(name)) (options[name] ??= []).push(value);
      else if (Object.hasOwn(options, name)) throw Error(`duplicate --${name}`);
      else options[name] = value;
    }
  }
  return { command, options };
}

export function iosMBuildSelectors(c) {
  const bundles = { InhouseRelease: 'com.zhiliaoapp.musically.ep', Release: 'com.zhiliaoapp.musically' };
  const configuration = c['build-configuration'] ?? (c.bundle === bundles.Release ? 'Release' : 'InhouseRelease');
  if (!Object.hasOwn(bundles, configuration)) throw Error('--build-configuration must be InhouseRelease or Release for iOS M');
  if (c.bundle === bundles.InhouseRelease && configuration === 'Release')
    throw Error('an .ep package requires InhouseRelease; Release with channel Inhouse produces com.zhiliaoapp.musically');
  if (c.bundle && c.bundle !== bundles[configuration]) throw Error(`--bundle must be ${bundles[configuration]} for ${configuration}`);
  return { bundle: bundles[configuration], configuration, env: {
    CUSTOM_CD_APP_NAME: 'Musically', CD_CHANNEL_NAME: 'Inhouse',
    TTX_BUILD_CONFIGURATION: configuration, CI_CODE_COVERAGE: '0',
  } };
}

export const ttbuildForcesCoverage = c => c.platform === 'ios' && (c.target ?? 'm') === 'm';

export function buildPackageArgs(bitsMr, c) {
  const env = c.platform === 'ios' && (c.target ?? 'm') === 'm' ? iosMBuildSelectors(c).env : { CI_CODE_COVERAGE: '0' };
  return ['bits', 'mr', 'build-package', '--mr-id', String(bitsMr), '--custom-env', JSON.stringify(env), '--yes'];
}

export function ttbuildCommand(c) {
  const patchRepo = c['patch-repo'] ?? 'host';
  if (!['host', 'vesdk', 'effectsdk'].includes(patchRepo)) throw Error('invalid patch-repo');
  if (patchRepo === 'host') throw Error('ttbuild is for SDK-repo changes only; use host Build Package or auto-ci');
  carrierRepository(c['carrier-repo']);
  const branch = unattendedBranch(c.task);
  if (c['host-branch'] && ref(c['host-branch']) !== branch) throw Error('--host-branch must be the host unattended/<task lowercased> branch');
  if (!['ios', 'android'].includes(c.platform)) throw Error('platform must be ios or android');
  const target = c.target ?? (c.platform === 'ios' ? 'm' : 'tiktok');
  if (!(c.platform === 'ios' ? ['t', 'm'].includes(target) : ['t', 'm', 'tiktok', 'musically', 'MT'].includes(target))) throw Error('unsupported ttbuild target');
  const names = new Set();
  const deps = [...(patchRepo === 'host' ? [] : [`${patchRepo}=${branch}`]), ...(c.dependency ?? [])].map(value => {
    if (!/^(effectsdk|vesdk|effect|gaia)=[A-Za-z0-9][A-Za-z0-9._/-]*$/.test(value)) throw Error('dependency must be name=branch');
    ref(value.split('=')[1]);
    const name = value.split('=')[0];
    if (names.has(name)) throw Error('duplicate SDK dependency');
    names.add(name);
    return ` -db ${value}`;
  });
  const versions = (c['sdk-version'] ?? []).flatMap(value => value.split(','));
  if (versions.length && c.platform !== 'android') throw Error('--sdk-version (-dv) is supported only for Android ttbuild');
  for (const value of versions) {
    if (!/^(effectsdk|vesdk|effect|gaia)=[A-Za-z0-9][A-Za-z0-9._-]*$/.test(value)) throw Error('SDK version must be name=VERSION');
    const name = value.split('=')[0];
    if (names.has(name)) throw Error('duplicate SDK dependency/version pin');
    names.add(name);
  }
  return `ttbuild ${c.platform} pack -t ${target} -tb ${branch}${deps.join('')}${versions.length ? ` -dv ${versions.join(',')}` : ''}`;
}

export function carrierRepository(repo = 'tiktok_vesdk') {
  if (!['tiktok_vesdk', 'ies/tiktok_vesdk'].includes(repo)) throw Error('ttbuild carrier repository must be tiktok_vesdk (ies/tiktok_vesdk)');
  return 'ies/tiktok_vesdk';
}

export function receiptEvents(payload) {
  const value = expand(data(payload));
  if (Array.isArray(value)) return value.flatMap(receiptEvents);
  if (!value || typeof value !== 'object') return [];
  // Do not join separate notifications: their jobs and package links can differ.
  for (const key of ['items', 'messages', 'comments', 'threads', 'replies']) {
    if (Array.isArray(value[key])) return value[key].flatMap(receiptEvents);
  }
  return [value];
}

export function parseReceipt(payload, expected) {
  const matches = [];
  for (const event of receiptEvents(payload)) {
    const text = texts(event);
    const at = event.create_time ?? event.created_at ?? event.createdAt;
    const time = typeof at === 'number' || /^\d+$/.test(at ?? '') ? Number(at) * (Number(at) < 1e12 ? 1000 : 1) : Date.parse(at ?? '');
    const command = expected.command;
    if (!text.includes(command) || !text.includes(expected.branch) || !/Task Completion|Completion Notification|构建完成/i.test(text)) continue;
    if (!Number.isFinite(time) || time < expected.notBefore) continue;
    const binding = text.match(/Binding MR[^\n]*?(?:\/detail\/|\/mr\/|[:：】\s])([1-9]\d*)\b/i)?.[1];
    if (!binding || ![String(expected.bitsMr), String(expected.iid)].includes(binding)) continue;
    const shas = [...text.matchAll(/\b[a-f0-9]{40}\b/g)].map(m => m[0]);
    if (!shas.includes(expected.hostSha)) continue;
    const jobId = text.match(/(?:job[_ ]?id|task[_ ]?id|任务\s*ID)[\s:：】]*([1-9]\d*)/i)?.[1]
      ?? text.match(/\/(?:job|task)\/(\d+)/i)?.[1];
    const version = text.match(/(?:TikTok(?:_iOS|_Android)?\s*(?:version)?|(?:package|app|host)\s*version|版本(?:号)?)[\s:：】]*([0-9]+(?:\.[0-9A-Za-z_-]+)+)/i)?.[1];
    const urls = [...new Set([...text.matchAll(/https:\/\/[^\s<>"\)\\]+\.(?:ipa|apk)(?:\?[^\s<>"\)\\]*)?/g)].map(m => m[0]))]
      .filter(url => new URL(url).pathname.endsWith(expected.platform === 'ios' ? '.ipa' : '.apk'));
    if (jobId && version && urls.length === 1) matches.push({ jobId, version, packageUrl: urls[0],
      hostSha: expected.hostSha, branch: expected.branch, command, bitsMr: String(expected.bitsMr), observedAt: new Date(time).toISOString() });
  }
  const unique = [...new Map(matches.map(row => [`${row.jobId}:${row.packageUrl}`, row])).values()];
  if (unique.length > 1) throw Error('ambiguous matching build receipts; select an exact build before continuing');
  return unique[0] ?? null;
}

export function hostReceipt(job, payload, expected) {
  if (job.status !== 'success' || job.name !== expected.jobName || job.projectBranch !== expected.branch || job.projectCommit !== expected.hostSha
    || expected.pipelineId && String(job.pipelineId) !== String(expected.pipelineId)
    || expected.baselineJobIds?.includes(String(job.jobId))) return null;
  const matches = [];
  for (const group of Array.isArray(data(payload)) ? data(payload) : []) {
    for (const pkg of group.packages ?? []) {
      if (pkg.commit_id !== expected.hostSha || String(pkg.iid) !== String(expected.iid)
        || String(pkg.project_id) !== String(expected.projectId) || Number(pkg.create_time) * 1000 < expected.notBefore) continue;
      let jobIds;
      try { jobIds = new URL(pkg.job_url).searchParams.getAll('jobId'); } catch { continue; }
      if (jobIds.length !== 1 || jobIds[0] !== String(job.jobId)) continue;
      const urls = [...new Set([pkg.package_url, ...(pkg.artifacts ?? []).map(a => a.url)].filter(url => {
        try { return new URL(url).pathname.endsWith(expected.platform === 'ios' ? '.ipa' : '.apk'); } catch { return false; }
      }))];
      const producerUrls = (job.artifacts ?? []).map(a => a.url);
      if (urls.length !== 1 || !producerUrls.includes(urls[0])) continue;
      matches.push({ jobId: String(job.jobId), pipelineId: String(job.pipelineId), packageUrl: urls[0],
        version: pkg.version ?? null, configuration: pkg.package_name, hostSha: expected.hostSha,
        branch: expected.branch, command: expected.command, bitsMr: expected.bitsMr });
    }
  }
  if (matches.length > 1) throw Error('ambiguous host package links for the producer');
  return matches[0] ?? null;
}

export async function execute(exe, args, { cwd, timeout = 120_000 } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(exe, args, { cwd, stdio: ['ignore', 'pipe', 'pipe'] });
    activeChildren.add(child);
    let stdout = '', stderr = '', bytes = 0, timedOut = false;
    const collect = which => chunk => {
      bytes += chunk.length;
      if (bytes > 16 * 2 ** 20) { child.kill('SIGTERM'); return; }
      if (which === 'out') stdout += chunk; else stderr += chunk;
    };
    child.stdout.on('data', collect('out')); child.stderr.on('data', collect('err'));
    const timer = setTimeout(() => { timedOut = true; child.kill('SIGTERM'); }, timeout);
    child.on('error', error => { activeChildren.delete(child); clearTimeout(timer); reject(error); });
    child.on('close', code => {
      activeChildren.delete(child);
      clearTimeout(timer);
      if (code !== 0 || timedOut || bytes > 16 * 2 ** 20)
        reject(Error(`${path.basename(exe)} failed (${timedOut ? 'timeout' : code}); ${maskLogText(stderr || stdout).text.slice(-1500)}`));
      else resolve(stdout.trim());
    });
  });
}

function writeState(file, state) {
  const temp = `${file}.${randomUUID()}.tmp`;
  const fd = fs.openSync(temp, 'wx', 0o600);
  try { fs.writeFileSync(fd, JSON.stringify(state, null, 2) + '\n'); fs.fsyncSync(fd); }
  finally { fs.closeSync(fd); }
  fs.renameSync(temp, file);
}

export function deviceCommands(c, artifact, sha256, stateFile, screenshot) {
  unattendedDevice(c.platform, c.device);
  if (!/^[A-Za-z0-9_][A-Za-z0-9_.-]+\.[A-Za-z0-9_-]+$/.test(c.bundle ?? '') || !c.project) throw Error('device stages need exact --bundle and --project');
  const common = [c.device, '--by', c.by, '--project', c.project, '--task', c.task, '--bundle', c.bundle,
    ...(c.name ? ['--name', c.name] : [])];
  return {
    install: [['install', ...common, '--artifact', artifact, '--sha256', sha256, '--unattended-proof', stateFile,
      // S21 must use exactly install -r; grant prompts in the following stage.
      ...(c.platform === 'android' ? ['--no-auto-alerts'] : [])]],
    grant: [['terminate', ...common, '--unattended-proof', stateFile], ['launch', ...common, '--auto-alerts'], ['alert', ...common, '--accept']],
    launch: [['terminate', ...common, '--unattended-proof', stateFile], ['launch', ...common, '--auto-alerts'],
      ['screenshot', ...common, '--out', screenshot]],
  };
}

export class TikTokPipeline {
  constructor(options, { exec = execute, print = console.log, sleep = delay, now = Date.now, download } = {}) {
    this.options = options; this.exec = exec; this.print = print; this.sleep = sleep; this.now = now; this.download = download;
    this.dry = Boolean(options['dry-run']);
    this.file = path.resolve(options.state ?? path.join(options.out ?? process.cwd(), 'unattended-state.json'));
    this.root = path.dirname(this.file);
    this.state = fs.existsSync(this.file) ? JSON.parse(fs.readFileSync(this.file, 'utf8')) : { schema: 2, config: {}, steps: {} };
    if (this.state.schema !== 2 || !this.state.config || !this.state.steps) throw Error('state v2 is required; old states lack package verification; use a new task/state');
    this.c = { ...this.state.config };
    for (const key of immutable) {
      if (options[key] !== undefined && this.c[key] !== undefined && JSON.stringify(options[key]) !== JSON.stringify(this.c[key]))
        throw Error(`state is bound to a different --${key}; use a new task/state`);
      if (options[key] !== undefined) this.c[key] = options[key];
    }
    this.c.by = options.by ?? `unattended-${this.c.task}-${process.pid}`;
    this.c.target ??= this.c.platform === 'ios' ? 'm' : 'tiktok';
    this.c['patch-repo'] ??= 'host';
    this.c['host-build'] ??= this.c['patch-repo'] !== 'host' ? 'ttbuild'
      : this.c.platform === 'ios' && this.c.target === 'm' ? 'package' : 'auto-ci';
    if (!['host', 'vesdk', 'effectsdk'].includes(this.c['patch-repo']) || !['ttbuild', 'auto-ci', 'package'].includes(this.c['host-build'])) throw Error('invalid patch-repo/host-build');
    unattendedBranch(this.c.task);
    if (!['ios', 'android'].includes(this.c.platform)) throw Error('platform must be ios or android');
    if (this.c.platform === 'ios' && this.c.target === 'm') {
      const selectors = iosMBuildSelectors(this.c);
      this.c['build-configuration'] = selectors.configuration;
      this.c.bundle = selectors.bundle;
    } else if (this.c['build-configuration'] !== undefined) throw Error('--build-configuration is supported only for iOS M');
    if (this.c['carrier-repo'] !== undefined) carrierRepository(this.c['carrier-repo']);
    if (this.c['host-build'] === 'ttbuild') {
      this.c['carrier-repo'] ??= 'tiktok_vesdk';
      ttbuildCommand(this.c);
    } else {
      if (this.c['patch-repo'] !== 'host') throw Error('host CI/Build Package requires host-only patches');
      if (this.c['carrier-mr'] || this.c['carrier-repo'] || this.c.dependency?.length || this.c['sdk-version']?.length) throw Error('carrier/dependency/version options require the ttbuild path');
    }
    if (this.c.device) unattendedDevice(this.c.platform, this.c.device);
    this.timeout = positive(options.timeout, 90, 240) * 60_000;
    this.poll = positive(options['poll-seconds'], 30, 60) * 1000;
    this.state.config = { ...this.c }; delete this.state.config.by;
  }
  save() { if (!this.dry) writeState(this.file, this.state); }
  async call(exe, args, config = {}) {
    if (interrupted && !this.cleaning) throw Error('pipeline interrupted; later steps cancelled');
    this.print([exe, ...args].map(quote).join(' '));
    if (this.dry) return '';
    return this.exec(exe, args, config);
  }
  git(args, cwd) { return this.call('git', args, { cwd }); }
  async cli(args, cwd) {
    const output = await this.call('bytedcli', ['--no-auto-upgrade', '--json', ...args], { cwd });
    if (this.dry) return {};
    const json = JSON.parse(output);
    if (json.success === false || json.error || json.code && ![0, '0', 'OK'].includes(json.code)) throw Error('bytedcli reported a failed operation');
    return json;
  }
  need(stage) { if (!this.state.steps[stage]) throw Error(`run ${stage} first (same state file)`); return this.state.steps[stage]; }
  async prepare() {
    const c = this.c, branch = unattendedBranch(c.task);
    if (!c.base || !c.patches) throw Error('prepare needs --base and --patches');
    ref(c.base);
    let repo = c.repo ? path.resolve(c.repo.replace(/^~(?=\/)/, os.homedir())) : c.platform === 'ios' ? path.join(os.homedir(), 'Code/TikTok_iOS') : path.join(this.root, 'android-source');
    if (c['patch-repo'] !== 'host' && !c.repo) throw Error('SDK prepare requires explicit --repo');
    if (c['patch-repo'] !== 'host') {
      const origin = await this.git(['remote', 'get-url', 'origin'], repo);
      const name = origin.replace(/\.git$/, '').split(/[/:]/).at(-1).toLowerCase();
      if (!this.dry && !(c['patch-repo'] === 'vesdk' ? /^(tiktok_vesdk|vesdk)$/.test(name) : /^(effectsdk|effect-sdk|effect_sdk|tiktok_vesdk)$/.test(name))) throw Error('SDK ttbuild route requires a matching SDK repository origin');
    }
    const worktree = path.join(this.root, 'host-worktree');
    if (!fs.existsSync(repo) && c.platform === 'android') {
      if (!inside(this.root, repo)) throw Error('Android clone must be inside the task directory');
      await this.git(['clone', '--filter=blob:none', '--sparse', '--no-checkout', 'git@code.byted.org:ugc-android/TikTok.git', repo]);
    }
    const names = fs.existsSync(c.patches) ? fs.readdirSync(c.patches).filter(name => /^\d+.*\.patch$/.test(name)).sort() : [];
    if (!names.length && !this.dry) throw Error('patch series must contain numbered .patch files');
    const patches = names.length ? names.map(name => path.resolve(c.patches, name)) : [path.resolve(c.patches, '0001-placeholder.patch')];
    const patchDigests = this.dry ? [] : patches.map(fileDigest);
    let journal = this.state.preparing;
    if (journal && JSON.stringify(journal.patchDigests) !== JSON.stringify(patchDigests)) throw Error('patch series changed during prepare');
    if (!journal) {
      const resolved = await this.git(['rev-parse', '--verify', '--end-of-options', `${c.base}^{commit}`], repo);
      const baseSha = this.dry ? '<BASE_SHA>' : resolved;
      if (fs.existsSync(worktree)) throw Error('refuse to reuse an unjournaled host worktree');
      journal = this.state.preparing = { repo, worktree, branch, baseSha, patchDigests, phase: 'new', started: this.now() }; this.save();
    }
    if (journal.phase === 'new') {
      if (fs.existsSync(worktree)) throw Error('interrupted worktree creation requires reconciliation; do not recreate branch');
      await this.git(['worktree', 'add', '-b', branch, worktree, journal.baseSha], repo);
      journal.phase = 'worktree'; this.save();
    }
    if (journal.phase === 'worktree') {
      if (c.platform === 'android') {
        // git am must see every touched file; retain sparse checkout for the clone.
        const paths = this.dry ? ['<PATCH_DIRECTORIES>'] : [...new Set(patches.flatMap(file =>
          [...fs.readFileSync(file, 'utf8').matchAll(/^diff --git a\/(.+?) b\/(.+)$/gm)].map(m => path.posix.dirname(m[2]))))];
        if (!paths.length && !this.dry) throw Error('no patch paths found for sparse checkout');
        await this.git(['sparse-checkout', 'set', '--', ...paths], worktree);
      }
      journal.phase = 'applying'; this.save();
      try { await this.git(['am', '--', ...patches], worktree); }
      catch (error) {
        this.cleaning = true;
        try { await this.git(['am', '--abort'], worktree); journal.phase = 'worktree'; this.save(); }
        finally { this.cleaning = false; }
        throw error;
      }
      journal.sha = this.dry ? '<HOST_SHA>' : await this.git(['rev-parse', 'HEAD'], worktree);
      journal.phase = 'patched'; this.save();
    }
    if (journal.phase === 'applying') throw Error('interrupted git am requires reconciliation; no reapply or push');
    if (branch !== unattendedBranch(c.task) || !branch.startsWith('unattended/')) throw Error('refuse push outside unattended/');
    const head = await this.git(['symbolic-ref', '--short', 'HEAD'], worktree);
    const sha = await this.git(['rev-parse', 'HEAD'], worktree);
    if (!this.dry && (head !== branch || sha !== journal.sha)) throw Error('prepared worktree changed; refusing push');
    await this.git(['push', '--porcelain', 'origin', `HEAD:refs/heads/${branch}`], worktree);
    const remote = await this.git(['ls-remote', '--heads', 'origin', `refs/heads/${branch}`], worktree);
    if (!this.dry && remote.split(/\s/)[0] !== journal.sha) throw Error('remote branch SHA readback mismatch');
    return { branch, sha: journal.sha, repo, worktree, baseSha: journal.baseSha, patchDigests };
  }
  async mr() {
    const p = this.need('prepare'), c = this.c;
    if (!c.group || !c['project-id']) throw Error('mr needs explicit --group and GitLab --project-id');
    id(c['project-id'], 'GitLab project id');
    const search = await this.cli(['bits', 'mr', 'search', '--group-name', c.group, '--project-id', c['project-id'],
      '--source-branch', p.branch, '--target-branch', c.base, '--state', 'opened', '--wip', '1'], p.worktree);
    const rows = objects(data(search)).filter(row => (row.source_branch ?? row.sourceBranch ?? row.from_branch) === p.branch && (row.target_branch ?? row.targetBranch) === c.base && (row.id ?? row.mr_id));
    const listing = data(search);
    if (!this.dry && Number(listing.total) > Number(listing.showing ?? objects(listing).filter(row => row.id).length)) throw Error('Bits MR search is truncated; reconcile all pages before creating');
    if (rows.length > 1) throw Error('multiple matching Bits WIP MRs; reconcile before creating');
    let bitsMr = rows[0]?.id ?? rows[0]?.mr_id;
    if (!bitsMr) {
      if (!this.dry && this.state.mrWritePending) throw Error('previous MR write uncertain and search did not prove absence; reconcile Bits MR before retry');
      this.state.mrWritePending = true; this.save();
      const created = await this.cli(['bits', 'mr', 'create', '--group-name', c.group, '--project-id', c['project-id'],
        '--source-branch', p.branch, '--target-branch', c.base, '--type', 'optimize', '--wip',
        '--title', `[WIP][诊断勿合] unattended ${c.task}`, '--description', 'Unattended test branch only. Never merge. Build flags enabled in test patch.', '--yes'], p.worktree);
      const value = data(created);
      bitsMr = value.mr_id ?? value.id ?? value.merge_request?.id;
    }
    if (this.dry) bitsMr = '<HOST_BITS_MR>';
    else id(bitsMr, 'Bits MR id');
    delete this.state.mrWritePending;
    return { bitsMr: String(bitsMr), sourceBranch: p.branch, notBefore: this.state.preparing.started ?? this.now() };
  }
  async carrier() {
    const m = this.need('mr'), c = this.c;
    const repo = carrierRepository(c['carrier-repo']);
    if (!this.dry) id(c['carrier-mr'], 'tiktok_vesdk Bits WIP carrier --carrier-mr');
    const bitsMr = c['carrier-mr'] ?? '<VESDK_BITS_MR>';
    if (c['patch-repo'] === 'host' && String(bitsMr) === String(m.bitsMr)) throw Error('ttbuild needs a separate tiktok_vesdk carrier; never comment on a host MR');
    const linked = data(await this.cli(['bits', 'client', 'workflow', 'pipeline', 'from-mr', '--mr-id', String(bitsMr)]));
    const iid = this.dry ? '<LINKED_CODEBASE_MR>' : id(linked.iid ?? linked.mr?.iid, 'linked Codebase MR iid');
    const view = data(await this.cli(['codebase', 'mr', 'get', '-R', repo, '--mr', iid]));
    const linkedSource = linked.source_branch ?? linked.from_branch ?? linked.mr?.source_branch;
    if (!this.dry && (!linkedSource || (view.source_branch ?? view.sourceBranch) !== linkedSource)) throw Error('Bits/Codebase source branch linkage could not be verified');
    if (!this.dry && !(view.wip === true || view.is_wip === true || view.draft === true || /^\[WIP\]/.test(view.title ?? '')))
      throw Error('carrier must remain a WIP MR');
    return { bitsMr: String(bitsMr), iid, repo };
  }
  async build() {
    if (this.c['host-build'] !== 'ttbuild') return this.hostBuild();
    const p = this.need('prepare'), carrier = await this.carrier(), command = ttbuildCommand(this.c);
    if (ttbuildForcesCoverage(this.c)) this.print('ttbuild ios pack -t m forces CI_CODE_COVERAGE=1; it cannot produce a coverage-free M package; verify will reject instrumentation before install.');
    const remote = await this.git(['ls-remote', '--heads', 'origin', `refs/heads/${p.branch}`], p.worktree);
    if (!this.dry && remote.split(/\s/)[0] !== p.sha) throw Error('host branch changed after prepare; refusing build');
    const existing = await this.cli(['codebase', 'mr', 'comment', 'list', '-R', carrier.repo, '--mr-id', carrier.iid]);
    const matches = objects(expand(data(existing))).filter(row => (row.body ?? row.content ?? row.text) === command && (row.id ?? row.comment_id));
    if (matches.length > 1) throw Error('duplicate ttbuild comments exist; reconcile before tracking');
    let commentId = matches[0]?.id ?? matches[0]?.comment_id;
    const priorTime = matches[0]?.create_time ?? matches[0]?.created_at ?? matches[0]?.createdAt;
    const priorMillis = typeof priorTime === 'number' || /^\d+$/.test(priorTime ?? '') ? Number(priorTime) * (Number(priorTime) < 1e12 ? 1000 : 1) : Date.parse(priorTime ?? '');
    const notBefore = this.state.buildIntent?.notBefore ?? (commentId && Number.isFinite(priorMillis) ? priorMillis : this.now());
    if (commentId && !this.dry && !this.state.buildIntent && !Number.isFinite(priorMillis)) throw Error('existing trigger timestamp unavailable; reconcile without posting another comment');
    if (!commentId) {
      if (!this.dry && this.state.buildIntent) throw Error('previous comment write uncertain; do not resend without readback');
      this.state.buildIntent = { notBefore, command, ...carrier }; this.save();
      const result = data(await this.cli(['codebase', 'mr', 'comment', 'create', '-R', carrier.repo, '--mr', carrier.iid, '--body', command]));
      commentId = result.id ?? result.comment_id ?? result.comment?.id;
    }
    if (this.dry) commentId = '<COMMENT_ID>'; else id(commentId, 'trigger comment id');
    return { ...carrier, route: 'sdk-ttbuild', command, coverageForced: ttbuildForcesCoverage(this.c) ? '1' : null,
      branch: unattendedBranch(this.c.task), commentId: String(commentId), notBefore, hostSha: p.sha };
  }
  async hostBuild() {
    const p = this.need('prepare'), mr = this.need('mr'), c = this.c;
    const remote = await this.git(['ls-remote', '--heads', 'origin', `refs/heads/${p.branch}`], p.worktree);
    if (!this.dry && remote.split(/\s/)[0] !== p.sha) throw Error('host branch changed after prepare; refusing build');
    const linked = data(await this.cli(['bits', 'client', 'workflow', 'pipeline', 'from-mr', '--mr-id', mr.bitsMr]));
    const branch = linked.from_branch ?? linked.source_branch ?? linked.mr?.from_branch;
    const sha = linked.last_commit_id ?? linked.source_sha ?? linked.mr?.last_commit_id;
    if (!this.dry && (branch !== p.branch || sha !== p.sha)) throw Error('host MR does not match prepared branch/SHA');
    const record = { bitsMr: mr.bitsMr, route: c['host-build'] === 'package' ? 'host-package' : 'host-auto-ci',
      iid: this.dry ? '<HOST_IID>' : id(linked.iid, 'host MR iid'), branch: p.branch, hostSha: p.sha,
      notBefore: this.state.preparing?.started ?? mr.notBefore, command: `host-ci ${p.branch} ${p.sha}`,
      jobName: c['job-name'] ?? (['m', 'MT', 'musically'].includes(c.target) ? 'build_m' : 'build_t') };
    if (c['host-build'] === 'package') {
      if (!this.dry && this.state.hostTriggerPending) throw Error('previous host trigger uncertain; reconcile its pipeline before retrying');
      const groups = await this.cli(['bits', 'mr', 'packages', '--project-id', c['project-id'], '--mr-iid', record.iid]);
      record.baselineJobIds = [...new Set(objects(data(groups)).flatMap(pkg => {
        try { return new URL(pkg.job_url).searchParams.getAll('jobId'); } catch { return []; }
      }))];
      record.notBefore = Math.floor(this.now() / 1000) * 1000;
      const args = buildPackageArgs(mr.bitsMr, c);
      record.command = ['bytedcli', '--no-auto-upgrade', '--json', ...args].map(quote).join(' ');
      this.state.hostTriggerPending = true; this.save();
      const result = data(await this.cli(args));
      if (!this.dry && (result.dry_run !== false || String(result.mr_id) !== String(mr.bitsMr)
        || String(result.project_id) !== String(c['project-id']) || String(result.mr_iid) !== record.iid))
        throw Error('Build Package trigger identity/outcome unconfirmed; reconcile MR packages before retrying');
      // The installed CLI returns MR identity and a response, not a guaranteed pipeline ID.
      // waitHost binds a new exact-commit producer/package, excluding pre-trigger jobs.
      record.coverageRequested = '0'; delete this.state.hostTriggerPending;
    }
    return record;
  }
  async wait() {
    if (!['host-ttbuild', 'sdk-ttbuild'].includes(this.need('build').route)) return this.waitHost();
    const b = this.need('build'), p = this.need('prepare'), deadline = this.now() + this.timeout;
    const expected = { ...b, branch: p.branch, platform: this.c.platform };
    do {
      const comments = await this.cli(['codebase', 'mr', 'comment', 'list', '-R', b.repo, '--mr-id', b.iid]);
      let receipt = parseReceipt(comments, expected);
      if (!receipt && this.c['chat-id']) {
        const output = await this.call('lark-cli', ['im', '+chat-messages-list', '--as', 'user', '--chat-id', this.c['chat-id']]);
        receipt = this.dry ? null : parseReceipt(JSON.parse(output), expected);
      }
      if (receipt) return receipt;
      if (this.dry) return { ...expected, jobId: '<JOB_ID>', version: '<VERSION>', packageUrl: `https://voffline.example.bytedance.net/TikTok.${this.c.platform === 'ios' ? 'ipa' : 'apk'}` };
      if (this.now() >= deadline) break;
      await this.sleep(Math.min(this.poll, deadline - this.now()));
    } while (this.now() <= deadline);
    throw Error('build receipt timeout; no matching job/version/package/host commit; no build retry or device actions');
  }
  async waitHost() {
    const b = this.need('build'), deadline = this.now() + this.timeout;
    do {
      const linked = data(await this.cli(['bits', 'client', 'workflow', 'pipeline', 'from-mr', '--mr-id', b.bitsMr]));
      const groups = await this.cli(['bits', 'mr', 'packages', '--project-id', this.c['project-id'], '--mr-iid', b.iid]);
      const jobs = objects(linked).filter(row => row.jobId && row.name === b.jobName && row.projectCommit === b.hostSha && row.projectBranch === b.branch
        && (!b.pipelineId || String(row.pipelineId) === b.pipelineId));
      const receipts = [];
      for (const job of jobs) {
        const detail = data(await this.cli(['bits', 'client', 'workflow', 'job', 'get', '--job-id', String(job.jobId)]));
        if (detail.projectCommit === b.hostSha && ['failed', 'failure', 'cancelled', 'canceled'].includes(detail.status)) throw Error(`host producer ${job.jobId} ${detail.status}; no retry or device actions`);
        const matched = hostReceipt(detail, groups, { ...b, projectId: this.c['project-id'], platform: this.c.platform });
        if (matched) receipts.push(matched);
      }
      if (receipts.length > 1) throw Error('multiple matching host packages; reconcile exact producer before install');
      if (receipts.length === 1) return receipts[0];
      if (this.dry) return { ...b, jobId: '<HOST_JOB_ID>', version: '<VERSION>', packageUrl: `https://voffline.example.bytedance.net/TikTok.${this.c.platform === 'ios' ? 'ipa' : 'apk'}` };
      if (this.now() >= deadline) break;
      await this.sleep(Math.min(this.poll, deadline - this.now()));
    } while (this.now() <= deadline);
    throw Error('host package timeout; no successful exact-commit producer/package match');
  }
  async fetch() {
    const receipt = this.need('wait'), extension = this.c.platform === 'ios' ? '.ipa' : '.apk';
    const artifact = path.join(this.root, `TikTok-${receipt.jobId}${extension}`);
    this.print([process.execPath, fileURLToPath(import.meta.url), 'fetch', '--state', this.file].map(quote).join(' ') + ` # stream ZIP to ${artifact}; verify CRC and SHA-256`);
    if (this.dry) return { artifact, sha256: '<ARTIFACT_SHA256>', jobId: receipt.jobId };
    const temp = `${artifact}.part`;
    let journal = this.state.fetching;
    if (journal && (journal.artifact !== artifact || journal.temp !== temp || journal.jobId !== receipt.jobId)) throw Error('download journal changed');
    if (fs.existsSync(artifact)) {
      if (!journal?.sha256 || fileDigest(artifact) !== journal.sha256) throw Error('unjournaled/changed artifact exists; reconcile before fetching');
      return { artifact, sha256: journal.sha256, bytes: fs.statSync(artifact).size, jobId: receipt.jobId };
    }
    if (fs.existsSync(temp) && !journal) throw Error('unjournaled partial download exists; refusing overwrite');
    journal ??= this.state.fetching = { artifact, temp, jobId: receipt.jobId }; this.save();
    if (fs.existsSync(temp)) fs.unlinkSync(temp); // Exact target in our durable download journal.
    if (this.download) await this.download(receipt.packageUrl, temp);
    else {
      let url = new URL(receipt.packageUrl), response;
      const allowed = url => url.protocol === 'https:' && !url.username && !url.password
        && /\.(?:bytedance\.net|bytedance\.com|byted\.org|byteimg\.com)$/.test(url.hostname);
      for (let hops = 0; hops < 6; hops++) {
        if (!allowed(url)) throw Error('package download origin is outside company artifact hosts');
        response = await fetch(url, { redirect: 'manual', signal: AbortSignal.timeout(20 * 60_000) });
        if (![301, 302, 303, 307, 308].includes(response.status)) break;
        await response.body?.cancel(); url = new URL(response.headers.get('location'), url);
      }
      if (!response?.ok || !response.body) throw Error(`package fetch failed (${response?.status})`);
      await pipeline(Readable.fromWeb(response.body), fs.createWriteStream(temp, { flags: 'wx', mode: 0o600 }));
    }
    const fd = fs.openSync(temp, 'r'), magic = Buffer.alloc(4);
    try { fs.readSync(fd, magic, 0, 4, 0); } finally { fs.closeSync(fd); }
    if (magic.toString('hex') !== '504b0304') throw Error('download is not an IPA/APK ZIP');
    await this.call('python3', ['-c', 'import sys,zipfile; z=zipfile.ZipFile(sys.argv[1]); bad=z.testzip(); assert bad is None, bad; names=z.namelist(); assert any(n.startswith("Payload/") and n.endswith(".app/Info.plist") for n in names) if sys.argv[2]=="ios" else "AndroidManifest.xml" in names', temp, this.c.platform], { timeout: 120_000 });
    const sha256 = fileDigest(temp);
    journal.sha256 = sha256; this.save();
    fs.renameSync(temp, artifact);
    return { artifact, sha256, bytes: fs.statSync(artifact).size, jobId: receipt.jobId };
  }
  async verify() {
    const fetched = this.need('fetch'), c = this.c;
    const readme = path.join(c.patches ?? '', 'README.md');
    const markers = c.marker ?? (c.platform === 'ios' ? ['TTK_UNATTENDED_TEST'] : []);
    if (!this.dry) {
      if (!fs.existsSync(readme)) throw Error('verify requires the patch README and its marker/BuildConfig contract');
      const text = fs.readFileSync(readme, 'utf8');
      if (markers.some(marker => !marker || !text.includes(marker))) throw Error('every required marker must be explicitly named in the patch README');
      if (c.platform === 'android' && !text.includes('BuildConfig.TTK_UNATTENDED_TEST')) throw Error('Android patch README must require BuildConfig.TTK_UNATTENDED_TEST');
      if (fileDigest(fetched.artifact) !== fetched.sha256) throw Error('artifact changed before verification');
    }
    const reportFile = path.join(this.root, `package-verification-${randomUUID()}.json`);
    const args = [path.join(here, 'lib/tiktok-package-verify.py'), '--artifact', fetched.artifact, '--platform', c.platform,
      ...markers.flatMap(marker => ['--marker', marker]), ...(c['android-build-config'] ?? []).flatMap(name => ['--android-build-config', name]),
      ...(c.bundle ? ['--expected-bundle', c.bundle] : []), '--report', reportFile];
    const output = await this.call('python3', args, { timeout: 5 * 60_000 });
    if (this.dry) return { passed: true, platform: c.platform, artifact: fetched.artifact, sha256: fetched.sha256,
      marker: { checked: true, passed: true }, coverage: { checked: true, passed: true }, androidBuildConfig: { checked: true, passed: true }, reportFile };
    const result = JSON.parse(output);
    this.print(`verify: marker=${result.marker?.passed ? 'PASS' : 'FAIL'} BuildConfig=${c.platform === 'android' ? result.androidBuildConfig?.passed ? 'PASS' : 'FAIL' : 'N/A'} coverage=${result.coverage?.passed ? 'PASS' : 'FAIL'}`);
    if (result.coverage?.weakUndefinedHooks?.length) {
      this.print(`verify: ignored weak undefined coverage hooks in ${JSON.stringify(result.coverage.weakUndefinedHooks.map(row => row.file))}`);
    }
    if (!result.passed || result.sha256 !== fetched.sha256) {
      this.state.verificationFailure = { ...result, reportFile }; this.save();
      throw Error(`package verification failed; marker/BuildConfig or coverage check failed; report ${reportFile}; install cancelled`);
    }
    delete this.state.verificationFailure;
    if (result.version) this.state.steps.wait.version = result.version;
    return { ...result, reportFile };
  }
  async deviceStage(stage) {
    const f = this.need('fetch'), c = this.c;
    const verified = this.need('verify');
    if (!verified.passed || verified.sha256 !== f.sha256 || !this.dry && fileDigest(f.artifact) !== f.sha256) throw Error('install requires successful verification of the exact artifact');
    if (stage !== 'install') this.need('install');
    if (stage === 'launch') this.need('grant');
    const screenshot = path.join(this.root, `cold-launch-${randomUUID()}.png`);
    const commands = deviceCommands(c, f.artifact, f.sha256, this.file, screenshot)[stage];
    const results = [];
    for (const args of commands) {
      const raw = await this.call(process.execPath, [deviceCLI, ...args], { timeout: 5 * 60_000 });
      const result = this.dry ? {} : JSON.parse(raw);
      if (result.ok === false || result.error || result.kind && !result.device) throw Error('device step failed; later steps cancelled');
      if (stage === 'install' && !this.dry && result.sha256 !== f.sha256) throw Error('install artifact readback mismatch');
      if (args[0] === 'launch' && !this.dry && result.foreground !== true) throw Error('launch foreground readback unavailable');
      results.push(result);
    }
    return { results, prompts: results.flatMap(row => row.alerts ?? []), ...(stage === 'launch' && { screenshot }) };
  }
  async withDevice(fn) {
    const c = this.c;
    unattendedDevice(c.platform, c.device);
    if (!c.project) throw Error('device work needs --project');
    const snapshot = path.join(this.root, `device-baseline-${randomUUID()}.json`), restored = path.join(this.root, `device-restore-${randomUUID()}.json`);
    const returned = path.join(this.root, `device-return-${randomUUID()}.json`);
    const common = [c.device, '--by', c.by, '--project', c.project, '--task', c.task];
    let error, cleanupError, taken = false, restoration, release;
    try {
      await this.call(res, ['take', c.device, '--by', c.by, '--project', c.project, '--task', c.task,
        '--pid', String(process.pid), '--until', '+90m', '--for', 'unattended own test package']);
      taken = true;
      await this.call(process.execPath, [deviceCLI, 'safe-state', ...common, '--snapshot', snapshot]);
      await fn();
    } catch (caught) { error = caught; }
    finally {
      this.cleaning = true;
      if (!taken && !this.dry) {
        try {
          const holder = JSON.parse(await this.call(res, ['holder', c.device, '--by', c.by]));
          taken = holder.state === 'held' && holder.mine === 'yes';
        } catch (caught) { cleanupError = caught; }
      }
      if (taken) {
      try {
        const raw = await this.call(process.execPath, [deviceCLI, 'safe-state', ...common, '--restore', snapshot, '--receipt', restored]);
        restoration = this.dry ? {} : JSON.parse(raw);
      } catch (caught) { cleanupError = caught; }
      try {
        if (!cleanupError) {
          const raw = await this.call(process.execPath, [deviceCLI, 'hand-back', ...common, '--state-receipt', restored, '--receipt', returned]);
          release = this.dry ? {} : JSON.parse(raw);
        }
      } catch (caught) { cleanupError ??= caught; }
      if (cleanupError) {
        try {
          const raw = await this.call(res, ['holder', c.device, '--by', c.by]);
          const holder = this.dry ? { state: 'held', mine: 'yes' } : JSON.parse(raw);
          if (holder.state === 'held' && holder.mine === 'yes') {
            await this.call(res, ['return', c.device, '--by', c.by, '--note', 'UNVERIFIED baseline cleanup; see pipeline state']);
            const after = this.dry ? { state: 'free' } : JSON.parse(await this.call(res, ['holder', c.device, '--by', c.by]));
            if (after.state !== 'free' && !(after.state === 'held' && after.mine === 'no')) throw Error('lease return readback UNVERIFIED');
            release = { lease: after.state === 'free' ? 'free' : 'returned; another holder acquired the device' };
          }
        } catch (caught) { cleanupError = Error(`${cleanupError.message}; lease return: ${caught.message}`); }
      }
      }
      const unverified = cleanupError || (restoration?.warnings?.length ?? 0) > 0 || (release?.radioWarnings?.length ?? 0) > 0;
      this.state.deviceCleanup = { observedAt: new Date(this.now()).toISOString(), status: cleanupError ? 'UNVERIFIED' : taken ? 'RETURNED' : 'NOT_TAKEN',
        baselineReadback: unverified ? 'UNVERIFIED' : 'VERIFIED', by: c.by,
        snapshot, restoreReceipt: restored, returnReceipt: returned,
        ...(restoration && { restoration }), ...(release && { release }),
        ...(cleanupError && { error: maskLogText(cleanupError.message).text }) }; this.save();
      this.cleaning = false;
    }
    if (cleanupError) throw Error(`device cleanup UNVERIFIED: ${cleanupError.message}; ${error?.message ?? ''}`);
    if (error) throw error;
  }
  async stage(stage) {
    if (interrupted) throw Error('pipeline interrupted; later steps cancelled');
    if (this.state.steps[stage]) {
      if (['fetch', 'verify'].includes(stage) && !this.dry && fileDigest(this.state.steps.fetch.artifact) !== this.state.steps.fetch.sha256) throw Error('checkpoint artifact changed');
      this.print(`resume: ${stage} already completed`); return;
    }
    this.state.active = stage; this.save();
    this.state.steps[stage] = ['install', 'grant', 'launch'].includes(stage) ? await this.deviceStage(stage) : await this[stage]();
    delete this.state.active; delete this.state.error; this.save();
  }
  async run(command) {
    if (!this.dry && this.state.deviceCleanup?.status === 'UNVERIFIED') throw Error('previous device cleanup is UNVERIFIED; reconcile the recorded holder and receipts before resuming');
    if (!this.dry) {
      fs.mkdirSync(this.root, { recursive: true, mode: 0o700 });
      // State and downloads must never go in any git worktree.
      const probe = await this.exec('git', ['rev-parse', '--show-toplevel'], { cwd: this.root }).catch(() => '');
      if (probe) throw Error('pipeline state/download directory must be outside every git worktree');
      this.lock = `${this.file}.lock`;
      fs.writeFileSync(this.lock, JSON.stringify({ pid: process.pid, task: this.c.task }), { mode: 0o600, flag: 'wx' });
    }
    try {
      const selected = command === 'run' ? stages : [command];
      for (const stage of selected.filter(stage => !['install', 'grant', 'launch'].includes(stage))) await this.stage(stage);
      const deviceStages = selected.filter(stage => ['install', 'grant', 'launch'].includes(stage));
      if (deviceStages.some(stage => !this.state.steps[stage])) {
        this.need('fetch');
        this.need('verify');
        if (command !== 'run' && command !== 'install') this.need('install');
        if (command === 'launch') this.need('grant');
        await this.withDevice(async () => {
        for (const stage of deviceStages) await this.stage(stage);
        });
      }
      return this.state;
    } catch (error) { this.state.error = maskLogText(error.message).text; this.save(); throw error; }
    finally { if (this.lock) fs.unlinkSync(this.lock); }
  }
}

export const help = `TikTok unattended pipeline (compiled test flags; no launch args/env)
Usage: node scripts/tiktok-unattended.mjs prepare|mr|build|wait|fetch|verify|install|grant|launch|run [options]
Required for prepare/run: --platform ios|android --base BRANCH --patches DIR --task ID
  Test branch is unattended/<task lowercased>; resource task ID keeps its original spelling.
  --repo PATH (iOS ~/Code/TikTok_iOS; Android sparse/blobless clone inside task dir)
  --state /task/unattended-state.json or --out /task (outside all worktrees)
MR: --group BITS_SPACE --project-id GITLAB_ID --codebase-repo GROUP/REPO
Build: --patch-repo host|vesdk|effectsdk (default host), --target t|m (iOS, default m)
  --host-build package|auto-ci|ttbuild. iOS host M defaults to package; other hosts to auto-ci.
  SDK-repo changes default to ttbuild; host-only ttbuild is refused.
  iOS M --build-configuration InhouseRelease|Release (default InhouseRelease):
    InhouseRelease selects com.zhiliaoapp.musically.ep (MusicallyInhouseRelease).
    Release selects com.zhiliaoapp.musically. Asking for .ep with Release is refused.
    Both use CUSTOM_CD_APP_NAME=Musically, CD_CHANNEL_NAME=Inhouse, CI_CODE_COVERAGE=0.
  Host Build Package invokes the installed CLI:
    bytedcli --no-auto-upgrade --json bits mr build-package --mr-id HOST_BITS_ID
    --custom-env '{"CUSTOM_CD_APP_NAME":"Musically","CD_CHANNEL_NAME":"Inhouse","TTX_BUILD_CONFIGURATION":"InhouseRelease","CI_CODE_COVERAGE":"0"}' --yes
  ttbuild uses a Bits-linked tiktok_vesdk WIP --carrier-mr BITS_ID;
  --carrier-repo tiktok_vesdk (default; ies/tiktok_vesdk is the full CLI name).
  Every other carrier repo is refused. Never use a host MR as the carrier.
  ttbuild <platform> pack -t TARGET -tb unattended/<task lowercased>
  --host-branch, if supplied, must equal that host branch.
  SDK patches require an actual SDK --repo and add -db <vesdk|effectsdk>=unattended/<task>.
  --dependency name=BRANCH (repeatable) adds another SDK branch dependency.
  Android --sdk-version name=VERSION (repeatable or comma-separated) pins prebuilt SDKs.
  Branch dependencies and version pins must name different SDKs. -dv is Android-only.
  ttbuild ios pack -t m forces CI_CODE_COVERAGE=1: build_m ignores CUSTOM_CI_CODE_COVERAGE=False;
  -cg cc only enables coverage; -tp is Effect-only. It cannot produce a coverage-free M package;
  verify will reject instrumentation before install. No supported coverage-disable ttbuild flag.
  --host-build auto-ci observes the host WIP MR producer without a build trigger.
  --job-name NAME pins the producer (default build_m/build_t according to target).
Wait: --timeout MIN (default 90) --poll-seconds N (default 30) [--chat-id ID (read-only)]
  Host CI matches MR, commit, producer job and package URL; version comes from the artifact.
  ttbuild matches the carrier's bot receipt for SDK patches. No blind build/comment retries.
Verify: mandatory before any install, checks compiled code and known LLVM/gcov/JaCoCo coverage signatures.
  iOS --marker TEXT (repeatable, each named verbatim in patches/README.md; default TTK_UNATTENDED_TEST).
  Android checks a retained static final boolean BuildConfig.TTK_UNATTENDED_TEST=true in DEX,
  default class Lcom/ss/android/ugc/aweme/offline/feedbacker/BuildConfig;
  --android-build-config DESCRIPTOR (repeatable) overrides the required classes. String-only evidence fails.
  Reports both checks; missing markers/false or missing flag/coverage instrumentation cancels install.
Device: --device iphone8|iphone11|s21 --bundle ID --name NAME --project OWNER [--by HOLDER]
  S21 install -r only; no uninstall/clear-data/backups. iOS installs in place, including empty slots.
  grant launches to elicit prompts, then handles system permission prompts; launch cold-stops,
  launches with compiled defaults and saves one screenshot. Lease <=90m; baseline restore/return.
--dry-run prints every command without writes, pushes, comments, downloads, leases or device actions.
Rerun with the same state/options to resume. Uncertain writes require readback; never blind retry.
State v2 is required; v1 checkpoints cannot be reused to skip package verification.
If a process was killed, verify its exact PID is gone before removing its state lock.
`;

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const interrupt = () => { interrupted = true; for (const child of activeChildren) child.kill('SIGTERM'); };
  process.on('SIGINT', interrupt); process.on('SIGTERM', interrupt);
  try {
    const { command, options } = parseArgs(process.argv.slice(2));
    if (options.help) console.log(help);
    else await new TikTokPipeline(options).run(command);
  } catch (error) { console.error(maskLogText(error.message).text); process.exitCode = 1; }
}
