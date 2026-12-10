import '../lib/suite-direct-hint.mjs';
import '../lib/suite-entry.mjs';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { fileURLToPath } from 'node:url';
import { appendEvent, ackFile, eventFile, readAck, readEvents, inbox } from '../lib/worker-events.mjs';
import { heartbeatFile } from '../lib/hook-heartbeat.mjs';
import { HOOK_SCAN_BYTES, HOOK_FULL_READ_BYTES, HOOK_CACHE_BYTES, HOOK_CACHE_WRITE_BYTES, hookInboxFile, readHookInbox, readHookCursor } from '../lib/hook-inbox.mjs';
import { readHookSession, sessionIndexFile, SESSION_INDEX_TTL_MS } from '../lib/hook-session.mjs';
import { HOOK_INPUT_BYTES } from '../lib/hook-input.mjs';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hook-review-fixes-'));
const scripts = fileURLToPath(new URL('../', import.meta.url));
const owner = '9850afbb-abcd-4aaa-8bbb-000000000001', other = '11111111-abcd-4aaa-8bbb-000000000001';
const v1 = '2030-01-01.1', v2 = '2030-01-01.2';
const clock = path.join(root, 'clock.mjs');
fs.writeFileSync(clock, 'process.env.HOOK_DEADLINE_MS = "5000"; const timer = globalThis.setTimeout; globalThis.setTimeout = (f, ms, ...args) => timer(f, ms === 20 ? 1000 : ms, ...args);');
let dir, env;
function setup(name, title = 'Fixture 主对话') {
  dir = path.join(root, name); fs.mkdirSync(dir);
  process.env.RULES_SHARED = dir;
  env = { ...process.env, RULES_SHARED: dir, HOME: dir, CLAUDE_ENV_FILE: '', CLAUDE_JOB_DIR: '', CODEX_WORKER_THREAD: '',
    ORCHESTRATOR_OWNER: '', RULES_DIGEST: path.join(dir, 'digest.md') };
  fs.writeFileSync(path.join(dir, 'rules-seen.json'), JSON.stringify({ [owner]: { title, orchestrator: true, version: v1 }, __versions: { [v1]: ['- Old rule.'] } }));
  fs.writeFileSync(env.RULES_DIGEST, `# Global Rules\nversion: ${v1}\n\n## Orchestrator Rules\n- Old rule.\n\n## Worker Rules\n- Worker rule.\n`);
}
const row = (seq, extra = {}) => ({ id: `event-${seq}`, seq, runId: `run-${seq}`, t: Date.now(), owner,
  event: 'finished', name: `worker-${seq}`, account: 'fixture', followerCommand: 'exec', ...extra });
const writeEvents = rows => fs.writeFileSync(eventFile(), rows.map(row => JSON.stringify(row)).join('\n') + '\n');
const input = extra => ({ session_id: owner, hook_event_name: 'Stop', ...extra });
const hook = ({ extra = {}, raw, imports = [] } = {}) => {
  const result = spawnSync(process.execPath, ['--import', clock, ...imports.flatMap(file => ['--import', file]), path.join(scripts, 'worker-inbox-hook.mjs')], {
    env, input: raw ?? JSON.stringify(input(extra)), encoding: 'utf8', timeout: 7000,
  });
  assert.equal(result.status, 0, result.error?.message ?? result.stderr);
  return result.stdout ? JSON.parse(result.stdout) : null;
};
const pending = () => inbox(readEvents(), owner, readAck(owner)).pending;
const until = async check => { const end = Date.now() + 5000; while (!check()) { assert.ok(Date.now() < end, 'timed out waiting for streaming heartbeat'); await new Promise(resolve => setTimeout(resolve, 10)); } };

