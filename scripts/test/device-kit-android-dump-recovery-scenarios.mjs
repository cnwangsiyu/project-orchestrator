import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { withDeviceFixture } from './fixtures/device-kit.mjs';

withDeviceFixture(({ dir, project, task, bundle, setupAndroid, update, read, calls, pass, blocked, wakeKey, dismissKeyguard }) => {
  setupAndroid();
  const evidence = path.join(dir, '.claude/orchestrator', project, 'tasks', task);
  fs.mkdirSync(evidence, { recursive: true });
  const args = verb => [verb, 's21', '--bundle', bundle, ...(verb === 'ui-dump' ? ['--task-dir', evidence] : [])];
  let serial = 0;
  const output = verb => path.join(evidence, `${++serial}.${verb === 'ui-dump' ? 'xml' : 'png'}`);
  const run = verb => pass(...args(verb), '--out', output(verb));
  const deny = (kind, verb) => {
    const out = output(verb), details = JSON.parse(blocked(kind, ...args(verb), '--out', out).stdout).details;
    assert.ok(!fs.existsSync(out)); return details;
  };
  const uiXml = `<hierarchy><node package="${bundle}" class="android.webkit.WebView" bounds="[0,0][400,700]"/></hierarchy>`;
  const activityView = `TASK ${bundle} id=42 userId=0
  ACTIVITY ${bundle}/.FixtureActivity f03 pid=330
    Local Activity state:
    View Hierarchy:
      DecorView@4bd00[FixtureActivity]
        android.widget.FrameLayout{abc V.E...... ........ 0,0-400,700 #1020002 android:id/content}
          android.webkit.WebView{b01 VFED..... ........ 0,0-400,700}
    Looper:
      unrelated activity diagnostic text
TASK other.app id=43 userId=0
  ACTIVITY other.app/.Foreign a1 pid=400
    View Hierarchy:
      foreign.Hidden{abc V.... 0,0-1,1}`;
  const dumpCalls = rows => rows.map(r => r.args.at(-1)).filter(a => a.startsWith('uiautomator dump') || a.startsWith('dumpsys activity '));
  const normal = 'uiautomator dump /dev/tty', compressed = 'uiautomator dump --compressed /dev/tty',
    native = `dumpsys activity '${bundle}/.FixtureActivity'`;
  for (const verb of ['ui-dump', 'snapshot']) {
    update({ uiXml, activityView, awake: false, locked: true, androidSecure: false, framePeriodMs: 16, unimportantFrames: false });
    const before = calls().length;
    const result = run(verb), recent = calls().slice(before);
    assert.deepEqual(result.screenReadiness.actions, ['KEYCODE_WAKEUP', 'dismiss-keyguard']);
    assert.deepEqual(dumpCalls(recent), [normal, compressed, native]);
    assert.ok(read().animationFrame >= 1250);
    assert.equal(result.hierarchyInfo.source, 'activity-view'); assert.equal(result.hierarchyInfo.degraded, true);
    assert.equal(result.hierarchyInfo.reason, 'WEBVIEW_OPAQUE'); assert.match(result.hierarchyInfo.next, /coordinate/);
    const body = verb === 'snapshot' ? JSON.stringify(result.hierarchy) : fs.readFileSync(result.out, 'utf8');
    assert.match(body, /android.webkit.WebView/); assert.doesNotMatch(body, /foreign.Hidden|diagnostic text/);
    if (verb === 'snapshot') {
      assert.equal(result.hierarchy[2].parent, 1); assert.equal(result.hierarchy[2].bounds, null);
      assert.ok(fs.existsSync(result.screenshot));
    }
    update({ awake: false, locked: true, androidSecure: true });
    const start = calls().length;
    assert.equal(deny('KEYGUARD', verb).screenStatus, 'SCREEN_LOCKED_SECURE');
    assert.ok(!calls().slice(start).some(row => wakeKey(row) || dismissKeyguard(row) || dumpCalls([row]).length));
  }
  update({ awake: true, locked: false, androidSecure: false, unimportantFrames: true });
  const before = calls().length;
  const compact = run('ui-dump');
  assert.deepEqual(dumpCalls(calls().slice(before)), [normal, compressed]);
  assert.equal(compact.hierarchyInfo.source, 'uiautomator-compressed'); assert.equal(compact.hierarchyInfo.reason, 'WEBVIEW_OPAQUE');
  update({ framePeriodMs: 0 });
  assert.equal(run('snapshot').hierarchyInfo.reason, 'WEBVIEW_OPAQUE');
  update({ framePeriodMs: 16, unimportantFrames: false, activityView: activityView.replace('android.webkit.WebView', 'android.widget.TextView') });
  assert.equal(run('snapshot').hierarchyInfo.reason, 'NOT_IDLE');
  update({ activityView: activityView.replace('userId=0', 'userId=10') });
  deny('NOT_IDLE', 'ui-dump');
  update({ activityView, activityViewChangesFocus: true });
  deny('FOREIGN_FOCUS', 'ui-dump');
});

withDeviceFixture(({ dir, bundle, setupAndroid, update, calls, command, blocked, isInput }) => {
  setupAndroid();
  update({ uiXml: `<hierarchy><node package="${bundle}" bounds="[0,0][400,700]">
    <node package="${bundle}" class="android.widget.EditText" resource-id="field" focused="true" enabled="true" bounds="[20,80][180,150]"/>
    </node></hierarchy>` });
  const base = ['s21', '--bundle', bundle];
  function receipt(verb, args, exit = 0) {
    const out = path.join(dir, `${verb}-${exit}.json`);
    const result = command(verb, ...base, ...args, '--out', out);
    assert.equal(result.status, exit, result.stderr);
    assert.equal(fs.readFileSync(out, 'utf8'), result.stdout);
    assert.equal(fs.statSync(out).mode & 0o777, 0o600);
    return JSON.parse(result.stdout);
  }
  assert.deepEqual(receipt('tap', ['--x', '90', '--y', '145']).point, [90, 145]);
  assert.equal(receipt('text', ['--selector', 'id:field', '--value', 'sample']).textSent, true);
  assert.equal(receipt('keyevent', ['--key', 'BACK']).foreground, true);
  update({ background: true });
  assert.equal(receipt('keyevent', ['--key', 'BACK'], 1).status, 'FOREGROUND_MISMATCH');
  update({ background: false });
  const before = calls().length, out = path.join(dir, 'tap-0.json'), original = fs.readFileSync(out);
  blocked('EVIDENCE_PATH', 'tap', ...base, '--x', '90', '--y', '145', '--out', out);
  const invalid = blocked('USAGE', 'tap', ...base, '--x', '90', '--y', '145', '--wda-session', 'fixture');
  assert.match(invalid.stderr, /--wda-session applies only to iOS/);
  assert.ok(!calls().slice(before).some(isInput)); assert.deepEqual(fs.readFileSync(out), original);
});
