import '../lib/suite-direct-hint.mjs';
import '../lib/suite-entry.mjs';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { platform } from '../res/device-platform.mjs';
import { withDeviceFixture } from './fixtures/device-kit.mjs';

// T372's display, inset and window geometry; identifiers/owners are synthetic.
const displayFrame = [0, 0, 1080, 2400];
const bounds = [366, 2198, 714, 2333];
const sources = [
  ['statusBars', [0, 0, 1080, 77]], ['mandatorySystemGestures', [0, 0, 1080, 109]],
  ['displayCutout', [0, 0, 1080, 75]], ['navigationBars', [0, 2358, 1080, 2400]],
  ['mandatorySystemGestures', [0, 2310, 1080, 2400]],
];
const windowRow = (order, title, packageName, type, frame, visible = true) => [
  `  Window #${order} Window{${order === 13 ? 'f00' : (order + 256).toString(16)} u0 ${title}}:`,
  '    mDisplayId=0', `    mOwnerUid=1000 package=${packageName}`, `    mAttrs={ty=${type}}`,
  ...(frame ? [`    Frames: frame=[${frame[0]},${frame[1]}][${frame[2]},${frame[3]}]`] : []),
  `    mHasSurface=${visible}`, `    isOnScreen=${visible}`, `    isVisible=${visible}`,
].join('\n');
const defaultRows = bundle => [
  ['ScreenDecorOverlayBottom', 'com.android.systemui', 'NAVIGATION_BAR_PANEL', [0, 2323, 1080, 2400]],
  ['ScreenDecorOverlay', 'com.android.systemui', 'NAVIGATION_BAR_PANEL', [0, 0, 1080, 77]],
  ['ShellDropTarget', 'com.android.systemui', 'UNKNOWN', displayFrame, false],
  ['Inactive', 'com.android.systemui', 'NAVIGATION_BAR_PANEL', null, false],
  ['Inactive', 'com.android.systemui', 'NAVIGATION_BAR_PANEL', [0, 882, 295, 1636], false],
  ['NavigationBar0', 'com.android.systemui', 'NAVIGATION_BAR', [0, 2265, 1080, 2400]],
  ['Inactive', 'com.android.systemui', 'KEYGUARD_DIALOG', null, false],
  ['Launcher', 'org.example.launcher', '2226', [1013, 1299, 1080, 1641]],
  ['Inactive', 'com.android.systemui', 'UNKNOWN', displayFrame, false],
  ['NotificationShade', 'com.android.systemui', 'NOTIFICATION_SHADE', displayFrame, false],
  ['StatusBar', 'com.android.systemui', 'STATUS_BAR', [0, 0, 1080, 77]],
  ['Inactive', 'org.example.launcher', 'UNKNOWN', [539, 2399, 540, 2400]],
  ['Ime', 'org.example.ime', 'INPUT_METHOD', [0, 77, 1080, 2400], false],
  [bundle + '/.RecorderActivity', bundle, 'BASE_APPLICATION', displayFrame],
];
const displays = (bundle, insets = sources) => [
  'WINDOW MANAGER DISPLAY CONTENTS (dumpsys window displays)', '  Display: mDisplayId=0',
  `  mCurrentFocus=Window{f00 u0 ${bundle}/.RecorderActivity}`, '  InsetsState',
  '    mDisplayFrame=Rect(0, 0 - 1080, 2400)',
  ...insets.map(([type, frame]) => `      InsetsSource type=${type} frame=[${frame[0]},${frame[1]}][${frame[2]},${frame[3]}] visible=true`),
].join('\n');
const windows = rows => ['WINDOW MANAGER WINDOWS (dumpsys window windows)',
  ...rows.map((row, order) => windowRow(order, ...row)), '  mTopFocusedDisplayId=0'].join('\n');

