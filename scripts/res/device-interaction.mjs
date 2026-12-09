import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';

const checks = ['wait-for', 'assert-visible', 'assert-text'];
const verbs = {
  snapshot: ['out'], swipe: ['from', 'to', 'duration'], drag: ['from', 'to', 'duration'],
  'long-press': ['at', 'duration'], 'scroll-until-visible': ['selector', 'from', 'to', 'max-swipes'],
  clear: ['selector'], press: ['key'], 'wait-for': ['selector'], 'assert-visible': ['selector'], 'assert-text': ['value'],
};
export const interactionOptions = wda => Object.fromEntries(Object.entries(verbs)
  .map(([action, args]) => [action, ['bundle', 'name', ...args, ...wda]]));
export const runChecks = checks;

const usage = message => { throw Object.assign(Error(message), { kind: 'USAGE' }); };
const selector = raw => /^(id|text|desc):(.+)$/u.exec(raw ?? '')?.slice(1) ?? usage('expected id:VALUE, text:VALUE or desc:VALUE');
const matches = (tree, [kind, value]) => tree.filter(n => n.visible && n[kind] === value);
const point = raw => /^(\d{1,5}),(\d{1,5})$/.exec(raw ?? '')?.slice(1).map(Number);
const bounded = (raw, min, max, name) => /^\d+$/.test(raw) && Number(raw) >= min && Number(raw) <= max ? Number(raw) : usage(`${name} requires ${min}..${max}`);

export function interactionCheck(action, raw) {
  if (action === 'assert-text') return { value: raw };
  const match = action === 'wait-for' && /^(.*):(\d+)$/.exec(raw);
  const target = match ? match[1] : raw;
  selector(target);
  if (match) bounded(match[2], 1, 120, 'wait timeout (seconds)');
  return { selector: raw };
}

