import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { withDeviceFixture } from './fixtures/device-kit.mjs';

withDeviceFixture(({ dir, task, bundle, project, registryPath, lease, register, update, pass, blocked, calls, app }) => {
  const id = 'iphone11', pid = 13334, runner = 'org.example.fixture.wda', version = '48.1.0/481000';
  const taskDir = path.join(dir, '.claude', 'orchestrator', 'tasks', task);
  fs.mkdirSync(taskDir, { recursive: true });
  lease(id);
  register(id, project, version, task, { name: 'TikTok' });
  const registry = JSON.parse(fs.readFileSync(registryPath));
  registry.devices[id][runner] = { project: 'shared', task: 'fixture', name: 'Fixture WDA', version: '1.0/1', at: 1 };
  fs.writeFileSync(registryPath, JSON.stringify(registry));
  const springboard = { bundleId: 'com.apple.springboard', pid: 35 };
  const tracking = { activeApps: [springboard], buttons: ['Ask App Not to Track', 'Allow'],
    title: 'Allow “TikTok” to track your activity across other companies’ apps and websites?',
    message: 'This allows TikTok to provide you with a better ads experience.' };
  const terms = { appOwned: true, sourceOnly: true, scopedAlert: true, sourceApp: 'TikTok', title: 'Updates to our Terms', buttons: ['OK'] };
  const lag = { wdaForeground: springboard.bundleId, wdaForegroundPid: springboard.pid, wdaAppState: 4 };
  const row = (text, y) => ({ text, x: 0.5, y, height: 0.025 });
  const frame = [row(terms.title, 0.42), row('Terms of Service and Privacy Policy', 0.49), row('OK', 0.58)];
  const base = [id, ...app];
  const dump = ['ui-dump', ...base, '--task-dir', taskDir, '--out', path.join(taskDir, 'r13.json')];
  const tap = ['tap', ...base, '--target', 'text:OK', '--no-auto-alerts'];
  const inputs = () => calls().filter(({ tool, args }) => tool === 'wda' && /\/click$|^\/alert\/accept$/.test(args[1]));
  const selectorWrites = from => calls().slice(from).filter(({ tool, args, body }) => tool === 'wda'
    && args.join(' ') === 'POST /appium/settings' && Object.keys(body.settings).length === 1
    && Object.hasOwn(body.settings, 'defaultActiveApplication')).map(({ body }) => body.settings.defaultActiveApplication);
  update({ coreVersion: version, wdaTap: true, iosPID: pid, coreLaunchReadback: pid, wdaBundle: runner, wdaRunnerPid: 201,
    wdaCreated: true, wdaDefault: 'auto', wdaActiveAppInfo: springboard });
  pass('launch', ...base, '--no-auto-alerts');

  update({ wdaSystemAlerts: [tracking, terms], wdaNamedAlertClicked: false, wdaPostNamedAlert: 'timeout-once',
    wdaAfterNamedAlert: lag, alertClearanceLines: frame });
  const start = calls().length;
  const { alerts: [allowed] } = pass('alert', ...base, '--button', 'Allow');
  assert.deepEqual([allowed.kind, allowed.button, allowed.title], ['test-prompt', 'Allow', tracking.title]);
  assert.deepEqual(allowed.clearance, { state: 'CLEAR', source: 'screenshot-fallback', wdaReason: 'ENDPOINT_TIMEOUT',
    nativeReason: 'NATIVE_OBSERVER_UNAVAILABLE', nextSurface: 'in-app-modal' });
  assert.deepEqual(selectorWrites(start), [bundle, 'auto']);
  assert.deepEqual(inputs().map(({ args }) => args[1]), ['/alert/accept']);

  // Automatic selection and apps/list agree on SpringBoard PID 35. If the
  // separate XCTest state cannot prove the app is foreground, keep R13's refusal.
  update({ wdaAppState: 3 });
  const refused = calls().length;
  assert.deepEqual(JSON.parse(blocked('FOREGROUND_MISMATCH', ...dump).stdout).details, {
    foregroundReadback: { activeApps: [{ bundle: springboard.bundleId, pid: 35, kind: 'springboard' }],
      frontmost: { bundle: springboard.bundleId, pid: 35, kind: 'springboard' }, locked: false,
      activeAppInfo: springboard, source: 'wda-active-app-info', alert: { present: 'UNVERIFIED' } },
    elapsedSinceLaunchMs: 'UNVERIFIED',
  });
  blocked('FOREGROUND_MISMATCH', ...tap);
  assert.deepEqual(selectorWrites(refused), []);
  assert.ok(!fs.existsSync(dump.at(-1)));

  update({ wdaAppState: 4 });
  const recovered = calls().length;
  const { foregroundReadback } = pass(...dump);
  assert.equal(foregroundReadback.source, 'wda-owned-app-state');
  assert.deepEqual(foregroundReadback.frontmost, { bundle, pid, kind: 'target' });
  assert.equal(foregroundReadback.activeApps[0].bundle, 'com.apple.springboard');
  assert.ok(JSON.parse(fs.readFileSync(dump.at(-1))).hierarchy.some(node => node.desc === terms.title));
  assert.equal(pass(...tap).resolution, 'owned-dialog');
  assert.deepEqual(selectorWrites(recovered), [bundle, 'auto', bundle, 'auto']);
  assert.deepEqual(inputs().map(({ args }) => args[1]), ['/alert/accept', '/element/system-alert-0/click']);

  for (const [fields, status] of [
    [{ wdaSelectedPid: pid + 1 }, 'FOREGROUND_MISMATCH'],
    [{ wdaForeground: 'com.example.other' }, 'FOREGROUND_MISMATCH'],
    [{ wdaLocked: true }, 'FOREGROUND_MISMATCH'],
    [{ wdaSystemAlerts: [tracking] }, 'ALERT_PRESENT'],
    [{ wdaSystemAlerts: [{ ...terms, buttons: ['OK', 'OK'] }] }, 'ALERT_PRESENT'],
    [{ wdaSystemAlerts: [] }, 'UI_TARGET_UNRESOLVED'],
  ]) {
    update({ ...lag, wdaSelectedPid: undefined, wdaLocked: false, wdaSystemAlerts: [terms], ...fields });
    const before = inputs().length;
    blocked(status, ...tap);
    assert.equal(inputs().length, before);
  }
  console.log('PASS T450 R13: verified owned foreground despite stale SpringBoard, with scoped Terms/OK tap');
}, { project: 'lynx-view', bundle: 'com.zhiliaoapp.musically.ep', label: 'TikTok' });
