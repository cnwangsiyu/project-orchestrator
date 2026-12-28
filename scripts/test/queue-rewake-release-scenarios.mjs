#!/usr/bin/env node
// The waiting Stop hook follows the live kit release: one process, one listener, one delivery.
import '../lib/suite-direct-hint.mjs';
import '../lib/suite-entry.mjs';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'rewake-release-')));
const source = fileURLToPath(new URL('../', import.meta.url));
const root = path.join(tmp, 'orchestrator'), shared = path.join(root, '_shared');
Object.assign(process.env, { HOME: tmp, RULES_SHARED: shared, RES_DIR: tmp, CODEX_ACCOUNTS: path.join(tmp, 'accounts.json'), ORCH_DATA_ROOT: path.join(tmp, 'data') });
for (const name of ['ORCH_ROOT', 'ORCHESTRATOR_PROJECT', 'CODEX_WORKER_THREAD', 'CLAUDE_CONFIG_DIR']) delete process.env[name];
fs.mkdirSync(shared, { recursive: true });
fs.writeFileSync(process.env.CODEX_ACCOUNTS, JSON.stringify({ trae: { home: tmp, kind: 'trae' } }));
const { appendEvent, readInboxAsync } = await import('../lib/worker-events.mjs');
const { wakeRequestFile } = await import('../lib/session-health-paths.mjs');
const { setTask } = await import('../lib/task-board.mjs');

// Releases are separate trees. Each hook copy logs its start and signs what it prints.
const trees = path.join(tmp, 'trees'), log = path.join(tmp, 'starts.log');
const hookFile = release => path.join(trees, release, 'scripts/queue-rewake-hook.mjs');
for (const release of ['A', 'B', 'broken']) {
  fs.cpSync(source, path.join(trees, release, 'scripts'), { recursive: true, filter: file => path.relative(source, file) !== 'test' });
  fs.cpSync(path.join(source, '../references/kit-config.json'), path.join(trees, release, 'references/kit-config.json'));
  const text = fs.readFileSync(hookFile(release), 'utf8'), signed = text.replace('process.stderr.write(`', `process.stderr.write(\`[${release}] `);
  assert.notEqual(signed, text);
  fs.writeFileSync(hookFile(release), `import { appendFileSync } from 'node:fs';\nappendFileSync(${JSON.stringify(log)}, \`${release} \${process.pid}\\n\`);\n${signed}`);
}
fs.writeFileSync(path.join(trees, 'broken/scripts/lib/worker-queue.mjs'), 'export const = ;\n');
// Each case has its own live path, so the cases run together.
const kit = name => {
  const link = path.join(tmp, 'live', name, 'scripts');
  fs.mkdirSync(path.dirname(link), { recursive: true });
  const activate = release => {
    fs.symlinkSync(path.join(trees, release, 'scripts'), `${link}.next`);
    fs.renameSync(`${link}.next`, link);
  };
  activate('A');
  return { link, activate };
};
const starts = (release, pid) => fs.readFileSync(log, 'utf8').split('\n').filter(line => line === `${release} ${pid}`).length;

// SWITCH_ON_WRITE activates a release while the hook prints. CLOCK_RATE runs the five-minute board poll in seconds.
const preload = path.join(tmp, 'preload.mjs');
fs.writeFileSync(preload, `import fs from 'node:fs';
const { SWITCH_ON_WRITE, SWITCH_LINK, CLOCK_RATE, CLOCK_BASE } = process.env, write = process.stderr.write.bind(process.stderr), now = Date.now;
if (SWITCH_ON_WRITE) process.stderr.write = (...args) => {
  fs.symlinkSync(SWITCH_ON_WRITE, SWITCH_LINK + '.next'); fs.renameSync(SWITCH_LINK + '.next', SWITCH_LINK);
  return write(...args);
};
if (CLOCK_RATE) Date.now = () => Math.round(now() + (now() - CLOCK_BASE) * CLOCK_RATE);
`);