try {
  setup('compaction');
  writeEvents([...Array.from({ length: 43 }, (_, i) => row(i + 1, { owner: other, padding: 'x'.repeat(9000) })),
    ...Array.from({ length: 13 }, (_, i) => row(i + 100))]);
  assert.ok(fs.statSync(eventFile()).size > HOOK_SCAN_BYTES && fs.statSync(eventFile()).size < HOOK_FULL_READ_BYTES);
  for (let stop = 0; stop < 6; stop++) {
    const before = fs.statSync(eventFile()).ino;
    const state = path.join(dir, 'worker-events-state.json');
    fs.writeFileSync(state, JSON.stringify({ version: 2, nextSeq: 200 + stop, compactedAt: 0, compactedSize: 0 }));
    appendEvent(row(200 + stop, { owner: other, runId: `noise-${stop}` }));
    assert.notEqual(fs.statSync(eventFile()).ino, before, 'appendLocked performs a real atomic compaction between Stops');
    hook();
    if (stop === 1) assert.equal(pending().length, 0, 'rewritten 390KiB log drains 10 + 3 notices in two Stops');
  }
  assert.equal(pending().length, 0);
  console.log('PASS six Stops with append-triggered atomic compaction between every hook');

  setup('large-rewrite');
  const largeRows = [...Array.from({ length: 145 }, (_, i) => row(i + 2, { owner: other, padding: 'x'.repeat(9000) })),
    ...Array.from({ length: 13 }, (_, i) => row(i + 1000))];
  writeEvents([row(1, { id: 'obsolete-cache-row' }), ...largeRows]);
  hook({ extra: { stop_hook_active: true } });
  const beforeRewrite = (await readHookCursor(owner)).checkpoint;
  assert.ok(beforeRewrite.offset > 0 && beforeRewrite.rows.some(row => row.id === 'obsolete-cache-row'));
  const rewritten = eventFile() + '.rewrite';
  fs.writeFileSync(rewritten, largeRows.map(row => JSON.stringify(row)).join('\n') + '\n');
  fs.renameSync(rewritten, eventFile());
  assert.ok(fs.statSync(eventFile()).size > HOOK_FULL_READ_BYTES);
  let scanComplete = false;
  for (let stop = 0; stop < 8; stop++) {
    hook();
    const checkpoint = (await readHookCursor(owner)).checkpoint;
    assert.ok(checkpoint.offset > 0, 'the new scan generation persists even before it is complete');
    assert.equal(checkpoint.identity, `${fs.statSync(eventFile()).dev}:${fs.statSync(eventFile()).ino}`);
    assert.ok(!checkpoint.rows.some(row => row.id === 'obsolete-cache-row'), 'reset removes rows from the old generation');
    if (stop === 0) {
      assert.ok(checkpoint.offset < fs.statSync(eventFile()).size);
      assert.equal(JSON.parse(fs.readFileSync(hookInboxFile(owner), 'utf8').split('\n')[0]).reset, true);
    }
    scanComplete ||= checkpoint.offset === fs.statSync(eventFile()).size;
  }
  assert.equal(scanComplete, true);
  assert.equal(pending().length, 0, 'rewritten 1.29MiB log drains its thirteen notices within eight Stops');
  console.log('PASS existing cursor plus atomic rewrite of a log above 1MiB preserves partial reset progress');

  setup('incomplete');
  const live = row(1, { event: 'running', pid: process.pid, thread: 'fixture-live', launcher: { sessionId: owner, env: { CLAUDE_CODE_TASK_ID: 'live-task' } } });
  writeEvents([live, ...Array.from({ length: 145 }, (_, i) => row(i + 2, { owner: other, padding: 'x'.repeat(9000) })), row(200)]);
  assert.ok(fs.statSync(eventFile()).size > HOOK_FULL_READ_BYTES);
  const first = hook();
  assert.match(first.reason, /arm the watcher/);
  assert.equal(fs.existsSync(ackFile(owner)), false, 'a partial scan cannot acknowledge the unseen tail');
  const stopState = path.join(dir, 'worker-stop-state', path.basename(ackFile(owner)));
  assert.ok(fs.existsSync(stopState));
  assert.equal(hook({ extra: { stop_hook_active: true, background_tasks: [{ id: 'live-task', status: 'running' }] } }), null);
  assert.equal(JSON.parse(fs.readFileSync(stopState)).registrations[live.runId].id, 'live-task');
  fs.writeFileSync(env.RULES_DIGEST, `# Global Rules\nversion: ${v2}\n\n## Orchestrator Rules\n- New rule.\n\n## Worker Rules\n- Worker rule.\n`);
  const rules = hook();
  assert.match(rules.reason, /New rule/);
  assert.equal(JSON.parse(fs.readFileSync(path.join(dir, 'rules-seen.json')))[owner].version, v2);
  assert.equal(fs.existsSync(ackFile(owner)), false);
  env.CLAUDE_ENV_FILE = path.join(dir, 'owner-bridge');
  hook({ extra: { hook_event_name: 'SessionStart', source: 'resume' } });
  assert.match(fs.readFileSync(env.CLAUDE_ENV_FILE, 'utf8'), new RegExp(owner));
  console.log('PASS incomplete scan still runs stop_hook_active, background state, rules and watcher paths');

  setup('retired', '工作秘书');
  writeEvents([row(1)]);
  fs.mkdirSync(path.dirname(heartbeatFile(owner)), { recursive: true });
  const oldHeartbeat = JSON.stringify({ sessionId: owner, event: 'Stop', at: '2026-12-04T00:00:00.000Z' });
  fs.writeFileSync(heartbeatFile(owner), oldHeartbeat);
  assert.equal(hook(), null);
  assert.equal(hook({ extra: { session_title: 'Resumed 主对话' } }), null);
  assert.equal(JSON.parse(fs.readFileSync(heartbeatFile(owner))).event, 'Input');
  assert.equal(JSON.parse(fs.readFileSync(heartbeatFile(owner))).identityVerified, false);
  assert.equal(pending().length, 1);
  assert.equal(fs.existsSync(ackFile(owner)), false);

  setup('index-recheck');
  writeEvents([row(1)]);
  await readHookSession(owner);
  await until(() => fs.existsSync(sessionIndexFile(owner)));
  const file = path.join(dir, 'rules-seen.json');
  const history = JSON.parse(fs.readFileSync(file)); history[owner].title = '工作秘书'; fs.writeFileSync(file, JSON.stringify(history));
  assert.equal(hook(), null, 'a changed history generation invalidates an active cache immediately');
  assert.equal(JSON.parse(fs.readFileSync(heartbeatFile(owner))).identityVerified, false);
  await readHookSession(owner);
  await until(() => JSON.parse(fs.readFileSync(sessionIndexFile(owner))).row.title === '工作秘书');
  const cached = JSON.parse(fs.readFileSync(sessionIndexFile(owner))); cached.row.title = 'Stale 主对话'; cached.checkedAt = Date.now() - SESSION_INDEX_TTL_MS - 1;
  fs.writeFileSync(sessionIndexFile(owner), JSON.stringify(cached));
  assert.equal(hook(), null, 'the periodic recheck cannot keep a retired session active');
  assert.equal(JSON.parse(fs.readFileSync(heartbeatFile(owner))).event, 'Input');
  assert.equal(JSON.parse(fs.readFileSync(heartbeatFile(owner))).identityVerified, false);
  assert.equal(pending().length, 1);
  console.log('PASS archived-only retired title with old heartbeat, changed index generation and periodic recheck');

  setup('index-write-stall');
  writeEvents([row(1)]);
  const stalledIndex = path.join(dir, 'stalled-index.mjs');
  fs.writeFileSync(stalledIndex, `import fs from 'node:fs/promises'; const write = fs.writeFile;
fs.writeFile = (file, ...args) => String(file).includes('/hook-session-index/') ? new Promise(() => {}) : write(file, ...args);`);
  assert.match(hook({ imports: [stalledIndex] }).reason, /worker-1/);
  assert.equal(pending().length, 0);
  console.log('PASS deriving a stalled session index cannot delay verified identity or delivery');

  setup('history-read-stall');
  writeEvents([row(1)]);
  const stalledHistory = path.join(dir, 'stalled-history.mjs'), orderReceipt = path.join(dir, 'history-read-order.json');
  fs.writeFileSync(stalledHistory, `import fs from 'node:fs'; import fsp from 'node:fs/promises'; const open = fsp.open;
fsp.open = (file, ...args) => {
  if (!String(file).endsWith('rules-seen.json')) return open(file, ...args);
  let entry = {}; try { entry = JSON.parse(fs.readFileSync(${JSON.stringify(heartbeatFile(owner))}, 'utf8')); } catch {}
  fs.writeFileSync(${JSON.stringify(orderReceipt)}, JSON.stringify({event:entry.event, identityVerified:entry.identityVerified}));
  return new Promise(() => {});
};`);
  assert.equal(hook({ imports: [stalledHistory] }), null);
  assert.deepEqual(JSON.parse(fs.readFileSync(orderReceipt)), { event: 'Input', identityVerified: false },
    'the activity heartbeat precedes the first rules-history read');
  assert.equal(JSON.parse(fs.readFileSync(heartbeatFile(owner))).event, 'Input');
  assert.equal(fs.existsSync(ackFile(owner)), false);
  assert.equal(pending().length, 1);
  console.log('PASS identity-neutral Input heartbeat survives a cold, stalled rules history without granting delivery');

  setup('streaming');
  writeEvents([row(1)]);
  const child = spawn(process.execPath, ['--import', clock, path.join(scripts, 'worker-inbox-hook.mjs')], { env, stdio: ['pipe', 'pipe', 'pipe'] });
  let output = ''; child.stdout.on('data', chunk => { output += chunk; });
  const closed = once(child, 'close');
  child.stdin.write(`{"session_id":"${owner}","padding":"`);
  await until(() => fs.existsSync(heartbeatFile(owner)));
  assert.equal(JSON.parse(fs.readFileSync(heartbeatFile(owner))).event, 'Input');
  assert.equal(JSON.parse(fs.readFileSync(heartbeatFile(owner))).identityVerified, false);
  assert.equal(fs.existsSync(ackFile(owner)), false);
  child.stdin.end('tail","hook_event_name":"Stop"}');
  assert.deepEqual(await closed, [0, null]);
  assert.match(JSON.parse(output).reason, /worker-1/);
  assert.equal(JSON.parse(fs.readFileSync(heartbeatFile(owner))).event, 'Stop');

  setup('over-limit');
  writeEvents([row(1)]);
  assert.equal(hook({ raw: `{"session_id":"${owner}","padding":"${'x'.repeat(HOOK_INPUT_BYTES + 1)}","hook_event_name":"Stop"}` }), null);
  assert.equal(JSON.parse(fs.readFileSync(heartbeatFile(owner))).event, 'Input');
  assert.equal(JSON.parse(fs.readFileSync(heartbeatFile(owner))).identityVerified, false);
  assert.equal(fs.existsSync(ackFile(owner)), false);
  assert.equal(pending().length, 1);
  setup('nested-id');
  assert.equal(hook({ raw: JSON.stringify({ nested: { session_id: owner }, hook_event_name: 'Stop' }) }), null);
  assert.equal(fs.existsSync(heartbeatFile(owner)), false);
  console.log('PASS heartbeat before stdin EOF, over-1MiB fail-open without delivery, and root-only ID parsing');

  setup('cache-bounds');
  writeEvents([row(1)]);
  await readHookInbox(owner);
  const cache = hookInboxFile(owner), initial = fs.statSync(cache);
  await readHookInbox(owner);
  assert.equal(fs.statSync(cache).mtimeMs, initial.mtimeMs, 'unchanged Stops never rewrite the cursor');
  const oldPrefix = fs.readFileSync(cache);
  fs.appendFileSync(eventFile(), JSON.stringify(row(2)) + '\n');
  await readHookInbox(owner);
  const appended = fs.readFileSync(cache);
  assert.deepEqual(appended.subarray(0, oldPrefix.length), oldPrefix, 'new progress appends a delta rather than rewriting prior rows');
  assert.ok(appended.length - oldPrefix.length <= HOOK_CACHE_WRITE_BYTES);
  // Size-triggered folding stays bounded, including a near-cap cache.
  fs.appendFileSync(cache, '\n'.repeat(HOOK_CACHE_BYTES - fs.statSync(cache).size - 8));
  fs.appendFileSync(eventFile(), JSON.stringify(row(3)) + '\n');
  await readHookInbox(owner);
  assert.ok(fs.statSync(cache).size <= HOOK_CACHE_WRITE_BYTES);
  fs.writeFileSync(cache, 'x'.repeat(HOOK_CACHE_BYTES + 1));
  const recovered = await readHookInbox(owner);
  assert.equal(recovered.complete, true);
  assert.ok(fs.statSync(cache).size <= HOOK_CACHE_BYTES);
  console.log('PASS cursor read/write caps, append-only progress, unchanged-log no-write and bounded fold');
} finally {
  fs.rmSync(root, { recursive: true, force: true });
}
