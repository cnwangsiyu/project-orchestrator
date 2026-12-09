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
  const accountDump = path.join(uiDir, 'card-required.xml');
  blocked('PROTECTED_APP', 'ui-dump', 's21', ...androidAccount, '--out', accountDump);
  assert.ok(!fs.existsSync(accountDump));
  blocked('PROTECTED_APP', 'dumpsys', 's21', ...androidAccount, '--service', 'package', '--out', path.join(dir, 'card-required.txt'));
  blocked('PROTECTED_APP', 'keyevent', 's21', ...androidAccount, '--key', 'BACK');
  blocked('PROTECTED_APP', 'dismiss-debug-dialog', 's21', ...androidAccount);
  blocked('PROTECTED_APP', 'tap', 's21', ...uiApproved, '--element-text', 'Not on card');
  blocked('PROTECTED_APP', 'text', 's21', ...uiApproved, '--value', searchText + ' ', '--submit');
  assert.match(blocked('PROTECTED_APP', 'text', 's21', ...androidAccount, ...approval('C-fixture-ui-no-submit'),
    '--value', searchText, '--submit').stderr, /submit must be explicitly enabled/);
  blocked('EVIDENCE_PATH', 'ui-dump', 's21', ...uiApproved, '--out', path.join(dir, 'outside.xml'));
  fs.symlinkSync(dir, path.join(uiDir, 'escape'));
  blocked('EVIDENCE_PATH', 'ui-dump', 's21', ...uiApproved, '--out', path.join(uiDir, 'escape', 'outside.xml'));
  blocked('USAGE', 'tap', 's21', ...uiApproved, '--element-text', 'Add sound', '--element-desc', 'Search');
  blocked('PROTECTED_APP', 'tap', 's21', ...uiApproved, '--x', '10', '--y', '20');
  blocked('OWNER_UNVERIFIED', 'tap', 'iphone11', ...uiApproved, '--element-text', 'Add sound');
  blocked('OWNER_UNVERIFIED', 'text', 'iphone11', ...uiApproved, '--value', searchText);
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
  update({ uiXml: null, backgroundOnUiTap: false, background: false });
  if (priorUiHome === undefined) delete env.HOME; else env.HOME = priorUiHome;
  if (priorUiTaskDir === undefined) delete env.CODEX_WORKER_TASK_DIR; else env.CODEX_WORKER_TASK_DIR = priorUiTaskDir;

});

