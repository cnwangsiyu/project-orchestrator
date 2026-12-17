import '../lib/suite-direct-hint.mjs';
import '../lib/suite-entry.mjs';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { appendEvent, appendTalkback, saveWorkerContext, readEvents, openQuestions,
  acknowledgeNote, readAck, inbox, compactWorkerEvents, eventFile } from '../lib/worker-events.mjs';
import { createTalkbackRelay, TALKBACK_MARKER, resolveTalkbackIdentity } from '../lib/worker-talkback.mjs';
import { readNoteSource } from '../lib/worker-note-source.mjs';

const scripts = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const worker = path.join(scripts, 'codex-worker.mjs'), fixture = path.join(scripts, 'test/fixtures/worker-events-transport.mjs');
const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'talkback-relay-'))), previous = process.env.RULES_SHARED;
process.env.RULES_SHARED = tmp;
const project = path.join(tmp, 'project'), childDir = path.join(project, 'sub'), other = path.join(tmp, 'other');
for (const dir of [childDir, other]) fs.mkdirSync(dir, { recursive: true });
const accounts = path.join(tmp, 'accounts.json');
fs.writeFileSync(accounts, JSON.stringify(Object.fromEntries(['trae', 'ttadk', 'alt'].map((name) => [name,
  { kind: name === 'alt' ? 'chatgpt' : name, home: path.join(tmp, name), hub: 'ws://127.0.0.1:1' }]))));
const env = { ...process.env, HOME: tmp, RULES_SHARED: tmp, CODEX_ACCOUNTS: accounts, NODE_OPTIONS: '',
  ORCHESTRATOR_OWNER: '', CLAUDE_SESSION_ID: '', CLAUDE_JOB_DIR: '', CLAUDECODE: '',
  CODEX_WORKER_THREAD: '', CODEX_WORKER_ACCOUNT: '', CODEX_WORKER_OWNER: '', CODEX_WORKER_NAME: '',
  CODEX_THREAD_ID: '', TRAECLI_THREAD_ID: '', WORKER_EVENTS_FIXTURE: '{}' };
const run = (args, extra = {}, cwd = project) => spawnSync(process.execPath, ['--import', fixture, worker, ...args],
  { env: { ...env, ...extra }, cwd, encoding: 'utf8', timeout: 8000 });