withDeviceFixture(async ({ env, project, task, dir, setupAndroidAccount, addCard, approval, digest, update, pass, blocked, calls }) => {
  const { androidAccount, androidScopes } = setupAndroidAccount();
  const bundle = env.FIXTURE_BUNDLE, uiDir = path.join(dir, '.claude/orchestrator', project, 'tasks', task);
  fs.mkdirSync(uiDir, { recursive: true });
  env.CODEX_WORKER_TASK_DIR = uiDir;
  addCard('C-fixture-navbar', { ...androidScopes, testApkSha256: digest(), deviceTestUiTargets: ['text:All effects'] });
  const args = ['tap', 's21', ...androidAccount, ...approval('C-fixture-navbar'), '--element-text', 'All effects'];
  const xml = rect => `<hierarchy><node package="${bundle}" password="false" enabled="true" visible-to-user="true" bounds="[0,0][1080,2400]">`
    + `<node package="${bundle}" password="false" enabled="true" visible-to-user="true" clickable="true" text="All effects" bounds="[${rect[0]},${rect[1]}][${rect[2]},${rect[3]}]"/></node></hierarchy>`;
  const configure = (rect = bounds, rows = defaultRows(bundle), insets = sources, split = false) => {
    update({ uiXml: xml(rect), background: false, backgroundOnUiTap: false,
      uiDetailed: split ? '' : displays(bundle, insets) + '\n' + windows(rows),
      uiDisplays: displays(bundle, insets), uiWindows: windows(rows) });
  };
  const taps = () => calls().filter(call => call.tool === 'adb' && /^'input' 'tap'/.test(call.args.at(-1)));
  const expectPoint = (receipt, rect, xy) => {
    assert.equal(receipt.tapped, true);
    assert.deepEqual(receipt.point, xy);
    assert.deepEqual(receipt.clipping.visibleBounds, rect);
    assert.equal(taps().at(-1).args.at(-1), `'input' 'tap' '${xy[0]}' '${xy[1]}'`);
  };
  const noTap = (rect, rows = defaultRows(bundle), reason = 'insufficient-visible-target') => {
    configure(rect, rows);
    const before = taps().length, attempt = blocked('UI_TARGET_OCCLUDED', ...args);
    const details = JSON.parse(attempt.stdout).details;
    assert.equal(details.reason, reason);
    const evidence = JSON.parse(fs.readFileSync(details.windowDump));
    assert.equal(evidence.reason, reason);
    assert.deepEqual(evidence.tapTarget.clipping.bounds, rect);
    assert.equal(taps().length, before);
  };
  // The old center path still rejects this exact geometry; element selection
  // chooses a different point, which must independently pass that same check.
  const device = platform({ os: 'android' }, 'fixture', async () => ({ code: 0, stdout: Buffer.from(displays(bundle) + '\n' + windows(defaultRows(bundle))), stderr: Buffer.alloc(0) }));
  const oldCenter = await device.uiPoint(bundle, 'f00', [540, 2265]);
  assert.equal(oldCenter.code, 'UI_TARGET_OCCLUDED');
  assert.equal(oldCenter.reason, 'covering-window');
  assert.equal(oldCenter.coveringWindow.systemTitle, 'NavigationBar0');
  for (const split of [false, true]) {
    configure(bounds, defaultRows(bundle), sources, split);
    const receipt = pass(...args);
    expectPoint(receipt, [366, 2198, 714, 2265], [540, 2231]);
    assert.equal(receipt.clipping.edgeBars.some(row => row.systemTitle === 'NavigationBar0'), true);
    assert.equal(await device.uiPoint(bundle, 'f00', receipt.point), null);
  }
  // The minimum applies to clipped remnants, not fully visible small controls
  // such as the 20 px song label in the unchanged Android UI text fixture.
  configure([20, 180, 180, 200]);
  expectPoint(pass(...args), [20, 180, 180, 200], [100, 190]);
  configure([366, 180, 389, 200]);
  expectPoint(pass(...args), [366, 180, 389, 200], [377, 190]);
  noTap([366, 2265, 714, 2333]); // fully covered
  noTap([366, 2242, 714, 2333]); // 23 px high
  noTap([366, 2198, 389, 2333]); // 23 px wide
  configure([366, 2241, 390, 2333]); // exactly 24 px in each dimension
  expectPoint(pass(...args), [366, 2241, 390, 2265], [378, 2253]);
  for (const [owner, type] of [['org.example.overlay', 'APPLICATION_OVERLAY'],
    [bundle, 'APPLICATION_PANEL'], ['com.android.systemui', 'NOTIFICATION_SHADE']]) {
    const rows = defaultRows(bundle);
    rows[7] = ['Overlay', owner, type, [0, 2200, 1080, 2400]];
    noTap(bounds, rows, 'covering-window');
  }
  // A bar-shaped app window or a floating/partial SystemUI bar is not eligible.
  for (const replacement of [
    ['NavigationBar0', 'org.example.overlay', 'NAVIGATION_BAR', [0, 2265, 1080, 2400]],
    ['NavigationBar0', 'com.android.systemui', 'NAVIGATION_BAR', [300, 2265, 800, 2400]],
    ['NavigationBar0', 'com.android.systemui', 'NAVIGATION_BAR', [0, 2240, 1080, 2300]],
  ]) {
    const rows = defaultRows(bundle); rows[5] = replacement;
    noTap(bounds, rows, 'covering-window');
  }
  const numeric = defaultRows(bundle); numeric[5][2] = '2019';
  configure(bounds, numeric);
  expectPoint(pass(...args), [366, 2198, 714, 2265], [540, 2231]);
  // Insets alone and a status-bar overlap also select a safe visible point.
  const hidden = defaultRows(bundle); hidden[0][4] = hidden[5][4] = false;
  configure(bounds, hidden, [...sources, ['navigationBars', [0, 2265, 1080, 2400]]]);
  expectPoint(pass(...args), [366, 2198, 714, 2265], [540, 2231]);
  configure([366, 50, 714, 150]);
  expectPoint(pass(...args), [366, 109, 714, 150], [540, 129]);
  configure([366, 2198, 714, 2333], hidden);
  const preservedCenter = pass(...args);
  expectPoint(preservedCenter, [366, 2198, 714, 2310], [540, 2265]);
  const insetDevice = platform({ platform: 'android' }, 'fixture', async () => ({ code: 0,
    stdout: Buffer.from(displays(bundle) + '\n' + windows(hidden)), stderr: Buffer.alloc(0) }));
  assert.equal(await insetDevice.uiPoint(bundle, 'f00', preservedCenter.point), null);
  console.log('device-kit android-ui-navbar scenarios passed');
});
