import '../lib/suite-direct-hint.mjs';
import '../lib/suite-entry.mjs';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { withDeviceFixture } from './fixtures/device-kit.mjs';

// T473 round.bShBshVe: M-Staff's feed was playing with no prompt on screen.
// `alert --accept` searched the app for an alert, gave up after four seconds,
// and its next /status waited behind that read until it timed out at 40s.
withDeviceFixture(({ lease, register, registryPath, update, pass, blocked, calls, app }) => {
  const id = 'iphone11', runner = 'org.example.fixture.wda', version = '48.1.0/481000', pid = 26198;
  lease(id); register(id, undefined, version);
  const registry = JSON.parse(fs.readFileSync(registryPath));
  registry.devices[id][runner] = { project: 'shared', task: 'fixture', name: 'Fixture WDA', version: '1.0/1', at: 1 };
  fs.writeFileSync(registryPath, JSON.stringify(registry));
  const springboard = { bundleId: 'com.apple.springboard', pid: 35 };
  const prompt = { title: 'Allow “TikTok M-Staff” to use your location?', message: 'Fixture purpose',
    buttons: ['Precise: On', 'Allow Once', 'Allow While Using App', 'Don’t Allow'], activeApps: [springboard] };
  const base = [id, ...app, '--wda-session', 'FWDA'];
  const idle = { wdaSystemAlerts: [], wdaBusyUntil: 0, wdaRunnerPid: 201, wdaSpringboardSamples: 0, wdaForeground: undefined,
    wdaForegroundPid: undefined, wdaLocked: false, wdaForegroundHangRoutes: undefined, wdaNamedAlertClicked: false };
  // The runner was already up before this command, so the command reuses it.
  const run = (check, args, fields = {}) => {
    update({ ...idle, ...fields });
    const from = calls().length, started = Date.now();
    const output = check(args);
    const trace = calls().slice(from);
    const routes = trace.filter(row => row.tool === 'wda').map(row => row.args[1]);
    return { output, routes, trace, seconds: (Date.now() - started) / 1000,
      clicks: routes.filter(route => /\/click$|^\/alert\/accept$/.test(route)).length };
  };
  const accept = ['alert', ...base, '--accept'];
  const ok = args => pass(...args);
  const refused = kind => args => JSON.parse(blocked(kind, ...args).stdout).details;
  const readsApp = routes => routes.some(route => ['/alert/text', '/source', '/elements', '/window/size'].includes(route));
  update({ coreVersion: version, wdaTap: true, iosPID: pid, coreLaunchReadback: pid, wdaBundle: runner, wdaRunnerPid: 201,
    wdaDefault: 'auto', wdaActiveAppInfo: springboard, wdaSystemAlerts: [], wdaAppReadMs: 60_000 });
  pass('launch', ...base, '--no-auto-alerts');

  // Busy app, no prompt: answered from the active-app list, app never queried.
  const none = run(ok, accept);
  assert.deepEqual(none.output.alerts, []);
  assert.equal(none.output.alertReadback, 'NO_SYSTEM_PROMPT');
  assert.deepEqual(none.output.alertObservation, { source: 'wda-apps-list', inAppAlerts: 'NOT_CHECKED' });
  assert.ok(!readsApp(none.routes), none.routes.join(' '));
  assert.ok(none.seconds < 15, `took ${none.seconds}s`);

  // Prompt present: the usual SpringBoard proof and one named click. Clearance
  // does not query the app that is playing video again behind it.
  const granted = run(ok, accept, { wdaSystemAlerts: [prompt] });
  assert.equal(granted.output.alerts[0].button, 'Allow While Using App');
  assert.deepEqual(granted.output.alerts[0].clearance, { state: 'CLEAR', source: 'wda-apps-list' });
  assert.equal(granted.output.alertReadback, undefined);
  assert.equal(granted.clicks, 1);
  assert.ok(!readsApp(granted.routes.slice(granted.routes.indexOf('/alert/accept'))), granted.routes.join(' '));

  // SpringBoard alone with no readable alert is not proof of either answer.
  const lag = run(ok, accept, { wdaSpringboardSamples: 20 });
  assert.equal(lag.output.alertReadback, 'UNVERIFIED');
  assert.equal(lag.clicks, 0);

  // Another app, another PID or a locked phone is never "no prompt".
  for (const fields of [{ wdaForeground: 'com.example.other' }, { wdaForegroundPid: 9999 }, { wdaLocked: true }]) {
    const other = run(refused('FOREGROUND_MISMATCH'), accept, fields);
    assert.ok(!readsApp(other.routes));
    assert.equal(other.output.alertReadback, undefined);
  }

  // Slow runner that recovers: one longer status read, then the same answer.
  assert.equal(run(ok, accept, { wdaBusyUntil: Date.now() + 9000 }).output.alertReadback, 'NO_SYSTEM_PROMPT');

  // Runner that never answers the prompt read: one attempt, then a refusal that
  // says what is left. It was running before, so this command does not stop it.
  const hung = run(refused('IOS_TAP_UNAVAILABLE'), accept, { wdaForegroundHangRoutes: ['/wda/apps/list'] });
  assert.equal(hung.routes.filter(route => route === '/wda/apps/list').length, 1);
  assert.equal(hung.output.lastReadback.reasonCode, 'ENDPOINT_TIMEOUT');
  assert.equal(hung.output.lastReadback.endpoint, '/wda/apps/list');
  assert.equal(hung.output.abandonedRead.runner, 'STILL_RUNNING');
  assert.equal(hung.output.abandonedRead.runnerPid, 201);
  assert.equal(hung.output.alertReadback, undefined);
  assert.equal(hung.clicks, 0);

  // An explicit in-app button still searches the app. Its timeout leaves an app
  // read this command cannot cancel, and a runner it started is stopped.
  const cold = run(refused('IOS_TAP_UNAVAILABLE'), ['alert', id, ...app, '--button', 'Allow'], { wdaRunnerPid: 0 });
  assert.equal(cold.output.abandonedRead.runner, 'STOPPED');
  assert.equal(cold.output.abandonedRead.app, 'MAY_STILL_BE_BUSY');
  assert.match(cold.output.abandonedRead.nextStep, /relaunch/i);
  // The first failure names the read that blocked everything after it.
  assert.equal(cold.output.firstReadback.endpoint, '/alert/text');
  assert.equal(cold.clicks, 0);

  // After that cleanup the next command starts clean and answers at once.
  const next = run(ok, ['alert', id, ...app, '--accept'], { wdaRunnerPid: 0 });
  assert.equal(next.output.alertReadback, 'NO_SYSTEM_PROMPT');
  assert.ok(!readsApp(next.routes));
  assert.ok(next.trace.some(row => row.tool === 'pymobiledevice3' && row.args.includes('xcuitest')));
  console.log('PASS iPhone 11 busy-app alerts: fast no-prompt, grant, slow or hung runner, and reported leftovers');
}, { bundle: 'com.zhiliaoapp.musically.ep', label: 'TikTok M-Staff', nativeFocus: true });
