import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import { need } from './dora-common.mjs';
import { androidCommandRejected, shellQuote } from './device-platform.mjs';

const parser = fileURLToPath(new URL('./dora-ui.py', import.meta.url));
export function parseDoraUi(mode, bundle, name, input) {
  const result = spawnSync('python3', ['-I', '-B', parser, mode, bundle, name],
    // Large apps (TikTok) produce multi-MB hierarchies; size the parser for them.
    { input, timeout: 15_000, maxBuffer: 32 * 1024 * 1024 });
  need(result.status === 0, 'Dora UI observation could not be parsed');
  return JSON.parse(result.stdout);
}

export function hierarchyFailure(data) {
  const output = data.toString();
  if (!output.trim()) return 'EMPTY_OUTPUT';
  if (/could not get idle state/i.test(output)) return 'NO_IDLE_STATE';
  if (/null root node/i.test(output)) return 'NULL_ROOT';
  if (!output.includes('</hierarchy>')) return 'HIERARCHY_NOT_RETURNED_OR_TRUNCATED';
  return 'MALFORMED_OR_UNEXPECTED_HIERARCHY_OUTPUT';
}

export async function readHierarchy(read, retry = { available: true }) {
  const data = await read();
  if (retry.available && ['EMPTY_OUTPUT', 'NO_IDLE_STATE', 'NULL_ROOT'].includes(hierarchyFailure(data))) {
    retry.available = false;
    await delay(500);
    return read();
  }
  return data;
}

export async function androidAlerts(ops, bundle, name, retry = { available: true }) {
  const handled = [];
  let mode = 'alert';
  const read = async () => {
    const xml = await readHierarchy(async () => {
      await ops.checkpoint();
      return ops.device(['shell', '-tt', 'uiautomator dump /dev/tty'], 18_000);
    }, retry);
    return parseDoraUi(mode, bundle, name, xml);
  };
  for (let count = 0; count < 10; count++) {
    const first = await read();
    if (first.none) return handled;
    need(!first.blocked && first.point && first.button, 'Dora prompt needs explicit handling: ' + (first.blocked ?? 'unverified'));
    const second = await read();
    need(JSON.stringify(first) === JSON.stringify(second), 'Dora alert changed before input');
    await ops.checkpoint();
    const result = await ops.device(['shell', ['input', 'tap', ...first.point].map(shellQuote).join(' ')], 8000,
      { operation: true, packageReply: true });
    need(!androidCommandRejected({ code: result.code, stdout: result.output, stderr: result.stderr }), 'Dora alert input failed');
    handled.push({ button: first.button });
    mode = first.button === 'IGNORE FOREVER' ? 'confirm-debug' : 'alert';
    const after = await read();
    need(JSON.stringify(first) !== JSON.stringify(after), 'Dora alert did not change after input; no repeated tap');
    if (after.none) return handled;
  }
  need(false, 'Dora automatic alert limit reached');
}

export async function iosAlerts(bdc, bundle, name, observe, button, capture, onGrant, allowDismiss = false) {
  const handled = [];
  for (let count = 0; count < 10; count++) {
    const before = await observe(timeout => bdc.alert(bundle, timeout));
    const choice = parseDoraUi('ios-alert', bundle, name, JSON.stringify({ ...before, button }));
    if (choice.none) return handled;
    if (capture) await capture(before, choice, count);
    need(!choice.dismissOnly || allowDismiss && capture, 'Dora iOS dismiss-only prompt is not enabled for this action');
    need(!choice.blocked && choice.button, 'Dora iOS prompt needs explicit handling: ' + (choice.blocked ?? 'unverified'));
    const again = await observe(timeout => bdc.alert(bundle, timeout));
    need(JSON.stringify(before) === JSON.stringify(again), 'Dora iOS alert changed before input');
    await observe(timeout => bdc.acceptAlert(bundle, choice.button, timeout));
    const after = await observe(timeout => bdc.alert(bundle, timeout));
    need(!after.probe, 'Dora iOS could not verify that the alert cleared after input; no repeated tap');
    need(before.text.split(/\r?\n/, 1)[0] !== after.text.split(/\r?\n/, 1)[0],
      'Dora iOS alert did not change; no repeated tap');
    const grant = { button: choice.button, ...(choice.dismissOnly && { dismissal: choice.dismissOnly }) };
    handled.push(grant);
    if (onGrant) onGrant(grant);
    button = undefined;
  }
  need(false, 'Dora iOS automatic alert limit reached');
}
