import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import { need, DoraError } from './dora-common.mjs';
import { iosPromptStop, noIosPrompt } from './dora-ios-ocr.mjs';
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
    onStep = () => {}, systemOnly = false, ocrOnly = false, sent = new Set(), signal } = {}) {
  const handled = [];
  const startedAt = now(), deadline = startedAt + timeoutMs;
  let promptDeadline = deadline, prompt = 0;
  const step = phase => onStep({ prompt, phase, elapsedMs: now() - startedAt });
  const advisory = (code = 'NO_PROMPT_SEEN') => {
    Object.defineProperty(handled, 'alertReadback', { value: code, configurable: true });
    step(code); return handled;
  };
  const boundary = () => {
    if (signal?.aborted || now() >= deadline || now() >= promptDeadline) {
      const error = new DoraError('Dora iOS bounded prompt observation ended');
      error.alertBoundary = true; throw error;
    }
  };
  const bounded = fn => { boundary(); return observe(timeout => {
    boundary(); return fn(Math.min(timeout, deadline - now(), promptDeadline - now()));
  }); };
  const stop = alert => {
    const reason = alert.blocked ?? iosPromptStop(alert);
    if (['payment', 'destructive', 'credential'].includes(reason)) {
      const error = new DoraError('Dora iOS prompt stopped: ' + reason);
      error.promptStop = reason; throw error;
    }
  };
  const ocr = async timeout => {
    try { return bdc.alertOcr ? await bdc.alertOcr(bundle, timeout, name) : noIosPrompt('OCR_UNAVAILABLE'); }
    catch { return noIosPrompt('OCR_UNAVAILABLE'); }
  };
  const read = (clearance = false, previous) => bounded(async timeout => {
    let alert;
    try { alert = await bdc.alert(bundle, timeout, { name, ocrOnly, systemOnly: systemOnly || clearance && !previous?.appModal }); }
    catch { return ocr(timeout); }
    if (!alert || typeof alert.text !== 'string' || !Array.isArray(alert.buttons) || alert.probe) return ocr(timeout);
    return alert;
  });
  const classify = (alert, requested) => {
    stop(alert);
    if (alert.ocrButton) return { button: alert.ocrButton };
    try { return parseDoraUi('ios-alert', bundle, name, JSON.stringify({ ...alert, button: requested, testPrompt: true })); }
    catch { return { blocked: 'unverified' }; }
  };
  const fingerprint = alert => JSON.stringify([alert.text, alert.buttons]);
  try {
    let before = await read();
    for (let count = 0; ; count++) {
      let choice = classify(before, button);
      if (choice.blocked || choice.dismissOnly && !(allowDismiss && capture)) {
        before = await bounded(ocr); choice = classify(before);
      }
      if (choice.none || !before.text) return before.advisory ? advisory() : handled;
      if (choice.blocked || !choice.button) return advisory();
      if (count >= limit || sent.size >= limit || sent.has(fingerprint(before))) return advisory('OWN_APP_PROMPT_PENDING');
      prompt = count; promptDeadline = Math.min(deadline, now() + promptTimeoutMs); step('observed');
      try { if (capture) await capture(before, choice, count); }
      catch { step('capture-unavailable'); }
      step('capture-complete');
      const again = await read(); stop(again);
      if (fingerprint(before) !== fingerprint(again)) { before = again; button = undefined; continue; }
      step('freshness-verified'); step('input-start');
      sent.add(fingerprint(before));
      let acknowledged = true;
      await bounded(async timeout => {
        try {
          if (before.source === 'screenshot-ocr') await bdc.tapAlertBox(bundle, again.ocrControls?.[choice.button], timeout);
          else if (before.appModal) {
            if (!await bdc.foreground(bundle, timeout) || !before.controls?.[choice.button]) { acknowledged = false; return; }
            await bdc.tap(bundle, before.controls[choice.button], timeout);
          } else await bdc.acceptAlert(bundle, choice.button, timeout);
        } catch { acknowledged = false; }
      });
      step(acknowledged ? 'input-acknowledged' : 'input-unverified');
      const grant = { kind: before.appModal ? 'test-prompt' : 'system-alert', button: choice.button,
        ...(choice.permission && { permission: choice.permission }), ...(before.source && { source: before.source }),
        alertText: maskLogText(choice.dismissOnly ? before.text.split(/\r?\n/, 1)[0] : before.text).text,
        clearance: 'UNVERIFIED', ...(choice.dismissOnly && { dismissal: choice.dismissOnly }) };
      let after;
      try {
        after = await read(true, before); stop(after);
        if (fingerprint(before) === fingerprint(after)) {
          await pause(Math.min(500, Math.max(0, deadline - now())));
          grant.clearanceRechecked = true; after = await read(true, before); stop(after);
        }
        if (after.advisory) grant.clearance = 'NO_PROMPT_SEEN';
        else if (!after.probe && before.text.split(/\r?\n/, 1)[0] !== after.text.split(/\r?\n/, 1)[0]) grant.clearance = 'VERIFIED';
        step(grant.clearance === 'VERIFIED' ? 'clearance-verified' : grant.clearance);
      } finally { handled.push(grant); if (onGrant) onGrant(grant); }
      if (grant.clearance === 'UNVERIFIED') return advisory('OWN_APP_PROMPT_PENDING');
      promptDeadline = deadline;
      const quietDeadline = Math.min(deadline, now() + quietMs);
      while (!after.text && now() < quietDeadline) {
        await pause(Math.min(500, quietDeadline - now()));
        if (now() >= deadline) break;
        after = await read(true, before); stop(after);
      }
      if (after.advisory) return advisory();
      if (!after.text) return handled;
      before = after; button = undefined;
    }
  } catch (error) {
    if (error.alertBoundary) return advisory('OWN_APP_PROMPT_PENDING');
    throw error; // Lease, UDID and ownership checks are independent of alert readability.
  }
}