const children = new Set();
const launch = (link, owner, { env, input } = {}) => {
  const child = spawn(process.execPath, [`--import=${preload}`, path.join(link, 'queue-rewake-hook.mjs')], { env: { ...process.env, ...env } });
  const run = { child, pid: child.pid, output: '', code: undefined };
  child.stderr.on('data', chunk => { run.output += chunk; });
  run.closed = new Promise(resolve => child.once('close', (code, signal) => { children.delete(child); resolve(run.code = code ?? signal); }));
  children.add(child);
  child.stdin.end(JSON.stringify({ hook_event_name: 'Stop', session_id: owner, last_assistant_message: '完成 "quoted" $HOME', ...input }));
  return run;
};
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const until = async (test, label) => {
  for (let i = 0; i < 200; i++) { if (await test()) return; await sleep(100); }
  assert.fail(`timed out: ${label}`);
};
const lockOf = owner => path.join(shared, 'queue-rewake', `${owner}.lock`);
const holder = owner => { try { return JSON.parse(fs.readFileSync(path.join(lockOf(owner), 'pid'), 'utf8')).pid; } catch { return null; } };
let sequence = 0;
const worker = owner => ({ owner, account: 'trae', name: 'probe', project: 'fixture', thread: `thread-${++sequence}`, turn: 'turn', runId: `run-${sequence}`,
  model: 'gpt-6.2-sol', pid: process.pid });
const notice = (owner, text) => appendEvent({ ...worker(owner), event: 'message', kind: 'queue-choice-applied', wake: true, text });
const armed = async (link, owner, options) => {
  appendEvent({ ...worker(owner), event: 'running' });
  const run = launch(link, owner, options);
  await until(() => holder(owner) === run.pid, `${owner} armed`);
  return run;
};
const pending = async owner => (await readInboxAsync(owner)).pending.length;
const count = (text, part) => text.split(part).length - 1;
const delivered = async (run, owner, release, text) => {
  assert.equal(await run.closed, 2, run.output);
  assert.equal(count(run.output, text), 1, run.output);
  assert.ok(run.output.startsWith(`[${release}] `), run.output);
  assert.equal(run.output.trim().split('\n').length, 1, `only the reminder reaches the session: ${run.output}`);
  assert.equal(await pending(owner), 0);
  assert.equal(fs.existsSync(lockOf(owner)), false);
};

