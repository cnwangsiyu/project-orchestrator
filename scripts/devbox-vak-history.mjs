#!/usr/bin/env node
// Recreate the historical Git input of an existing VAK verification plan.
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const oid = /^[a-f0-9]{40}$/;
const maxPackBytes = 4 * 1024 * 1024;
const sourcePath = /^(?:apps\/app-ui\/src|packages\/agent-core\/src)(?:\/[A-Za-z0-9_-]+)*\/[A-Za-z0-9_-]+\.tsx?$/;

export function rebuildVakHistory(repo, plan, destination) {
  const { gitFixtures, gitArchive } = plan;
  if (!/^[a-f0-9]{64}$/.test(gitArchive?.hash || '') || !Number.isInteger(gitArchive.bytes)
      || gitArchive.bytes <= 0 || gitArchive.bytes > maxPackBytes || !Array.isArray(gitFixtures)
      || !gitFixtures.length || gitFixtures.length > 16 || gitFixtures.some(item =>
        typeof item?.commit !== 'string' || !oid.test(item.commit) || typeof item.source !== 'string'
        || item.source.length > 200 || !sourcePath.test(item.source))) throw Error('invalid VAK historical Git plan');

  const deadline = Date.now() + 30_000;
  const git = (args, input) => {
    const timeout = deadline - Date.now();
    if (timeout <= 0) throw Error('VAK historical Git rebuild timed out');
    const result = spawnSync('git', ['--no-replace-objects', '-C', repo, ...args], {
      input, timeout, maxBuffer: maxPackBytes, env: { ...process.env, GIT_NO_LAZY_FETCH: '1' },
    });
    if (result.status !== 0) throw Error(`VAK historical Git ${args[0]} failed (${result.error?.code || result.status}); use a checkout containing the exact plan commits and fixture objects`);
    return result.stdout;
  };
  const specs = new Set();
  for (const { commit, source } of gitFixtures) {
    specs.add(`${commit}^{commit}`);
    specs.add(`${commit}^{tree}`);
    const parts = source.split('/');
    for (let i = 1; i <= parts.length; i++) specs.add(`${commit}:${parts.slice(0, i).join('/')}`);
  }
  // Batch resolution both checks the objects exist and avoids incorporating
  // parents, sibling blobs, refs, or a newly advanced origin/main in the pack.
  const lines = git(['cat-file', '--batch-check=%(objectname) %(objecttype) %(objectsize)'], [...specs].join('\n') + '\n')
    .toString('ascii').trimEnd().split('\n');
  const objects = new Set();
  let bytes = 0;
  if (lines.length !== specs.size) throw Error('incomplete VAK historical Git object resolution');
  for (const line of lines) {
    const object = /^([a-f0-9]{40}) (?:commit|tree|blob) (\d+)$/.exec(line);
    if (!object) throw Error('VAK historical Git object missing or invalid; use a checkout containing the exact plan commits and fixture objects');
    if (!objects.has(object[1])) bytes += Number(object[2]);
    objects.add(object[1]);
  }
  if (bytes > maxPackBytes) throw Error('VAK historical Git objects exceed the rebuild size limit');
  const pack = git(['pack-objects', '--stdout'], [...objects].sort().join('\n') + '\n');
  if (pack.length !== gitArchive.bytes || createHash('sha256').update(pack).digest('hex') !== gitArchive.hash)
    throw Error('rebuilt VAK historical Git pack does not match the plan SHA-256/size; use the original verified archive or regenerate the verification plan');
  const seed = path.resolve(destination);
  fs.writeFileSync(seed, pack, { flag: 'wx', mode: 0o600 });
  return { name: 'vak-historical-git', hash: gitArchive.hash, rebuildable: true, cost: '1s', size: pack.length / 2**30, seed };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const [repo, plan, destination, ...extra] = process.argv.slice(2);
  try {
    if (!destination || extra.length) throw Error('usage: node scripts/devbox-vak-history.mjs VAK_REPO PLAN.json NEW_PACK > inputs.json');
    console.log(JSON.stringify([rebuildVakHistory(repo, JSON.parse(fs.readFileSync(plan, 'utf8')), destination)]));
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
