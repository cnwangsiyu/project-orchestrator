import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import { need } from './dora-common.mjs';
import { maskLogText } from '../lib/nightly-audit.mjs';
import { androidCommandRejected, shellQuote } from './device-platform.mjs';

const parser = fileURLToPath(new URL('./dora-ui.py', import.meta.url));
export function iosPreGrants(value) {
  if (value === undefined) return [];
  need(typeof value === 'string', 'Dora iOS --pre-grant needs camera,microphone,photos');
  const services = value.split(',');
  need(services.length > 0 && new Set(services).size === services.length
    && services.every(service => ['camera', 'microphone', 'photos'].includes(service)),
    'Dora iOS --pre-grant supports unique camera,microphone,photos only');
  return services;
}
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
    const window = first.appModal ? await ops.foreground(bundle, true) : undefined;
    const second = await read();
    need(JSON.stringify(first) === JSON.stringify(second), 'Dora alert changed before input');
    if (first.appModal) await ops.foreground(bundle, true, window);
    await ops.checkpoint();
    const result = await ops.device(['shell', ['input', 'tap', ...first.point].map(shellQuote).join(' ')], 8000,
      { operation: true, packageReply: true });
    need(!androidCommandRejected({ code: result.code, stdout: result.output, stderr: result.stderr }), 'Dora alert input failed');
    handled.push({ kind: first.kind ?? 'host-debug', button: first.button, alertText: maskLogText(first.text ?? first.button).text });
    mode = first.button === 'IGNORE FOREVER' ? 'confirm-debug' : 'alert';
    const after = await read();
    need(JSON.stringify(first) !== JSON.stringify(after), 'Dora alert did not change after input; no repeated tap');
    if (first.appModal && after.none) await ops.foreground(bundle, true);
    if (after.none) return handled;
  }
  need(false, 'Dora automatic alert limit reached');
}

export async function iosAlerts(bdc, bundle, name, observe, button, capture, onGrant, allowDismiss = false,
  { now = Date.now, pause = delay, timeoutMs = 180_000, promptTimeoutMs = 60_000, quietMs = 2000, limit = 4,
    onStep = () => {}, systemOnly = false } = {}) {
  const handled = [];
  const startedAt = now(), deadline = startedAt + timeoutMs;
  let promptDeadline = deadline, prompt = 0;
  const step = phase => onStep({ prompt, phase, elapsedMs: now() - startedAt });
  const bounded = fn => {
    need(now() < deadline, 'Dora iOS automatic alert time limit reached');
    need(now() < promptDeadline, 'Dora iOS per-prompt time limit reached');
    return observe(timeout => {
      need(now() < deadline, 'Dora iOS automatic alert time limit reached');
      need(now() < promptDeadline, 'Dora iOS per-prompt time limit reached');
      return fn(Math.min(timeout, deadline - now(), promptDeadline - now()));
    });
  };
  const classify = (alert, requested) => parseDoraUi('ios-alert', bundle, name,
    JSON.stringify({ ...alert, button: requested, testPrompt: true }));
  const title = alert => alert.text.split(/\r?\n/, 1)[0];
  const read = () => bounded(timeout => bdc.alert(bundle, timeout, { name, systemOnly }));
  const readClearance = () => bounded(async timeout => {
    // An optional provider read can fail; the surrounding lease/UDID checks cannot.
    try { return await bdc.alert(bundle, timeout, { name, systemOnly: systemOnly || !before.appModal }); }
    catch { return { probe: 'unavailable' }; }
  });
  let before = await read();
  for (let count = 0; ; count++) {
    const choice = classify(before, button);
    if (choice.none) return handled;
    need(count < limit, 'Dora iOS automatic alert limit reached');
    prompt = count;
    promptDeadline = Math.min(deadline, now() + promptTimeoutMs);
    step('observed');
    if (capture && !['credential-entry', 'editable-prompt'].includes(choice.blocked)) await capture(before, choice, count);
    step('capture-complete');
    need(!choice.dismissOnly || allowDismiss && capture, 'Dora iOS dismiss-only prompt is not enabled for this action');
    need(!choice.blocked && choice.button, 'Dora iOS prompt needs explicit handling: ' + (choice.blocked ?? 'unverified'));
    if (before.appModal) need(await bounded(timeout => bdc.foreground(bundle, timeout)), 'Dora iOS prompt owner is not frontmost');
    const again = await read();
    need(JSON.stringify(before) === JSON.stringify(again), 'Dora iOS alert changed before input');
    step('freshness-verified');
    step('input-start');
    if (before.appModal) {
      const point = before.controls?.[choice.button];
      need(point, 'Dora iOS prompt button has no unique bounds');
      need(await bounded(timeout => bdc.foreground(bundle, timeout)), 'Dora iOS prompt owner changed before input');
      await bounded(timeout => bdc.tap(bundle, point, timeout));
    } else await bounded(timeout => bdc.acceptAlert(bundle, choice.button, timeout));
    step('input-acknowledged');
    const grant = { kind: before.appModal ? 'test-prompt' : 'system-alert', button: choice.button,
      ...(choice.permission && { permission: choice.permission }),
      alertText: maskLogText(choice.dismissOnly ? title(before) : before.text).text,
      clearance: 'UNVERIFIED', ...(choice.dismissOnly && { dismissal: choice.dismissOnly }) };
    const cleared = after => {
      if (after.probe) return false;
      if (title(before) !== title(after)) return true;
      // Even a reused title can now contain a forbidden control or editable field.
      const { blocked } = classify(after);
      need(!['payment', 'destructive', 'credential-entry', 'editable-prompt'].includes(blocked),
        'Dora iOS prompt needs explicit handling: ' + blocked);
      return false;
    };
    let after;
    try {
      after = await readClearance();
      let verified = cleared(after);
      if (!verified) {
        await pause(Math.min(500, Math.max(0, deadline - now())));
        grant.clearanceRechecked = true;
        after = await readClearance();
        verified = cleared(after);
      }
      if (verified) grant.clearance = 'VERIFIED';
      step(verified ? 'clearance-verified' : 'clearance-unverified');
    } finally {
      handled.push(grant);
      if (onGrant) onGrant(grant);
    }
    // No retry of the input. A distinct observed prompt still gets normal
    // classification and freshness checks; otherwise the next action is gated as usual.
    if (grant.clearance === 'UNVERIFIED') return handled;
    promptDeadline = deadline;
    // SpringBoard can briefly report no alert between camera and microphone.
    // Wait for a quiet interval after each accepted prompt, within one budget.
    const quietDeadline = Math.min(deadline, now() + quietMs);
    while (!after.text && !after.probe && now() < quietDeadline) {
      await pause(Math.min(500, quietDeadline - now()));
      if (now() >= deadline) break;
      after = await readClearance();
    }
    if (!after.text || after.probe) return handled;
    before = after;
    button = undefined;
  }
}
