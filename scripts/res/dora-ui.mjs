import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import { need, DoraError } from './dora-common.mjs';
import { iosPromptStop, noIosPrompt, readDoraOcr } from './dora-ios-ocr.mjs';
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
  if (/<hierarchy\b[^>]*\/>/.test(output)) return 'EMPTY_HIERARCHY';
  if (!output.includes('</hierarchy>')) return 'HIERARCHY_NOT_RETURNED_OR_TRUNCATED';
  return 'MALFORMED_OR_UNEXPECTED_HIERARCHY_OUTPUT';
}

// Sizes only: enough to tell noise, truncation and an empty tree apart without
// copying screen text into a receipt.
export function hierarchyShape(data) {
  const bytes = Buffer.from(data), end = bytes.lastIndexOf('</hierarchy>');
  const [start] = ['<?xml', '<hierarchy'].map(mark => bytes.indexOf(mark)).filter(at => at >= 0).sort((a, b) => a - b);
  return { bytes: bytes.length, ...(start !== undefined && { leadingBytes: start }),
    ...(end >= 0 && { trailingBytes: bytes.length - end - '</hierarchy>'.length }) };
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

// Read an unparsable observation once more. This only repeats the read, never input.
export async function observeHierarchy(read, parse, retry = { available: true }) {
  const data = await readHierarchy(read, retry);
  try { return parse(data); }
  catch (error) {
    if (!retry.available) throw error;
    retry.available = false;
    await delay(500);
    return parse(await read());
  }
}

export function parseAndroidUi(mode, bundle, name, data) {
  try { return parseDoraUi(mode, bundle, name, data); }
  catch (error) {
    if (error instanceof DoraError) error.doraEvidence = { stage: 'ui-parse', outcome: hierarchyFailure(data), ...hierarchyShape(data) };
    throw error;
  }
}

const androidOcrLabels = ['Allow', 'OK', 'Continue', 'Agree', 'Confirm', 'Got it', 'Open', 'Not Now', 'Later', 'Close',
  'Dismiss', 'Cancel', 'Skip', 'No Thanks', '允许', '好', '确定', '继续', '同意', '确认', '知道了', '打开', '稍后', '关闭', '取消', '跳过'];
const androidOcrLabel = `(?:${androidOcrLabels.join('|')})`;
const androidOcrButtonRow = new RegExp(`^${androidOcrLabel}(?:[\\s|·]+${androidOcrLabel})*$`, 'iu');
const samePrompt = (first, second) => JSON.stringify(first) === JSON.stringify(second);

async function androidPromptOcr(ops, modal, bundle, name, budget, recognize) {
  if (!modal.bounds) return;
  await ops.checkpoint();
  let data, width, height;
  try {
    const png = await ops.device(['exec-out', 'screencap', '-p'], budget(15_000));
    if (png.length < 24 || png.length > 4 * 1024 * 1024 || png.subarray(0, 8).toString('hex') !== '89504e470d0a1a0a') return;
    width = png.readUInt32BE(16); height = png.readUInt32BE(20);
    if (!width || !height || width > 8192 || height > 8192) return;
    data = await recognize(png, androidOcrLabels, budget(15_000));
  } catch { /* An unavailable screenshot or OCR never authorizes input. */ }
  await ops.checkpoint();
  if (!Array.isArray(data?.rows) || !Array.isArray(data.controls) || data.rows.length > 160 || data.controls.length > 160) return;
  const [left, top, right, bottom] = modal.bounds;
  const inPanel = row => typeof row?.text === 'string' && row.text.trim() && row.text.length <= 256
    && [row.x, row.y, row.width, row.height].every(Number.isFinite) && row.width > 0 && row.height > 0
    && (row.x - row.width / 2) * width >= left && (row.x + row.width / 2) * width <= right
    && (row.y - row.height / 2) * height >= top && (row.y + row.height / 2) * height <= bottom;
  const rows = data.rows.filter(inPanel);
  const controls = data.controls.filter(row => inPanel(row) && androidOcrLabels.some(label => label.toLowerCase() === row.text.toLowerCase())
    && rows.some(line => androidOcrButtonRow.test(line.text.trim()) && Math.abs(line.y - row.y) <= line.height / 2
      && Math.abs(line.x - row.x) <= line.width / 2));
  const lines = rows.map(row => row.text.trim());
  const labels = controls.map(row => row.text);
  const choice = parseDoraUi('android-prompt-ocr', bundle, name, JSON.stringify({ lines, labels }));
  need(!choice.blocked, 'Dora prompt needs explicit handling: ' + choice.blocked);
  // Recognizing only a button label does not establish that an otherwise
  // unreadable prompt is safe. Require readable body text in the modal too.
  if (!lines.some(line => !androidOcrButtonRow.test(line))) return;
  const target = controls.find(row => row.text === choice.button);
  return { lines, labels, promo: choice.promo, ...(target && { button: choice.button,
    point: [Math.round(width * target.x), Math.round(height * target.y)] }) };
}

export async function androidAlerts(ops, bundle, name, retry, options) {
  const sent = { count: 0 };
  try { return await handleAndroidAlerts(ops, bundle, name, sent, retry, options); }
  catch (error) {
    // A failed prompt check can already have tapped a prompt button.
    if (error instanceof DoraError && sent.count) error.doraEvidence = { ...error.doraEvidence, promptInputs: sent.count };
    throw error;
  }
}

async function handleAndroidAlerts(ops, bundle, name, sent, retry = { available: true },
  { acceptPrompts = false, recognize = readDoraOcr, pause = delay, seen } = {}) {
  const handled = [], defaultMode = acceptPrompts ? 'test-alert' : 'alert';
  const deadline = performance.now() + (acceptPrompts ? 180_000 : 120_000);
  const budget = ms => Math.max(1, Math.min(ms, Math.floor(deadline - performance.now())));
  const readback = reason => {
    Object.defineProperty(handled, 'alertReadback', { value: reason }); return handled;
  };
  let mode = defaultMode;
  // No lease check per read: a lost generation or transport never comes back, so
  // the check before a prompt tap, or the caller's last one, covers these reads.
  const read = () => observeHierarchy(() => ops.device(['shell', '-tt', 'uiautomator dump /dev/tty'], budget(18_000), { stage: 'hierarchy' }), xml => {
    const view = parseAndroidUi(mode, bundle, name, xml);
    if (seen) Object.assign(seen, { hierarchy: xml, at: performance.now() });
    return view;
  }, retry);
  const tap = async point => {
    // `operation` checks the lease directly before and after this input.
    const result = await ops.device(['shell', ['input', 'tap', ...point].map(shellQuote).join(' ')], budget(8000),
      { operation: true, packageReply: true, stage: 'prompt-input', onDispatch: () => { sent.count++; } });
    need(!androidCommandRejected({ code: result.code, stdout: result.output, stderr: result.stderr }), 'Dora alert input failed');
  };
  let first = await read();
  for (let count = 0; count < 10; count++) {
    if (first.none) return readback('CLEAR');
    if (acceptPrompts && first.modal) {
      const window = await ops.foreground(bundle, true);
      const points = new Set();
      const ocr = async () => {
        await ops.foreground(bundle, true, window);
        const observed = await androidPromptOcr(ops, first.modal, bundle, name, budget, recognize);
        await ops.foreground(bundle, true, window);
        return observed;
      };
      let after, record;
      for (const strategy of ['text', 'button-id', 'ocr']) {
        if (performance.now() >= deadline) break;
        const native = strategy === 'text' ? first : strategy === 'button-id' ? first.byId : undefined;
        if (strategy !== 'ocr' && !native?.point) continue;
        const screen = strategy === 'ocr' || !first.text ? await ocr() : undefined;
        if (!first.text && (!screen || strategy !== 'ocr' && screen.promo && screen.button !== native.button)) continue;
        const target = strategy === 'ocr' ? screen : native;
        if (!target?.point || points.has(target.point.join(','))) continue;
        if (screen && !samePrompt(screen, await ocr())) return readback('OWN_APP_PROMPT_PENDING');
        if (!samePrompt(first, await read())) return readback('OWN_APP_PROMPT_PENDING');
        await ops.foreground(bundle, true, window);
        if (performance.now() >= deadline) break;
        points.add(target.point.join(','));
        await tap(target.point);
        record = { kind: 'test-prompt', button: target.button.trim(), strategy, clearance: 'UNVERIFIED' };
        handled.push(record);
        after = await read();
        if (samePrompt(first, after) && performance.now() < deadline) {
          await pause(budget(500));
          after = await read();
        }
        if (!samePrompt(first, after)) break;
      }
      if (!after || samePrompt(first, after)) return readback('OWN_APP_PROMPT_PENDING');
      if (after.none || after.modal) {
        await ops.foreground(bundle, true);
        record.clearance = 'VERIFIED';
      }
      first = after;
      continue;
    }
    if (acceptPrompts && first.blocked === 'unverified-prompt-text') return readback('PROMPT_TEXT_UNVERIFIED');
    need(!first.blocked && first.point && first.button, 'Dora prompt needs explicit handling: ' + (first.blocked ?? 'unverified'));
    const window = first.appModal ? await ops.foreground(bundle, true) : undefined;
    need(samePrompt(first, await read()), 'Dora alert changed before input');
    if (first.appModal) await ops.foreground(bundle, true, window);
    await tap(first.point);
    handled.push({ kind: first.kind ?? 'host-debug', button: first.button, alertText: maskLogText(first.text ?? first.button).text });
    mode = first.button === 'IGNORE FOREVER' ? (acceptPrompts ? 'test-confirm-debug' : 'confirm-debug') : defaultMode;
    const after = await read();
    need(!samePrompt(first, after), 'Dora alert did not change after input; no repeated tap');
    if (first.appModal && after.none) await ops.foreground(bundle, true);
    if (after.modal && acceptPrompts) mode = defaultMode;
    first = after;
  }
  need(false, 'Dora automatic alert limit reached');
}

export async function iosAlerts(bdc, bundle, name, observe, button, capture, onGrant, allowDismiss = false,
  { now = Date.now, pause = delay, timeoutMs = 180_000, promptTimeoutMs = 90_000, quietMs = 2000, limit = 4,
    onStep = () => {}, systemOnly = false, ocrOnly = false, sent = new Set(), attempts = new Map(), signal } = {}) {
  const handled = [], deadline = now() + timeoutMs, startedAt = now();
  let promptDeadline = deadline, prompt = 0;
  const step = (phase, fields = {}) => onStep({ prompt, phase, elapsedMs: now() - startedAt, ...fields });
  const advisory = (code = 'NO_PROMPT_SEEN') => {
    Object.defineProperty(handled, 'alertReadback', { value: code, configurable: true }); step(code); return handled;
  };
  const boundary = () => {
    if (signal?.aborted || now() >= deadline || now() >= promptDeadline) {
      const error = new DoraError('Dora iOS bounded prompt observation ended'); error.alertBoundary = true; throw error;
    }
  };
  const bounded = fn => { boundary(); return observe(timeout => {
    boundary(); return fn(Math.min(timeout, deadline - now(), promptDeadline - now()));
  }); };
  const stop = alert => {
    const reason = alert.blocked ?? iosPromptStop(alert);
    if (['payment', 'destructive', 'credential'].includes(reason)) {
      const error = new DoraError('Dora iOS prompt stopped: ' + reason); error.promptStop = reason; throw error;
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
  // Native and OCR may split a permission title into different lines. The own
  // permission identifies recovery state; each input still verifies fresh text.
  const identity = (alert, choice = classify(alert)) => {
    const resource = choice.permission ?? (/本地网络|local network/i.test(alert.text) ? 'local-network'
      : /无线数据|wireless data|WLAN/i.test(alert.text) ? 'wireless-data' : undefined) ?? ['microphone', 'camera', 'photos', 'location', 'notifications', 'tracking']
      .find((_, i) => [/麦克风|microphone/i, /相机|camera/i, /照片|photos/i, /位置|location/i,
        /通知|notifications/i, /跟踪|tracking/i][i].test(alert.text));
    return resource ? bundle + ':' + resource : JSON.stringify([alert.text.split(/\r?\n/, 1)[0], [...alert.buttons].sort()]);
  };
  const settle = after => {
    stop(after);
    const key = after.text && !after.probe && !after.advisory ? identity(after) : undefined;
    for (const [pending, state] of attempts) if (state.grant && pending !== key && !after.probe) {
      // Later unreadable observations do not erase an earlier verified clearance.
      if (state.grant.clearance !== 'VERIFIED') state.grant.clearance = after.advisory ? 'NO_PROMPT_SEEN' : 'VERIFIED';
      if (state.records.length) state.records.at(-1).clearance = state.grant.clearance;
      if (typeof state.notify === 'function') state.notify();
    }
    return key;
  };
  try {
    let before = await read(); settle(before);
    for (;;) {
      let choice = classify(before, button);
      if (choice.blocked || choice.dismissOnly && !(allowDismiss && capture)) {
        before = await bounded(ocr); choice = classify(before); settle(before);
      }
      if (choice.none || !before.text) return before.advisory ? advisory() : handled;
      if (choice.blocked || !choice.button) return advisory();
      const key = identity(before, choice);
      if (!sent.has(key) && sent.size >= limit) return advisory('OWN_APP_PROMPT_PENDING');
      let state = attempts.get(key);
      if (!state) { state = { firstAt: now(), tried: new Set(), records: [] }; attempts.set(key, state); }
      prompt = [...attempts.keys()].indexOf(key);
      promptDeadline = Math.min(deadline, state.firstAt + promptTimeoutMs);
      boundary(); step('observed');
      let again = before;
      if (!state.captured) {
        state.captured = true;
        try { if (capture) await capture(before, choice, prompt); } catch { step('capture-unavailable'); }
        step('capture-complete');
      }
      again = await read(); settle(again);
      if (fingerprint(before) !== fingerprint(again)) { before = again; button = undefined; promptDeadline = deadline; continue; }
      for (;;) {
        const strategies = again.source === 'screenshot-ocr' ? ['ocr'] : again.appModal ? ['app-box', 'ocr'] : ['button', 'native-box', 'ocr'];
        const strategy = strategies.find(kind => !state.tried.has(kind)
          && (kind === 'button' ? typeof bdc.acceptAlert === 'function' : kind === 'ocr' ? typeof bdc.tapAlertBox === 'function' : typeof bdc.tap === 'function')
          && (kind !== 'native-box' && kind !== 'app-box' || Array.isArray(again.controls?.[choice.button]) && Object.values(again.controls).filter(point =>
            JSON.stringify(point) === JSON.stringify(again.controls[choice.button])).length === 1));
        if (!strategy) return advisory('OWN_APP_PROMPT_PENDING');
        let target = again;
        if (strategy === 'ocr' && again.source !== 'screenshot-ocr') {
          target = await bounded(ocr); const ocrChoice = classify(target);
          if (!target.text || !target.ocrButton) return advisory('OWN_APP_PROMPT_PENDING');
          settle(target);
          if (identity(target, ocrChoice) !== key) { before = target; break; }
          const fresh = await bounded(ocr); stop(fresh);
          if (fingerprint(target) !== fingerprint(fresh)
              || JSON.stringify(target.ocrControls) !== JSON.stringify(fresh.ocrControls)) { before = fresh; break; }
          target = fresh; choice = ocrChoice;
        }
        let dispatched = false, acknowledged = true;
        try {
          await bounded(async timeout => {
            if (strategy === 'app-box' && !await bdc.foreground(bundle, timeout)) return;
            boundary(); step('freshness-verified', { strategy }); step('input-start', { strategy });
            // Count only a command that passed the final boundary and guard.
            sent.add(key); state.tried.add(strategy); dispatched = true;
            try {
              if (strategy === 'ocr') await bdc.tapAlertBox(bundle, target.ocrControls?.[target.ocrButton], timeout);
              else if (strategy === 'native-box' || strategy === 'app-box') await bdc.tap(bundle, target.controls[choice.button], timeout);
              else await bdc.acceptAlert(bundle, choice.button, timeout);
            } catch { acknowledged = false; }
          });
        } finally {
          if (dispatched) {
            step(acknowledged ? 'input-acknowledged' : 'input-unverified', { strategy });
            state.records.push({ strategy, acknowledged, clearance: 'UNVERIFIED' });
            if (!state.grant) {
              state.grant = { kind: before.appModal ? 'test-prompt' : 'system-alert', button: choice.button,
                ...(choice.permission && { permission: choice.permission }), ...(target.source && { source: target.source }),
                alertText: maskLogText(choice.dismissOnly ? before.text.split(/\r?\n/, 1)[0] : before.text).text,
                clearance: 'UNVERIFIED', ...(choice.dismissOnly && { dismissal: choice.dismissOnly }) };
              handled.push(state.grant); if (onGrant) state.notify = onGrant(state.grant);
            }
            if (state.records.length > 1) state.grant.attempts = state.records;
            if (typeof state.notify === 'function') state.notify();
          }
        }
        if (!dispatched) return advisory('OWN_APP_PROMPT_PENDING');
        let after = await read(true, target); let afterKey = settle(after);
        if (afterKey === key) {
          await pause(Math.min(500, Math.max(0, promptDeadline - now())));
          state.grant.clearanceRechecked = true;
          if (typeof state.notify === 'function') state.notify();
          const rechecked = await read(true, target); afterKey = settle(rechecked); after = rechecked;
          if (afterKey === key) {
            step('prompt-persists', { strategy }); again = after; choice = classify(again); continue;
          }
        }
        step(state.grant.clearance === 'VERIFIED' ? 'clearance-verified' : state.grant.clearance);
        promptDeadline = deadline;
        const quietDeadline = Math.min(deadline, now() + quietMs);
        while (!after.text && now() < quietDeadline) {
          await pause(Math.min(500, quietDeadline - now()));
          if (now() >= deadline) break;
          after = await read(true, target); settle(after);
        }
        if (after.advisory) return advisory();
        if (!after.text) return handled;
        before = after; button = undefined; break;
      }
      promptDeadline = deadline;
    }
  } catch (error) {
    if (error.alertBoundary) return advisory(attempts.size && [...attempts.values()].every(state => state.grant?.clearance === 'VERIFIED')
      ? 'NO_PROMPT_SEEN' : 'OWN_APP_PROMPT_PENDING');
    throw error;
  }
}

// One action owns the watcher. Scans share prompt identities and attempted
// strategies; fresh persistent readback permits only the next strategy.
export function watchIosAlerts(scan, { durationMs, now = Date.now,
  pause = (ms, signal) => delay(ms, undefined, { signal }), intervalMs = 1000, onStep = () => {} } = {}) {
  need(Number.isFinite(durationMs) && durationMs > 0 && durationMs <= 300_000, 'iOS prompt observation requires 1..300 seconds');
  const controller = new AbortController(), startedAt = now(), deadline = startedAt + durationMs;
  const sent = new Set(), attempts = new Map(), alerts = [];
  const hardDeadline = startedAt + Math.max(durationMs, 180_000);
  const metrics = { durationMs, elapsedMs: 0, scans: 0, inputs: 0, status: 'ACTIVE' };
  const activeDeadline = () => attempts.size || metrics.scans < 2 ? hardDeadline : deadline;
  const step = phase => { metrics.elapsedMs = now() - startedAt; metrics.inputs = [...attempts.values()].reduce((n, row) => n + row.tried.size, 0);
    metrics.prompts = sent.size; metrics.budgetMs = attempts.size || metrics.elapsedMs > durationMs ? Math.max(durationMs, 180_000) : durationMs; onStep({ ...metrics, phase }); };
  const done = (async () => {
    step('started');
    try {
      // A slow first probe can return an old empty screen after the requested
      // window. Rescan once within the hard bound before deciding it is quiet.
      while (!controller.signal.aborted && now() < activeDeadline()) {
        metrics.scans++;
        const rows = await scan(hardDeadline - now(), controller.signal, sent, attempts);
        if (rows.alertReadback) metrics.alertReadback = rows.alertReadback;
        else delete metrics.alertReadback;
        alerts.push(...rows); step('scanned');
        if (!controller.signal.aborted && now() < activeDeadline()) {
          try { await pause(Math.min(intervalMs, activeDeadline() - now()), controller.signal); }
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
