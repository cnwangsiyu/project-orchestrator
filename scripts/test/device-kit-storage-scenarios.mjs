import assert from 'node:assert/strict';
import { withDeviceFixture } from './fixtures/device-kit.mjs';

withDeviceFixture(({ bundle, project, app, pass, blocked, register, lease, setupAndroid, update, calls, apk, packageDir }) => {
  setupAndroid();
  update({ locked: false, awake: true, splitApk: true, coreVersion: '1.0/1' });
  register('iphone11'); lease('iphone11');
  for (const id of ['s21', 'iphone11']) {
    for (const verb of ['info', 'preflight']) assert.deepEqual(pass(verb, id).storage, { freeBytes: 2**33, totalBytes: 2**36 });
    const rows = pass('apps', id, '--by-size').apps;
    assert.deepEqual(rows.find(row => row.bundle === bundle), { project, bundle, sizeBytes: id === 's21' ? 150 : 120 });
    if (id === 'iphone11') assert.deepEqual(rows[0], { project: null, bundle: 'org.example.large', sizeBytes: 1000 });
  }
  update({ freeBytes: 0, splitApk: false });
  for (const id of ['iphone11', 's21']) {
    const before = calls().length;
    const got = blocked('INSUFFICIENT_STORAGE', 'install', id, ...app, '--artifact', id === 's21' ? apk : packageDir);
    assert.match(got.stderr, /INSUFFICIENT_STORAGE needed=\d+ free=0/);
    assert.equal(JSON.parse(got.stdout).details.next, `res device apps ${id} --by-size`);
    assert.ok(!calls().slice(before).some(row => row.args.some(arg => ['install', 'terminate', 'uninstall'].includes(arg))));
  }
});
