import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { withDeviceFixture } from './fixtures/device-kit.mjs';

withDeviceFixture(({ setupAndroid, update, app, apk, bin, dir, env, pass, blocked, calls, bundle, register, read }) => {
  setupAndroid();
  const xml = (value = '', end = '') => `<hierarchy><node package="${bundle}" bounds="[0,0][400,700]">
    <node package="${bundle}" class="android.widget.EditText" resource-id="field" focused="true" enabled="true" bounds="[40,40][160,100]" text="${value}"/>
    <node package="${bundle}" resource-id="start" content-desc="Start" text="Start" bounds="[40,130][160,190]"/>
    <node package="${bundle}" password="true" text="private-fixture" bounds="[20,200][200,240]"/>
    ${end && `<node package="${bundle}" text="${end}" bounds="[30,300][200,340]"/>`}</node></hierarchy>`;
  const run = (verb, ...args) => pass(verb, 's21', ...app, ...args);
  update({ uiXml: xml() });
  const shot = run('snapshot', '--out', path.join(dir, 'snapshot.png'));
  assert.deepEqual(shot.focus, { bundle, window: 'f00' }); assert.ok(fs.existsSync(shot.screenshot));
  assert.equal(shot.hierarchy[2].parent, 0); assert.ok(!JSON.stringify(shot.hierarchy).includes('private-fixture'));
  assert.deepEqual(run('swipe', '--from', 'desc:Start', '--to', '90,300').points, [[100,160], [90,300]]);
  assert.deepEqual(run('long-press', '--at', 'id:start').points, [[100,160], [100,160]]);
  run('drag', '--from', '90,300', '--to', 'text:Start');
  assert.ok(calls().some(row => row.args[3]?.startsWith("'input' 'draganddrop' '90' '300' '100' '160'")));
  update({ afterSwipeXml: xml('', 'Finish') });
  assert.equal(run('scroll-until-visible', '--selector', 'text:Finish').swipes, 1);
  assert.equal(run('assert-visible', '--selector', 'desc:Start').visible, true);
  assert.equal(run('wait-for', '--selector', 'text:Finish:1').visible, true);
  assert.equal(run('assert-text', '--value', 'Finish').visible, true);
  update({ uiXmlAfterText: xml('hello'), uiXmlAfterClear: xml() });
  assert.equal(run('text', '--selector', 'id:field', '--value', 'hello').textSent, true);
  assert.equal(run('clear', '--selector', 'id:field').cleared, true);
  // Mock the SDK and the stock test runner, but exercise the real shell pipeline, quoting and cleanup.
  const executable = (file, source) => fs.writeFileSync(file, '#!/bin/sh\nset -eu\n' + source, { mode: 0o700 });
  executable(path.join(env.RES_ANDROID_JAVA_HOME, 'bin/javac'), 'd=${6}; mkdir -p "$d/org/example/resdevice"; touch "$d/org/example/resdevice/DeviceFieldText.class"');
  executable(path.join(env.ANDROID_SDK_ROOT, 'build-tools/34.0.0/d8'), 'printf "PK\\003\\004test" > "$6"');
  executable(path.join(bin, 'uiautomator'), `test "$1" = runtest; test -f "$2"; test "$9" = -e; test "\${12}" = -e; test "\${15}" = -e; test "\${17}" = x${Buffer.from('你好').toString('base64')}; printf 'OK (1 test)\\n'`);
  const sdk = path.join(env.ANDROID_SDK_ROOT, 'platforms/android-34');
  fs.mkdirSync(path.join(sdk, 'optional'), { recursive: true });
  for (const file of ['optional/android.test.base.jar', 'uiautomator.jar']) fs.writeFileSync(path.join(sdk, file), '');
  assert.equal(run('text', '--selector', 'id:field', '--value', '你好').textSent, true);
  assert.deepEqual(fs.readdirSync(path.join(dir, 'device-tmp')), []);
  executable(path.join(bin, 'uiautomator'), 'exit 1');
  blocked('TEXT_UNVERIFIED', 'text', 's21', ...app, '--selector', 'id:field', '--value', '你好');
  assert.deepEqual(fs.readdirSync(path.join(dir, 'device-tmp')), []);
  for (const key of ['enter', 'back', 'home']) assert.equal(run('press', '--key', key).foreground, key !== 'home');
  update({ background: false });
  const failure = JSON.parse(blocked('WAIT_TIMEOUT', 'wait-for', 's21', ...app, '--selector', 'text:Missing:1').stdout);
  assert.ok(fs.existsSync(failure.details.screenshot));
  register('s21', 'another-project', '2.0/2'); blocked('WRONG_OWNER', 'snapshot', 's21', ...app);
  register('s21', 'fixture', '2.0/2');
  const before = calls().length;
  env.FIXTURE_BUNDLE = 'com.ss.android.ugc.trill';
  blocked('PROTECTED_APP', 'swipe', 's21', '--bundle', env.FIXTURE_BUNDLE, '--name', 'TikTok', '--from', '30,30', '--to', '60,60');
  assert.ok(!calls().slice(before).some(row => row.args[3]?.startsWith("'input'"))); env.FIXTURE_BUNDLE = bundle;
  fs.rmSync(path.join(dir, 'locks/s21.d'), { recursive: true });
  const input = ['--bundle', bundle, '--artifact', apk];
  const one = pass('run-test', 's21', ...input, '--wait-for', 'id:start:2', '--assert-visible', 'desc:Start', '--assert-text', 'Start');
  assert.deepEqual(one.completed.slice(-3).map(s => s.action), ['wait-for', 'assert-visible', 'assert-text']);
  const failed = JSON.parse(blocked('ASSERT_FAILED', 'run-test', 's21', ...input, '--assert-text', 'Missing', '--terminate').stdout);
  assert.equal(failed.details.step, 'assert-text'); assert.ok(fs.existsSync(failed.details.evidence.screenshot));
  assert.equal(failed.details.leaseReturned, true); assert.ok(read().androidPID);
});
