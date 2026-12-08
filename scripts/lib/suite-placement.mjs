import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { checkAllowlist, sourceTreeRows } from './mini2-source.mjs';
import { squashSnapshotCommit } from '../devbox-run.mjs';

// This suite exercises sandbox-exec, TCP/DNS isolation and nested Darwin sandboxes.
const darwinSuites = new Set(['mini2-scenarios.mjs', 'device-kit-ios-interaction-scenarios.mjs']);
export const suiteTarget = name => darwinSuites.has(name) ? 'mini2' : 'devbox';

export function suiteParallelism(requested, location, env=process.env) {
  if (location !== 'mini2') return requested;
  if (!/^[1-9]\d*$/.test(env.MINI2_JOBS ?? '')) throw Error('mini2 suite requires admitted MINI2_JOBS');
  return Math.min(requested,Number(env.MINI2_JOBS));
}

export async function mini2SuiteSource(root, head, directory) {
  const run = (exe, args, options = {}) => {
    const result = spawnSync(exe, args, { cwd: root, maxBuffer: 32 * 2 ** 20, ...options });
    if (result.error || result.status !== 0) throw Error(`mini2 suite source preparation failed: ${exe} ${args[0]}`);
    return result.stdout;
  };
  // The unrelated devbox fixture embeds synthetic private-key blocks. Do not
  // weaken mini2's content gate or send that fixture to its unencrypted disk.
  const excluded = ['scripts/test/devbox-run-scenarios.mjs'];
  const rows = sourceTreeRows(run('git', ['ls-tree', '-rz', '--full-tree', head]).toString())
    .filter(row => !excluded.includes(row.name));
  const allowed = rows.map(row => row.name);
  checkAllowlist(allowed, rows, []);
  fs.mkdirSync(directory);
  const repo = path.join(directory, 'source'), archive = path.join(directory, 'source.tar');
  fs.mkdirSync(repo);
  fs.writeFileSync(archive, run('git', ['archive', '--format=tar', head, '--', '.',
    ...excluded.map(name => ':(exclude)' + name)]), { mode: 0o600 });
  run('tar', ['-xf', archive, '-C', repo]);
  const git = args => run('git', ['-C', repo, ...args]);
  git(['init', '--quiet']);
  git(['add', '--all']);
  const tree = git(['write-tree']).toString().trim();
  const ref = await squashSnapshotCommit(path.join(repo, '.git'), head, tree, undefined, 'suite-projection');
  git(['update-ref', 'HEAD', ref]);
  const allowlist = path.join(directory, 'allowlist.json');
  fs.writeFileSync(allowlist, JSON.stringify(allowed) + '\n', { mode: 0o600 });
  fs.writeFileSync(path.join(directory, 'projection.json'), JSON.stringify({ sourceHead: head, ref, excluded, files: allowed.length }) + '\n');
  // mini2-run still validates the exact list, contents, links and finished bundle,
  // and sends only a parentless snapshot, never machine-only state or history.
  return { repo, ref, allowlist };
}
