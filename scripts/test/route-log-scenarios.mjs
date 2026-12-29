import '../lib/suite-direct-hint.mjs';
import '../lib/suite-entry.mjs';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { fileURLToPath } from 'node:url';
import { readRegistry } from '../lib/resource-data.mjs';
import { readRecords, readRouteLog, rotateRouteLog, segmentDir } from '../lib/route-log.mjs';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'route-log-')), DAY = 86_400_000, now = Date.parse('2026-12-29T12:00:00Z');
const cli = fileURLToPath(new URL('../route-log.mjs', import.meta.url));
let cases = 0;
const test = async (name, fn) => { await fn(); cases++; console.log(`PASS ${name}`); };
const line = (id, age, extra = {}) => JSON.stringify({ t: now - age * DAY, kind: 'route', id, ...extra }) + '\n';
const ids = file => readRecords(file).map(row => row.id);
const names = file => fs.readdirSync(segmentDir(file)).sort();
const gunzip = file => zlib.gunzipSync(fs.readFileSync(file)).toString();
// 60 old rows and 20 recent ones; every third row carries a candidate trace.
function log(name) {
  const file = path.join(fs.mkdtempSync(path.join(tmp, `${name}-`)), 'route-log.jsonl');
  const rows = Array.from({ length: 80 }, (_, i) => line(i, i < 60 ? 90 - i : 20 - (i - 60) / 2,
    i % 3 ? {} : { candidates: [{ model: 'm' }], balance: { candidates: ['kept'] } }));
  fs.writeFileSync(file, rows.join('')); return file;
}
const all = Array.from({ length: 80 }, (_, i) => i);
const quick = { now, settleMs: 0 };

