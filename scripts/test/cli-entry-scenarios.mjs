#!/usr/bin/env node
import '../lib/suite-direct-hint.mjs';
import '../lib/suite-entry.mjs';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { isMain } from '../lib/is-main.mjs';

const scripts = fileURLToPath(new URL('../', import.meta.url));
const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'cli-entry-'));
const unicode = path.join(temp, '入口');
const alias = path.join(unicode, "linked scripts' directory"), home = path.join(temp, 'home'), shared = path.join(temp, 'shared');
for (const dir of [unicode, home, shared]) fs.mkdirSync(dir);
fs.symlinkSync(scripts, alias, 'dir');
const env = Object.fromEntries(['PATH', 'SystemRoot', 'WINDIR', 'COMSPEC', 'PATHEXT']
  .filter(name => process.env[name] !== undefined).map(name => [name, process.env[name]]));
Object.assign(env, { HOME: home, TMPDIR: temp, TMP: temp, TEMP: temp, RULES_SHARED: shared, RES_DIR: shared,
  DEVBOX_CACHE_DIR: shared, LANG: 'C', LC_ALL: 'C', GIT_CONFIG_GLOBAL: os.devNull, GIT_CONFIG_NOSYSTEM: '1' });

// Each invocation stops at help or argument validation, before any normal work.
const cases = [
  ['status.mjs', 0, /usage: status\.mjs/],
  ['session-health.mjs', 0, /usage: session-health\.mjs/],
  ['board.mjs', 0, /usage: board\.mjs/],
  ['fleet-report.mjs', 0, /usage: fleet-report\.mjs/],
  ['user-queue.mjs', 0, /usage: user-queue\.mjs/],
  ['board/collect.mjs', 1, /usage: collect\.mjs/],
  ['board/serve.mjs', 0, /Usage: node scripts\/board\/serve\.mjs/],
  ['devbox-run.mjs', 0, /Usage: devbox-run\.mjs/],
  ['browser-identity.mjs', 0, /usage:.*browser-identity\.mjs/],
  ['devbox-host-migrate.mjs', 1, /unknown option|usage:/],
  ['devbox-slot-rows.mjs', 1, /usage: devbox-slot-rows\.mjs/],
  ['devbox-evict.mjs', 1, /usage: devbox-evict\.mjs/],
  ['devbox-export.mjs', 1, /Source export refused/],
  ['mini2-run.mjs', 0, /mini2-run\.mjs/],
  ['resident-check.mjs', 1, /unknown resident-check option/],
  ['resource-idle-hint.mjs', 2, /usage: node resource-idle-hint\.mjs/],
  ['resource-review.mjs', 2, /unknown option: --help/],
  ['resource-sample.mjs', 2, /unknown option: --help/, ['--read-only', '--help']],
  ['mask-logs.mjs', 2, /usage:.*mask-logs\.mjs/],
  ['find-mask-artifacts.mjs', 2, /usage: find-mask-artifacts\.mjs/],
  ['skill-autoupdate.mjs', 0, /usage: skill-autoupdate\.mjs/],
  ['res/device-host.mjs', 0, /usage: device-host\.mjs/],
  ['lib/masking-scope.mjs', 2, /usage: masking-scope\.mjs/],
  ['lib/run-with-masked-log.mjs', 2, /usage: run-with-masked-log\.mjs/],
  ['lib/devbox-transfer-check.mjs', 0, /Usage: node scripts\/lib\/devbox-transfer-check\.mjs/],
  ['lib/devbox-transfer-check.mjs', 1, /SCAN_UNAVAILABLE/, []],
];

function assertIdleImport(file, args = [], label = file) {
  const imported = spawnSync(process.execPath, ['--input-type=module', '-e',
    `await import(${JSON.stringify(pathToFileURL(path.join(scripts, file)).href)}); console.log('imported');`, ...args],
    { env, cwd: temp, encoding: 'utf8', timeout: 10000 });
  assert.equal(imported.error, undefined, label);
  assert.equal(imported.status, 0, `${label}: ${imported.stderr}`);
  assert.equal(imported.stdout, 'imported\n', `${label}: imports must not invoke the CLI`);
  assert.equal(imported.stderr, '', label);
}

try {
  const target = path.join(scripts, 'status.mjs'), entry = path.join(alias, 'status.mjs');
  assert.equal(isMain(pathToFileURL(target), entry), true);
  const fileAlias = path.join(temp, 'status-file.mjs'); fs.symlinkSync(target, fileAlias);
  assert.equal(isMain(pathToFileURL(target), fileAlias), true);
  const unrelated = path.join(unicode, 'status.mjs'); fs.writeFileSync(unrelated, '// unrelated file\n');
  assert.equal(isMain(pathToFileURL(unrelated), unrelated), true, 'file URLs must decode the non-ASCII path');
  assert.equal(isMain(pathToFileURL(target), unrelated), false, 'matching basenames must not invoke another module');
  assert.equal(isMain(pathToFileURL(target), ''), false);
  assert.equal(isMain(pathToFileURL(target), path.join(temp, 'missing')), false);
  assert.equal(isMain(pathToFileURL(target), path.join(unrelated, 'child')), false);

  const longEntry = path.join(temp, 'x'.repeat(300));
  const loop = path.join(temp, 'loop'); fs.symlinkSync('loop', loop);
  for (const [invalidEntry, code] of [[longEntry, 'ENAMETOOLONG'], [loop, 'ELOOP']]) {
    assert.throws(() => fs.realpathSync(invalidEntry), { code });
    assertIdleImport('status.mjs', [invalidEntry, '--help'], code);
    console.log(`PASS idle import with ${code} argv[1]`);
  }
  assertIdleImport('status.mjs', [JSON.stringify({ path: 'src/main.mjs' }), '--help'], 'JSON argv[1]');
  console.log('PASS idle import with JSON argv[1]');

  for (const [file, status, expected, args = ['--help']] of cases) {
    const result = spawnSync(process.execPath, [path.join(alias, file), ...args],
      { env, cwd: temp, encoding: 'utf8', timeout: 10000 });
    assert.equal(result.error, undefined, file);
    assert.equal(result.status, status, file);
    assert.match(result.stdout + result.stderr, expected, `${file}: its CLI entry must run through a directory alias`);
    assertIdleImport(file);
    console.log(`PASS symlinked CLI entry and idle import: ${file}`);
  }
  assert.deepEqual(fs.readdirSync(shared), [], 'help/usage paths must leave the scratch shared state untouched');
  console.log(`CLI entries: ${cases.length}/${cases.length} passed`);
} finally { fs.rmSync(temp, { recursive: true, force: true }); }
