import '../lib/suite-direct-hint.mjs';
import assert from 'node:assert/strict';
import { withPreparedProfileFixture } from './fixtures/device-kit-wda-start.mjs';

// Every guard in front of the prepared raw tap refuses before any input and
// leaves no runner behind.
withPreparedProfileFixture(({ update, pass, blocked, calls, read, bundle, id, frame, prepare, makePlan, rawGet, rawProof, noProof,
  input, alertPredicate, inAppModal }) => {
  assert.equal(pass(...prepare).targetStopped, true);
  assert.deepEqual(pass('launch', id, '--bundle', bundle, '--no-auto-alerts').pids, [200]);
  const { plan } = makePlan('profile');
  const requireGuardRefusal = (status, code, endpoint) => {
    const from = calls().length;
    const details = JSON.parse(blocked(status, 'run', id, '--plan', plan).stdout).details;
    assert.equal(details.evidence.reasonCode, code);
    assert.equal(details.evidence.tapped, false);
    assert.equal(details.evidence.endpoint, endpoint);
    assert.equal(details.evidence.foregroundReadbacks.at(-1).reasonCode, code);
    assert.equal(details.postDispatchCapture, undefined);
    assert.ok(!calls().slice(from).some(input));
    assert.equal(read().wdaRunnerPid, 0);
    return details;
  };
  update({ wdaRawTapV1: false });
  const unsupported = requireGuardRefusal('IOS_TAP_UNAVAILABLE', 'WDA_RAW_TAP_UNSUPPORTED', rawGet);
  assert.equal(unsupported.action, 'tap');
  assert.deepEqual(rawProof(unsupported.evidence.foregroundReadbacks), noProof);
  update({ wdaRawTapV1: true, wdaRawTapPreflightHang: true });
  const rawTimeout = requireGuardRefusal('WDA_UNAVAILABLE', 'WDA_RAW_TAP_TIMEOUT', rawGet);
  assert.deepEqual(rawProof(rawTimeout.evidence.foregroundReadbacks), noProof);
  update({ wdaRawTapPreflightHang: false });
  for (const [body, field] of [
    ['{"protocol":1,"width":896,"height":414}', { name: 'width', type: 'int', value: 896 }],
    ['{"protocol":1,"width":828,"height":1792,"scale":2}', { name: 'scale', type: 'int', value: 2 }],
    ['{"protocol":true,"width":414,"height":896}', { name: 'protocol', type: 'bool', value: true }],
    ['{"protocol":1,"width":"414","height":896}', { name: 'width', type: 'str', value: '414' }],
    ['{"protocol":1,"width":414.01,"height":896}', { name: 'width', type: 'float', value: 414.01 }],
    ['{"protocol":1,"width":414,"height":1e999}', { name: 'height', type: 'float', value: 'inf' }],
  ]) {
    update({ wdaRawTapPreflightJson: body });
    const invalid = requireGuardRefusal('WDA_UNAVAILABLE', 'WDA_RAW_TAP_UNVERIFIED', rawGet);
    const evidence = rawProof(invalid.evidence.foregroundReadbacks);
    assert.equal(evidence.received, true);
    assert.deepEqual(evidence.expected, noProof.expected);
    assert.deepEqual(evidence.fields.find(row => row.name === field.name), field);
  }
  update({ wdaRawTapPreflightJson: undefined, wdaIgnoreIdleSettings: true });
  const ignored = requireGuardRefusal('IOS_TAP_UNAVAILABLE', 'WDA_IDLE_SETTINGS_UNVERIFIED', 'GET /appium/settings');
  assert.equal(ignored.action, 'wda-status');
  update({ wdaIgnoreIdleSettings: false, wdaIdleDriftAtAlertPredicate: 2 });
  const drift = requireGuardRefusal('IOS_TAP_UNAVAILABLE', 'WDA_IDLE_SETTINGS_UNVERIFIED', 'GET /appium/settings');
  assert.equal(drift.action, 'tap');
  assert.equal(drift.evidence.stage, 'tap-pre-dispatch');
  update({ wdaIdleDriftAtAlertPredicate: undefined, wdaAlertPredicateCount: 0, wdaSpringboardAlertV1: false });
  requireGuardRefusal('WDA_UNAVAILABLE', 'WDA_SPRINGBOARD_PREDICATE_UNSUPPORTED', alertPredicate);
  update({ wdaSpringboardAlertV1: true, wdaSpringboardPredicateHang: true });
  const hung = requireGuardRefusal('WDA_UNAVAILABLE', 'WDA_SPRINGBOARD_PREDICATE_TIMEOUT', alertPredicate);
  assert.equal(hung.cancelled, 2);
  assert.equal(hung.evidence.wdaSessionBound, true);
  assert.equal(hung.evidence.foregroundReadbacks.at(-1).timeoutMs, 2000);
  update({ wdaSpringboardPredicateHang: false, wdaSpringboardProofOverride: { bundleId: bundle } });
  requireGuardRefusal('WDA_UNAVAILABLE', 'WDA_SPRINGBOARD_PREDICATE_UNVERIFIED', alertPredicate);
  update({ wdaSpringboardProofOverride: undefined, wdaSystemAlerts: [{ title: 'Fixture permission', buttons: ['Allow'] }] });
  requireGuardRefusal('ALERT_PRESENT', 'WDA_SPRINGBOARD_PREDICATE_MATCH', alertPredicate);
  const modalFrame = { ...frame, rows: [...frame.rows, { text: 'Updates to our Terms', x: 0.5, y: 0.42, height: 0.02 },
    { text: 'OK', x: 0.5, y: 0.65, height: 0.02 }] };
  update({ wdaSystemAlerts: [], profileClearanceFrames: [frame, modalFrame] });
  const modal = requireGuardRefusal('ALERT_PRESENT', 'DVT_IN_APP_MODAL_VISIBLE', inAppModal);
  assert.equal(modal.action, 'tap', 'recheck the actual dispatch frame, not just calibration');
  const dimmed = { ...frame, anchors: frame.anchors.map(anchor => ({ ...anchor, luma: { ink: 120, background: 0 } })) };
  update({ profileClearanceFrames: [frame, dimmed] });
  const scrim = requireGuardRefusal('IOS_TAP_UNAVAILABLE', 'DVT_PROFILE_SCRIM_UNVERIFIED', inAppModal);
  assert.equal(scrim.action, 'tap');
  assert.deepEqual(scrim.evidence.foregroundReadbacks.at(-1).tabBar.map(({ label, contrast, status }) =>
    [label, contrast, status]), [['home', 120, 'FAIL'], ['profile', 120, 'FAIL']]);
  update({ profileClearanceFrame: frame, wdaIgnoreRespectSystemAlerts: true, wdaRespectSystemAlerts: undefined });
  requireGuardRefusal('IOS_TAP_UNAVAILABLE', 'WDA_ALERT_ROUTING_UNVERIFIED', 'GET /appium/settings');
  update({ wdaIgnoreRespectSystemAlerts: false, wdaAppState: 3 });
  requireGuardRefusal('FOREGROUND_MISMATCH', 'WDA_APP_NOT_FOREGROUND', 'POST /wda/apps/state');
  update({ wdaAppState: 4, wdaPidChangeAtAlertPredicate: 2 });
  const changed = requireGuardRefusal('FOREGROUND_MISMATCH', 'CALIBRATION_LAUNCH_PID_CHANGED', 'CoreDevice target process');
  assert.equal(changed.action, 'tap');
  assert.equal(changed.evidence.stage, 'tap-pre-dispatch');
  update({ iosPID: 200, wdaPidChangeAtAlertPredicate: undefined });
});

console.log('device kit prepared WDA guard scenarios passed');