// One action owns the watcher. Repeated scans share input fingerprints so an
// uncertain alert can never be tapped again by a later scan of that action.
export function watchIosAlerts(scan, { durationMs, now = Date.now,
  pause = (ms, signal) => delay(ms, undefined, { signal }), intervalMs = 1000, onStep = () => {} } = {}) {
  need(Number.isFinite(durationMs) && durationMs > 0 && durationMs <= 300_000, 'iOS prompt observation requires 1..300 seconds');
  const controller = new AbortController(), startedAt = now(), deadline = startedAt + durationMs;
  const sent = new Set(), alerts = [];
  const metrics = { durationMs, elapsedMs: 0, scans: 0, inputs: 0, status: 'ACTIVE' };
  const step = phase => { metrics.elapsedMs = now() - startedAt; metrics.inputs = sent.size; onStep({ ...metrics, phase }); };
  const done = (async () => {
    step('started');
    try {
      while (!controller.signal.aborted && now() < deadline) {
        metrics.scans++;
        const rows = await scan(deadline - now(), controller.signal, sent);
        if (rows.alertReadback) metrics.alertReadback = rows.alertReadback;
        alerts.push(...rows); step('scanned');
        if (!controller.signal.aborted && now() < deadline) {
          try { await pause(Math.min(intervalMs, deadline - now()), controller.signal); }
          catch (error) { if (!controller.signal.aborted) throw error; }
        }
      }
      metrics.status = controller.signal.aborted ? 'STOPPED' : 'COMPLETED';
      step('finished'); return { alerts, promptWatch: { ...metrics } };
    } catch (error) { metrics.status = 'FAILED'; step('failed'); throw error; }
  })();
  // A failure is collected by the owning action after its bounded collector;
  // it must not become an unhandled rejection while the collector is active.
  done.catch(() => {});
  return { done, async close() { controller.abort(); try { await done; } catch { /* The owner retains the original failure. */ } } };
}
