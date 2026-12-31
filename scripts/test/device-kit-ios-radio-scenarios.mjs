import '../lib/suite-direct-hint.mjs';
import '../lib/suite-entry.mjs';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { radioJournal } from '../res/device-radio.mjs';
import { withDeviceFixture } from './fixtures/device-kit.mjs';

withDeviceFixture(({ res, dir, env, context, project, task, read: phone, update, lease, pass, blocked, register }) => {
  const status = () => {
    const result = spawnSync(res, ['status', 'iphone11'], { cwd: dir, env, encoding: 'utf8', timeout: 90_000 });
    assert.equal(result.status, 0, result.stderr);
    return result.stderr.split('\n').filter(line => line.includes('radio restore pending'));
  };
  lease('iphone11');
  register('iphone11');
  const runner = 'com.example.RadioWDA.xctrunner';
  const registry = path.join(dir, 'device-apps.json');
  const apps = JSON.parse(fs.readFileSync(registry));
  apps.devices.iphone11[runner] = { project: 'other', task, name: 'Fixture WDA', version: '1.0/1', at: 1 };
  fs.writeFileSync(registry, JSON.stringify(apps));
  update({ wdaBundle: runner, wdaRunnerPid: 201, awake: true, locked: false,
    connectedWifiLabel: 'Fixture Saved Network', settingsSlide: true, settingsTreeMs: 4500 });
  const wda = ['--wda-bundle', runner, '--wda-name', 'Fixture WDA', '--wda-session', 'FWDA'];
  let count = 0;
  const read = changes => {
    update({ controlCenter: false, controlCenterEdited: false, settingsPage: 'root', settingsNeverSettles: false,
      controlCenterTreeFails: false, controlCenterTreeMs: 0, controlCenterStuck: false, wifiBars: null, wifiBarsHidden: false, ...changes });
    const before = phone();
    const result = pass('safe-state', 'iphone11', '--snapshot', path.join(dir, `radios-${++count}.json`), ...wda);
    const after = phone();
    assert.deepEqual([after.airplane, after.wifi, after.bluetooth], [before.airplane, before.wifi, before.bluetooth], 'a readback changes no radio');
    assert.equal(!!after.controlCenterEdited, false, 'Control Centre layout is never edited');
    return { ...result, controlCenterLeftOpen: after.controlCenter };
  };
  const closed = result => {
    assert.equal(result.controlCenterLeftOpen, false);
    assert.deepEqual([result.wdaReadback.controlCenter, result.wdaReadback.leftOn], ['closed', phone().homeIgnored ? 'UNVERIFIED' : 'home']);
    return result;
  };

  // The switch is hidden while its page slides in: wait for it, then read it.
  for (const settingsPage of ['root', 'wifi', 'bluetooth', 'deep', 'scrolled']) {
    const result = closed(read({ settingsPage, controlCenter: settingsPage !== 'root' }));
    assert.deepEqual([result.fields.airplane, result.fields.wifi, result.fields.bluetooth, result.fields.volume], [false, true, true, 0], settingsPage);
    assert.equal(result.wdaReadback.wifi, 'settings-switch');
  }
  assert.equal(closed(read({ wifi: false, homeIgnored: true })).fields.wifi, false);
  update({ wifi: true, homeIgnored: false });

  // Control Centre is closed after a slow tree, a failed tree, and reported when it stays open.
  assert.equal(closed(read({ controlCenterTreeMs: 4500 })).fields.volume, 0);
  const failedTree = closed(read({ controlCenterTreeFails: true }));
  assert.deepEqual([failedTree.fields.wifi, failedTree.fields.volume], [true, 'UNVERIFIED']);
  const stuck = read({ controlCenterStuck: true, controlCenter: true });
  assert.equal(stuck.wdaReadback.controlCenter, 'UNVERIFIED');
  assert.equal(stuck.fields.wifi, 'UNVERIFIED');

  // Only visible status bar bars may stand in for an unreadable switch.
  const hidden = { settingsNeverSettles: true };
  const unread = closed(read(hidden));
  assert.equal(unread.fields.wifi, 'UNVERIFIED');
  assert.equal(unread.wdaReadback.wifi, undefined);
  assert.equal(closed(read({ ...hidden, wifiBars: '0 of 3 Wi-Fi bars' })).fields.wifi, 'UNVERIFIED');
  assert.equal(closed(read({ ...hidden, wifiBars: '2 of 3 Wi-Fi bars', wifiBarsHidden: true })).fields.wifi, 'UNVERIFIED');
  const bars = closed(read({ ...hidden, wifiBars: '2 of 3 Wi-Fi bars' }));
  assert.deepEqual([bars.fields.wifi, bars.wdaReadback.wifi], [true, 'status-bar']);
  assert.ok(!JSON.stringify(bars).includes('Fixture Saved Network'));

  // Failed restores keep one open entry, and one normal read settles it.
  update({ ...hidden, wifiBars: null, controlCenter: false });
  const snapshot = path.join(dir, `radios-${count}.json`);
  for (let i = 0; i < 2; i++) blocked('RADIO_UNVERIFIED', 'safe-state', 'iphone11', '--restore', snapshot, ...wda);
  assert.equal(status().length, 1);
  assert.match(status()[0], /restore Wi-Fi=ON$/);
  assert.equal(closed(read({})).fields.wifi, true);
  assert.deepEqual(status(), []);

  // The journal itself: replacement keeps the first original and only touches its own task and fields.
  const intent = (change, taskId, plannedRestore) => journal(taskId).append({ event: 'radio-change-intent', change, reason: 'fixture',
    plannedRestore, target: {} });
  const root = fs.mkdtempSync(path.join(dir, 'journal-'));
  const journal = (taskId, owner = project) => radioJournal(root, 'iphone11', { project: owner, task: taskId });
  const open = () => journal('A').state().pending.map(row => [row.change, row.task, row.plannedRestore]);
  intent('a1', 'A', { bluetooth: false, airplane: false });
  const [{ at: first }] = journal('A').state().pending;
  intent('b1', 'B', { bluetooth: true });
  intent('a2', 'A', { bluetooth: true });
  intent('a3', 'A', { bluetooth: 'UNVERIFIED' });
  assert.deepEqual(open(), [['a1', 'A', { airplane: false }], ['b1', 'B', { bluetooth: true }], ['a3', 'A', { bluetooth: false }]]);
  const merged = journal('A').state().pending.at(-1);
  assert.deepEqual([merged.since, merged.replaced], [first, 2]);
  journal('A').observe({ bluetooth: true }, 'approved-wda', new Date().toISOString());
  assert.deepEqual(open().map(row => row[0]), ['a1', 'a3'], 'the later, changed value does not settle the original');
  journal('A').observe({ airplane: false, bluetooth: false }, 'approved-wda', new Date().toISOString());
  assert.deepEqual(open(), []);
});