try {
  await test('migration dry run changes nothing; ordinary rotation waits for the migration', () => {
    const file = log('dry'), before = fs.readFileSync(file);
    const plan = rotateRouteLog(file, { ...quick, migrate: true, dryRun: true });
    assert.equal(plan.status, 'dry-run'); assert.equal(plan.segmentRows, 60); assert.equal(plan.currentRows, 20);
    assert.equal(rotateRouteLog(file, quick).status, 'not-migrated');
    assert.deepEqual(fs.readFileSync(file), before); assert.deepEqual(fs.readdirSync(path.dirname(file)), ['route-log.jsonl']);
    const env = { ...process.env, ROUTE_LOG_FILE: file };
    const shown = spawnSync(process.execPath, [cli, 'migrate'], { encoding: 'utf8', env });
    assert.equal(JSON.parse(shown.stdout).status, 'dry-run', shown.stderr);
    assert.equal(spawnSync(process.execPath, [cli, 'migrate', '--dryrun'], { env }).status, 2);
    assert.deepEqual(fs.readFileSync(file), before);
  });
  await test('migration keeps every row once, drops only the trace and archives the exact original', () => {
    const file = log('migrate'), original = fs.readFileSync(file, 'utf8');
    assert.equal(rotateRouteLog(file, { ...quick, migrate: true }).status, 'rotated');
    const expected = original.trim().split('\n').map(JSON.parse).map(({ candidates, ...row }) => row);
    assert.deepEqual(readRecords(file), expected);
    assert.ok(fs.readFileSync(file, 'utf8').length < original.length / 2);
    assert.equal(rotateRouteLog(file, { ...quick, migrate: true }).status, 'settling');
    assert.equal(rotateRouteLog(file, { ...quick, now: now + DAY }).status, 'not-due');
    const kept = names(file); assert.equal(kept.length, 2);
    assert.equal(gunzip(path.join(segmentDir(file), kept.find(name => name.startsWith('original.')))), original);
    assert.deepEqual(ids(file), all, 'the archived original is not read again');
    assert.equal(rotateRouteLog(file, { ...quick, migrate: true }).status, 'already-migrated');
  });
  await test('later rotations copy rows byte for byte and add a dated segment', () => {
    const file = log('later'); rotateRouteLog(file, { ...quick, migrate: true });
    const kept = fs.readFileSync(file, 'utf8'), added = line(80, -30, { candidates: ['old release'] });
    fs.appendFileSync(file, added);
    const later = now + 35 * DAY;
    assert.equal(rotateRouteLog(file, { settleMs: 0, now: later }).status, 'not-due', 'too little to move');
    assert.equal(rotateRouteLog(file, { settleMs: 0, now: later, minBytes: 1 }).status, 'rotated');
    assert.equal(fs.readFileSync(file, 'utf8'), added);
    const segments = names(file).filter(name => /^\d/.test(name)); assert.equal(segments.length, 2);
    assert.equal(gunzip(path.join(segmentDir(file), segments[1])), kept);
    assert.deepEqual(ids(file), [...all, 80]);
  });
  await test('readers see every row once at each step, and a stop at any step is repaired', () => {
    for (const stop of ['copied', 'linked', 'published', 'swapped']) {
      const file = log(stop);
      assert.throws(() => rotateRouteLog(file, { ...quick, migrate: true, hook: step => {
        assert.deepEqual(ids(file), all, step); if (step === stop) throw Error('stopped');
      } }), /stopped/);
      assert.deepEqual(ids(file), all, `after ${stop}`);
      fs.appendFileSync(file, line(80, 0));
      const next = rotateRouteLog(file, { ...quick, migrate: true });
      assert.equal(next.status, stop === 'swapped' ? 'settling' : 'rotated', stop);
      assert.deepEqual(ids(file), [...all, 80], `repaired ${stop}`);
      rotateRouteLog(file, { ...quick, now: now + DAY });
      assert.deepEqual(ids(file), [...all, 80]); assert.equal(names(file).length, 2, names(file).join());
    }
  });
  await test('a writer that opened the file before the swap loses nothing, even if carrying stops half way', () => {
    const file = log('late'), fd = fs.openSync(file, 'a');
    rotateRouteLog(file, { ...quick, migrate: true });
    fs.writeSync(fd, line(80, 0)); fs.writeSync(fd, line(81, 0).trimEnd());
    // The row was carried but the process stopped before it could record that.
    const pendingFile = path.join(segmentDir(file), 'pending.json'), pending = JSON.parse(fs.readFileSync(pendingFile));
    pending.sending = { bytes: line(80, 0).length, after: fs.statSync(file).size };
    fs.writeFileSync(pendingFile, JSON.stringify(pending)); fs.appendFileSync(file, line(80, 0));
    assert.equal(rotateRouteLog(file, quick).status, 'settling'); assert.deepEqual(ids(file), [...all, 80]);
    fs.closeSync(fd);
    rotateRouteLog(file, { ...quick, now: now + DAY }); assert.deepEqual(ids(file), [...all, 80, 81]);
  });
  await test('rows from concurrent processes survive a migration and two rotations exactly once', async () => {
    const file = log('busy'), writers = 6, each = 400;
    const code = `const fs=require('node:fs');const [f,w,n]=process.argv.slice(1);let i=0;const tick=()=>{for(let k=0;k<4&&i<+n;k++,i++)
      fs.appendFileSync(f,JSON.stringify({t:${now}+i*1000,kind:'launch',id:w+':'+i,pad:'x'.repeat(i%700)})+'\\n');if(i<+n)setTimeout(tick,2)};tick()`;
    const done = Array.from({ length: writers }, (_, w) => new Promise((resolve, reject) =>
      spawn(process.execPath, ['-e', code, file, `w${w}`, String(each)], { stdio: 'inherit' }).on('error', reject).on('exit', resolve)));
    let running = true; const finished = Promise.all(done).then(codes => { running = false; return codes; });
    let rotations = 0;
    for (let turn = 0; running; turn++) {
      const result = rotateRouteLog(file, { now: now + turn * DAY, graceMs: 0, settleMs: 0, minBytes: 1, keepDays: turn ? 0.5 : 30, migrate: !turn });
      if (result.status === 'rotated') rotations++;
      await new Promise(resolve => setTimeout(resolve, 60));
    }
    assert.deepEqual(await finished, Array(writers).fill(0)); assert.ok(rotations >= 2, `${rotations} rotations`);
    rotateRouteLog(file, { now: now + 1000 * DAY, graceMs: 0, settleMs: 0, minBytes: Infinity });
    const found = ids(file), expected = [...all, ...Array.from({ length: writers }, (_, w) => Array.from({ length: each }, (_, i) => `w${w}:${i}`)).flat()];
    assert.equal(found.length, expected.length); assert.deepEqual(new Set(found), new Set(expected));
  });
  await test('an unreadable segment is reported, not passed off as an empty history', () => {
    const file = log('broken'); rotateRouteLog(file, { ...quick, migrate: true });
    const segment = names(file).find(name => /^\d/.test(name)); fs.writeFileSync(path.join(segmentDir(file), segment), 'broken');
    const read = readRouteLog(file); assert.equal(read.rows.length, 20); assert.equal(read.errors.length, 1);
    assert.deepEqual(readRouteLog(path.join(tmp, 'absent.jsonl')), { rows: [], errors: [] });
  });
  await test('the sampler finds a task reopened in an old segment; cleanup still waits for the policy switch', async () => {
    const file = path.join(tmp, 'route-log.jsonl'), root = path.join(tmp, 'boards'), dir = path.join(root, 'p');
    fs.mkdirSync(path.join(dir, 'tasks/T1'), { recursive: true }); fs.writeFileSync(path.join(dir, 'ledger.md'), '### T1\n- status: DONE\n');
    fs.writeFileSync(file, line(0, 60, { project: 'p', name: 'T1' }) + line(1, 0, { project: 'p', name: 'T2' }));
    rotateRouteLog(file, { ...quick, migrate: true }); assert.equal(fs.readFileSync(file, 'utf8').trim().split('\n').length, 1);
    const on = await readRegistry({ roots: [root], routeFile: file, trustHistory: true });
    assert.equal(on.tasks.find(t => t.task === 'T1').status, 'running'); assert.equal(on.complete, true);
    assert.deepEqual(on.routeHistory, { from: now - 60 * DAY, complete: true });
    const off = await readRegistry({ roots: [root], routeFile: file });
    assert.equal(off.complete, false); assert.match(off.errors[0], /cleanupUsesRouteHistory is off/); assert.equal(off.routeHistory.complete, true);
  });
  console.log(`${cases} route log scenarios passed`);
} finally { fs.rmSync(tmp, { recursive: true, force: true }); }
