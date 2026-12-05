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
  const beforeUi = uiCalls().length;
  const beforeUiCalls = calls().length;
  const logFile = path.join(dir, 'log.tsv');
  const priorUiLog = fs.readFileSync(logFile, 'utf8');
  const standaloneUiEnv = { ...env, CODEX_WORKER_TASK_DIR: '' };
  expectBlocked('USAGE', commandWithEnv(standaloneUiEnv, 'tap', 's21', ...uiApproved, '--element-text', 'Add sound'));
  const outsideTask = path.join(dir, task);
  const wrongTask = path.join(path.dirname(uiDir), 'other-task');
  const nonTask = path.join(env.HOME, '.claude/orchestrator', 'other', task);
  for (const invalid of [outsideTask, wrongTask, nonTask, env.HOME, path.parse(uiDir).root]) {
    fs.mkdirSync(invalid, { recursive: true });
    expectBlocked('EVIDENCE_PATH', commandWithEnv({ ...standaloneUiEnv, ORCH_ROOT: dir }, 'tap', 's21',
      ...uiApproved, '--task-dir', invalid, '--element-text', 'Add sound'));
    expectBlocked('EVIDENCE_PATH', commandWithEnv({ ...env, CODEX_WORKER_TASK_DIR: invalid }, 'tap', 's21',
      ...uiApproved, '--element-text', 'Add sound'));
  }
  const outsideAlias = path.join(path.dirname(uiDir), 'outside-alias');
  fs.symlinkSync(outsideTask, outsideAlias);
  expectBlocked('EVIDENCE_PATH', commandWithEnv(standaloneUiEnv, 'tap', 's21', ...uiApproved,
    '--task-dir', outsideAlias, '--element-text', 'Add sound'));
  blocked('EVIDENCE_PATH', 'tap', 's21', ...uiApproved, '--task-dir', wrongTask, '--element-text', 'Add sound');
  blocked('PROTECTED_APP', 'tap', 's21', ...uiApproved, '--element-text', 'Not on card');
  blocked('PROTECTED_APP', 'text', 's21', ...uiApproved, '--value', searchText + ' ', '--submit');
  assert.match(blocked('PROTECTED_APP', 'text', 's21', ...androidAccount, ...approval('C-fixture-ui-no-submit'),
    '--value', searchText, '--submit').stderr, /submit must be explicitly enabled/);
  blocked('EVIDENCE_PATH', 'ui-dump', 's21', ...uiApproved, '--out', path.join(dir, 'outside.xml'));
  fs.symlinkSync(dir, path.join(uiDir, 'escape'));
  blocked('EVIDENCE_PATH', 'ui-dump', 's21', ...uiApproved, '--out', path.join(uiDir, 'escape', 'outside.xml'));
  blocked('USAGE', 'tap', 's21', ...uiApproved, '--element-text', 'Add sound', '--element-desc', 'Search');
  blocked('USAGE', 'tap', 's21', ...uiApproved, '--x', '10', '--y', '20');
  blocked('USAGE', 'tap', 'iphone11', ...uiApproved, '--element-text', 'Add sound');
  blocked('USAGE', 'text', 'iphone11', ...uiApproved, '--value', searchText);
  assert.equal(calls().length, beforeUiCalls);
  update({ background: true });
  blocked('FOREGROUND_MISMATCH', 'tap', 's21', ...uiApproved, '--element-text', 'Add sound');
  update({ background: false, loseFocusOnUiDump: true });
  blocked('FOREGROUND_MISMATCH', 'tap', 's21', ...uiApproved, '--element-text', 'Add sound');
  update({ background: false, loseFocusOnUiDump: false, dumpMode: 'device-error' });
  const uiOut = path.join(uiDir, 'approved-ui.xml');
  assert.equal(fs.readFileSync(logFile, 'utf8'), priorUiLog);
  update({ dumpMode: null, uiXml: uiXml.replace('focused="true"', 'focused="false"')
    .replace('comment_box" focused="false"', 'comment_box" focused="true"') });
  blocked('UI_FIELD_UNVERIFIED', 'text', 's21', ...uiApproved, '--value', searchText);
  const addSound = ['--element-text', 'Add sound'];
  update({ uiXml, uiIme: true });
  blocked('UI_TARGET_OCCLUDED', 'tap', 's21', ...uiApproved, ...addSound);
  blocked('UI_TARGET_OCCLUDED', 'text', 's21', ...uiApproved, '--value', searchText);
  update({ uiIme: false, uiAbove: true });
  blocked('UI_TARGET_OCCLUDED', 'tap', 's21', ...uiApproved, ...addSound);
  update({ uiAbove: false, uiXml: uiXml.replace('[10,10][110,50]', '[10,0][110,10]') });
  blocked('UI_TARGET_OCCLUDED', 'tap', 's21', ...uiApproved, ...addSound);
  update({ uiXml, uiXmlSequence: [uiXml, uiXml.replace('[10,10][110,50]', '[20,10][120,50]')] });
  const moved = blocked('UI_TARGET_CHANGED', 'tap', 's21', ...uiApproved, ...addSound);
  assert.deepEqual(JSON.parse(moved.stdout).details.afterBounds, [20, 10, 120, 50]);
  assert.equal(fs.readFileSync(logFile, 'utf8'), priorUiLog);
  update({ dumpMode: 'device-error' });
  assert.match(blocked('UI_DUMP_UNAVAILABLE', 'ui-dump', 's21', ...uiApproved, '--out', uiOut).stderr, /dump unavailable/);
  assert.ok(!fs.existsSync(uiOut));
  update({ dumpMode: null });
  const dump = (file) => fs.readFileSync(file, 'utf8');
  assert.equal(pass('ui-dump', 's21', ...uiApproved, '--out', uiOut).foreground, true);
  const codeTask = path.join(env.HOME, 'code/.claude-data/orchestrator', project, 'tasks', task);
  fs.mkdirSync(codeTask, { recursive: true });
  const standaloneOut = path.join(codeTask, 'standalone.xml');
  const standaloneDump = commandWithEnv(standaloneUiEnv, 'ui-dump', 's21', ...uiApproved,
    '--task-dir', codeTask, '--out', standaloneOut);
  assert.equal(standaloneDump.status, 0, standaloneDump.stderr);
  assert.equal(JSON.parse(standaloneDump.stdout).out, path.join(fs.realpathSync(codeTask), 'standalone.xml'));
  const taskAlias = path.join(dir, 'ui-task-alias');
  fs.symlinkSync(uiDir, taskAlias);
  assert.equal(pass('ui-dump', 's21', ...uiApproved, '--task-dir', taskAlias,
    '--out', path.join(taskAlias, 'alias.xml')).foreground, true);
  assert.match(dump(uiOut), /Add sound/);
  assert.match(dump(uiOut), /José Feliciano/);
  assert.match(dump(uiOut), /text="Help"/);
  assert.match(dump(uiOut), /\[REDACTED\]/);
  assert.doesNotMatch(dump(uiOut), /fixture existing query|@fixture_handle|synthetic@example|010-0101|foreign fixture|com.example.unrelated|Channel 123|Unlisted detail|Other Row Label|Other Artist/);
  const unresolvedUi = blocked('UI_TARGET_UNRESOLVED', 'tap', 's21', ...uiApproved, '--element-text', 'Feliz Navidad');
  const unresolvedReceipt = JSON.parse(unresolvedUi.stdout).details;
  assert.equal(unresolvedReceipt.matches, 2);
  assert.equal(dump(unresolvedReceipt.uiDump), dump(uiOut));
  blocked('UI_TARGET_UNRESOLVED', 'tap', 's21', ...uiApproved, '--element-text', 'Feliz Navidad', '--row-text', 'Missing song');
  assert.equal(uiCalls().length, beforeUi);
  const tapped = pass('tap', 's21', ...uiApproved, '--element-text', 'Add sound');
  assert.equal(tapped.foreground, true);
  assert.equal(tapped.window, 'f00');
  assert.deepEqual(tapped.bounds, [10, 10, 110, 50]);
  assert.deepEqual(tapped.afterBounds, tapped.bounds);
  assert.equal(tapped.boundsUnchanged, true);
  assert.equal(path.dirname(tapped.screenshot), fs.realpathSync(uiDir));
  assert.ok(fs.existsSync(tapped.screenshot));
  assert.equal(pass('tap', 's21', ...uiApproved, '--element-desc', 'Search').tapped, true);
  // A clickable child inside the approved control is part of it, not an occluder (S21 sound entry).
  update({ uiXml: uiXml.replace('uiNode-placeholder', '').replace(
    '<node package="' + env.FIXTURE_BUNDLE + '" enabled="true" password="false" content-desc="Search" clickable="true" bounds="[120,10][200,50]"></node>',
    uiNode('content-desc="Search" clickable="true" bounds="[120,10][200,50]"',
      uiNode('class="android.widget.Button" clickable="true" bounds="[120,10][190,50]"'))) });
  assert.equal(pass('tap', 's21', ...uiApproved, '--element-desc', 'Search').tapped, true);
  update({ uiXml });
  // A bottom-sheet scrim earlier in the hierarchy is drawn below the target; a later one covers it.
  const scrim = uiNode('resource-id="fixture:id/touch_outside" clickable="true" bounds="[0,0][400,700]"');
  const rootOpen = uiXml.indexOf('>', uiXml.indexOf('<node')) + 1;
  update({ uiXml: uiXml.slice(0, rootOpen) + scrim + uiXml.slice(rootOpen) });
  assert.equal(pass('tap', 's21', ...uiApproved, '--element-desc', 'Search').tapped, true);
  const rootClose = uiXml.lastIndexOf('</node></hierarchy>');
  update({ uiXml: uiXml.slice(0, rootClose) + scrim + uiXml.slice(rootClose) });
  const scrimCovered = blocked('UI_TARGET_UNRESOLVED', 'tap', 's21', ...uiApproved, '--element-desc', 'Search');
  assert.match(JSON.stringify(scrimCovered), /covered-by-later-node/);
  update({ uiXml });
  assert.equal(pass('tap', 's21', ...uiApproved, '--element-text', 'Feliz Navidad', '--row-text', 'José Feliciano').tapped, true);
  assert.equal(pass('tap', 's21', ...uiApproved, '--element-id', searchId, '--row-text', 'José Feliciano').tapped, true);
  assert.deepEqual(uiCalls().slice(beforeUi).map(call => call.args.at(-1)), [
    "'input' 'tap' '60' '30'", "'input' 'tap' '160' '30'", "'input' 'tap' '160' '30'", "'input' 'tap' '160' '30'", "'input' 'tap' '100' '190'", "'input' 'tap' '220' '190'" ]);
  update({ uiXmlAfterText: uiXml.replace('fixture existing query', searchText) });
  assert.equal(pass('text', 's21', ...uiApproved, '--value', searchText).submitted, false);
  assert.equal(pass('text', 's21', ...uiApproved, '--value', searchText, '--submit').submitted, true);
  assert.deepEqual(uiCalls().slice(beforeUi + 6).map(call => call.args.at(-1)), [
    "'input' 'text' 'Feliz Navidad'", "'input' 'text' 'Feliz Navidad'", "'input' 'keyevent' 'KEYCODE_ENTER'" ]);
  const beforeUiSubmitFailure = uiCalls().length;
  update({ uiXmlAfterText: uiXml.replace('focused="true"', 'focused="false"') });
  blocked('UI_FIELD_UNVERIFIED', 'text', 's21', ...uiApproved, '--value', searchText, '--submit');
  blocked('UI_FIELD_UNVERIFIED', 'text', 's21', ...uiApproved, '--value', searchText);
  assert.equal(uiCalls().length, beforeUiSubmitFailure + 1);
  // A trailing clear button may narrow the field after input; any other bounds change still fails.
  update({ uiXmlAfterText: uiXml.replace('fixture existing query', searchText).replace('[0,260][380,310]', '[0,260][290,310]') });
  const shrunk = pass('text', 's21', ...uiApproved, '--value', searchText, '--submit');
  assert.equal(shrunk.submitted, true);
  assert.equal(shrunk.boundsUnchanged, false);
  for (const moved of ['[5,260][290,310]', '[0,262][290,310]', '[0,260][390,310]']) {
    update({ uiXmlAfterText: uiXml.replace('fixture existing query', searchText).replace('[0,260][380,310]', moved) });
    blocked('UI_FIELD_UNVERIFIED', 'text', 's21', ...uiApproved, '--value', searchText, '--submit');
  }
  update({ uiXml, uiXmlAfterText: null, backgroundOnUiTap: true });
  const beforeCapture = calls().length;
  blocked('FOREGROUND_MISMATCH', 'tap', 's21', ...uiApproved, '--element-text', 'Add sound');
  assert.ok(!calls().slice(beforeCapture).some(call => call.tool === 'adb' && call.args.includes('screencap')));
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

  const beforeWindowFailures = uiCalls().length + 1;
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

  console.log('device-kit android-ui scenarios passed');
});
