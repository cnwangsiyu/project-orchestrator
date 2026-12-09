#!/usr/bin/env node
import '../lib/suite-direct-hint.mjs';
import '../lib/suite-entry.mjs';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { vakInstallPython } from '../lib/devbox-vak-install.mjs';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'devbox-vak-install-'));
const installed = 'node_modules/@lynx-video/render-host';
const stamp = '.data/devbox-verify/install.sha';
const target = {
  version: '1.0.0', resolved: 'file:services/render/vendor/lynx-video-render-host-1.0.0.tgz', integrity: 'sha512-fixture',
};
const lock = entry => ({ packages: entry ? { [installed]: entry } : {} });
const invoke = ws => {
  const run = spawnSync('python3', ['-c', 'import json,pathlib,sys\n'+vakInstallPython+'\nvalidate_vak_install(sys.argv[1])', ws], { encoding: 'utf8' });
  assert.equal(run.status, 0, run.stderr);
  return run.stdout;
};
function fixture(name, { source = target, hidden = target, manifest = { platform: 'linux' }, warm = true } = {}) {
  const ws = path.join(tmp, name);
  const put = (file, value) => {
    const dest = path.join(ws, file);
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    fs.writeFileSync(dest, JSON.stringify(value));
  };
  put('package-lock.json', lock(source));
  put('node_modules/.package-lock.json', lock(hidden));
  put('.data/devbox-verify/engine-js.sha', 'keep');
  if (warm) put(stamp, 'matching-project-stamp');
  if (manifest !== null) {
    put(`${installed}/package.json`, { version: target.version });
    put(`${installed}/compatibility.json`, manifest);
  }
  return { ws, put, exists: name => fs.existsSync(path.join(ws, name)) };
}

try {
  for (const [name, options] of [
    ['other-ref', { hidden: null, manifest: null }],
    ['partial-install', { manifest: null }],
    ['empty-manifest', { manifest: {} }],
    ['wrong-vendor-bytes', { hidden: { ...target, integrity: 'sha512-older' } }],
  ]) {
    const f = fixture(name, options);
    assert.match(invoke(f.ws), /invalidated VAK install stamp/);
    assert.equal(f.exists(stamp), false);
    assert.ok(f.exists('node_modules/.package-lock.json'), 'only the project stamp is dropped');
    assert.ok(f.exists('.data/devbox-verify/engine-js.sha'), 'unrelated cache markers are untouched');
    assert.equal(invoke(f.ws), '', 'already-cold install is left to the verifier');
    f.put('node_modules/.package-lock.json', lock(target));
    f.put(`${installed}/package.json`, { version: target.version });
    f.put(`${installed}/compatibility.json`, { platform: 'linux' });
    f.put(stamp, 'matching-project-stamp');
    assert.equal(invoke(f.ws), '', 'healthy post-install cache is reusable');
    assert.ok(f.exists(stamp));
  }

  const old = fixture('older-source', { source: null, hidden: null, manifest: null });
  assert.equal(invoke(old.ws), '');
  assert.ok(old.exists(stamp));
  const different = fixture('registry-source', { source: { ...target, resolved: 'https://example.invalid/render-host.tgz' }, manifest: null });
  assert.equal(invoke(different.ws), '');
  assert.ok(different.exists(stamp));

  const outside = fixture('outside', { hidden: null, manifest: null });
  const unsafe = fixture('linked-data', { warm: false, hidden: null, manifest: null });
  fs.renameSync(path.join(unsafe.ws, '.data'), path.join(unsafe.ws, 'unused'));
  fs.symlinkSync(path.join(outside.ws, '.data'), path.join(unsafe.ws, '.data'));
  assert.equal(invoke(unsafe.ws), '');
  assert.ok(outside.exists(stamp));
  const shared = fixture('linked-modules', { hidden: null, manifest: null });
  fs.renameSync(path.join(shared.ws, 'node_modules'), path.join(shared.ws, 'unused'));
  fs.symlinkSync(path.join(outside.ws, 'node_modules'), path.join(shared.ws, 'node_modules'));
  assert.equal(invoke(shared.ws), '');
  assert.ok(shared.exists(stamp), 'do not request a clean install through a linked tree');
  console.log('PASS stale and partial VAK installs are invalidated without touching healthy or external caches');
} finally {
  fs.rmSync(tmp, { recursive: true, force: true });
}
