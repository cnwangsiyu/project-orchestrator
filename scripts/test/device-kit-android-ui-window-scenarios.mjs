import '../lib/suite-direct-hint.mjs';
import '../lib/suite-entry.mjs';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { withDeviceFixture } from './fixtures/device-kit.mjs';

withDeviceFixture(({
  dir, env, label, project, task, update, calls, commandWithEnv, pass, expectBlocked, blocked, approval,
  card, addCard, digest, setupAndroidAccount, lease
}) => {
  // Keep the wrong-platform refusal beyond the lease precondition.
  lease('iphone11');
  const { accountName, androidAccount, accountCard, androidScopes, androidInstallCard, androidApproved } = setupAndroidAccount();
  const uiCard = 'C-fixture-android-ui', searchText = 'Feliz Navidad';
  const searchId = env.FIXTURE_BUNDLE + ':id/search';
  const fieldId = env.FIXTURE_BUNDLE + ':id/search_field';
  const priorUiHome = env.HOME, priorUiTaskDir = env.CODEX_WORKER_TASK_DIR;
  env.HOME = path.join(dir, 'ui-home');
  const uiDir = path.join(env.HOME, '.claude/orchestrator', project, 'tasks', task);
  fs.mkdirSync(uiDir, { recursive: true });
  env.CODEX_WORKER_TASK_DIR = uiDir;
  const uiScope = { ...androidScopes, testApkSha256: digest(), deviceTestUiTargets: ['text:Add sound', 'desc:Search',
    'text:Feliz Navidad', 'text:Feliz Navidad@row:José Feliciano', 'id:' + searchId + '@row:José Feliciano',
    'text:Feliz Navidad@row:Missing song'], deviceTestText: [searchText], deviceTestTextField: 'id:' + fieldId };
  addCard(uiCard, { ...uiScope, deviceTestSubmit: true });
  addCard('C-fixture-ui-no-submit', uiScope);
  const uiApproved = [...androidAccount, ...approval(uiCard)];
  const uiNode = (attrs, children = '', pkg = env.FIXTURE_BUNDLE) => '<node package="' + pkg + '" enabled="true" password="false" ' +
    attrs + '>' + children + '</node>';
  const uiRow = (label, y) => uiNode(`bounds="[0,${y}][400,${y + 70}]"`,
    uiNode(`text="${label}" bounds="[0,${y}][200,${y + 30}]"`)
    + uiNode(`clickable="true" bounds="[0,${y + 30}][200,${y + 70}]"`,
      uiNode(`text="Feliz Navidad" bounds="[20,${y + 40}][180,${y + 60}]"`))
    + uiNode(`resource-id="${searchId}" clickable="true" bounds="[200,${y + 30}][240,${y + 70}]"`)
    + uiNode(`text="Other Row Label" clickable="true" bounds="[240,${y + 30}][310,${y + 70}]"`));
  const uiXml = '<hierarchy>' + uiNode('bounds="[0,0][400,700]"',
    uiNode('text="Add sound" clickable="true" bounds="[10,10][110,50]"')
    + uiNode('content-desc="Search" clickable="true" bounds="[120,10][200,50]"')
    + uiNode('scrollable="true" bounds="[0,60][400,240]"', uiRow('Other Artist', 60) + uiRow('José Feliciano', 140))
    + uiNode(`class="android.widget.EditText" resource-id="${fieldId}" focused="true" text="fixture existing query" bounds="[0,260][380,310]"`)
    + uiNode('class="android.widget.EditText" resource-id="fixture:id/comment_box" focused="false" bounds="[0,460][380,490]"')
    + uiNode('text="Help" clickable="true" bounds="[0,490][90,530]"')
    + uiNode('text="Channel 123" clickable="true" bounds="[95,490][195,530]"')
    + uiNode('content-desc="Unlisted detail" bounds="[200,490][300,530]"')
    + uiNode('text="@fixture_handle" content-desc="synthetic@example.test" bounds="[0,320][150,360]"')
    + uiNode('text="+1 (555) 010-0101" bounds="[0,360][150,390]"')
    + uiNode('text="foreign fixture" bounds="[0,400][100,450]"', '', 'com.example.unrelated')) + '</hierarchy>';
  const uiCalls = () => calls().filter(call => call.tool === 'adb' && /^(?:'input' '(?:tap|text)'|'input' 'keyevent' 'KEYCODE_ENTER')/.test(call.args.at(-1)));
  update({ uiXml, awake: true, locked: false, background: false });
  const standaloneUiEnv = { ...env, CODEX_WORKER_TASK_DIR: '' };
  const addSound = ['--element-text', 'Add sound'];
  const dump = (file) => fs.readFileSync(file, 'utf8');
  // Window geometry and occlusion scenarios (split from device-kit-android-ui-scenarios.mjs).
  const windowEvidence = (attempt, reason) => {
    const { details } = JSON.parse(attempt.stdout);
    assert.equal(details.reason, reason);
    assert.equal(path.dirname(details.windowDump), fs.realpathSync(uiDir));
    assert.equal(fs.statSync(details.windowDump).mode & 0o777, 0o600);
    const evidence = dump(details.windowDump);
    assert.doesNotMatch(evidence, /fixture-user|@example|010-0101|RecorderActivity|PhoneWindow|private-value|a11dead|b22dead/);
    assert.equal(JSON.parse(evidence).reason, reason);
    return JSON.parse(evidence);
  };
  const wmDisplays = 'WINDOW MANAGER DISPLAY CONTENTS (dumpsys window displays)';
  const wmWindows = 'WINDOW MANAGER WINDOWS (dumpsys window windows)';
  const focus = '  mCurrentFocus=Window{f00 u0 ' + env.FIXTURE_BUNDLE + '/.RecorderActivity}';
  const aospDisplay = [
    wmDisplays, '  Display: mDisplayId=0', focus, '  InsetsState',
    '    mDisplayFrame=Rect(0, 0 - 400, 700)',
    '      InsetsSource id=a11dead type=statusBars frame=[0,0][400,12] visible=true flags=[]',
    '      InsetsSource id=2 type=navigationBars frame=[0,690][400,700] visible=true flags=[]',
  ].join('\n');
  const aospApp = [
    '  Window #0 Window{f00 u0 ' + env.FIXTURE_BUNDLE + '/.RecorderActivity}:',
    '    mDisplayId=0 rootTaskId=6', '    mOwnerUid=12345 showForAllUsers=false package=' + env.FIXTURE_BUNDLE,
    '    mAttrs={(0,0)(fillxfill) ty=BASE_APPLICATION fmt=TRANSLUCENT}',
    '    mHasSurface=true isReadyForDisplay()=true',
    '    Frames: parent=[0,0][400,700] display=[0,0][400,700] frame=[0,0][400,700] last=[0,0][400,700]',
    '    isOnScreen=true', '    isVisible=true',
  ].join('\n');
  const aospWindows = wmWindows + '\n' + aospApp + '\n  mTopFocusedDisplayId=0';
  update({ background: false, backgroundOnUiTap: false, uiDetailed: aospDisplay + '\n' + aospWindows });
  const beforeAosp14 = calls().length;
  assert.equal(pass('tap', 's21', ...uiApproved, ...addSound).tapped, true);
  assert.ok(!calls().slice(beforeAosp14).some(call => call.args.at(-1).endsWith("'window' 'windows'")));

  // Android 15 adds sideHint and boundingRects. The explicit windows dump
  // supplies Frames when this vendor's combined dump does not.
  const aosp15 = aospDisplay.replaceAll('flags=[]', 'flags= sideHint=TOP boundingRects=null')
    + '\n      InsetsSource id=0 type=mandatorySystemGestures frame=[0,0][0,0] visible=true flags= sideHint=NONE';
  const noFrame = aospWindows.replace(/^    Frames:.*$/m, '');
  update({ uiDetailed: aosp15 + '\n' + noFrame, uiDisplays: aosp15, uiWindows: aospWindows });
  const beforeAosp15 = calls().length;
  assert.equal(pass('tap', 's21', ...uiApproved, ...addSound).tapped, true);
  assert.ok(calls().slice(beforeAosp15).some(call => call.args.at(-1).endsWith("'window' 'windows'")));

  // Representative One UI formatting, with fake account data in window titles
  // and intent/session fields that must never appear in the artifact.
  const samsungDisplays = [
    wmDisplays, '  Display #0 (built-in)', focus, '    InsetsState {',
    '      displayFrame: Rect(0, 0 - 400, 700)',
    '      InsetsSource{mType=ITYPE_STATUS_BAR mFrame=[0,0][400,12] mVisible=true}',
    '      InsetsSource{mType=ITYPE_NAVIGATION_BAR mFrame=[0,690][400,700] mVisible=true}',
    '    }', '  Display: mDisplayId=2 (external)', '  InsetsState',
    '    mDisplayFrame=Rect(0, 0 - 500, 900)',
    '      InsetsSource id=1 type=statusBars frame=[0,0][500,900] visible=true',
  ].join('\n');
  const samsungOverlay = [
    '  Window #0 (layer=89): Window{b22dead u0 fixture-user@example.test +1-555-010-0101} extra fields:',
    '    displayId: 0', '    mOwnerUid=1000 package=com.android.systemui',
    '    mAttrs={ty=NOTIFICATION_SHADE title=fixture-user@example.test}',
    '    mFrame: Rect(0, 20 - 400, 60)', '    isOnScreen=true',
    '    mClient=PhoneWindow{private-value}',
  ].join('\n');
  const samsungWindows = overlay => wmWindows + '\n' + overlay + '\n'
    + aospApp.replace('Window #0 Window', 'Window #1 (layer=10) Window').replace(/^    Frames:.*$/m, '    mFrame=[0,0][400,700]')
    + '\n  mTopFocusedDisplayId=0';
  update({ uiDetailed: 'Permission Denial: fixture-user@example.test', uiDisplays: samsungDisplays,
    uiWindows: samsungWindows(samsungOverlay.replace('0, 20 - 400, 60', '0, 80 - 400, 120')) });
  assert.equal(pass('tap', 's21', ...uiApproved, ...addSound).tapped, true);

  const displayDecoration = [
    '  Window #0 Window{b22dead u0 ScreenDecorHwcOverlay}:',
    '    mDisplayId=0', '    mOwnerUid=10065 package=com.android.systemui',
    '    mAttrs={(0,0)(fillxfill) ty=NAVIGATION_BAR_PANEL fmt=TRANSLUCENT',
    '      fl=NOT_FOCUSABLE NOT_TOUCHABLE NOT_TOUCH_MODAL LAYOUT_IN_SCREEN',
    '      pfl=SHOW_FOR_ALL_USERS TRUSTED_OVERLAY}',
    '    Frames: frame=[0,0][400,700]', '    mHasSurface=true', '    isOnScreen=true', '    isVisible=true',
  ].join('\n');
  update({ uiWindows: samsungWindows(displayDecoration) });
  assert.equal(pass('tap', 's21', ...uiApproved, ...addSound).tapped, true);
  const beforeWindowFailures = uiCalls().length + 1;
  for (const similar of [displayDecoration.replace('NOT_TOUCHABLE ', ''),
    displayDecoration.replace('NOT_FOCUSABLE ', ''), displayDecoration.replace('package=com.android.systemui', 'package=org.example.overlay'),
    displayDecoration.replace(' TRUSTED_OVERLAY', ''), displayDecoration.replace('ScreenDecorHwcOverlay', 'NotificationShade'),
    displayDecoration.replace('NAVIGATION_BAR_PANEL', 'SYSTEM_DIALOG')]) {
    update({ uiWindows: samsungWindows(similar) });
    windowEvidence(blocked('UI_TARGET_OCCLUDED', 'tap', 's21', ...uiApproved, ...addSound), 'covering-window');
  }
  const realCover = displayDecoration + '\n' + samsungOverlay.replace('Window #0', 'Window #1');
  const withRealCover = samsungWindows(realCover).replace('Window #1 (layer=10) Window', 'Window #2 (layer=10) Window');
  update({ uiWindows: withRealCover });
  windowEvidence(blocked('UI_TARGET_OCCLUDED', 'tap', 's21', ...uiApproved, ...addSound), 'covering-window');
  update({ uiWindows: samsungWindows(samsungOverlay) });
  const covered = windowEvidence(blocked('UI_TARGET_OCCLUDED', 'tap', 's21', ...uiApproved, ...addSound), 'covering-window');
  assert.deepEqual(covered.split.windows[0].frame, [0, 20, 400, 60]);
  assert.equal(covered.split.windows[0].type, 'NOTIFICATION_SHADE');
  assert.equal(covered.split.windows[0].package, 'com.android.systemui');
  assert.deepEqual(covered.split.displays[0].frame, [0, 0, 400, 700]);
  assert.equal(covered.split.windows[1].target, true);

  // A full-screen INPUT_METHOD frame is judged by the visible ime inset, not its frame.
  const imeOverlay = samsungOverlay.replace('package=com.android.systemui', 'package=com.sohu.inputmethod.sogou.samsung')
    .replace('ty=NOTIFICATION_SHADE', 'ty=INPUT_METHOD').replace('0, 20 - 400, 60', '0, 0 - 400, 700');
  const imeDisplays = samsungDisplays.replace('      InsetsSource{mType=ITYPE_NAVIGATION_BAR',
    '      InsetsSource{mType=ITYPE_IME mFrame=[0,400][400,700] mVisible=true}\n      InsetsSource{mType=ITYPE_NAVIGATION_BAR');
  update({ uiDisplays: imeDisplays, uiWindows: samsungWindows(imeOverlay) });
  assert.equal(pass('tap', 's21', ...uiApproved, ...addSound).tapped, true);
  update({ uiDisplays: samsungDisplays });
  windowEvidence(blocked('UI_WINDOW_UNVERIFIED', 'tap', 's21', ...uiApproved, ...addSound), 'ime-inset-unverified');
  update({ uiDisplays: samsungDisplays, uiWindows: samsungWindows(samsungOverlay) });

  update({ uiWindows: samsungWindows(samsungOverlay.replace('Window{b22dead', 'UnparsedWindow{b22dead')) });
  windowEvidence(blocked('UI_WINDOW_UNVERIFIED', 'tap', 's21', ...uiApproved, ...addSound), 'window-order');
  update({ uiWindows: samsungWindows(samsungOverlay.replace(/^    mFrame:.*$/m, '')) });
  windowEvidence(blocked('UI_WINDOW_UNVERIFIED', 'tap', 's21', ...uiApproved, ...addSound), 'occluder-frame');

  update({ uiWindows: aospWindows, uiDisplays: aosp15, uiDisplaysSequence: [aosp15, aosp15.replace('400, 700)', '400, 701)')] });
  windowEvidence(blocked('UI_WINDOW_UNVERIFIED', 'tap', 's21', ...uiApproved, ...addSound), 'display-changed');
  update({ uiDisplays: aosp15.replace('visible=true flags= sideHint=TOP boundingRects=null',
    'visible=true flags= sideHint=TOP boundingRects=null\n      InsetsSource id=3 type=ime frame=[0,255][400,410] visible=true') });
  const standaloneText = commandWithEnv(standaloneUiEnv, 'text', 's21',
    ...uiApproved, '--task-dir', uiDir, '--value', searchText);
  expectBlocked('UI_TARGET_OCCLUDED', standaloneText);
  windowEvidence(standaloneText, 'visible-inset');
  update({ uiDetailed: aosp15 + '\n' + aospWindows, uiDisplays: '', uiWindows: '' });
  expectBlocked('USAGE', commandWithEnv(standaloneUiEnv, 'text', 's21', ...uiApproved, '--value', searchText));
  update({ uiDetailed: '', uiDisplays: '', uiWindows: '' });
  windowEvidence(blocked('UI_WINDOW_UNVERIFIED', 'tap', 's21', ...uiApproved, ...addSound), 'window-dump-unavailable');
  assert.equal(uiCalls().length, beforeWindowFailures);
  update({ uiXml: null, backgroundOnUiTap: false, background: false });
  if (priorUiHome === undefined) delete env.HOME; else env.HOME = priorUiHome;
  if (priorUiTaskDir === undefined) delete env.CODEX_WORKER_TASK_DIR; else env.CODEX_WORKER_TASK_DIR = priorUiTaskDir;

  console.log('device-kit android-ui-window scenarios passed');
});
