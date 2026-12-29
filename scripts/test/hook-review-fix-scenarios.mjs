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
import { readHookSession, sessionIndexFile, SESSION_INDEX_TTL_MS, hookIdentityFile, HOOK_IDENTITY_TTL_MS } from '../lib/hook-session.mjs';
import { HOOK_INPUT_BYTES } from '../lib/hook-input.mjs';

// The hook opens transcripts by real path; on macOS the temporary directory is itself behind a symlink.
const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'hook-review-fixes-')));
const scripts = fileURLToPath(new URL('../', import.meta.url));
const owner = '9850afbb-abcd-4aaa-8bbb-000000000001', other = '11111111-abcd-4aaa-8bbb-000000000001';
const v1 = '2030-01-01.1', v2 = '2030-01-01.2';
const clock = path.join(root, 'clock.mjs');
fs.writeFileSync(clock, 'process.env.HOOK_DEADLINE_MS = "5000"; const timer = globalThis.setTimeout; globalThis.setTimeout = (f, ms, ...args) => timer(f, ms === 20 ? 1000 : ms, ...args);');
// This functional check needs a ready history read. Keep the hook's 15 ms
// rules budget intact while removing thread-pool scheduling from that read.
// Use the real fixture file and descriptor operations so parsing and bounds
// still run through readSmall; leave every other I/O path unchanged.
const readyHistory = path.join(root, 'ready-history.mjs');
fs.writeFileSync(readyHistory, `import fs from 'node:fs'; import fsp from 'node:fs/promises'; import path from 'node:path';
const open = fsp.open;
fsp.open = async (file, ...args) => {
  if (file !== path.join(process.env.RULES_SHARED, 'rules-seen.json')) return open(file, ...args);
  const fd = fs.openSync(file, ...args);
  return {
    stat: async () => fs.fstatSync(fd),
    read: async (buffer, offset, length, position) => ({ bytesRead: fs.readSync(fd, buffer, offset, length, position), buffer }),
    close: async () => fs.closeSync(fd),
  };
};`);
const delayedHistory = path.join(root, 'delayed-history.mjs');
fs.writeFileSync(delayedHistory, `import fs from 'node:fs/promises'; import path from 'node:path';
const open = fs.open;
fs.open = async (file, ...args) => {
  if (file === path.join(process.env.RULES_SHARED, 'rules-seen.json')) await new Promise(resolve => setTimeout(resolve, 30));
  return open(file, ...args);
};`);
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
  const deferredRules = hook({ imports: [delayedHistory] });
  assert.match(deferredRules.reason, /arm the watcher/);
  assert.doesNotMatch(deferredRules.reason, /New rule/);
  assert.equal(JSON.parse(fs.readFileSync(path.join(dir, 'rules-seen.json')))[owner].version, v1,
    'a history read beyond the rules budget defers the new version without acknowledging it');
  assert.equal(fs.existsSync(ackFile(owner)), false);
  // A cold history lookup waits for the Input heartbeat before reading the
  // source. A cached identity can otherwise leave that I/O inside the 15 ms race.
  fs.rmSync(sessionIndexFile(owner), { force: true });
  const rules = hook({ imports: [readyHistory] });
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
  assert.equal(JSON.parse(fs.readFileSync(heartbeatFile(owner))).event, 'identityUnknown');
  assert.equal(JSON.parse(fs.readFileSync(heartbeatFile(owner))).identityReason, 'identity-timeout');
  assert.equal(fs.existsSync(ackFile(owner)), false);
  assert.equal(pending().length, 1);
  const job = path.join(dir, '.claude', 'jobs', owner.slice(0, 8), 'state.json');
  env.CLAUDE_CONFIG_DIR = path.join(dir, '.claude');
  fs.mkdirSync(path.dirname(job), { recursive: true });
  // Active job metadata can outgrow the 4 KiB derived-index limit.
  fs.writeFileSync(job, JSON.stringify({ sessionId: owner, name: 'Fixture 主对话', state: 'working', respawnFlags: [], detail: 'x'.repeat(5000) }));
  fs.writeFileSync(heartbeatFile(owner), oldHeartbeat);
  assert.match(hook({ imports: [stalledHistory] }).reason, /worker-1/);
  const degraded = () => JSON.parse(fs.readFileSync(heartbeatFile(owner)));
  assert.equal(degraded().event, 'identityUnknown');
  assert.equal(degraded().identityReason, 'identity-timeout');
  assert.equal(degraded().lastSuccessAt, JSON.parse(oldHeartbeat).at, 'fallback delivery does not fabricate a verified Stop');
  assert.equal(degraded().lastSuccessEvent, 'Stop');
  assert.equal(pending().length, 0);
  console.log('PASS stalled rules history is visible; only the exact known job can still deliver');

  setup('transcript-identity');
  env.CLAUDE_CONFIG_DIR = path.join(dir, '.claude');
  fs.unlinkSync(path.join(dir, 'rules-seen.json'));
  const transcript = path.join(env.CLAUDE_CONFIG_DIR, 'projects', 'fixture', `${owner}.jsonl`);
  fs.mkdirSync(path.dirname(transcript), { recursive: true });
  fs.writeFileSync(transcript, '');
  fs.truncateSync(transcript, 48 * 1024 * 1024);
  const marker = '{"type":"user","message":"# project-orchestrator"}\n';
  fs.appendFileSync(transcript, marker);
  const extra = { transcript_path: transcript };
  writeEvents([row(1)]);
  assert.match(hook({ extra }).reason, /worker-1/, 'a cold hook reads the bounded tail of a large transcript');
  const identityFile = hookIdentityFile(owner);
  assert.ok(fs.statSync(identityFile).size < 4096);
  fs.appendFileSync(transcript, 'x'.repeat(32 * 1024));
  const stalledTranscript = path.join(dir, 'stalled-transcript.mjs');
  fs.writeFileSync(stalledTranscript, `import fs from 'node:fs/promises'; const open = fs.open;
fs.open = async (file, ...args) => {
  const fd = await open(file, ...args);
  if (file === ${JSON.stringify(transcript)}) fd.read = () => new Promise(() => {});
  return fd;
};`);
  writeEvents([row(2)]);
  assert.match(hook({ extra, imports: [stalledTranscript] }).reason, /worker-2/, 'the cache delivers without reading transcript contents');
  assert.equal(degraded().event, 'Stop');
  const alternate = path.join(path.dirname(transcript), 'alternate.jsonl');
  fs.linkSync(transcript, alternate);
  assert.equal(hook({ extra: { transcript_path: alternate } }), null, 'a different path cannot reuse the same inode cache');
  const compact = { ...extra, hook_event_name: 'SessionStart', source: 'compact' };
  assert.equal(hook({ extra: compact }), null, 'compact forces a new identity check');
  assert.equal(fs.existsSync(identityFile), false);
  assert.equal(hook({ extra }), null, 'the next Stop cannot reuse the pre-compact cache');
  fs.appendFileSync(transcript, marker);
  hook({ extra });
  const aged = JSON.parse(fs.readFileSync(identityFile));
  fs.writeFileSync(identityFile, JSON.stringify({ ...aged, checkedAt: Date.now() - HOOK_IDENTITY_TTL_MS }));
  fs.appendFileSync(transcript, 'x'.repeat(32 * 1024));
  assert.equal(hook({ extra }), null);
  assert.equal(degraded().event, 'Input', 'an expired cache must probe again');
  fs.appendFileSync(transcript, marker);
  hook({ extra });
  fs.renameSync(transcript, `${transcript}.old`);
  fs.writeFileSync(transcript, '{"type":"user"}\n');
  assert.equal(hook({ extra }), null);
  assert.equal(degraded().event, 'Input', 'replacement invalidates the path-bound cache');
  writeEvents([row(3)]);
  fs.mkdirSync(path.join(env.CLAUDE_CONFIG_DIR, 'jobs', owner.slice(0, 8)), { recursive: true });
  const transcriptJob = path.join(env.CLAUDE_CONFIG_DIR, 'jobs', owner.slice(0, 8), 'state.json');
  fs.writeFileSync(transcriptJob, JSON.stringify({ sessionId: other, title: 'Fixture 主对话', state: 'working' }));
  assert.equal(hook({ extra, imports: [stalledTranscript] }), null);
  assert.equal(degraded().identityReason, 'identity-timeout');
  assert.equal(pending().length, 1, 'a mismatched job ID cannot grant delivery');
  fs.writeFileSync(transcriptJob, JSON.stringify({ sessionId: owner, title: 'Fixture 主对话', state: 'working' }));
  assert.match(hook({ extra, imports: [stalledTranscript] }).reason, /worker-3/);
  assert.equal(degraded().event, 'identityUnknown');
  assert.equal(pending().length, 0);
  console.log('PASS large transcript cache, path/inode/compact/TTL invalidation and transcript-timeout fallback');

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
  // These checks are about cache sizes and contents, not speed. The default 80 ms also covers parsing the cache, so on a
  // loaded machine a near-cap cache leaves the scan partial, and a partial scan rightly does not fold.
  const scan = async () => {
    const result = await readHookInbox(owner, { deadlineAt: Date.now() + 30_000 });
    assert.equal(result.complete, true, 'the scan reaches the end of the log');
    return result;
  };
  writeEvents([row(1)]);
  await scan();
  const cache = hookInboxFile(owner), initial = fs.statSync(cache);
  await scan();
  assert.equal(fs.statSync(cache).mtimeMs, initial.mtimeMs, 'unchanged Stops never rewrite the cursor');
  const oldPrefix = fs.readFileSync(cache);
  fs.appendFileSync(eventFile(), JSON.stringify(row(2)) + '\n');
  await scan();
  const appended = fs.readFileSync(cache);
  assert.deepEqual(appended.subarray(0, oldPrefix.length), oldPrefix, 'new progress appends a delta rather than rewriting prior rows');
  assert.ok(appended.length - oldPrefix.length <= HOOK_CACHE_WRITE_BYTES);
  // Size-triggered folding stays bounded, including a near-cap cache.
  fs.appendFileSync(cache, '\n'.repeat(HOOK_CACHE_BYTES - fs.statSync(cache).size - 8));
  fs.appendFileSync(eventFile(), JSON.stringify(row(3)) + '\n');
  await scan();
  assert.ok(fs.statSync(cache).size <= HOOK_CACHE_WRITE_BYTES);
  fs.writeFileSync(cache, 'x'.repeat(HOOK_CACHE_BYTES + 1));
  const recovered = await scan();
  assert.equal(recovered.complete, true);
  assert.ok(fs.statSync(cache).size <= HOOK_CACHE_BYTES);
  console.log('PASS cursor read/write caps, append-only progress, unchanged-log no-write and bounded fold');
} finally {
  fs.rmSync(root, { recursive: true, force: true });
}
