import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';

export function unattendedBranch(task) {
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,100}$/.test(task ?? '') || task.includes('..') || task.toLowerCase().endsWith('.lock'))
    throw Error('task must be a simple identifier; branch must be under unattended/');
  return `unattended/${task.toLowerCase()}`;
}

export function unattendedDevice(platform, device) {
  if (!(platform === 'ios' && ['iphone8', 'iphone11'].includes(device)
    || platform === 'android' && device === 's21')) throw Error('forbidden device or platform mismatch; use iphone8/iphone11 or s21');
  return device;
}

export function fileDigest(file) {
  const hash = createHash('sha256'), fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
  try {
    const stat = fs.fstatSync(fd);
    if (!stat.isFile()) throw Error('artifact must be a regular file');
    const buf = Buffer.alloc(1024 * 1024);
    for (let bytes; (bytes = fs.readSync(fd, buf, 0, buf.length, null));) hash.update(buf.subarray(0, bytes));
    return hash.digest('hex');
  } finally { fs.closeSync(fd); }
}

// A branch name alone is insufficient: bind the host commit and downloaded bytes
// to this task, device and build receipt. This grants only install and cold-stop.
// App ownership, native signing/version checks and the launch guard still apply.
export function readUnattendedProof(file, { action, device, project, task, bundle, sha256, artifact }) {
  if (!['install', 'terminate'].includes(action)) throw Error('unattended proof grants install and cold-stop only');
  const stat = fs.lstatSync(file);
  if (!stat.isFile() || stat.isSymbolicLink() || stat.size > 256_000) throw Error('expected a small pipeline state file');
  const state = JSON.parse(fs.readFileSync(file, 'utf8'));
  const c = state.config, prepared = state.steps?.prepare, built = state.steps?.build;
  const receipt = state.steps?.wait, fetched = state.steps?.fetch, verified = state.steps?.verify;
  if (state.schema !== 2 || !c || c.task !== task || c.project !== project || c.device !== device || c.bundle !== bundle)
    throw Error('unattended proof task/project/device/package mismatch');
  unattendedDevice(c.platform, device);
  const branch = unattendedBranch(task);
  const ttbuild = ['host-ttbuild', 'sdk-ttbuild'].includes(built?.route);
  const expectedPrefix = `ttbuild ${c.platform} pack -t `;
  if (prepared?.branch !== branch || !/^[a-f0-9]{40}$/.test(prepared.sha ?? '')
    || built?.hostSha !== prepared.sha || receipt?.hostSha !== prepared.sha || receipt.branch !== branch
    || !['host-auto-ci', 'host-package', 'host-ttbuild', 'sdk-ttbuild'].includes(built.route)
    || (ttbuild ? built.repo !== 'ies/tiktok_vesdk' || !built.command?.startsWith(expectedPrefix)
      || !/^ttbuild (ios|android) pack -t [A-Za-z0-9_-]+ -tb [a-zA-Z0-9_./-]+(?: -db [^\s]+)*(?: -dv [^\s]+)?$/.test(built.command)
      || built.command.split(' -tb ')[1]?.split(' ')[0] !== branch
      || c.platform !== 'android' && built.command.includes(' -dv ')
      || (built.route === 'host-ttbuild' ? c['patch-repo'] !== 'host' || String(built.bitsMr) === String(state.steps.mr?.bitsMr)
        : !['vesdk', 'effectsdk'].includes(c['patch-repo']))
      : c['patch-repo'] !== 'host' || built.branch !== branch)
    || receipt.command !== built.command || String(receipt.bitsMr) !== String(built.bitsMr)
    || !receipt.jobId || !receipt.version || !receipt.packageUrl
    || !/^[a-f0-9]{64}$/.test(fetched?.sha256 ?? '') || fetched.jobId !== receipt.jobId)
    throw Error('unattended proof lacks matched branch, commit, build and artifact provenance');
  if (!verified?.passed || verified.sha256 !== fetched.sha256 || verified.platform !== c.platform
    || verified.artifact !== fetched.artifact || !verified.coverage?.checked || !verified.coverage.passed
    || !verified.marker?.checked || !verified.marker.passed
    || c.platform === 'android' && (!verified.androidBuildConfig?.checked || !verified.androidBuildConfig.passed))
    throw Error('unattended proof requires passing marker/BuildConfig and coverage verification of these exact bytes');
  const root = path.dirname(fs.realpathSync(file));
  const relative = path.relative(root, fs.realpathSync(fetched.artifact));
  if (!relative || relative.startsWith('..') || path.isAbsolute(relative)
    || path.extname(fetched.artifact) !== (c.platform === 'ios' ? '.ipa' : '.apk')) throw Error('artifact must be inside the pipeline task directory');
  if (artifact && fs.realpathSync(artifact) !== fs.realpathSync(fetched.artifact)
    || sha256 && sha256 !== fetched.sha256 || fileDigest(fetched.artifact) !== fetched.sha256)
    throw Error('unattended proof artifact changed');
  const git = spawnSync('git', ['-C', prepared.worktree, 'rev-parse', 'HEAD'], { encoding: 'utf8', timeout: 10_000 });
  const head = spawnSync('git', ['-C', prepared.worktree, 'symbolic-ref', '--short', 'HEAD'], { encoding: 'utf8', timeout: 10_000 });
  if (git.status !== 0 || git.stdout.trim() !== prepared.sha || head.status !== 0 || head.stdout.trim() !== branch)
    throw Error('unattended source worktree no longer matches the prepared branch/commit');
  return { branch, sha256: fetched.sha256, hostSha: prepared.sha, jobId: receipt.jobId };
}
