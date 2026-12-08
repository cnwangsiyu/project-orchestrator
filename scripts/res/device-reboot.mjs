import { setTimeout as delay } from 'node:timers/promises';

// Start observing before the native command returns: its reply can race USB detach.
// A still-online pre-reboot phone (including Android reporting boot_completed=1)
// is not evidence of a restart. Never dispatch a second reboot to resolve doubt.
export async function waitForReboot({ read, dispatch, checkLease, ios, fail, now = Date.now, pause = delay }) {
  const start = now(), deadline = Math.min(start + 180_000, checkLease().deadline);
  const before = await read();
  if (before.reachable !== true) fail('DEVICE_UNREACHABLE', 'registered device was not reachable before reboot');
  let departed = false, returned = false, commandError;
  const replyLost = () => ['TRANSPORT', 'TIMEOUT'].includes(commandError?.kind);
  const command = dispatch().catch(error => { commandError = error; });
  try {
    do {
      checkLease();
      if (commandError && !replyLost()) throw commandError;
      const sample = await read();
      departed ||= sample.reachable === false || (!ios && before.bootCompleted === true && sample.bootCompleted === false);
      const changed = before.bootId && sample.bootId ? before.bootId !== sample.bootId : departed;
      if (changed && sample.reachable === true && (ios || sample.bootCompleted === true)) { returned = true; break; }
      await pause(1000);
    } while (now() < deadline);
  } finally { await command; }
  if (commandError && !replyLost()) throw commandError;
  checkLease();
  const receipt = { restarted: returned || 'UNVERIFIED', elapsedMs: now() - start,
    ...(replyLost() && { commandReadback: commandError.kind }), ...(returned && {
    reachableAt: new Date(now()).toISOString(), ...(!ios && { bootCompleted: true }) }) };
  if (!returned) fail('REBOOT_UNVERIFIED', 'restart/reconnect was not verified within the wait budget; do not resend blindly'
    + (ios ? '; if prompted, a human must enter the first-unlock passcode on the phone' : ''), receipt);
  return receipt;
}
