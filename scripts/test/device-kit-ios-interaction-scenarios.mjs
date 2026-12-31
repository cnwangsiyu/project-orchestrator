import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { withDeviceFixture } from './fixtures/device-kit.mjs';
import { checkWdaListener } from './fixtures/wda-listener.mjs';

// The real USB-forward ownership check calls Darwin lsof; suiteTarget places this suite on mini2.
// The other device suites run on devboxes, where fixtures/linux-wda answers that check.
checkWdaListener();
withDeviceFixture(({ app, bundle, dir, env, update, register, lease, registryPath, pass, blocked, calls, packageDir, project, task }) => {
  // Use the scratch-registry controller path on either Mac. No physical host or transport is selected.
  const hostStub = path.join(dir, 'fixture-controller.cjs');
  fs.writeFileSync(hostStub, `if (process.argv[1]?.endsWith('/scripts/device.mjs') && process.env.RES_DIR === ${JSON.stringify(dir)}) require('node:os').hostname = () => 'fixture.invalid';`);
  env.NODE_OPTIONS = `--require ${JSON.stringify(hostStub)}`;
  const id = 'iphone11', runner = 'org.example.fixture.wda';
  const base = [...app, '--wda-session', 'FWDA'];
  const run = (verb, ...args) => pass(verb, id, ...base, ...args);
  const xml = text => `<AppiumAUT><XCUIElementTypeApplication width="414" height="896"><XCUIElementTypeWindow name="main-window" visible="true" width="414" height="896">
    <XCUIElementTypeTextField name="field" label="Input" visible="true" x="20" y="40" width="100" height="30"/>
    <XCUIElementTypeButton name="start" label="Start" visible="true" x="20" y="120" width="100" height="40"/>
    <XCUIElementTypeSecureTextField value="private-fixture"/>
    ${text && `<XCUIElementTypeStaticText label="${text}" visible="true" x="20" y="300" width="100" height="30"/>`}
    </XCUIElementTypeWindow></XCUIElementTypeApplication></AppiumAUT>`;
  register(id); lease(id);
  const registry = JSON.parse(fs.readFileSync(registryPath));
  registry.devices[id][runner] = { project, task, name: 'Fixture WDA', version: '1.0/1', at: 1 };
  fs.writeFileSync(registryPath, JSON.stringify(registry));
  update({ wdaTap: true, wdaBundle: runner, wdaName: 'field', wdaLabel: 'Input', wdaRunnerPid: 201, iosPID: 200,
    locked: false, awake: true, interactionXml: xml('') });
  const shot = run('snapshot', '--out', path.join(dir, 'snapshot.png'));
  assert.deepEqual(shot.focus, { bundle, window: 'main-window' }); assert.ok(fs.existsSync(shot.screenshot));
  assert.equal(shot.hierarchy[2].parent, 1); assert.ok(!JSON.stringify(shot.hierarchy).includes('private-fixture'));
  assert.deepEqual(run('swipe', '--from', 'id:start', '--to', '100,400').points, [[70,140], [100,400]]);
  run('long-press', '--at', 'desc:Start', '--duration', '800'); run('drag', '--from', '100,400', '--to', 'text:Start');
  const traces = calls().filter(r => r.tool === 'wda' && r.args[1] === '/actions');
  assert.deepEqual(traces.map(t => t.body.actions[0].actions.map(e => e.type)), [
    ['pointerMove', 'pointerDown', 'pointerMove', 'pointerUp'], ['pointerMove', 'pointerDown', 'pause', 'pointerUp'],
    ['pointerMove', 'pointerDown', 'pause', 'pointerMove', 'pointerUp']]);
  update({ afterSwipeXml: xml('Finish') });
  assert.equal(run('scroll-until-visible', '--selector', 'text:Finish').swipes, 1);
  assert.equal(run('wait-for', '--selector', 'text:Finish:2').visible, true);
  assert.equal(run('assert-visible', '--selector', 'id:field').visible, true);
  assert.equal(run('assert-text', '--value', 'Finish').visible, true);
  assert.equal(run('text', '--selector', 'id:field', '--value', '你好').textSent, true);
  assert.equal(run('clear', '--selector', 'desc:Input').cleared, true);
  assert.ok(calls().some(r => r.args[1] === '/element/approved-control/value' && r.body?.value.join('') === '你好'));
  blocked('USAGE', 'press', id, ...base, '--key', 'back');
  // Home must be proven: refuse when it had no effect, or when the active app could not change.
  update({ wdaHomeIgnored: true });
  blocked('KEYEVENT_UNVERIFIED', 'press', id, ...base, '--key', 'home');
  update({ wdaHomeIgnored: false });
  for (const key of ['enter', 'home']) assert.equal(run('press', '--key', key).foreground, key !== 'home');
  update({ wdaForeground: bundle });
  const failed = JSON.parse(blocked('WAIT_TIMEOUT', 'wait-for', id, ...base, '--selector', 'text:Missing:1').stdout);
  assert.ok(fs.existsSync(failed.details.screenshot));
  update({ wdaAlert: 'Ordinary alert' }); const before = calls().length;
  blocked('ALERT_PRESENT', 'long-press', id, ...base, '--at', '150,200');
  assert.ok(!calls().slice(before).some(row => row.args.includes('/actions'))); update({ wdaAlert: false });
  fs.rmSync(path.join(dir, `locks/${id}.d`), { recursive: true });
  const input = ['--bundle', bundle, '--artifact', packageDir, '--wda-session', 'FWDA'];
  const one = pass('run-test', id, ...input, '--wait-for', 'text:Finish:2', '--assert-visible', 'id:start', '--assert-text', 'Start');
  assert.deepEqual(one.completed.slice(-3).map(s => s.action), ['wait-for', 'assert-visible', 'assert-text']);
  const err = JSON.parse(blocked('ASSERT_FAILED', 'run-test', id, ...input, '--assert-visible', 'id:missing', '--terminate').stdout);
  assert.equal(err.details.leaseReturned, true); assert.equal(err.details.step, 'assert-visible'); assert.ok(fs.existsSync(err.details.evidence.screenshot));

  // The iPhone 8 protects .perf bundles from package operations, not owned UI reads.
  const legacy = 'iphone8';
  register(legacy); lease(legacy);
  const legacyRegistry = JSON.parse(fs.readFileSync(registryPath));
  legacyRegistry.devices[legacy][runner] = registry.devices[id][runner];
  fs.writeFileSync(registryPath, JSON.stringify(legacyRegistry));
  update({ wdaLegacy: true, wdaWidth: 375, wdaHeight: 667, wdaForeground: bundle,
    wdaForegroundPid: 120, legacyPID: 120 });
  assert.equal(pass('assert-visible', legacy, ...base, '--selector', 'id:start').visible, true);
  blocked('FRESH_CONTAINER_FORBIDDEN', 'install', legacy, ...app, '--artifact', packageDir, '--fresh-container');
}, { bundle: 'com.example.perf.fixture' });