export function interactionActions(api) {
  const { id, device, owned, isAccountHost, iosWda, boundWda, observeWda, approvedUiRead, approvedUiFocus, approvedUiInput,
    fail, capture, outputAvailable, checkLease, unicodeText } = api;
  async function interact(action, opts) {
    // Existing account actions keep their own paths; a card does not expand those paths.
    if (isAccountHost(opts.bundle, opts.name) || opts['approved-card']) fail('PROTECTED_APP', 'this interaction requires an owned non-account test app');
    const app = await owned(opts, 'tap');
    const bundle = app.bundle, ios = device.ios;
    const wait = action === 'wait-for' && /^(.*):(\d+)$/.exec(opts.selector);
    const timeout = action === 'wait-for' ? bounded(wait?.[2] ?? 10, 1, 120, 'wait timeout (seconds)') : 0;
    const target = action === 'assert-text' ? ['text', opts.value] : (opts.selector || ['scroll-until-visible', 'clear', 'text', ...checks].includes(action)) && selector(wait ? wait[1] : opts.selector);
    const key = opts.key?.toLowerCase();
    if (action === 'press' && !(ios ? ['home', 'enter'] : ['back', 'home', 'enter']).includes(key)) usage(`unsupported ${ios ? 'iOS' : 'Android'} key`);
    if ((action === 'assert-text' || action === 'text') && !opts.value) usage(`${action} needs --value`);
    const limit = bounded(opts['max-swipes'] ?? 8, 1, 50, '--max-swipes');
    const duration = bounded(opts.duration ?? (action === 'long-press' ? 700 : 350), 1, 10000, '--duration (milliseconds)');
    const out = opts.out ?? path.join(process.env.CODEX_WORKER_TASK_DIR || process.cwd(), `device-${action}-${randomUUID()}.png`);
    if (action === 'snapshot' || checks.includes(action) || action === 'scroll-until-visible') outputAvailable(out);
    if (ios && action === 'snapshot' && opts['wda-session'] !== undefined) {
      const backend = await boundWda(opts, bundle);
      const view = await observeWda(backend, 'tree', bundle);
      const screenshot = await capture(out, undefined, { backend, bundle, pid: view.pid });
      return { device: id, focus: { bundle, window: view.window }, hierarchy: view.hierarchy, screenshot };
    }
    let backend, pid;
    if (ios) {
      backend = await iosWda(opts, bundle);
      const pids = await device.pids(bundle, app);
      if (pids.length !== 1) fail('FOREGROUND_MISMATCH', 'expected one owned app PID');
      [pid] = pids;
    }
    async function wda(op, args = {}) {
      const result = await backend('interaction', { op, bundle, pid, name: app.name, ...args });
      if (result.status !== 'PASS') fail(result.status, `iOS ${op}: ${result.status}`);
      return result;
    }
    const read = async same => ios ? wda('tree') : approvedUiRead(bundle, 'owned-tree', {}, same, action === 'snapshot');
    const focus = window => ios ? wda('focus') : approvedUiFocus(bundle, window, false, action === 'snapshot');
    const snapshot = async view => {
      await focus(view.window);
      const screenshot = await capture(out, () => focus(view.window));
      return { device: id, focus: { bundle, window: view.window }, hierarchy: view.hierarchy, screenshot,
        ...(view.hierarchyInfo && { hierarchyInfo: view.hierarchyInfo, screenReadiness: view.screenReadiness }) };
    };
    const failedCheck = async (kind, view) => {
      const { screenshot } = await snapshot(view);
      fail(kind, `${action} did not find the target; screenshot: ${screenshot}`, { screenshot });
    };
    function unique(tree, sel, field = false) {
      const rows = matches(tree, sel);
      if (rows.length !== 1 || !rows[0].enabled) fail('UI_TARGET_UNRESOLVED', 'expected one visible enabled match');
      if (field && !rows[0].editable) fail('UI_FIELD_UNVERIFIED', 'expected a non-private editable field');
      return rows[0];
    }
    const center = n => [0, 1].map(i => Math.floor((n.bounds[i] + n.bounds[i+2]) / 2));
    const resolve = (tree, raw) => point(raw) ?? center(unique(tree, selector(raw)));
    const deadline = performance.now() + timeout * 1000;
    let view = await read();
    if (action === 'snapshot') return snapshot(view);
    if (checks.includes(action)) {
      while (!matches(view.hierarchy, target).length) {
        if (performance.now() >= deadline) await failedCheck(action === 'wait-for' ? 'WAIT_TIMEOUT' : 'ASSERT_FAILED', view);
        await delay(Math.min(250, deadline - performance.now())); checkLease(); view = await read();
      }
      return { bundle, visible: true };
    }
    if (action === 'press') {
      if (ios) return { bundle, key, foreground: (await wda('press', { key })).foreground };
      await focus(view.window); await approvedUiInput(['keyevent', 'KEYCODE_' + key.toUpperCase()], 'press');
      const foreground = await device.foreground(bundle, { expected: key !== 'home', wait: key === 'home' });
      if (typeof foreground !== 'boolean' || key === 'home' && foreground || key === 'enter' && !foreground) fail('KEYEVENT_UNVERIFIED', 'key foreground outcome unavailable');
      return { bundle, key, foreground };
    }
    if (action === 'text' || action === 'clear') {
      const field = unique(view.hierarchy, target, true);
      const confirm = await read(view.window), next = unique(confirm.hierarchy, target, true);
      if (field.path !== next.path || JSON.stringify(field.bounds) !== JSON.stringify(next.bounds)) fail('UI_TARGET_CHANGED', 'selected field moved before input');
      if (ios) { await wda(action, { selector: target, value: opts.value }); return { bundle, [action === 'text' ? 'textSent' : 'cleared']: true }; }
      const xy = center(field);
      const issue = await device.uiPoint(bundle, view.window, xy);
      if (issue) fail(issue.code, issue.reason);
      if (!field.focused) { await focus(view.window); await approvedUiInput(['tap', ...xy], 'focus field'); }
      // The IME may resize the field after focus. Match its identity, not its old bounds.
      const focused = async () => {
        const current = await read(view.window), fields = current.hierarchy.filter(n => n.focused && n.editable && n.visible);
        if (fields.length !== 1 || fields[0].type !== field.type || fields[0].id !== field.id || fields[0].path !== field.path) fail('UI_FIELD_UNVERIFIED', 'selected field did not retain focus');
        return fields[0];
      };
      const active = await focused();
      if (action === 'clear') {
        await approvedUiInput(['keycombination', 'KEYCODE_CTRL_LEFT', 'KEYCODE_A'], 'select field text');
        await focused(); await approvedUiInput(['keyevent', 'KEYCODE_DEL'], 'clear field');
        if ((await focused()).text) fail('UI_FIELD_UNVERIFIED', 'field is not empty after clear');
      } else if (/^[ -~]+$/.test(opts.value) && !opts.value.includes('%s')) {
        await approvedUiInput(['text', opts.value], 'text input'); await focused();
      } else {
        await unicodeText(bundle, active, opts.value); await focused();
      }
      return { bundle, [action === 'text' ? 'textSent' : 'cleared']: true };
    }
    const scroll = action === 'scroll-until-visible';
    if (scroll && !!opts.from !== !!opts.to) usage('scroll needs both --from and --to or neither');
    for (let count = 0; ; count++) {
      if (scroll && matches(view.hierarchy, target).length) return { bundle, visible: true, swipes: count };
      if (scroll && count === limit) await failedCheck('SCROLL_LIMIT', view);
      let points;
      if (scroll && !opts.from) {
        const box = view.hierarchy[0]?.bounds;
        if (!box) fail('UI_TARGET_UNRESOLVED', 'owned viewport unavailable');
        const x = Math.floor((box[0] + box[2]) / 2);
        points = [0.75, 0.25].map(f => [x, Math.floor(box[1] + f * (box[3] - box[1]))]);
      } else {
        const targets = action === 'long-press' ? [opts.at, opts.at] : [opts.from, opts.to];
        points = targets.map(raw => resolve(view.hierarchy, raw));
        if (targets.some(raw => !point(raw))) {
          const next = await read(view.window);
          if (JSON.stringify(points) !== JSON.stringify(targets.map(raw => resolve(next.hierarchy, raw)))) {
            fail('UI_TARGET_CHANGED', 'gesture endpoint moved before input');
          }
        }
      }
      const op = scroll ? 'swipe' : action;
      if (ios) await wda(op, { points, duration });
      else {
        for (const p of points) { const issue = await device.uiPoint(bundle, view.window, p); if (issue) fail(issue.code, issue.reason); }
        await focus(view.window);
        await approvedUiInput([op === 'drag' ? 'draganddrop' : 'swipe', ...points.flat(), duration], op);
        await focus(view.window);
      }
      if (!scroll) return { bundle, performed: op, points, duration };
      await delay(250); checkLease(); view = await read();
    }
  }
  return Object.fromEntries([...Object.keys(verbs), 'text'].map(verb => [verb, opts => interact(verb, opts)]));
}
