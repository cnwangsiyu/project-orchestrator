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
  // Occluder, row-selector and text-input scenarios (split from device-kit-android-ui-scenarios.mjs).
  const beforeUi = uiCalls().length;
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
    "'input' 'tap' '160' '30'", "'input' 'tap' '160' '30'", "'input' 'tap' '100' '190'", "'input' 'tap' '220' '190'" ]);
  update({ uiXmlAfterText: uiXml.replace('fixture existing query', searchText) });
  assert.equal(pass('text', 's21', ...uiApproved, '--value', searchText).submitted, false);
  assert.equal(pass('text', 's21', ...uiApproved, '--value', searchText, '--submit').submitted, true);
  assert.deepEqual(uiCalls().slice(beforeUi + 4).map(call => call.args.at(-1)), [
    "'input' 'text' 'Feliz Navidad'", "'input' 'text' 'Feliz Navidad'", "'input' 'keyevent' 'KEYCODE_ENTER'" ]);
  const beforeUiSubmitFailure = uiCalls().length;
  update({ uiXmlAfterText: uiXml.replace('focused="true"', 'focused="false"') });
  blocked('UI_FIELD_UNVERIFIED', 'text', 's21', ...uiApproved, '--value', searchText, '--submit');
  blocked('UI_FIELD_UNVERIFIED', 'text', 's21', ...uiApproved, '--value', searchText);
  assert.equal(uiCalls().length, beforeUiSubmitFailure + 1);
  // A trailing clear button may narrow the field after input; any other bounds change still fails.
  update({ uiXml, uiXmlAfterText: uiXml.replace('fixture existing query', searchText).replace('[0,260][380,310]', '[0,260][290,310]') });
  const shrunk = pass('text', 's21', ...uiApproved, '--value', searchText, '--submit');
  assert.equal(shrunk.submitted, true);
  assert.equal(shrunk.boundsUnchanged, false);
  for (const moved of ['[5,260][290,310]', '[0,262][290,310]', '[0,260][390,310]']) {
    update({ uiXml, uiXmlAfterText: uiXml.replace('fixture existing query', searchText).replace('[0,260][380,310]', moved) });
    blocked('UI_FIELD_UNVERIFIED', 'text', 's21', ...uiApproved, '--value', searchText, '--submit');
  }
  update({ uiXml, uiXmlAfterText: null, backgroundOnUiTap: true });
  const beforeCapture = calls().length;
  blocked('FOREGROUND_MISMATCH', 'tap', 's21', ...uiApproved, '--element-text', 'Add sound');
  assert.ok(!calls().slice(beforeCapture).some(call => call.tool === 'adb' && call.args.includes('screencap')));
  update({ uiXml: null, backgroundOnUiTap: false, background: false });
  if (priorUiHome === undefined) delete env.HOME; else env.HOME = priorUiHome;
  if (priorUiTaskDir === undefined) delete env.CODEX_WORKER_TASK_DIR; else env.CODEX_WORKER_TASK_DIR = priorUiTaskDir;

  console.log('device-kit android-ui-text scenarios passed');
});
