import '../lib/suite-direct-hint.mjs';
import '../lib/suite-entry.mjs';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { ackFile, createEventTail, eventFile, inbox, readAck, readEvents } from '../lib/worker-events.mjs';
import { heartbeatFile } from '../lib/hook-heartbeat.mjs';
import { hookDeadlineMs } from '../lib/hook-deadline.mjs';
import { HOOK_SCAN_BYTES, hookInboxFile, readHookInbox, readHookCursor, HOOK_FULL_READ_BYTES } from '../lib/hook-inbox.mjs';
import { readHookSession, sessionIndexFile } from '../lib/hook-session.mjs';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hook-heartbeat-'));
const scripts = fileURLToPath(new URL('../', import.meta.url));
const owner = '9850afbb-aaaa-4bbb-8ccc-000000000001';
const env = { ...process.env, HOME: root, RULES_SHARED: root, ORCHESTRATOR_OWNER: '', CLAUDE_ENV_FILE: '',
  CLAUDE_JOB_DIR: '', CODEX_WORKER_THREAD: '', ORCH_HOOK_CAPTURE: '' };
process.env.RULES_SHARED = root;
const row = (seq, fields = {}) => ({ id: `event-${seq}`, runId: `run-${seq}`, seq, t: Date.now(), owner,
  event: 'finished', account: 'fixture', name: `worker-${seq}`, followerCommand: 'exec', ...fields });
