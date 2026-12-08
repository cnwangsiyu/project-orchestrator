import '../lib/suite-entry.mjs';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { withDeviceFixture } from './fixtures/device-kit.mjs';

withDeviceFixture(({ lease, update, register, bundle, label, project, task, app, pass, blocked,
  packageDir, appPin, approval, addCard, appendCards, card, plan, registryPath, calls, dir }) => {
  const id = 'iphone11', runner = 'org.example.fixture.wda', cardId = 'C-fixture-ios-tap';
  const runnerArgs = ['--wda-bundle', runner, '--wda-name', 'Fixture WDA', '--wda-session', 'FWDA'];
  const selection = ['--element-id', 'fixture.record'];
  const base = [...app, ...runnerArgs];
  const args = [...base, ...approval(cardId), ...selection];
  const opts = { devices: [id], deviceTestPackage: bundle, testArtifactSha256: appPin,
    deviceTestUiTargets: ['id:fixture.record', 'text:Start Recording', 'desc:Start Recording', 'text:It\'s "recording"'] };
  const rows = () => calls().filter(row => row.tool === 'wda');
  const clicks = () => rows().filter(row => row.args[1].endsWith('/click'));
  const notTapped = (kind, ...args) => {
    const before = clicks().length;
    const got = blocked(kind, 'tap', id, ...args);
    assert.equal(clicks().length, before);
    return got;
  };

  lease('iphone8');
  blocked('IOS_TAP_UNAVAILABLE', 'tap', 'iphone8', ...args);
  blocked('LEASE_REQUIRED', 'tap', id, ...args);
  lease(id);
  update({ wdaTap: true, wdaBundle: runner, wdaRunnerPid: 201, iosPID: 0 });
  register(id);
  const at = Math.floor(Date.now() / 1000);
  const registry = (appRow, runnerRow) => fs.writeFileSync(registryPath, JSON.stringify({
    schema: 1, devices: { [id]: {
      [bundle]: { project, task, name: label, version: '2.0/2', at, ...appRow },
      [runner]: { project, task: 'runner-task', name: 'Fixture WDA', version: '1.0/1', at, ...runnerRow },
    } },
  }));
  addCard(cardId, opts);
  const { testArtifactSha256, ...unpinned } = opts;
  addCard('C-unpinned', unpinned);
  addCard('C-restore-only', { ...unpinned, restoreArtifactSha256: appPin });
  addCard('C-device', { ...opts, devices: ['iphone8'] });
  addCard('C-package', { ...opts, deviceTestPackage: runner });
  addCard('C-hash', { ...opts, testArtifactSha256: 'f'.repeat(64) });
  addCard('C-other-project', opts, { project: 'wrong-project' });
  appendCards(card('C-denied', 'asked', project, opts), card('C-denied', 'answered', project, { approved: false }));
  appendCards(card('C-open', 'asked', project, opts));
  notTapped('USAGE', ...base, ...approval(cardId), '--x', '20');
  notTapped('USAGE', ...args, '--element-text', 'Start Recording');
  notTapped('USAGE', ...args, '--row-text', 'row');
  notTapped('IOS_TAP_UNAVAILABLE', ...app, ...approval(cardId), ...selection);
  notTapped('PROTECTED_APP', ...base, ...selection);
  for (const blockedCard of ['C-unpinned', 'C-restore-only', 'C-device', 'C-package', 'C-other-project', 'C-denied', 'C-open']) {
    notTapped('PROTECTED_APP', ...base, ...approval(blockedCard), ...selection);
  }
  notTapped('PROTECTED_APP', ...base, ...approval(cardId), '--element-id', 'unlisted');
  notTapped('PROTECTED_APP', ...args); // Installed version exists but has no verified kit provenance.
  update({ coreMissing: true });
  notTapped('APP_GUARD_REFUSED', ...args);
  update({ coreMissing: false });
  assert.equal(rows().length, 0);

  pass('install', id, ...app, '--artifact', packageDir, '--sha256', testArtifactSha256);
  update({ iosPID: 200 });
  const badRunner = (reason, ...opts) => {
    const got = notTapped(reason, ...opts);
    assert.match(got.stderr, /registered to the lease project; borrowed or shared runners are not supported/);
    assert.equal(rows().length, 0);
    return got;
  };
  badRunner('OWNER_UNVERIFIED', ...args); // No registered runner.
  const foreignProject = 'runner-owner';
  registry({}, { project: foreignProject });
  assert.match(badRunner('WRONG_OWNER', ...args).stderr, /OWNED-BY-OTHER runner-owner/);
  const loan = { owner: foreignProject, project, task };
  registry({}, { project: foreignProject, replacement: { ...loan, phase: 'pending' } });
  badRunner('WRONG_OWNER', ...args);
  registry({}, { replacement: { ...loan, phase: 'active' } });
  badRunner('OWNER_UNVERIFIED', ...args);
  registry({}, { name: 'Other WDA' });
  assert.match(badRunner('OWNER_UNVERIFIED', ...args).stderr, /--wda-name must match/);
  registry({ task: 'wrong-task' });
  notTapped('OWNER_UNVERIFIED', ...args);
  registry({ project: 'wrong-project' });
  notTapped('WRONG_OWNER', ...args);
  registry();
  notTapped('PROTECTED_APP', ...base, ...approval('C-hash'), ...selection);
  update({ coreAppURL: 'file:///private/var/containers/Bundle/Application/reinstalled/Fixture.app/' });
  notTapped('PROTECTED_APP', ...args);
  update({ coreAppURL: null, wdaRunnerPid: 0 });
  notTapped('IOS_TAP_UNAVAILABLE', ...args);
  update({ wdaRunnerPid: 201, iosPID: 0 });
  notTapped('FOREGROUND_MISMATCH', ...args);
  update({ iosPID: 200 });
  assert.equal(rows().length, 0);

  for (const build of [
    { productBundleIdentifier: 'org.example.other.wda' },
    { bundleId: runner, productBundleIdentifier: 'org.example.other.wda' },
    {},
  ]) {
    const before = rows().length;
    update({ wdaStatusBuild: build });
    notTapped('WDA_UNAVAILABLE', ...args);
    assert.deepEqual(rows().slice(before).map(row => row.args), [['GET', '/status']]);
  }
  const beforeForward = rows().length;
  update({ wdaStatusBuild: undefined, wdaSeparateListener: true });
  assert.match(notTapped('WDA_UNAVAILABLE', ...args).stderr, /listener is not the owned iproxy process/);
  assert.equal(rows().length, beforeForward);
  update({ wdaSeparateListener: false });

  for (const [state, kind] of [
    [{ wdaDefault: 'auto', wdaDefaultAlert: 'accept' }, 'IOS_TAP_UNAVAILABLE'],
    [{ wdaAutoSelector: 'any' }, 'IOS_TAP_UNAVAILABLE'],
    [{ wdaWrongSession: true }, 'IOS_TAP_UNAVAILABLE'],
    [{ wdaWidth: 400 }, 'IOS_TAP_UNAVAILABLE'],
    [{ wdaAlertUnknown: true }, 'IOS_TAP_UNAVAILABLE'],
    [{ wdaForeground: 'com.apple.Preferences' }, 'FOREGROUND_MISMATCH'],
    [{ wdaForeground: 'com.apple.springboard' }, 'FOREGROUND_MISMATCH'],
    [{ wdaForeground: 'org.example.other' }, 'FOREGROUND_MISMATCH'],
    [{ wdaForegroundPid: 999 }, 'FOREGROUND_MISMATCH'],
    [{ wdaAmbiguousForeground: true }, 'FOREGROUND_MISMATCH'],
    [{ wdaLocked: true }, 'FOREGROUND_MISMATCH'],
    [{ wdaSwitchAt: 3 }, 'FOREGROUND_MISMATCH'],
    [{ wdaMissingRoot: true }, 'UI_TARGET_UNRESOLVED'],
    [{ wdaMatches: 0 }, 'UI_TARGET_UNRESOLVED'],
    [{ wdaMatches: 2 }, 'UI_TARGET_UNRESOLVED'],
    [{ wdaName: 'not-an-exact-match' }, 'UI_TARGET_UNRESOLVED'],
    [{ wdaLabel: 'fixture.record' }, 'UI_TARGET_UNRESOLVED'],
    [{ wdaHittable: false }, 'UI_TARGET_UNRESOLVED'],
    [{ wdaX: 500 }, 'UI_TARGET_UNRESOLVED'],
    [{ wdaMoved: true }, 'UI_TARGET_CHANGED'],
    [{ wdaNewHandle: true }, 'UI_TARGET_CHANGED'],
  ]) {
    update(state);
    notTapped(kind, ...args);
    update(Object.fromEntries(Object.keys(state).map(name => [name, undefined])));
  }

  update({ wdaAlert: 'password=fixture-value\nsecond line', wdaAlertAt: 3, wdaSwitchAt: 3 });
  const alert = notTapped('ALERT_PRESENT', ...args);
  assert.doesNotMatch(alert.stdout + alert.stderr, /fixture-value|second line/);
  fs.writeFileSync(plan, JSON.stringify([['tap', ...args], ['tap', ...args]]));
  assert.equal(JSON.parse(blocked('ALERT_PRESENT', 'run', id, '--plan', plan).stdout).details.cancelled, 1);
  update({ wdaAlert: null, wdaAlertAt: null, wdaSwitchAt: null });

  const start = rows().length;
  update({ wdaStatusBuild: { bundleId: runner } });
  const result = pass('tap', id, ...args);
  assert.equal(result.tapped, true);
  assert.equal(result.bundle, bundle);
  const requests = rows().slice(start);
  assert.deepEqual(requests[0].args, ['GET', '/status']);
  const samples = requests.filter(row => row.args[1] === '/element/approved-root/elements');
  assert.equal(samples.length, 2);
  assert.ok(samples[1].at - samples[0].at >= 300);
  assert.ok(requests.filter(row => row.args[0] === 'POST').every(row =>
    ['/elements', '/element/approved-root/elements', '/element/approved-control/click'].includes(row.args[1])));
  assert.deepEqual(clicks()[0].body, {});
  for (const option of ['--element-text', '--element-desc']) {
    assert.equal(pass('tap', id, ...base, ...approval(cardId), option, 'Start Recording').tapped, true);
  }
  update({ wdaLabel: 'It\'s "recording"' });
  assert.equal(pass('tap', id, ...base, ...approval(cardId), '--element-text', 'It\'s "recording"').tapped, true);
  assert.equal(clicks().length, 4);
  update({ wdaLabel: null, wdaClickFailed: true });
  blocked('TAP_UNVERIFIED', 'tap', id, ...args);
  assert.equal(clicks().length, 5);
  update({ wdaClickFailed: false, wdaAlert: 'Allow once?', wdaAlertAt: 4 });
  assert.equal(JSON.parse(blocked('ALERT_PRESENT', 'tap', id, ...args).stdout).details.tapped, true);
  assert.equal(clicks().length, 6);
  const journal = fs.readFileSync(path.join(dir, 'log.tsv'), 'utf8');
  assert.match(journal, /action=tap .*approved-card=C-fixture-ios-tap target="id:fixture.record" result=PASS/);
  assert.match(journal, /action=tap .*result=TAP_UNVERIFIED/);
  assert.match(journal, /action=tap .*result=ALERT_PRESENT_AFTER_TAP/);
  assert.ok(!calls().some(row => row.tool === 'xcrun' && row.args.includes('launch')));
  console.log('device-kit ios-tap scenarios passed');
});
