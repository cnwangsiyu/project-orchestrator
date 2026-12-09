import '../lib/suite-direct-hint.mjs';
import '../lib/suite-entry.mjs';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { withDeviceFixture } from './fixtures/device-kit.mjs';

withDeviceFixture(({
  dir, app, bundle, label, project, task, update, calls, pass, blocked, blockedAfterForegroundWait,
  register, card, isAndroidStart, isAndroidForeground, isScreencap, packageArgs, plan, setupAndroid
}) => {
  setupAndroid();
  update({ androidPID: 0 });
  // App ownership is project-wide, but both Android resolution and dispatch are pinned to user 0 and this bundle.
  const controlUrl = 'fixture://control/props?count=3&label=first%20frame';
  const ownedUrlArgs = [...app, '--url', controlUrl];
  register('s21', project, '2.0/2', 'earlier-task', { urlSchemes: ['unhandled'] });
  const beforeRouteRefusals = calls().length;
  blocked('URL_SCHEME_UNVERIFIED', 'open-url', 's21', ...app, '--url', 'unhandled://control/ping');
  blocked('PROTECTED_APP', 'open-url', 's21', ...ownedUrlArgs, '--approved-card', 'C-fixture-unrelated');
  update({ androidUrlResolve: 'com.example.unrelated/.UrlRouterActivity' });
  blocked('URL_SCHEME_UNVERIFIED', 'open-url', 's21', ...ownedUrlArgs);
  update({ androidUrlResolve: bundle + '/.UrlRouterActivity\n' + bundle + '/.AnotherActivity' });
  blocked('URL_SCHEME_UNVERIFIED', 'open-url', 's21', ...ownedUrlArgs);
  assert.ok(!calls().slice(beforeRouteRefusals).some(isAndroidStart));
  update({ androidUrlResolve: undefined, focusSequence: ['starting-window', 'splash', 'route'] });
  const beforeOwnedOpen = calls().length;
  const ownedOpen = pass('open-url', 's21', ...ownedUrlArgs);
  assert.equal(ownedOpen.foreground, true);
  assert.deepEqual(ownedOpen.pids, [330]);
  const routed = calls().slice(beforeOwnedOpen);
  assert.deepEqual(routed.filter(isAndroidStart).map(row => row.args.at(-1)), [
    `'am' 'start' '-W' '--user' '0' '-a' 'android.intent.action.VIEW' '-d' '${controlUrl}' '-p' '${bundle}' '-n' '${bundle}/.UrlRouterActivity'`,
  ]);
  assert.equal(routed.filter(isAndroidForeground).length, 5);

  update({ androidLaunch: { stdout: 'Status: ok', stderr: `Error type 3: ${controlUrl}` } });
  const refusedDispatch = blocked('LAUNCH_UNVERIFIED', 'open-url', 's21', ...ownedUrlArgs);
  assert.ok(!refusedDispatch.stdout.includes(controlUrl) && !refusedDispatch.stderr.includes(controlUrl));
  update({ androidLaunch: null });

  const beforeForeignOpen = calls().length;
  update({ launchWindow: 'mCurrentFocus=Window{f00 u0 com.example.unrelated/.OtherActivity}' });
  const foreignOwned = blockedAfterForegroundWait('FOREGROUND_MISMATCH', 'open-url', 's21', ...ownedUrlArgs);
  assert.equal(JSON.parse(foreignOwned.stdout).details.focus.mCurrentFocus.packageName, 'com.example.unrelated');
  assert.ok(!calls().slice(beforeForeignOpen).some(isScreencap));
  update({ launchWindow: null });

  register('s21', 'another-project', '2.0/2');
  blocked('WRONG_OWNER', 'open-url', 's21', ...ownedUrlArgs);
  fs.writeFileSync(plan, JSON.stringify([['install', ...packageArgs()], ['launch', ...app],
    ['screenshot', '--out', path.join(dir, 'cancelled.png')]]));
  const before = calls().length;
  const cancelled = blocked('WRONG_OWNER', 'run', 's21', '--plan', plan);
  assert.equal(JSON.parse(cancelled.stdout).details.cancelled, 2);
  assert.equal(calls().length, before);
  assert.equal(fs.existsSync(path.join(dir, 'cancelled.png')), false);
  console.log('device-kit owned-url scenarios passed');
});
