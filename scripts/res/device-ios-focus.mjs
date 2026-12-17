import fs from 'node:fs';
import { EventEmitter, once } from 'node:events';

const source = fs.readFileSync(new URL('./device-ios-focus.py', import.meta.url), 'utf8');
const diagnostics = ['record', 'backboard', 'focus-manager', 'focus-message', 'decode-failed'];
const observerShell = `
set -eu
bin=$(dirname "$device_tool")
# uv/pipx install the CLI and its interpreter together, behind symlinks.
if [ -L "$device_tool" ]; then
  link=$(readlink "$device_tool")
  case "$link" in /*) bin=$(dirname "$link");; *) bin=$(dirname "$bin/$link");; esac
fi
if [ -x "$bin/python" ]; then exec "$bin/python" -B -c "$@"; fi
exec python3 -B -c "$@"
`;

export function iosFocusObserver(invoke, target, backboardPid, { timeout = 120_000, maxFocusAgeMs = 60_000 } = {}) {
  let input, closing = false, ended = false, ready = false, buffer = '', invalid = false, focus, revision = 0, failure;
  const changes = new EventEmitter();
  const observed = new Set();
  const ingest = chunk => {
    if (invalid) return;
    buffer += chunk.toString();
    for (;;) {
      const end = buffer.indexOf('\n');
      if (end < 0 && buffer.length < 512) break;
      try {
        if (end < 0 || end > 512) throw Error();
        const row = JSON.parse(buffer.slice(0, end));
        if (row.event === 'ready' && !ready) ready = true;
        else if (row.event === 'diagnostic' && ready && diagnostics.includes(row.stage)) observed.add(row.stage);
        else if (row.event === 'focus' && ready && (row.pid === null || Number.isSafeInteger(row.pid) && row.pid > 0)
            && (row.bundle === null || /^[A-Za-z0-9.-]+$/.test(row.bundle))) {
          if (!focus || focus.pid !== row.pid || focus.bundle !== row.bundle) revision++;
          focus = { pid: row.pid, bundle: row.bundle, revision, readAt: performance.now() };
        } else throw Error();
      } catch { invalid = true; }
      buffer = buffer.slice(end + 1);
      changes.emit('change');
      if (invalid) break;
    }
  };
  const exit = invoke('sh', ['-c', observerShell, 'ios-focus-observer', source, target, String(backboardPid)], {
    deviceTool: 'pymobiledevice3', timeout, outputLimit: 64 * 1024,
    onInput: stream => { input = stream; if (closing) stream.end(); }, onStdout: ingest,
  }).catch(error => { failure = error; }).finally(() => { ended = true; changes.emit('change'); });
  const active = () => ready && !ended && !invalid && !closing;
  const current = () => active() && !buffer && focus && performance.now() - focus.readAt < maxFocusAgeMs ? focus : undefined;
  const wait = async (predicate, ms) => {
    const signal = AbortSignal.timeout(ms);
    while (!ended && !invalid && !signal.aborted) {
      if (predicate()) return true;
      try { await once(changes, 'change', { signal }); }
      catch (error) { if (error.name !== 'AbortError') throw error; }
    }
    if (/^(?:LEASE|CANCELLED|PREEMPTED)/.test(failure?.kind ?? '')) throw failure;
    return false;
  };
  const evidence = (pid, bundle, since) => {
    let lastFocus = 'not-seen';
    if (focus) {
      if (focus.readAt < since) lastFocus = 'before-action';
      else if (performance.now() - focus.readAt >= maxFocusAgeMs) lastFocus = 'expired';
      else if (focus.pid === null) lastFocus = 'unparseable';
      else if (focus.pid !== pid || focus.bundle !== null && focus.bundle !== bundle) lastFocus = 'different-target';
      else lastFocus = 'target';
    }
    return { stream: invalid ? 'invalid' : ended ? 'ended' : ready ? 'ready' : 'not-ready', stages: [...observed], lastFocus };
  };
  return { arm: () => wait(active, 6500), waitFor: (match, ms = 8000) => wait(() => match(current()), ms), current, evidence,
    async close() { closing = true; input?.end(); await exit; } };
}
