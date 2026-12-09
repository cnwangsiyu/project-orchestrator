import '../lib/suite-direct-hint.mjs';
import '../lib/suite-entry.mjs';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { androidCommandRejected, platform } from '../res/device-platform.mjs';

const dumps = JSON.parse(fs.readFileSync(new URL('./fixtures/android-launch-s21-dumps.json', import.meta.url)));
const home = 'com.sec.android.app.launcher';
const shell = (window, activities, displays = '') => {
  const result = text => ({ code: 0, stdout: Buffer.from(text), stderr: Buffer.alloc(0) });
  const outputs = new Map([
    ["'dumpsys' 'window'", window], ["'dumpsys' 'window' 'displays'", displays],
    ["'dumpsys' 'activity' 'activities'", activities],
  ]);
  const calls = [];
  const device = platform({ platform: 'android' }, 'FAKEANDROID', async (tool, args) => {
    assert.equal(tool, 'adb');
    assert.ok(outputs.has(args[3]), args[3]);
    calls.push(args[3]);
    return result(outputs.get(args[3]));
  });
  return { device, result, calls };
};

// The S21 dumps contained legitimate focus rows and tripped the launch-command
// matcher. Add representative Status lines without retaining unrelated dump data.
const window = dumps.window + '  Status: fixture-diagnostic-state\n';
const activities = dumps.activities + '  Status:\n';
const captured = shell(window, activities);
assert.equal(androidCommandRejected(captured.result(window)), true);
assert.equal(androidCommandRejected(captured.result(activities)), true);
const observed = await captured.device.launchForeground(home, { wait: false });
assert.equal(observed.foregroundReadback, undefined);
assert.equal(observed.foreground, 'UNVERIFIED'); // The shade, not the launcher, had focus.
assert.equal(observed.focus.mCurrentFocus.window.title, 'NotificationShade');
assert.equal(observed.focus.mFocusedApp.packageName, home);
assert.equal(observed.focus.topResumedActivity.packageName, home);
assert.equal(observed.focus.topFocusedDisplayId, 0);

const launcher = dumps.windows.match(/Window #11 (Window\{[^}]+\})/)[1];
const withLauncherFocus = text => text.replace(/Window\{[^}]* NotificationShade\}/, launcher);
const fallback = shell(dumps.windows, activities, withLauncherFocus(dumps.displays));
const foreground = await fallback.device.launchForeground(home, { wait: false });
assert.equal(fallback.calls[1], "'dumpsys' 'window' 'displays'");
assert.equal(foreground.foreground, true);
assert.equal(foreground.focus.mCurrentFocus.packageName, home);
assert.equal(foreground.focus.topResumedActivity.activity, '.activities.LauncherActivity');

const displayResumeOnly = activities.replace(/^  ResumedActivity:.*\n/m, '');
const resumed = await shell(withLauncherFocus(window), displayResumeOnly).device.launchForeground(home, { wait: false });
assert.equal(resumed.focus.topResumedActivity.field, 'Resumed');
assert.equal(resumed.foreground, true);

const denial = 'Permission Denial: cannot dump service\n';
const rejected = await shell(denial, denial, denial).device.launchForeground(home, { wait: false });
assert.equal(rejected.foreground, 'UNVERIFIED');
assert.deepEqual(rejected.focus, { mCurrentFocus: null, mFocusedApp: null, topResumedActivity: null, topFocusedDisplayId: undefined });
assert.deepEqual(rejected.foregroundReadback, {
  window: { status: 'COMMAND_FAILED', exitCode: 0 }, windowDisplays: { status: 'COMMAND_FAILED', exitCode: 0 },
  activity: { status: 'COMMAND_FAILED', exitCode: 0 },
});

console.log('S21 One UI launch focus fixtures passed');