const cases = [
  async () => {
    const owner = 'no-change', { link } = kit(owner), run = await armed(link, owner);
    await sleep(2500);
    assert.equal(starts('A', run.pid), 1);
    notice(owner, 'same release');
    await delivered(run, owner, 'A', 'same release');
    assert.equal(starts('A', run.pid), 1, 'no restart without a release change');
    console.log('PASS an unchanged release keeps its process');
  },
  async () => {
    const owner = 'changed', { link, activate } = kit(owner), run = await armed(link, owner);
    activate('B');
    notice(owner, 'after the change');
    await delivered(run, owner, 'B', 'after the change');
    assert.equal(starts('B', run.pid), 1, 'the new release took over the same process');
    console.log('PASS a reminder after a release change uses the new code');
  },
  async () => {
    const owner = 'during-wake', { link } = kit(owner), run = await armed(link, owner, { env: { SWITCH_LINK: link, SWITCH_ON_WRITE: path.join(trees, 'B/scripts') } });
    notice(owner, 'mid wake');
    await delivered(run, owner, 'A', 'mid wake');
    assert.equal(fs.realpathSync(link), path.join(trees, 'B/scripts'));
    const next = await armed(link, owner);
    await sleep(2500);
    assert.equal(next.output, '', 'the next release does not repeat the reminder');
    next.child.kill('SIGTERM');
    assert.equal(await next.closed, 'SIGTERM');
    console.log('PASS a release change during a wake delivers once');
  },
  async () => {
    const owner = 'broken', { link, activate } = kit(owner), run = await armed(link, owner);
    activate('broken');
    notice(owner, 'held reminder');
    await sleep(5000);
    assert.deepEqual([run.code, run.output, holder(owner), await pending(owner)], [undefined, '', run.pid, 1], 'a release that cannot load holds the reminder');
    const other = launch(link, owner);
    assert.notEqual(await other.closed, 2);
    fs.unlinkSync(link);
    await sleep(2500);
    assert.deepEqual([run.code, run.output, holder(owner)], [undefined, '', run.pid], 'a missing release does not stop the listener');
    activate('B');
    await delivered(run, owner, 'B', 'held reminder');
    console.log('PASS a broken or half-switched release holds reminders until one loads');
  },
  async () => {
    const owner = 'two-listeners', { link, activate } = kit(owner), first = await armed(link, owner), second = launch(link, owner);
    assert.deepEqual([await second.closed, second.output], [0, '']);
    activate('B');
    const rivals = [];
    // Later Stops may win the lock at the moment of the handover. Exactly one listener remains either way.
    for (let i = 0; i < 12; i++) { rivals.push(launch(link, owner)); await sleep(200); }
    await until(() => [first, ...rivals].filter(run => run.code === undefined).length === 1, 'one listener left');
    const [winner] = [first, ...rivals].filter(run => run.code === undefined);
    assert.equal(holder(owner), winner.pid);
    notice(owner, 'one delivery');
    await delivered(winner, owner, 'B', 'one delivery');
    for (const run of [first, ...rivals].filter(run => run !== winner)) assert.deepEqual([run.code, run.output], [0, '']);
    console.log('PASS one listener per session across the change');
  },
  async () => {
    const owner = 'recovered', { link, activate } = kit(owner), run = await armed(link, owner), requestedAt = new Date().toISOString();
    activate('B');
    await until(() => starts('B', run.pid) === 1 && holder(owner) === run.pid, 'handover');
    const request = wakeRequestFile(owner);
    fs.mkdirSync(path.dirname(request), { recursive: true });
    fs.writeFileSync(request, JSON.stringify({ sessionId: owner, at: requestedAt, claimed: true }));
    notice(owner, 'for the restarted session');
    assert.deepEqual([await run.closed, run.output, await pending(owner)], [0, '', 1], 'a wake request from before the handover still supersedes this listener');
    console.log('PASS the wake request stays valid across the change');
  },
  async () => {
    // T521: the old release judged the board. Its poll must hand over, or hold, before it says anything.
    setTask('fixture', 'T1', { state: 'queued', next: 'start it' }, Date.now() - 3600_000);
    const owner = 'board-owner', { link, activate } = kit(owner), started = Date.now();
    const run = launch(link, owner, { env: { CLOCK_RATE: '100', CLOCK_BASE: String(started) }, input: { session_title: 'fixture 主对话', project: 'fixture' } });
    appendEvent({ ...worker(owner), event: 'running' });
    await until(() => holder(owner) === run.pid || run.code !== undefined, 'board listener armed');
    assert.equal(run.code, undefined, run.output);
    activate('broken');
    await sleep(7000);
    assert.deepEqual([run.code, run.output], [undefined, ''], 'a due board poll is held');
    activate('B');
    assert.equal(await run.closed, 2, run.output);
    assert.deepEqual([count(run.output, '[A] '), count(run.output, '[B] '), count(run.output, '- T1 — ')], [0, 1, 1], run.output);
    console.log('PASS the board poll speaks only with the live release');
  },
];

try {
  const results = await Promise.allSettled(cases.map(run => run()));
  for (const { reason } of results) if (reason) console.error(reason);
  assert.ok(results.every(result => result.status === 'fulfilled'));
} finally {
  for (const child of children) child.kill('SIGKILL');
  fs.rmSync(tmp, { recursive: true, force: true });
}
