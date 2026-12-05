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
  assert.equal(pass('tap', 's21', ...uiApproved, '--element-text', 'Feliz Navidad', '--row-text', 'José Feliciano').tapped, true);
  assert.equal(pass('tap', 's21', ...uiApproved, '--element-id', searchId, '--row-text', 'José Feliciano').tapped, true);
  assert.deepEqual(uiCalls().slice(beforeUi).map(call => call.args.at(-1)), [
    "'input' 'tap' '60' '30'", "'input' 'tap' '160' '30'", "'input' 'tap' '160' '30'", "'input' 'tap' '100' '190'", "'input' 'tap' '220' '190'" ]);
  update({ uiXmlAfterText: uiXml.replace('fixture existing query', searchText) });
  assert.equal(pass('text', 's21', ...uiApproved, '--value', searchText).submitted, false);
  assert.equal(pass('text', 's21', ...uiApproved, '--value', searchText, '--submit').submitted, true);
  assert.deepEqual(uiCalls().slice(beforeUi + 5).map(call => call.args.at(-1)), [
    "'input' 'text' 'Feliz Navidad'", "'input' 'text' 'Feliz Navidad'", "'input' 'keyevent' 'KEYCODE_ENTER'" ]);
  const beforeUiSubmitFailure = uiCalls().length;
  update({ uiXmlAfterText: uiXml.replace('focused="true"', 'focused="false"') });
  blocked('UI_FIELD_UNVERIFIED', 'text', 's21', ...uiApproved, '--value', searchText, '--submit');
  blocked('UI_FIELD_UNVERIFIED', 'text', 's21', ...uiApproved, '--value', searchText);
  assert.equal(uiCalls().length, beforeUiSubmitFailure + 1);
  update({ uiXml, uiXmlAfterText: null, backgroundOnUiTap: true });
  const beforeCapture = calls().length;
  blocked('FOREGROUND_MISMATCH', 'tap', 's21', ...uiApproved, '--element-text', 'Add sound');
  assert.ok(!calls().slice(beforeCapture).some(call => call.tool === 'adb' && call.args.includes('screencap')));
  update({ uiXml: null, backgroundOnUiTap: false, background: false });
  if (priorUiHome === undefined) delete env.HOME; else env.HOME = priorUiHome;
  if (priorUiTaskDir === undefined) delete env.CODEX_WORKER_TASK_DIR; else env.CODEX_WORKER_TASK_DIR = priorUiTaskDir;

  console.log('device-kit android-ui scenarios passed');
});