withDeviceFixture(({ dir, env, task, project, bundle, app, setupAndroid, update, calls, pass, blocked, register, isUiDump, isInput }) => {
  setupAndroid();
  const uiDir = path.join(dir, '.claude/orchestrator', project, 'tasks', task);
  fs.mkdirSync(uiDir, { recursive: true });
  const out = path.join(uiDir, 'owned-ui.xml');
  const dump = ['ui-dump', 's21', '--bundle', bundle, '--task-dir', uiDir, '--out', out];

  register('s21', 'other-project', '2.0/2');
  const before = calls().length;
  blocked('WRONG_OWNER', ...dump);
  register('s21', project, '2.0/2', 'earlier-task', { replacement: { phase: 'pending' } });
  blocked('OWNER_UNVERIFIED', ...dump);
  assert.ok(!calls().slice(before).some(isUiDump));
  assert.ok(!fs.existsSync(out));
  register('s21', project, '2.0/2', 'earlier-task');

  const ownedNode = `<node package="${bundle}" text="Fixture screen" content-desc="Panel details"` +
    ' bounds="[0,0][400,700]">';
  const field = `<node package="${bundle}" class="android.widget.EditText" resource-id="${bundle}:id/query"` +
    ' focused="true" enabled="true" password="false" text="Fixture value" bounds="[10,50][180,90]"/>';
  const foreignNode = '<node package="com.example.unrelated" text="foreign content" content-desc="foreign description">';
  const foreignChild = field.replace('focused="true"', 'focused="false"').replace('Fixture value', 'hidden subtree');
  const uiXml = `<hierarchy>${ownedNode}${field}${foreignNode}${foreignChild}</node></node></hierarchy>`;
  update({ uiXml });
  assert.equal(pass(...dump).foreground, true);
  const xml = fs.readFileSync(out, 'utf8');
  assert.match(xml, /text="Fixture screen" content-desc="Panel details"/);
  assert.match(xml, /text="Fixture value"/);
  assert.doesNotMatch(xml, /foreign|hidden subtree|\[REDACTED\]/);

  const failedOut = path.join(uiDir, 'foreign.xml');
  const probe = [...dump.slice(0, -1), failedOut];
  const expectForeign = () => {
    const result = blocked('FOREIGN_FOCUS', ...probe);
    assert.match(result.stderr, /focused Android package is com\.example\.unrelated/);
    assert.equal(JSON.parse(result.stdout).details.focusedPackage, 'com.example.unrelated');
    assert.ok(!fs.existsSync(failedOut));
  };
  update({ background: true });
  const beforeForeign = calls().filter(isUiDump).length;
  expectForeign();
  assert.equal(calls().filter(isUiDump).length, beforeForeign, 'refuse foreign focus before requesting a hierarchy');
  update({ background: false, loseFocusOnUiDump: true });
  expectForeign();
  assert.equal(calls().filter(isUiDump).length, beforeForeign + 1);
  update({ background: false, loseFocusOnUiDump: false, uiXml: `<hierarchy>${foreignNode}</node></hierarchy>` });
  blocked('FOREGROUND_MISMATCH', ...probe);
  assert.ok(!fs.existsSync(failedOut));

  update({ uiXml });
  const typed = pass('text', 's21', ...app, '--value', 'sample input', '--submit');
  assert.equal(typed.submitted, true);
  assert.deepEqual(calls().filter(isInput).slice(-2).map(call => call.args.at(-1)),
    ["'input' 'text' 'sample input'", "'input' 'keyevent' 'KEYCODE_ENTER'"]);
  const inputCount = calls().filter(isInput).length;
  blocked('USAGE', 'keyevent', 's21', ...app, '--key', 'ENTER');
  assert.equal(calls().filter(isInput).length, inputCount);
  assert.equal(pass('keyevent', 's21', '--bundle', bundle, '--key', 'BACK').foreground, true);
  assert.equal(pass('keyevent', 's21', ...app, '--key', 'HOME').foreground, false);
  update({ background: false });
  assert.equal(pass('keyevent', 's21', ...app, '--key', 'POWER').screen, 'off-or-dozing');

  const diagnostic = path.join(dir, 'owned-meminfo.txt');
  blocked('USAGE', 'dumpsys', 's21', ...app, '--service', 'settings', '--out', diagnostic);
  assert.ok(!fs.existsSync(diagnostic));
  assert.equal(pass('dumpsys', 's21', ...app, '--service', 'meminfo', '--out', diagnostic).service, 'meminfo');
  assert.match(fs.readFileSync(diagnostic, 'utf8'), /fixture scoped meminfo/);

  update({ uiXml: null, awake: true, locked: false, dialog: 'confirm-after-tap' });
  const dismissal = pass('dismiss-debug-dialog', 's21', ...app, '--out', path.join(dir, 'owned-dismissed'));
  assert.equal(dismissal.dismissed, true);
  assert.equal(dismissal.confirmed, true);
  assert.deepEqual(calls().filter(isInput).slice(-2).map(call => call.args.at(-1)),
    ["'input' 'tap' '100' '250'", "'input' 'tap' '150' '170'"]);
  const dismissLog = fs.readFileSync(path.join(dir, 'log.tsv'), 'utf8');
  assert.match(dismissLog, /action=dismiss-debug-dialog-tap.*lease-owned button=IGNORE_FOREVER/);
  assert.match(dismissLog, /action=dismiss-debug-dialog-tap.*lease-owned button=CONFIRM/);

  env.FIXTURE_BUNDLE = 'com.airwatch.androidagent';
  register('s21', project, '2.0/2');
  blocked('PROTECTED_APP', 'ui-dump', 's21', '--bundle', env.FIXTURE_BUNDLE, '--task-dir', uiDir, '--out', failedOut);
  assert.ok(!fs.existsSync(failedOut));
});

console.log('device-kit android-ui scenarios passed');
