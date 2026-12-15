#!/usr/bin/env node
import '../lib/suite-direct-hint.mjs';
import '../lib/suite-entry.mjs';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { EventEmitter, once } from 'node:events';
import { mock } from 'node:test';
import { setImmediate } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { workerContextPolicy } from '../lib/worker-context-policy.mjs';
import { sizeLimits } from '../lib/worker-thread-size.mjs';
import { taskWorkerState, acquireWorkerStart } from '../lib/worker-start-guard.mjs';
import { waitDone } from '../wait-done.mjs';
import { rolloutCost, costRows } from '../worker-cost.mjs';
import { fixedWorkerInstructions } from '../lib/fixed-worker-notes.mjs';
import { parseTaskSpec } from '../lib/pipeline/taskspec.mjs';
import { scopedRouteArgs } from '../lib/route-args.mjs';

const scripts = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cost-levers-'));
const oldShared = process.env.RULES_SHARED;
process.env.RULES_SHARED = path.join(tmp, 'shared');
let passed = 0;
const check = async (name, fn) => { await fn(); passed++; console.log('ok   ' + name); };
try {
  await check('240K cap on personal, TTADK and TRAE; narrower windows and unknowns retained', () => {
    for (const kind of ['chatgpt', 'ttadk', 'trae']) {
      const policy = workerContextPolicy(kind, 'gpt-6.2-sol');
      assert.equal(policy.model_auto_compact_token_limit, 240000);
      assert.ok(policy.model_context_window > 240000);
      assert.equal(sizeLimits({}, {}, undefined, policy).tokens, 240000);
    }
    assert.equal(workerContextPolicy('trae', 'seed-code').model_auto_compact_token_limit, 104400);
    assert.deepEqual(workerContextPolicy('trae', 'unknown-model'), {});
  });
  await check('completion wait handles existing success and failure', async () => {
    const file = path.join(tmp, 'existing.exit');
    fs.writeFileSync(file, '0\n'); assert.equal(await waitDone(file), 0);
    fs.writeFileSync(file, '17\n'); assert.equal(await waitDone(file), 17);
    const result = spawnSync(process.execPath, [path.join(scripts, 'wait-done.mjs'), file], { encoding: 'utf8' });
    assert.equal(result.status, 17); assert.match(result.stdout, /exit=17/);
  });
  await check('completion wait wakes on atomic rename after startup', async () => {
    for (const empty of [false, true]) {
      const file = path.join(tmp, `atomic-${empty}.exit`);
      if (empty) fs.writeFileSync(file, '');
      const waiting = waitDone(file, { timeoutMs: 2000 });
      const child = spawn(process.execPath, ['-e', 'setTimeout(()=>{const fs=require("fs");fs.writeFileSync(process.argv[1]+".tmp","0\\n");fs.renameSync(process.argv[1]+".tmp",process.argv[1]);},30)', file]);
      const exit = once(child, 'exit');
      assert.equal(await waiting, 0); assert.equal((await exit)[0], 0);
    }
  });
  await check('completion wait handles creation followed by a late write', async () => {
    const file = path.join(tmp, 'late-write.exit');
    const waiting = waitDone(file, { timeoutMs: 2000 });
    fs.writeFileSync(file, '');
    await setImmediate();
    fs.writeFileSync(file, '23\n');
    assert.equal(await waiting, 23);
  });
  await check('completion wait still detects publication when the directory watch misses it', async () => {
    const watch = mock.method(fs, 'watch', () => Object.assign(new EventEmitter(), { close() {} }));
    try {
      const file = path.join(tmp, 'missed-rename.exit');
      fs.writeFileSync(`${file}.tmp`, '0\n');
      const waiting = waitDone(file, { timeoutMs: 4000, signal: AbortSignal.timeout(3000) });
      assert.equal(watch.mock.calls[0].arguments[0], tmp);
      fs.renameSync(`${file}.tmp`, file);
      assert.equal(await waiting, 0);

      const nearDeadline = path.join(tmp, 'before-deadline.exit');
      fs.writeFileSync(`${nearDeadline}.tmp`, '42\n');
      const finalCheck = waitDone(nearDeadline, { timeoutMs: 30 });
      fs.renameSync(`${nearDeadline}.tmp`, nearDeadline);
      assert.equal(await finalCheck, 42);
    } finally { watch.mock.restore(); }
  });
  await check('completion wait falls back when the parent directory is not ready', async () => {
    const dir = path.join(tmp, 'late-parent');
    const file = path.join(dir, 'done.exit');
    const waiting = waitDone(file, { timeoutMs: 30 });
    fs.mkdirSync(dir);
    fs.writeFileSync(file, '0\n');
    assert.equal(await waiting, 0);
  });
  await check('completion wait times out only on a missing file, cancels and rejects invalid/symlink files', async () => {
    await assert.rejects(waitDone(path.join(tmp, 'absent.exit'), { timeoutMs: 20 }), e => e.exitCode === 124);
    const empty = path.join(tmp, 'empty.exit'); fs.writeFileSync(empty, '');
    await assert.rejects(waitDone(empty, { timeoutMs: 20 }), /exit file is empty at completion deadline/);
    const abort = new AbortController(), waiting = waitDone(path.join(tmp, 'cancel.exit'), { signal: abort.signal });
    abort.abort(); await assert.rejects(waiting, e => e.exitCode === 130);
    const bad = path.join(tmp, 'bad.exit'); fs.writeFileSync(bad, 'nope');
    await assert.rejects(waitDone(bad), /invalid exit code/);
    fs.symlinkSync(bad, path.join(tmp, 'link.exit')); await assert.rejects(waitDone(path.join(tmp, 'link.exit')));
  });
  await check('worker notes contain one completion wait and detached wrapper contract', () => {
    const notes = fixedWorkerInstructions();
    assert.match(notes, /wait-done\.mjs/); assert.match(notes, /atomic exit-code file/);
    assert.match(notes, /Never use sleep\/poll loops/);
  });
  await check('duplicate starts from another process are refused; replace and different task work', async () => {
    const scope = { project: 'fixture', name: 'same-task' }, options = { rows: [], profiles: {} };
    const first = await acquireWorkerStart(scope, options);
    const entry = new URL('../lib/worker-start-guard.mjs', import.meta.url).href;
    const childCode = `import {acquireWorkerStart} from ${JSON.stringify(entry)};try {const hold=await acquireWorkerStart(JSON.parse(process.argv[1]),{rows:[],profiles:{}});hold.release();}catch(e){console.error(e.message);process.exitCode=2;}`;
    const child = extra => spawnSync(process.execPath, ['--input-type=module', '-e', childCode, JSON.stringify({ ...scope, ...extra })], { env: process.env, encoding: 'utf8' });
    try {
      const duplicate = child({ owner: 'different-owner' });
      assert.equal(duplicate.status, 2); assert.match(duplicate.stderr, /LIVE_TASK_WORKER/);
      assert.equal(child({ replace: true }).status, 0);
      assert.equal(child({ name: 'other-task' }).status, 0);
    } finally { first.release(); }
    const next = await acquireWorkerStart(scope, options); next.release();
  });
  await check('public live/unconfirmed workers block; idle below cap suggests turn', async () => {
    const row = { event: 'running', project: 'fixture', name: 'task', thread: 'prior', account: 'fixture', model: 'gpt-6.2-sol',
      runId: 'run', seq: 1, t: Date.now(), id: 'event', mayRun: true, owner: null };
    const scope = { project: 'fixture', name: 'task' };
    const options = { rows: [row], profiles: { fixture: { kind: 'trae', home: tmp } },
      size: async () => ({ tokens: 120000, bytes: 100 }) };
    for (const running of [true, null]) assert.equal((await taskWorkerState(scope, { ...options, probe: async () => ({ running }) })).live.length, 1);
    const mixed = await taskWorkerState(scope, { ...options,
      rows: [row, { ...row, thread: 'active', runId: 'active-run', seq: 2 }],
      probe: async r => ({ running: r.thread === 'active' }) });
    assert.equal(mixed.live.length, 1); assert.equal(mixed.prior, null);
    assert.deepEqual(await taskWorkerState({ ...scope, replace: true }, { ...options,
      probe: async () => { throw Error('replacement must not probe before its own gates'); } }), { live: [], prior: null });
    assert.deepEqual(await taskWorkerState({}, { rows: [], loadProfiles: () => { throw Error('unnamed task must not read profiles'); } }), { live: [], prior: null });
    const corrupt = await taskWorkerState(scope, { ...options, profiles: undefined,
      loadProfiles: () => { throw Error('malformed fixture registry'); }, probe: async () => ({ running: false }) });
    assert.equal(corrupt.prior, null); assert.equal(corrupt.live.length, 0);
    let idleReads = 0;
    const state = await taskWorkerState(scope, { ...options, probe: async () => { idleReads++; return { running: false }; } });
    assert.equal(state.live.length, 0); assert.match(state.prior.suggestion, /turn --thread prior/);
    assert.equal(idleReads, 1, 'reuse the idle status already confirmed while checking live workers');
    const finished = { ...row, event: 'finished', mayRun: false, settled: true };
    for (const tokens of [undefined, 240000]) {
      const ineligible = await taskWorkerState(scope, { ...options, rows: [finished],
        size: async () => ({ tokens, bytes: 100 }), probe: async () => { throw Error('ineligible history must not be probed for a hint'); } });
      assert.equal(ineligible.prior, null);
    }
    const main = await taskWorkerState(scope, { ...options, rows: [{ ...row, account: 'main' }], profiles: {}, probe: async () => ({ running: false }) });
    assert.match(main.prior.suggestion, /--account main turn --thread prior/);
    assert.equal((await taskWorkerState(scope, { ...options, probe: async () => ({ running: false }), size: async () => ({ tokens: 240000, bytes: 100 }) })).prior, null);
  });
  await check('replace is accepted by route and does not change its routing constraint arguments', () => {
    const task = parseTaskSpec(['lookup', '--name', 'fixture', '--replace'], { requestId: 'fixture-request' });
    assert.equal(task.flags.replace, true); assert.ok(!scopedRouteArgs(task).includes('--replace'));
  });
  await check('usage counts requests once, includes cached context, separates UTC days and lanes', async () => {
    const file = path.join(tmp, 'rollout-fixture.jsonl');
    const event = (time, input, total) => ({ type: 'event_msg', timestamp: time, payload: { type: 'token_count', info: {
      total_token_usage: { total_tokens: total }, last_token_usage: { input_tokens: input, cached_input_tokens: input - 10 } } } });
    const a = event('2026-12-10T23:59:00Z', 272000, 300000), b = event('2026-12-11T00:01:00Z', 300000, 620000);
    fs.writeFileSync(file, [ { type: 'turn_context', payload: { turn_id: 'first' } }, a, a,
      { type: 'response_item', payload: { type: 'function_call', name: 'exec_command', arguments: '{"cmd":"sleep 60"}' } },
      { type: 'turn_context', payload: { turn_id: 'second' } }, b,
      { type: 'response_item', payload: { type: 'function_call', name: 'exec_command', arguments: '{"cmd":"node wait-done.mjs done.exit"}' } },
      event('2026-12-11T00:02:00Z', 100000, 750000), { malformed: true } ].map(JSON.stringify).join('\n') + '\ninvalid\n');
    const groups = await rolloutCost(file, 'trae');
    const rows = costRows(groups);
    assert.equal(rows[0].requests, 1); assert.equal(rows[0].shareOver272K, 0);
    assert.equal(rows[1].requests, 2); assert.equal(rows[1].meanContext, 200000);
    assert.equal(rows[1].shareOver272K, 0.5); assert.equal(rows[1].pollingRequestShare, 0.5);
    assert.equal(rows[1].turns, 1); assert.equal(rows[1].pollingTurnShare, 1);
    await rolloutCost(file, 'ttadk', groups, { since: '2026-12-11' }); assert.equal(costRows(groups).length, 3);
  });
  await check('TRAE history mutations and execution items identify polls without replaying history', async () => {
    const file = path.join(tmp, 'rollout-history.jsonl');
    const poll = { type: 'custom_tool_call', call_id: 'poll', name: 'exec', input: 'await tools.write_stdin({session_id:1})' };
    const usage = n => ({ type: 'event_msg', timestamp: '2026-12-11T01:00:00Z', payload: { type: 'token_count', info: {
      total_token_usage: { total_tokens: n }, last_token_usage: { input_tokens: 1000 } } } });
    fs.writeFileSync(file, [ { type: 'history_mutation', payload: { items: [poll] } }, usage(1),
      { type: 'history_mutation', payload: { items: [poll] } }, usage(2),
      { type: 'event_msg', payload: { type: 'item_completed', item: { type: 'CommandExecution', id: 'cmd', command: 'sleep 60' } } }, usage(3),
      { type: 'event_msg', payload: { type: 'item_completed', item: { type: 'TerminalInteraction', id: 'stdin', stdin: 'yes' } } }, usage(4),
    ].map(JSON.stringify).join('\n'));
    const [r] = costRows(await rolloutCost(file, 'trae'));
    assert.equal(r.requests, 4); assert.equal(r.pollingRequestShare, 0.5); assert.equal(r.inferredTurns, 4);
  });
  console.log(`cost-levers: ${passed} scenarios passed`);
} finally {
  if (oldShared === undefined) delete process.env.RULES_SHARED; else process.env.RULES_SHARED = oldShared;
  fs.rmSync(tmp, { recursive: true, force: true });
}
