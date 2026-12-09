import '../lib/suite-direct-hint.mjs';
import '../lib/suite-entry.mjs';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { androidScreen, diagnose } from '../res/device-platform.mjs';
import { cableCommand } from '../res/device-host.mjs';
import { withDeviceFixture } from './fixtures/device-kit.mjs';

withDeviceFixture(({
  dir, env, app, project, update, calls, pass, blocked, register, approval, isUiDump, setupAndroidAccount, lease
}) => {
  // Keep the wrong-platform refusal beyond the lease precondition.
  lease('iphone8');
  const { androidAccount, accountCard, androidApproved } = setupAndroidAccount();
  env.FIXTURE_BUNDLE = 'com.ss.android.ugc.trill';
  register('s21', project, '2.0/2');
  const dismiss = 'dismiss-debug-dialog';
  const beforeDismissals = calls().length;
  const taps = () => calls().slice(beforeDismissals).filter(row => row.tool === 'adb' && row.args.at(-1).startsWith("'input' 'tap'"));
  blocked('USAGE', dismiss, 'iphone8', ...app, ...approval(accountCard));
  blocked('PROTECTED_APP', dismiss, 's21', ...androidAccount);
  for (const dumpMode of ['empty', 'truncated', 'invalid', 'empty-tree', 'device-error']) {
    update({ dialog: 'present', dumpMode });
    const start = calls().length;
    const { details } = JSON.parse(blocked('DEBUG_DIALOG_DUMP_UNAVAILABLE', dismiss, 's21', ...androidApproved).stdout);
    assert.deepEqual(details, { attempts: 3, ignoreForeverTapped: false, confirmed: false });
    assert.equal(calls().slice(start).filter(isUiDump).length, 3);
    assert.equal(taps().length, 0);
  }
  update({ dumpMode: null });
  update({ dialog: 'unmatched' });
  blocked('DEBUG_DIALOG_NO_MATCH', dismiss, 's21', ...androidApproved);
  update({ dialog: 'ambiguous' });
  blocked('DEBUG_DIALOG_NO_MATCH', dismiss, 's21', ...androidApproved);
  update({ dialog: 'present', dialogWrongPackage: true });
  blocked('FOREGROUND_MISMATCH', dismiss, 's21', ...androidApproved);
  update({ dialogWrongPackage: false, dialogWrongChild: true });
  blocked('FOREGROUND_MISMATCH', dismiss, 's21', ...androidApproved);
  assert.equal(taps().length, 0);
  update({ dialogWrongChild: false, dialogFocusSuffix: ':assistant', dumpSequence: ['empty', 'truncated', 'valid'] });
  const dismissal = pass(dismiss, 's21', ...androidApproved, '--out', path.join(dir, 'dismissed'));
  assert.equal(dismissal.dismissed, true);
  assert.equal(dismissal.button, 'IGNORE FOREVER');
  assert.match(fs.readFileSync(dismissal.evidence.before, 'utf8'), /IGNORE FOREVER/);
  assert.doesNotMatch(fs.readFileSync(dismissal.evidence.after, 'utf8'), /Sandbox|unrelated screen text/);
  assert.ok(fs.statSync(dismissal.evidence.screenshot).size > 0);
  assert.deepEqual(taps().map(row => row.args.at(-1)), ["'input' 'tap' '100' '250'"]);
  assert.match(fs.readFileSync(path.join(dir, 'log.tsv'), 'utf8'), /action=dismiss-debug-dialog-tap.*button=IGNORE_FOREVER/);
  update({ dialog: 'present', dialogFocusSuffix: null, dialogWrongFocus: true, background: true });
  blocked('FOREGROUND_MISMATCH', dismiss, 's21', ...androidApproved);
  update({ dialogWrongFocus: false, background: false, nullFocus: true });
  const overlay = pass(dismiss, 's21', ...androidApproved, '--out', path.join(dir, 'overlay-dismissed'));
  assert.equal(overlay.dismissed, true);
  assert.equal(taps().length, 2);
  update({ nullFocus: false, dialog: 'stuck' });
  const stuck = blocked('DEBUG_DIALOG_UNVERIFIED', dismiss, 's21', ...androidApproved);
  const stuckEvidence = JSON.parse(stuck.stdout).details.evidence;
  assert.match(fs.readFileSync(stuckEvidence.after, 'utf8'), /Sandbox-AG Control/);
  assert.ok(fs.statSync(stuckEvidence.screenshot).size > 0);
  assert.equal(taps().length, 3);

  const tapCommandsSince = count => taps().slice(count).map(row => row.args.at(-1));
  const ignoreOnly = ["'input' 'tap' '100' '250'"];
  const ignoreAndConfirm = [...ignoreOnly, "'input' 'tap' '150' '170'"];
  const recordedTaps = () => fs.readFileSync(path.join(dir, 'log.tsv'), 'utf8').split('\n')
    .filter(line => line.includes('action=dismiss-debug-dialog-tap')).map(line => line.match(/ button=(\S+)/)[1]);
  update({ dialog: 'confirm-after-tap', dialogFocusSuffix: ':assistant' });
  const confirmed = pass(dismiss, 's21', ...androidApproved, '--out', path.join(dir, 'confirmed'));
  assert.equal(confirmed.confirmed, true);
  assert.equal(confirmed.dismissed, true);
  assert.match(fs.readFileSync(confirmed.evidence.before, 'utf8'), /IGNORE FOREVER/);
  assert.match(fs.readFileSync(confirmed.evidence.confirmationBefore, 'utf8'), /text="Confirm"/);
  assert.match(fs.readFileSync(confirmed.evidence.confirmationBefore, 'utf8'), /\[ignore confirmation prompt\]/);
  assert.doesNotMatch(fs.readFileSync(confirmed.evidence.confirmationAfter, 'utf8'), /Sandbox|Confirm|unrelated screen text/);
  assert.ok(fs.statSync(confirmed.evidence.screenshot).size > 0);
  assert.deepEqual(tapCommandsSince(3), ignoreAndConfirm);
  assert.deepEqual(recordedTaps().slice(3), ['IGNORE_FOREVER', 'CONFIRM']);

  let tapCount = taps().length;
  update({ dialog: 'confirm-after-tap', dumpSequence: ['valid', 'valid', 'empty', 'truncated', 'invalid'] });
  const unreadable = blocked('DEBUG_DIALOG_DUMP_UNAVAILABLE', dismiss, 's21', ...androidApproved);
  const { executedAt: ignoreTapAt, ...unreadableDetails } = JSON.parse(unreadable.stdout).details;
  assert.ok(Number.isFinite(Date.parse(ignoreTapAt)));
  assert.deepEqual(unreadableDetails, { attempts: 3, ignoreForeverTapped: true, confirmed: false });
  assert.deepEqual(tapCommandsSince(tapCount), ignoreOnly);
  tapCount = taps().length;
  update({ dialog: 'confirm-after-tap', dumpSequence: ['valid', 'valid', 'empty', 'valid'] });
  blocked('DEBUG_DIALOG_CONFIRMATION_PENDING', dismiss, 's21', ...androidApproved);
  assert.deepEqual(tapCommandsSince(tapCount), ignoreOnly);
  tapCount = taps().length;
  update({ dialog: 'confirm-pending' });
  const alreadyPending = blocked('DEBUG_DIALOG_CONFIRMATION_PENDING', dismiss, 's21', ...androidApproved);
  assert.equal(JSON.parse(alreadyPending.stdout).details.ignoreForeverTapped, false);
  assert.deepEqual(tapCommandsSince(tapCount), []);
  for (const confirmForeign of ['dialog', 'button']) {
    update({ dialog: 'confirm-after-tap', confirmForeign });
    blocked('DEBUG_DIALOG_UNVERIFIED', dismiss, 's21', ...androidApproved);
    assert.deepEqual(tapCommandsSince(tapCount), ignoreOnly);
    tapCount = taps().length;
  }
  update({ confirmForeign: null, dialog: 'confirm-after-tap', confirmWrongFocus: true });
  blocked('DEBUG_DIALOG_UNVERIFIED', dismiss, 's21', ...androidApproved);
  assert.deepEqual(tapCommandsSince(tapCount), ignoreOnly);
  for (const fields of [{ confirmDuplicate: true }, { confirmText: 'confirm' }]) {
    tapCount = taps().length;
    update({ confirmWrongFocus: false, dialog: 'confirm-after-tap', confirmDuplicate: false, ...fields });
    const pending = blocked('DEBUG_DIALOG_CONFIRMATION_PENDING', dismiss, 's21', ...androidApproved);
    assert.equal(JSON.parse(pending.stdout).details.ignoreForeverTapped, true);
    assert.deepEqual(tapCommandsSince(tapCount), ignoreOnly);
  }
  tapCount = taps().length;
  update({ dialog: 'present', confirmText: null, dialogOnCapture: true });
  const late = blocked('DEBUG_DIALOG_CONFIRMATION_PENDING', dismiss, 's21', ...androidApproved);
  assert.equal(JSON.parse(late.stdout).details.ignoreForeverTapped, true);
  assert.deepEqual(tapCommandsSince(tapCount), ignoreOnly);
  for (const confirmReadback of ['confirm-pending', 'confirm-button-only', 'no-button']) {
    tapCount = taps().length;
    update({ dialog: 'confirm-after-tap', dialogOnCapture: false, confirmReadback });
    const stuckConfirm = blocked('DEBUG_DIALOG_UNVERIFIED', dismiss, 's21', ...androidApproved);
    const finalEvidence = JSON.parse(stuckConfirm.stdout).details.evidence;
    assert.match(fs.readFileSync(finalEvidence.confirmationBefore, 'utf8'), /text="Confirm"/);
    assert.ok(fs.statSync(finalEvidence.confirmationAfter).size > 0);
    assert.ok(fs.statSync(finalEvidence.screenshot).size > 0);
    assert.deepEqual(tapCommandsSince(tapCount), ignoreAndConfirm);
  }

  assert.throws(() => cableCommand({ link: 'DOWN' }, 'adb', []), /cable path unavailable/);
  const remote = cableCommand({ link: 'UP', address: 'fe80::1%en12', interface: 'en12' },
    'adb', ['-s', 'FAKEMINI2', 'shell', "arg 'with spaces'"]);
  assert.match(remote.at(-1), /hostname.*Bytedances-Mac-mini[.]local/);
  assert.match(remote.at(-1), /FAKEMINI2/);

  assert.equal(diagnose({ stdout: Buffer.from('CoreDeviceError 10002: Device is locked'), stderr: Buffer.alloc(0) }), 'LOCKED');
  const genericDenial = 'CoreDeviceError 10002: invalid code signature, inadequate entitlements or developer not been explicitly trusted';
  assert.equal(diagnose({ stdout: Buffer.from(genericDenial), stderr: Buffer.alloc(0) }), 'COREDEVICE_10002');
  assert.equal(diagnose({ stdout: Buffer.from(genericDenial), stderr: Buffer.from('Unable to Verify App') }), 'VERIFY_APP');
  assert.deepEqual(androidScreen('mWakefulness=Awake', 'no keyguard output'), { screen: 'on', locked: 'UNVERIFIED' });
  assert.deepEqual(androidScreen('mWakefulness=Awake\nDisplay Power: state=DOZE_SUSPEND',
    '  KeyguardServiceDelegate\n    showing=true\n    secure=true\n    currentUser=0\n  Other section\n    secure=false',
    { keyguardDetails: true }), { screen: 'off-or-dozing', locked: true, secure: true, keyguardUser: 0 });
  assert.equal(androidScreen('Display Power: state=ON', 'mShowingLockscreen=false').screen, 'on');
  assert.equal(androidScreen('Display Power: state=ON', '  Other section\n    secure=false', { keyguardDetails: true }).secure, 'UNVERIFIED');
  console.log('device-kit debug-dialog scenarios passed');
});
