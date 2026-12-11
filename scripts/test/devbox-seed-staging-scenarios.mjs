#!/usr/bin/env node
import '../lib/suite-direct-hint.mjs';
import '../lib/suite-entry.mjs';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execute, prepareSeeds } from '../devbox-run.mjs';

const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'devbox-seed-staging-'));
try {
  Object.assign(process.env, {
    DEVBOX_CACHE_DIR: path.join(temp, 'cache'), GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: os.devNull,
    // Exercise Git's large-file pack path without writing a half-gigabyte fixture.
    GIT_CONFIG_COUNT: '1', GIT_CONFIG_KEY_0: 'core.bigFileThreshold', GIT_CONFIG_VALUE_0: '1m',
  });
  const inputFor = (name, bytes) => {
    const seed = path.join(temp, `${name}.zip`);
    fs.writeFileSync(seed, bytes);
    return { name, seed, hash: createHash('sha256').update(bytes).digest('hex'), sizeGiB: 20 };
  };
  const payload = randomBytes(32 * 1024 ** 2);
  payload[0] = 0; // Guarantee classification as binary.
  const input = inputFor('package', payload);
  const snapshot = path.join(temp, 'seed-package');
  const git = (...args) => execFileSync('git', ['-C', snapshot, ...args], { encoding: 'utf8' }).trim();
  let addMs;
  await prepareSeeds({ repo: temp, inputs: [input] }, temp, undefined, async (file, args, options) => {
    if (!args.includes('add')) return execute(file, args, options);
    assert.equal(options.timeout, 65_000, 'staging budget uses measured bytes, not the declared size');
    for (const setting of ['core.compression', 'pack.compression', 'core.looseCompression']) {
      assert.ok(args.includes(`${setting}=0`), `${setting} must be disabled for staging`);
    }
    const started = performance.now();
    const result = await execute(file, args, options);
    addMs = performance.now() - started;
    return result;
  });
  assert.ok(addMs < 15_000, `32 MiB seed staged too slowly (${addMs} ms)`);
  const oid = git('hash-object', '--no-filters', input.seed);
  assert.equal(git('rev-parse', 'HEAD:content'), oid, 'staging must preserve the Git blob ID');
  const index = fs.readdirSync(path.join(snapshot, '.git/objects/pack')).find(name => name.endsWith('.idx'));
  assert.ok(index, 'fixture reached the bulk pack path');
  const packed = git('verify-pack', '-v', path.join(snapshot, '.git/objects/pack', index))
    .split('\n').find(line => line.startsWith(`${oid} `));
  assert.deepEqual(packed?.split(/\s+/).slice(0, 3), [oid, 'blob', String(payload.length)]);
  assert.equal(input.archiveHash, input.hash);
  assert.ok(input.seedBytes >= payload.length);
  console.log(`PASS ${payload.length} incompressible bytes staged in ${Math.round(addMs)} ms with the same packed blob ID`);

  const empty = inputFor('stalled', Buffer.alloc(0));
  await assert.rejects(prepareSeeds({ repo: temp, inputs: [empty] }, temp, undefined, (file, args, options) => {
    if (!args.includes('add')) return execute(file, args, options);
    assert.equal(options.timeout, 60_000, 'an empty seed gets only the base timeout');
    return execute(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { ...options, timeout: 50 });
  }), { code: 124, message: /seed snapshot for stalled: git add \(timed out after 60s\) failed \(124\)/ });
  assert.ok(!fs.existsSync(path.join(temp, 'seed-stalled.tar')), 'a timed-out snapshot must not be archived');
  console.log('PASS timed-out seed staging names the input and git subcommand');
} finally {
  fs.rmSync(temp, { recursive: true, force: true });
}