const children = new Set();
const start = (args, config = {}, cwd = project, extra = {}) => {
  const processEnv = { ...env, ...extra, WORKER_EVENTS_FIXTURE: JSON.stringify(config) };
  const child = spawn(process.execPath, ['--import', fixture, worker, ...args], { env: processEnv, cwd, stdio: ['ignore', 'pipe', 'pipe'] });
  children.add(child); let stdout = '', stderr = '';
  child.stdout.on('data', (b) => stdout += b); child.stderr.on('data', (b) => stderr += b);
  const done = new Promise((resolve) => child.on('close', (code) => { children.delete(child); resolve({ code, stdout, stderr }); }));
  return { child, done, output: () => stdout };
};
const until = async (fn, label) => {
  const deadline = Date.now() + 8000;
  while (!fn()) { if (Date.now() > deadline) throw Error(`timeout: ${label}`); await new Promise((r) => setTimeout(r, 30)); }
};
const seed = (thread, cwd, startedAt, event = 'running', extra = {}) => {
  const metadata = { account: 'alt', thread, owner: '642e45a7-f078-50b2-8e47-185a17d3d0cf', name: thread, runId: `${thread}-run`,
    turn: `${thread}-turn`, cwd, startedAt, pid: process.pid, ...extra };
  saveWorkerContext(metadata); appendEvent({ ...metadata, event, mayRun: event === 'running' }); return metadata;
};
const rows = (file) => fs.readFileSync(file, 'utf8').trim().split('\n').map(JSON.parse);
try {
  const old = seed('one-thread', project, 1);
  const one = run(['note', '--kind', 'info', 'bare one'], {}, childDir);
  assert.equal(one.status, 0, one.stderr); assert.match(one.stderr, /talkback: using thread one-thread \(account alt\)/);
  assert.equal(readEvents().filter((r) => r.event === 'message').at(-1).thread, old.thread);
  const oneAsk = run(['ask', '--timeout-min', '0.003', '--default', 'banana', 'one-context question'], {}, childDir);
  assert.equal(oneAsk.status, 3, oneAsk.stderr); assert.equal(oneAsk.stdout, 'banana\n');
  assert.match(oneAsk.stderr, /using thread one-thread/);
  seed('unrelated-thread', other, 999);
  seed('completed-thread', project, 9999, 'finished');
  const newest = seed('new-thread', project, 2);
  const beforeAmbiguous = readEvents();
  for (const args of [['note', 'older worker without discriminator'], ['--account', 'alt', 'note', 'account alone is ambiguous'],
    ['ask', '--default', 'banana', 'ambiguous decision?']]) {
    const several = run(args);
    assert.equal(several.status, 2, several.stderr);
    assert.match(several.stderr, /identity ambiguous.*alt\/new-thread.*alt\/one-thread.*--account NAME note --thread ID.*--account NAME ask --thread ID/);
  }
  assert.deepEqual(readEvents(), beforeAmbiguous, 'ambiguity must not append notes or questions');
  assert.throws(() => resolveTalkbackIdentity({ account: 'alt', cwd: project, env: {} }),
    (error) => error.exitCode === 2 && /ambiguous/.test(error.message));
  for (const variable of ['CODEX_THREAD_ID', 'TRAECLI_THREAD_ID']) {
    const older = run(['note', '--kind', 'info', `older via ${variable}`], { [variable]: old.thread });
    assert.equal(older.status, 0, older.stderr); assert.match(older.stderr, new RegExp(`using thread ${old.thread}.*via ${variable}`));
    assert.equal(readEvents().filter((row) => row.event === 'message').at(-1).thread, old.thread, 'older worker never becomes the newer worker');
  }
  const ask = start(['ask', '--timeout-min', '1', '--default', 'banana', 'bare older decision?'], {}, project, { CODEX_THREAD_ID: old.thread });
  await until(() => openQuestions(readEvents(), { thread: old.thread }).length === 1, 'runtime-discovered older question');
  const reply = run(['--account', 'alt', 'reply', '--thread', old.thread, '--owner', old.owner, 'pear']);
  assert.equal(reply.status, 0, reply.stderr);
  const result = await ask.done; assert.equal(result.code, 0); assert.equal(result.stdout, 'pear\n'); assert.match(result.stderr, /using thread one-thread/);
  for (const [args, extra] of [
    [['--account', 'alt', 'note', '--thread', old.thread, 'explicit wins'], { CODEX_THREAD_ID: '../malformed' }],
    [['note', '--thread', old.thread, 'thread flag wins'], { CODEX_THREAD_ID: newest.thread }],
    [['note', 'launcher env wins'], { CODEX_WORKER_ACCOUNT: 'alt', CODEX_WORKER_THREAD: old.thread, CODEX_THREAD_ID: newest.thread }],
    [['--account', 'alt', 'note', 'account plus runtime'], { CODEX_THREAD_ID: old.thread }],
    [['note', 'agreeing runtime IDs'], { CODEX_THREAD_ID: old.thread, TRAECLI_THREAD_ID: old.thread }],
  ]) {
    const r = run(args, extra); assert.equal(r.status, 0, r.stderr);
    assert.equal(readEvents().filter((row) => row.event === 'message').at(-1).thread, old.thread);
  }
  for (const extra of [
    { CODEX_THREAD_ID: 'missing-thread' }, { TRAECLI_THREAD_ID: 'completed-thread' },
    { CODEX_THREAD_ID: '../malformed' }, { CODEX_THREAD_ID: old.thread, TRAECLI_THREAD_ID: newest.thread },
  ]) {
    const before = readEvents();
    for (const cmd of ['note', 'ask']) {
      const r = run([cmd, 'unresolved runtime identity'], extra, other);
      assert.equal(r.status, 2, r.stderr); assert.match(r.stderr, /--account NAME.*--thread ID/);
    }
    assert.deepEqual(readEvents(), before, 'runtime ID failure never falls back to the unique unrelated cwd match');
  }
  seed(old.thread, project, 3, 'running', { account: 'ttadk', runId: 'ttadk-duplicate-run' });
  const duplicate = run(['note', 'runtime ID exists on two accounts'], { CODEX_THREAD_ID: old.thread });
  assert.equal(duplicate.status, 2, duplicate.stderr); assert.match(duplicate.stderr, /identity ambiguous.*alt\/one-thread.*ttadk\/one-thread/);
  assert.equal(run(['--account', 'alt', 'note', 'account disambiguates'], { CODEX_THREAD_ID: old.thread }).status, 0);
  const empty = path.join(tmp, 'empty'); fs.mkdirSync(empty);
  const none = run(['note', 'no matching thread'], { RULES_SHARED: empty });
  assert.equal(none.status, 2); assert.match(none.stderr, /identity not found.*--account NAME.*--thread ID/);
  assert.doesNotMatch(none.stderr, /invalid public account\/thread identifier/);
  const noneAsk = run(['ask', '--default', 'banana', 'no matching question'], { RULES_SHARED: empty });
  assert.equal(noneAsk.status, 2); assert.match(noneAsk.stderr, /identity not found/);
  const malformed = run(['note', '--thread', '../bad', 'malformed']);
  assert.equal(malformed.status, 2); assert.match(malformed.stderr, /invalid public account\/thread identifier/);

  // A real env subprocess exercises the fake hub's shell policy, without inheriting
  // the test runner's environment. It is evidence for the fixture, not a live hub.
  for (const [account, mode] of [['alt', 'apply'], ['ttadk', 'apply'], ['trae', 'ignore']]) {
    const captureEnv = path.join(tmp, `${account}-env.txt`), thread = `env-${account}`, rpc = path.join(tmp, `${thread}-rpc.jsonl`);
    const r = run(['--account', account, 'start', '--cwd', project, '--sandbox', 'danger-full-access', '--owner', 'daab37a9-7727-55d2-8931-df08878ab2b6',
      '--effort', 'high', '--model', 'fixture', '--name', thread, 'Capture fixture environment.'],
    { WORKER_EVENTS_FIXTURE: JSON.stringify({ thread, captureEnv, rpc, shellEnvMode: mode,
      runtimeThreadEnv: account === 'trae' ? 'TRAECLI_THREAD_ID' : 'CODEX_THREAD_ID' }) });
    assert.equal(r.status, 0, r.stderr + r.stdout + String(r.error ?? '') + String(r.signal ?? ''));
    const captured = fs.readFileSync(captureEnv, 'utf8');
    if (mode === 'apply') {
      assert.match(captured, new RegExp(`CODEX_WORKER_THREAD=${thread}\\n`));
      assert.match(captured, new RegExp(`CODEX_WORKER_ACCOUNT=${account}\\n`));
      assert.match(captured, /CODEX_WORKER_OWNER=daab37a9-7727-55d2-8931-df08878ab2b6\n/);
    } else assert.doesNotMatch(captured, /CODEX_WORKER_/);
    assert.match(captured, new RegExp(`${account === 'trae' ? 'TRAECLI_THREAD_ID' : 'CODEX_THREAD_ID'}=${thread}\\n`));
    const context = JSON.parse(fs.readFileSync(path.join(tmp, 'worker-context', account, `${thread}.json`)));
    assert.equal(context.cwd, project); assert.equal(context.turn, 'turn-fixture'); assert.ok(Number.isFinite(context.startedAt));
    const oldStart = context.startedAt;
    const turn = run(['--account', account, 'turn', '--thread', thread, '--effort', 'high', '--model', 'fixture', 'Continue fixture.'],
      { WORKER_EVENTS_FIXTURE: JSON.stringify({ thread }) });
    assert.equal(turn.status, 0, turn.stderr + turn.stdout);
    assert.ok(JSON.parse(fs.readFileSync(path.join(tmp, 'worker-context', account, `${thread}.json`))).startedAt >= oldStart);
    assert.equal(rows(rpc).find((row) => row.method === 'thread/start').params.sandbox, 'danger-full-access');
  }

  for (const config of [
    { account: 'trae', sandbox: 'read-only', denyCode: 'EACCES', streamOutput: true },
    { account: 'ttadk', sandbox: 'workspace-write', denyCode: 'EPERM', streamOutput: true },
    { account: 'alt', sandbox: 'read-only', denyCode: 'EROFS', streamOutput: false },
  ]) {
    const thread = `restricted-${config.account}`, owner = randomUUID(), rpc = path.join(tmp, `${thread}-rpc.jsonl`);
    const shellResults = path.join(tmp, `${thread}-results.jsonl`);
    // A newer worker of the same owner/account shares the exact cwd. Ignored
    // launcher env must resolve the older shell via a native ID or explicit flags.
    seed(`newer-${thread}`, project, Date.now() + 120000, 'running', { account: config.account, owner });
    const native = config.account === 'alt' ? null : config.account === 'trae' ? 'TRAECLI_THREAD_ID' : 'CODEX_THREAD_ID';
    const identity = native ? [] : ['--account', config.account];
    const threadFlag = native ? [] : ['--thread', thread];
    const follower = start(['--account', config.account, 'start', '--cwd', project, '--sandbox', config.sandbox,
      '--owner', owner, '--name', thread, '--effort', 'high', '--model', 'fixture', 'Run restricted fixture.'],
    { ...config, thread, rpc, shellResults, shellCwd: project, shellEnvMode: 'ignore', runtimeThreadEnv: native, denyShared: true,
      shellSequence: [[...identity, 'note', ...threadFlag, '--kind', 'risk', 'Restricted milestone'],
        [...identity, 'ask', ...threadFlag, '--timeout-min', '1', '--default', 'banana', 'Restricted decision?'],
        ...(!config.streamOutput ? [[...identity, 'ask', ...threadFlag, '--await', '@await-id']] : [])] });
    await until(() => openQuestions(readEvents(), { owner }).length === 1, `relayed question ${config.account}`);
    const question = openQuestions(readEvents(), { owner })[0];
    assert.equal(question.thread, thread); assert.equal(question.default, 'banana');
    const r = run(['--account', config.account, 'reply', '--owner', owner, '--thread', thread, 'pear']);
    assert.equal(r.status, 0, r.stderr);
    const finished = await follower.done; assert.equal(finished.code, 0, finished.stderr);
    const commands = rows(shellResults);
    assert.equal(commands[0].code, 0); assert.match(commands[0].output, /@@codex-worker-talkback /);
    assert.equal(commands[1].code, config.streamOutput ? 0 : 6);
    if (config.streamOutput) assert.match(commands[1].output, /pear\n/);
    else { assert.match(commands[1].output, /re-run .*ask --thread .*--await/); assert.equal(commands[2].code, 0); assert.match(commands[2].output, /pear\n/); }
    const own = readEvents().filter((row) => row.owner === owner && ['message', 'question'].includes(row.event));
    assert.ok(own.every((row) => row.thread === thread && row.account === config.account), 'all relay events belong to the older shell, never the newer context');
    assert.equal(own.filter((row) => row.event === 'message').length, 1, 'delta plus completed output is delivered once');
    assert.equal(own.filter((row) => row.event === 'question').length, 1, 'await never creates a second question');
    assert.equal(rows(rpc).find((row) => row.method === 'thread/start').params.sandbox, config.sandbox);
  }

  const metadata = seed('parser-thread', project, 3), relay = createTalkbackRelay(metadata);
  const request = { version: 1, type: 'message', account: metadata.account, thread: metadata.thread, id: 'parser-message',
    kind: 'risk', text: 'Parser milestone', owner: 'fe77cb4a-c107-5359-85e8-ec299a8079c6' };
  const marker = TALKBACK_MARKER + JSON.stringify(request) + '\n';
  const delta = (threadId, turnId, value) => ({ method: 'item/commandExecution/outputDelta', params: { threadId, turnId, itemId: 'parser-command', delta: value } });
  relay(delta('other-thread', metadata.turn, marker)); relay(delta(metadata.thread, 'old-turn', marker));
  relay(delta(metadata.thread, metadata.turn, TALKBACK_MARKER + JSON.stringify({ ...request, thread: 'other-thread' }) + '\n'));
  relay({ method: 'item/completed', params: { threadId: metadata.thread, turnId: metadata.turn, item: { type: 'agentMessage', text: marker } } });
  assert.equal(readEvents().filter((row) => row.talkbackId === request.id).length, 0);
  relay(delta(metadata.thread, metadata.turn, marker.slice(0, 12)));
  relay(delta(metadata.thread, metadata.turn, marker.slice(12)));
  relay({ method: 'item/completed', params: { threadId: metadata.thread, turnId: metadata.turn,
    item: { type: 'commandExecution', id: 'parser-command', aggregatedOutput: marker } } });
  const recorded = readEvents().filter((row) => row.talkbackId === request.id);
  assert.equal(recorded.length, 1); assert.equal(recorded[0].owner, metadata.owner);
  for (let n = 0; n < 7; n++) relay(delta(metadata.thread, metadata.turn,
    TALKBACK_MARKER + JSON.stringify({ ...request, id: `rate-${n}`, text: `relay note ${n}` }) + '\n'));
  const notes = readEvents().filter((row) => row.event === 'message' && row.thread === metadata.thread);
  assert.equal(notes.filter((row) => row.wake).length, 6); assert.equal(notes.length, 8);

  for (const wake of [false, true]) {
    const id = `info-wake-${wake}`;
    relay(delta(metadata.thread, metadata.turn, TALKBACK_MARKER + JSON.stringify({ ...request, id, kind: 'info', wake }) + '\n'));
    // This thread exhausted its limit above, so use a fresh fixture context for explicit wake.
    const fresh = seed(`wake-thread-${wake}`, project, 4), freshRelay = createTalkbackRelay(fresh);
    freshRelay({ method: 'item/completed', params: { threadId: fresh.thread, turnId: fresh.turn,
      item: { type: 'commandExecution', id, aggregatedOutput: TALKBACK_MARKER + JSON.stringify({ ...request,
        account: fresh.account, thread: fresh.thread, id, kind: 'info', wake }) } } });
    assert.equal(readEvents().find((row) => row.thread === fresh.thread && row.talkbackId === id).wake, wake);
  }

  // Reattached wait followers also relay markers retained in the current turn's items.
  const waitThread = 'wait-thread', waitOwner = '93877d4c-b472-5c71-864f-94e29e3eb022', waitId = 'wait-question';
  const waitMarker = TALKBACK_MARKER + JSON.stringify({ version: 1, type: 'question', id: waitId, account: 'alt', thread: waitThread,
    text: 'Recovered question?', timeoutMin: 1, expiresAt: Date.now() + 60000, default: 'banana' }) + '\n';
  const waiting = start(['--account', 'alt', 'wait', '--thread', waitThread, '--owner', waitOwner], { thread: waitThread,
    items: [{ id: 'wait-command', type: 'commandExecution', aggregatedOutput: waitMarker }] });
  await until(() => openQuestions(readEvents(), { owner: waitOwner }).length === 1, 'wait relayed retained command output');
  waiting.child.kill('SIGTERM'); await waiting.done;

  // A stale completion watcher creates new request IDs on every invocation.
  // Its one source event must remain one note after delivery, restart and expiry.
  const replay = seed('replay-thread', project, 5, 'running', { owner: randomUUID() });
  const completion = path.join(project, 'runner.exit'); fs.writeFileSync(completion, '0\n');
  const note = { version: 1, account: replay.account, thread: replay.thread, type: 'message',
    kind: 'info', wake: true, text: 'R29 finished (runner exit 0): fixture evidence' };
  const messages = () => readEvents().filter(row => row.event === 'message' && row.owner === replay.owner);
  const first = appendTalkback(replay, { ...note, id: 'replay-first' });
  for (let n = 0; n < 50; n++) assert.equal(appendTalkback(replay, { ...note, id: `replay-${n}` }).id, first.id);
  assert.equal(messages().length, 1, 'fresh request IDs do not remint an identical note');
  acknowledgeNote(replay.owner, first.id);
  const invocations = [0, 1].map(() => start(['--account', replay.account, 'note', '--thread', replay.thread,
    '--kind', 'info', '--wake', note.text]));
  for (const invocation of invocations) assert.equal((await invocation.done).code, 0);
  assert.equal(messages().length, 1, 'separate concurrent CLI processes reuse the receipt');
  assert.equal(inbox(readEvents(), replay.owner, readAck(replay.owner)).pending.length, 0);
  assert.equal(appendTalkback({ ...replay, turn: 'next-turn' }, { ...note, id: 'next-turn' }).id === first.id, false);
  assert.equal(appendTalkback(replay, { ...note, id: 'changed-text', text: note.text + ' corrected' }).id === first.id, false);
  assert.equal(appendTalkback(replay, { ...note, id: 'changed-kind', kind: 'risk' }).id === first.id, false);
  const longText = 'x'.repeat(500);
  assert.notEqual(appendTalkback(replay, { ...note, id: 'long-a', text: longText + 'a' }).id,
    appendTalkback(replay, { ...note, id: 'long-b', text: longText + 'b' }).id, 'identity uses the full text before truncation');

  const source = readNoteSource(completion, 'finished');
  const sourced = appendTalkback(replay, { ...note, id: 'source-first', source });
  const sourceCount = messages().length;
  const alias = path.join(project, 'runner-alias.exit'); fs.symlinkSync(completion, alias);
  for (const file of [completion, alias]) {
    const result = run(['--account', replay.account, 'note', '--thread', replay.thread, '--source', file,
      '--event', 'finished', '--kind', 'info', 'Same source, newer presentation']);
    assert.equal(result.status, 0, result.stderr);
  }
  assert.equal(messages().length, sourceCount, 'canonical source identity ignores presentation and request IDs');
  const replacement = { ...replay, thread: 'replacement-thread', runId: 'replacement-run', turn: 'replacement-turn' };
  assert.equal(appendTalkback(replacement, { ...note, id: 'replacement-note', source }).id, sourced.id);
  assert.notEqual(appendTalkback({ ...replacement, owner: randomUUID() }, { ...note, id: 'other-owner', source }).id, sourced.id);
  assert.notEqual(appendTalkback(replay, { ...note, id: 'other-event', source: readNoteSource(completion, 'verified') }).id, sourced.id);
  const otherSource = path.join(project, 'other.exit'); fs.writeFileSync(otherSource, '0\n');
  assert.notEqual(appendTalkback(replay, { ...note, id: 'other-source', source: readNoteSource(otherSource, 'finished') }).id, sourced.id);
  const stat = fs.statSync(completion); fs.utimesSync(completion, stat.atime, new Date(stat.mtimeMs + 2000));
  assert.notEqual(appendTalkback(replay, { ...note, id: 'new-mtime', source: readNoteSource(completion, 'finished') }).id, sourced.id);
  fs.writeFileSync(completion, '12\n'); fs.utimesSync(completion, stat.atime, stat.mtime);
  assert.notEqual(appendTalkback(replay, { ...note, id: 'new-size', source: readNoteSource(completion, 'finished') }).id, sourced.id);
  for (const flags of [['--source', completion], ['--event', 'finished'], ['--source', completion, '--event', '../bad'],
    ['--source', project, '--event', 'finished'], ['--source', path.join(project, 'missing.exit'), '--event', 'finished']]) {
    const before = messages().length;
    const invalid = run(['--account', replay.account, 'note', '--thread', replay.thread, ...flags, 'Invalid source']);
    assert.equal(invalid.status, 2, invalid.stderr); assert.equal(messages().length, before);
  }
  const replayRelay = createTalkbackRelay(replacement);
  const relayNote = { ...note, account: replacement.account, thread: replacement.thread, source };
  for (const id of ['relay-restart-1', 'relay-restart-2']) replayRelay({ method: 'item/completed', params: {
    threadId: replacement.thread, turnId: replacement.turn,
    item: { type: 'commandExecution', id, aggregatedOutput: TALKBACK_MARKER + JSON.stringify({ ...relayNote, id }) } } });
  assert.equal(messages().filter(row => row.noteId === sourced.noteId).length, 1, 'denied-write relay uses the same durable source receipt');
  const beforeInvalidRelay = messages().length;
  replayRelay({ method: 'item/completed', params: { threadId: replacement.thread, turnId: replacement.turn,
    item: { type: 'commandExecution', id: 'invalid-source', aggregatedOutput: TALKBACK_MARKER + JSON.stringify({
      ...relayNote, id: 'invalid-source', source: { ...source, size: 'invalid' } }) } } });
  assert.equal(messages().length, beforeInvalidRelay, 'malformed source markers never append a note');

  // Repair the append/receipt crash window from history, then retain the receipt
  // even when all replay event rows are past the seven-day audit retention.
  for (const row of messages()) acknowledgeNote(replay.owner, row.id);
  compactWorkerEvents();
  const receiptFile = path.join(tmp, 'worker-note-receipts', `${sourced.noteId}.json`);
  fs.writeFileSync(receiptFile, JSON.stringify({ owner: sourced.owner, noteId: sourced.noteId, pending: true }));
  fs.writeFileSync(eventFile(), readEvents().filter(row => row.id !== sourced.id).map(row => JSON.stringify(row)).join('\n') + '\n');
  const history = path.join(tmp, 'worker-event-history'); fs.mkdirSync(history, { recursive: true });
  const recovery = path.join(history, 'replay-crash.jsonl'); fs.writeFileSync(recovery, JSON.stringify(sourced) + '\n');
  assert.equal(appendTalkback(replacement, { ...note, id: 'recover-crash', source }).id, sourced.id);
  assert.ok(fs.existsSync(receiptFile)); fs.unlinkSync(recovery);
  fs.writeFileSync(eventFile(), readEvents().filter(row => row.owner !== replay.owner).map(row => JSON.stringify(row)).join('\n') + '\n');
  assert.equal(appendTalkback(replacement, { ...note, id: 'after-expiry', source }).id, sourced.id);
  assert.equal(messages().length, 0, 'a consumed source stays consumed after event-history expiry');
  const legacy = appendEvent({ ...replay, ...note, id: undefined, event: 'message', text: 'Legacy completion', truncated: false });
  acknowledgeNote(replay.owner, legacy.id);
  assert.equal(appendTalkback(replay, { ...note, id: 'legacy-retry', text: legacy.text }).id, legacy.id);
  assert.equal(inbox(readEvents(), replay.owner, readAck(replay.owner)).pending.length, 0, 'legacy consumed note is not re-minted');
  const coldArchive = path.join(history, 'unreadable-cold-history.jsonl'); fs.mkdirSync(coldArchive);
  const ordinary = appendTalkback(replay, { ...note, id: 'ordinary-new', text: 'New note without archive scan' });
  assert.equal(ordinary.text, 'New note without archive scan'); fs.rmdirSync(coldArchive);
  const interruptedReceipt = path.join(tmp, 'worker-note-receipts', `${ordinary.noteId}.json`);
  fs.writeFileSync(interruptedReceipt, JSON.stringify({ owner: ordinary.owner, noteId: ordinary.noteId, pending: true }));
  fs.writeFileSync(eventFile(), readEvents().filter(row => row.id !== ordinary.id).map(row => JSON.stringify(row)).join('\n') + '\n');
  const retried = appendTalkback(replay, { ...note, id: 'intent-before-append', text: ordinary.text });
  assert.notEqual(retried.id, ordinary.id, 'an intent without an appended event can be completed');
  assert.equal(appendTalkback(replay, { ...note, id: 'intent-completed', text: ordinary.text }).id, retried.id);
  console.log('PASS note replay: fresh IDs, concurrent CLI, consumed legacy notes, full-text identity, canonical sources, changed files/events/owners, replacement relays, invalid markers, crash recovery and history expiry');
  console.log('PASS talkback fixes: native runtime older-worker identity, ambiguous/missing/conflicting IDs refuse, explicit/env precedence, context lifecycle, fake-hub native env, denied-write markers, streaming/await replies, scope/dedup/rate limit, wait reattachment');
} finally {
  const exits = [...children].map((child) => new Promise((resolve) => { child.once('close', resolve); child.kill('SIGTERM'); }));
  await Promise.all(exits);
  if (previous === undefined) delete process.env.RULES_SHARED; else process.env.RULES_SHARED = previous;
  fs.rmSync(tmp, { recursive: true, force: true });
}
