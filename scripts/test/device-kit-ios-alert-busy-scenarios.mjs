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
    wdaForegroundPid: undefined, contactsPagePid: 0, alertClearanceLines: [], wdaAfterNamedAlert: undefined, wdaPostNamedAlert: undefined, wdaSpringboardLag: false, wdaLocked: false, wdaForegroundHangRoutes: undefined, wdaNamedAlertClicked: false };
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
  assert.equal(granted.output.alertReadback, 'NO_SYSTEM_PROMPT');
  assert.equal(granted.clicks, 1);
  assert.ok(!readsApp(granted.routes.slice(granted.routes.indexOf('/alert/accept'))), granted.routes.join(' '));

  // T492 02:39: refusing the exact photo prompt was tapped, then the clearance
  // read searched the feed behind it for 30 seconds and failed.
  const photos = { title: '“TikTok M-Staff” Would Like to Access Your Photo Library', activeApps: [springboard],
    message: 'To upload photos or videos from your device, apply effects to your photos, and download posts, allow access to your photos.\n3,248 Photos, 548 Videos\nPhotos may contain data associated with location, depth information, captions, and audio.',
    buttons: ['Limit Access…', 'Allow Full Access', 'Don’t Allow'] };
  const deny = ['alert', ...base, '--button', 'Don’t Allow'];
  for (const args of [deny, ['alert', ...base, '--dismiss']]) {
    const denied = run(ok, args, { wdaSystemAlerts: [photos] });
    const [entry] = denied.output.alerts;
    assert.deepEqual([entry.kind, entry.button, entry.clearance], ['photos', 'Don’t Allow', { state: 'CLEAR', source: 'wda-apps-list' }]);
    assert.equal(denied.clicks, 1);
    assert.ok(!readsApp(denied.routes.slice(denied.routes.indexOf('/alert/accept'))), denied.routes.join(' '));
    assert.ok(denied.seconds < 15, `took ${denied.seconds}s`);
  }
  assert.equal(run(ok, ['alert', ...base, '--dismiss']).output.alertReadback, 'NO_SYSTEM_PROMPT');

  // If the prompt still cannot be proven gone, fail, and say the click was sent.
  const sent = run(refused('ALERT_UNVERIFIED'), deny, { wdaSystemAlerts: [photos], wdaPostNamedAlert: 'timeout', wdaSpringboardLag: true });
  assert.equal(sent.clicks, 1);
  assert.deepEqual({ ...sent.output.click, at: undefined }, { sent: true, kind: 'photos', button: 'Don’t Allow', at: undefined });
  assert.equal(sent.output.doNotRepeat, true);
  assert.match(sent.output.nextStep, /sent once and must not be repeated/);
  assert.equal(sent.output.handled.length, 1);

  // SpringBoard may stay listed just after a prompt closes. If it does not
  // leave, the screen is unproven: fail, and keep what iOS reported.
  assert.equal(run(ok, accept, { wdaSpringboardSamples: 2 }).output.alertReadback, 'NO_SYSTEM_PROMPT');
  const unproven = (result, reasonCode) => {
    assert.equal(result.output.alertReadback, 'UNVERIFIED');
    assert.equal(result.output.reasonCode, reasonCode);
    assert.match(result.output.nextStep, /screenshot/i);
    assert.deepEqual(result.output.handled, []);
    assert.equal(result.clicks, 0);
  };
  const lag = run(refused('ALERT_READBACK_UNVERIFIED'), accept, { wdaSpringboardSamples: 40 });
  unproven(lag, 'SPRINGBOARD_ACTIVE_WITHOUT_ALERT');
  assert.deepEqual(lag.output.foregroundReadback.activeApps.map(row => row.bundle), ['com.apple.springboard']);
  assert.equal(lag.output.alertObservation.alertEndpoint, 'NO_SUCH_ALERT');
  assert.equal(lag.output.systemPage, undefined);

  // T492 02:19:30: the full contacts-sharing page. SpringBoard was active and
  // the alert endpoint had nothing. Name the page, and tap nothing on it.
  const row = (text, x, y) => ({ text, x, y, height: 0.025 });
  const page = [row('How do you want to share', 0.5, 0.3), row('contacts?', 0.5, 0.34), row('Select Contacts', 0.5, 0.85), row('Share All 1 Contacts', 0.5, 0.92)];
  const feed = [row('For You', 0.77, 0.079), row('Home', 0.10, 0.95), row('Inbox', 0.70, 0.95)];
  const owner = 'com.apple.ContactsUI.LimitedAccessPromptView';
  const covering = { wdaForeground: springboard.bundleId, wdaForegroundPid: springboard.pid, contactsPagePid: 61, alertClearanceLines: page };
  const contacts = run(refused('SYSTEM_PAGE_PRESENT'), accept, covering);
  unproven(contacts, 'IOS_CONTACTS_PAGE_VISIBLE');
  assert.deepEqual(contacts.output.systemPage, { kind: 'contacts-access', owner, processRunning: true, screen: 'SHOWN' });
  assert.deepEqual(contacts.output.foregroundReadback.activeApps.map(({ bundle, pid }) => [bundle, pid]), [[springboard.bundleId, 35]]);
  // The receipt names the page without repeating what is on it.
  assert.doesNotMatch(JSON.stringify(contacts.output), /Share All|Select Contacts/);

  // If iOS listed only the app while the page was up, one signal would not be
  // enough. The page's process can also outlive it, so the feed must be visible.
  const listedApp = { contactsPagePid: 61 };
  unproven(run(refused('SYSTEM_PAGE_PRESENT'), accept, { ...listedApp, alertClearanceLines: page }), 'IOS_CONTACTS_PAGE_VISIBLE');
  for (const alertClearanceLines of [[], [row('Fixture page', 0.5, 0.5)]]) {
    unproven(run(refused('ALERT_READBACK_UNVERIFIED'), accept, { ...listedApp, alertClearanceLines }), 'SYSTEM_PAGE_NOT_RULED_OUT');
  }
  assert.equal(run(ok, accept, { ...listedApp, alertClearanceLines: feed }).output.alertReadback, 'NO_SYSTEM_PROMPT');

  // Accepting a prompt can open the page. The tap stays reported as handled,
  // but the receipt no longer reads as if the screen were clear.
  const contactsPrompt = { title: '“TikTok M-Staff” Would Like to Access Your Contacts', message: 'Fixture purpose',
    buttons: ['Don’t Allow', 'Continue'], activeApps: [springboard] };
  for (const args of [accept, ['alert', ...base, '--button', 'Continue']]) {
    const followed = run(ok, args, { wdaSystemAlerts: [contactsPrompt], wdaAfterNamedAlert: covering });
    assert.deepEqual(followed.output.alerts.map(entry => entry.button), ['Continue']);
    assert.equal(followed.clicks, 1);
    assert.equal(followed.output.alertReadback, 'UNVERIFIED');
    assert.equal(followed.output.systemPage.screen, 'SHOWN');
    assert.match(followed.output.nextStep, /screenshot/i);
  }

  // The passive launch check cannot call the same page "no prompt seen".
  const launched = run(refused('SYSTEM_PAGE_PRESENT'), ['launch', id, ...app, '--auto-alerts'], { ...listedApp, alertClearanceLines: page });
  assert.equal(launched.output.systemPage.owner, owner);
  assert.equal(launched.routes.length, 0);

  // Another app, another PID or a locked phone is never "no prompt".
  for (const fields of [{ wdaForeground: 'com.example.other' }, { wdaForegroundPid: 9999 }, { wdaLocked: true }]) {
    const other = run(refused('FOREGROUND_MISMATCH'), accept, fields);
    assert.ok(!readsApp(other.routes));
    assert.equal(other.output.alertReadback, undefined);
    assert.match(other.output.nextStep, /screenshot/i);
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