const writeEvents = rows => fs.writeFileSync(eventFile(), rows.map(row => JSON.stringify(row)).join('\n') + '\n');
const clock = path.join(root, 'functional-clock.mjs');
fs.writeFileSync(clock, 'process.env.HOOK_DEADLINE_MS = "2000"; const timer = globalThis.setTimeout; globalThis.setTimeout = (f, ms, ...args) => timer(f, ms === 20 ? 500 : ms, ...args);');
const runHook = ({ imports = [clock], extra = {} } = {}) => {
  const result = spawnSync(process.execPath, [...imports.flatMap(file => ['--import', file]), path.join(scripts, 'worker-inbox-hook.mjs')], {
    env, input: JSON.stringify({ session_id: owner, hook_event_name: 'Stop', session_title: 'Fixture 主对话', ...extra }),
    encoding: 'utf8', timeout: 60_000,
  });
  assert.equal(result.status, 0, result.error?.message ?? result.stderr);
  return result.stdout ? JSON.parse(result.stdout) : null;
};
const reset = () => {
  for (const directory of ['worker-hook-cursors', 'worker-acks', 'worker-ack-history', 'worker-stop-state'])
    fs.rmSync(path.join(root, directory), { recursive: true, force: true });
};
try {
  for (const [hook, expected] of [['inbox', 1500], ['replyLanguage', 1500], ['toolGuard', 3000]]) {
    assert.equal(hookDeadlineMs(hook, {}), expected);
    assert.equal(hookDeadlineMs(hook, { HOOK_DEADLINE_MS: '10000' }), 10000);
    for (const value of ['', '0', '-1', '1.5', 'nope', 'Infinity', '2147483648'])
      assert.equal(hookDeadlineMs(hook, { HOOK_DEADLINE_MS: value }), expected, 'invalid overrides retain the production budget');
  }
  const slowInput = path.join(root, 'slow-input.mjs');
  fs.writeFileSync(slowInput, `import { mock } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
const epoch = Date.now();
mock.timers.enable({ apis: ['Date', 'setTimeout'], now: epoch });
Object.defineProperty(performance, 'now', { value: () => Date.now() - epoch });
const iterator = process.stdin[Symbol.asyncIterator].bind(process.stdin);
process.stdin[Symbol.asyncIterator] = async function* () {
  // Withhold real stdin for 300 ms, and charge exactly that delay to the hook.
  // Host scheduling and filesystem latency must not advance the hook clock.
  await delay(300);
  mock.timers.tick(300);
  yield* iterator();
};`);
  const started = performance.now();
  runHook({ imports: [slowInput], extra: { stop_hook_active: true } });
  assert.equal(JSON.parse(fs.readFileSync(heartbeatFile(owner))).event, 'Stop', 'a delayed inbox still stamps a successful Stop heartbeat');
  assert.ok(performance.now() - started >= 300, 'the inbox receives input after 300 ms of hook work');

  // Slow rules state used to prevent both the heartbeat and all inbox delivery.
  const stalledRules = path.join(root, 'stalled-rules.mjs');
  fs.writeFileSync(stalledRules, `import fs from 'node:fs/promises';
const open = fs.open;
fs.open = (file, ...args) => String(file).endsWith('rules-seen.json') ? new Promise(() => {}) : open(file, ...args);`);
  writeEvents([row(1)]);
  const delivered = runHook({ imports: [clock, stalledRules] });
  assert.match(delivered.reason, /worker-1/);
  assert.equal(JSON.parse(fs.readFileSync(heartbeatFile(owner))).sessionId, owner);
  assert.equal(inbox(readEvents(), owner, readAck(owner)).pending.length, 0);
  reset();
  writeEvents([row(11)]);
  fs.writeFileSync(path.join(root, 'rules-seen.json'), JSON.stringify({ [owner]: { version: '2030-01-01.1', orchestrator: true, title: 'Fixture 主对话' } }));
  await readHookSession(owner);
  const indexReady = () => { try { return JSON.parse(fs.readFileSync(sessionIndexFile(owner))).row?.orchestrator === true; } catch { return false; } };
  for (let i = 0; !indexReady() && i < 100; i++) await new Promise(resolve => setTimeout(resolve, 10));
  assert.ok(indexReady(), 'prime the current history generation before stalling history I/O');
  assert.match(runHook({ imports: [clock, stalledRules], extra: { session_title: undefined } }).reason, /worker-11/,
    'a generation-checked history index recognizes a title-less payload without loading the whole history');
  console.log('PASS indexed identity, heartbeat and delivery with stalled rules history');

  reset();
  writeEvents([row(12)]);
  const slowAck = path.join(root, 'slow-ack.mjs');
  fs.writeFileSync(slowAck, `import fs from 'node:fs/promises';
const rename = fs.rename; let delayed = false;
fs.rename = async (file, target) => {
  if (!delayed && String(target).includes('/worker-acks/')) {
    delayed = true;
    await new Promise(resolve => setTimeout(resolve, 265));
  }
  return rename(file, target);
};`);
  // Exercise the production timer: a healthy pass lasting longer than the
  // old 220 ms deadline still delivers, commits and records a Stop heartbeat.
  assert.match(runHook({ imports: [slowAck] }).reason, /worker-12/);
  assert.equal(JSON.parse(fs.readFileSync(heartbeatFile(owner))).event, 'Stop');
  assert.equal(inbox(readEvents(), owner, readAck(owner)).pending.length, 0);

  reset();
  writeEvents([row(2)]);
  const largeTasks = [{ id: 'large-task', status: 'completed', command: 'x'.repeat(80 * 1024) }];
  assert.match(runHook({ extra: { background_tasks: largeTasks } }).reason, /worker-2/);
  console.log('PASS Stop input above the former 64KiB cutoff');

  reset();
  const other = '11111111-aaaa-4bbb-8ccc-000000000000';
  writeEvents([...Array.from({ length: 140 }, (_, i) => row(i + 100, { owner: other, padding: 'x'.repeat(9000) })),
    ...Array.from({ length: 13 }, (_, i) => row(i + 1000))]);
  let result = runHook();
  assert.match(result.reason, /Inbox scan continues/, 'an incomplete scan still produces a watcher reminder');
  assert.equal(JSON.parse(fs.readFileSync(heartbeatFile(owner))).event, 'Input', 'partial scan is not a successful Stop');
  assert.equal(fs.existsSync(ackFile(owner)), false);
  let cached = (await readHookCursor(owner)).checkpoint;
  assert.ok(cached.offset > 0 && cached.offset <= HOOK_SCAN_BYTES);
  const firstOffset = cached.offset;
  result = runHook();
  assert.match(result.reason, /Inbox scan continues/);
  cached = (await readHookCursor(owner)).checkpoint;
  assert.ok(cached.offset > firstOffset && cached.offset <= firstOffset + HOOK_SCAN_BYTES);
  let batch1;
  for (let i = 0; i < 6; i++) { const next = runHook(); if (/worker worker-/.test(next?.reason)) { batch1 = next; break; } }
  assert.equal((batch1.reason.match(/worker worker-/g) ?? []).length, 10);
  assert.equal(inbox(readEvents(), owner, readAck(owner)).pending.length, 3);
  const batch2 = runHook();
  assert.equal((batch2.reason.match(/worker worker-/g) ?? []).length, 3);
  assert.equal(inbox(readEvents(), owner, readAck(owner)).pending.length, 0);
  assert.equal(runHook(), null);
  const unchanged = await readHookInbox(owner);
  assert.equal(unchanged.stats.bytes, 0, 'a caught-up hook does not reread the event log');
  console.log('PASS bounded cross-process cursor progress, ten-result batches and unchanged-log reuse');

  // Cache damage and both rotation and in-place rewrite must invalidate derived rows.
  fs.writeFileSync(hookInboxFile(owner), '{bad');
  assert.equal((await readHookInbox(owner)).complete, false);
  fs.renameSync(eventFile(), eventFile() + '.old');
  writeEvents([row(2000)]);
  let scanned = await readHookInbox(owner);
  assert.equal(scanned.complete, true);
  assert.deepEqual(scanned.snapshot.pending.map(row => row.id), ['event-2000']);
  writeEvents([row(2001, { padding: 'y'.repeat(10000) })]);
  scanned = await readHookInbox(owner);
  assert.deepEqual(scanned.snapshot.pending.map(row => row.id), ['event-2001']);
  fs.unlinkSync(eventFile());
  assert.deepEqual((await readHookInbox(owner)).snapshot.pending, []);
  console.log('PASS cursor corruption, rotation, truncation/regrowth and missing-log recovery');

  reset();
  // A large line spans hooks and splits a UTF-8 character without losing progress.
  const utf8Row = row(3000, { padding: '你'.repeat(100000) });
  writeEvents([utf8Row]);
  const tail = createEventTail(owner);
  await tail.read({ maxBytes: 257 });
  const resumed = createEventTail(owner, { checkpoint: tail.checkpoint() });
  await resumed.read();
  assert.equal(resumed.rows()[0].padding, utf8Row.padding);
  scanned = await readHookInbox(owner);
  assert.equal(scanned.complete, true);
  assert.equal(scanned.rows[0].padding, utf8Row.padding);

  reset();
  writeEvents([row(4000, { owner: '9850afbb' }), row(4001, { owner: other, padding: 'x'.repeat(HOOK_SCAN_BYTES) }),
    row(4002, { owner: '9850afbb-bbbb-4ccc-8ddd-000000000002' })]);
  scanned = await readHookInbox(owner);
  assert.equal(scanned.complete, true);
  assert.equal(scanned.snapshot.pending.length, 0, 'a later UUID anchor keeps an ambiguous short owner undelivered');
  console.log('PASS partial large lines, UTF-8 boundaries and complete-scan short-owner resolution');

  reset();
  const slowPush = path.join(root, 'slow-push.mjs'), timers = path.join(root, 'timers.json');
  fs.writeFileSync(slowPush, `import fs from 'node:fs'; import cp from 'node:child_process';
import { syncBuiltinESMExports } from 'node:module';
import { mock } from 'node:test';
// Let identity and rules history finish before advancing the stalled probe's timer.
// The parent still enforces the subprocess timeout.
mock.timers.enable({ apis: ['Date', 'setTimeout'], now: Date.now() });
Object.defineProperty(performance, 'now', { value: () => 0 });
process.env.HOOK_DEADLINE_MS = '2000';
const timer = globalThis.setTimeout, calls = [];
globalThis.setTimeout = (fn, ms, ...args) => { calls.push(ms); fs.writeFileSync(${JSON.stringify(timers)}, JSON.stringify(calls)); return timer(fn, ms, ...args); };
cp.execFile = () => {
  // The hook arms the fallback after calling the probe.
  queueMicrotask(() => mock.timers.tick(40));
  return { kill() {} };
};
syncBuiltinESMExports();`);
  const v1 = '2030-01-01.1', v2 = '2030-01-01.2';
  fs.writeFileSync(path.join(root, 'rules-seen.json'), JSON.stringify({ [owner]: { version: v1, orchestrator: true },
    __versions: { [v1]: ['- Old owner rule.'] } }));
  env.RULES_DIGEST = path.join(root, 'digest.md');
  fs.writeFileSync(env.RULES_DIGEST, `# Global Rules\nversion: ${v2}\n\n## Orchestrator Rules\n- New owner rule.\n\n## Worker Rules\n- Worker rule.\n`);
  writeEvents([row(5000, { event: 'running', pid: process.pid, followerCommand: 'claude', thread: 'fixture-live' })]);
  const stalledPush = runHook({ imports: [slowPush] });
  assert.match(stalledPush?.reason, /UNCONFIRMED worker rules/);
  const budgets = JSON.parse(fs.readFileSync(timers));
  assert.ok(budgets.includes(40), 'the stalled probe uses the 40ms fallback');
  assert.ok(budgets.includes(2000));
  assert.ok(!budgets.includes(1600), 'a stalled worker-rule probe cannot replace the overridden 2000ms deadline');
  console.log('PASS stalled worker-rule probing retains the overridden 2000ms hook deadline');
} finally {
  fs.rmSync(root, { recursive: true, force: true });
}
