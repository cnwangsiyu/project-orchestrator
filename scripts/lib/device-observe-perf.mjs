import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { performance } from 'node:perf_hooks';
import { setTimeout as delay } from 'node:timers/promises';
import { artifact, commandOutput, fail, iosApps, outputPath, removeRemote, requireBundle, requireTime, secondsArg, writeJson } from './device-observe-common.mjs';
import { startStream, streamOutput, withSignals } from './device-observe-stream.mjs';

const finite = value => typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : null;
const average = values => values.length ? values.reduce((a, b) => a + b, 0) / values.length : null;
const number = value => value === undefined ? null : finite(Number(value));
const totals = (text, regex) => {
  const values = [...text.matchAll(regex)].map(match => Number(match[1]));
  return values.length ? values.reduce((a, b) => a + b) : null;
};

export function parseGfxinfo(text) {
  const frames = new Set();
  let header;
  for (const line of text.split(/\r?\n/)) {
    if (line.trim() === '---PROFILEDATA---') { header = null; continue; }
    if (line.startsWith('Flags,')) { header = line.split(','); continue; }
    if (!header || !/^0,/.test(line)) continue;
    const values = line.split(',');
    const intended = Number(values[header.indexOf('IntendedVsync')]);
    const completed = Number(values[header.indexOf('FrameCompleted')]);
    if (Number.isSafeInteger(intended) && intended > 0 && Number.isSafeInteger(completed) && completed > intended) frames.add(intended);
  }
  return { frames, total: number(text.match(/^\s*Total frames rendered:\s*(\d+)/m)?.[1]),
    janky: number(text.match(/^\s*Janky frames:\s*(\d+)/m)?.[1]) };
}

export function summarize(samples) {
  const values = field => samples.map(row => row[field]).filter(Number.isFinite);
  const fps = values('fps').sort((a, b) => a - b), rss = values('rssBytes');
  const frames = values('frameCount').reduce((a, b) => a + b, 0);
  const hasJank = values('jankyFrameCount').length > 0;
  return { avgFps: average(fps), p95Fps: fps.length ? fps[Math.ceil(fps.length * 0.95) - 1] : null,
    jankPct: hasJank && frames ? 100 * values('jankyFrameCount').reduce((a, b) => a + b, 0) / frames : null,
    peakRssBytes: rss.length ? rss.reduce((a, b) => Math.max(a, b)) : null, avgCpuPct: average(values('cpuPct')) };
}

async function androidPerf(bundle, seconds, adb, signal) {
  const read = async (args, label) => {
    signal?.throwIfAborted();
    return commandOutput(await adb(['shell', ...args], { timeout: 10_000 }), label);
  };
  const escaped = bundle.replace(/\./g, '\\.');
  const cpuRows = new RegExp(`^\\s*([\\d.]+)%\\s+\\d+/${escaped}(?::[^\\s]+)?:`, 'gm');
  const uid = (await read(['cmd', 'package', 'list', 'packages', '-U', bundle], 'Android package UID'))
    .match(new RegExp(`^package:${escaped} uid:(\\d+)\\s*$`, 'm'))?.[1];
  const appId = Number(uid) % 100000;
  const user = Math.floor(Number(uid) / 100000);
  const uidPattern = uid && new RegExp(`^\\s*Uid (?:${uid}${appId >= 10000 ? `|u${user}a${appId - 10000}` : ''}):\\s*([\\d.]+)\\b`, 'm');
  const gfx = async () => parseGfxinfo(await read(['dumpsys', 'gfxinfo', bundle, 'framestats'], 'Android frame stats'));
  let prior = await gfx(), priorAt = performance.now();
  let highWater = Math.max(0, ...prior.frames);
  const startedAt = priorAt, end = startedAt + seconds * 1000, samples = [];
  for (;;) {
    await delay(Math.max(0, Math.min(end, priorAt + 1000) - performance.now()), undefined, { signal });
    const current = await gfx(), measured = performance.now();
    const memory = await read(['dumpsys', 'meminfo', bundle], 'Android memory stats');
    const cpu = await read(['dumpsys', 'cpuinfo'], 'Android CPU stats');
    const battery = await read(['dumpsys', 'batterystats', bundle], 'Android battery stats');
    const delta = current.total !== null && prior.total !== null ? current.total - prior.total : null;
    const jank = current.janky !== null && prior.janky !== null ? current.janky - prior.janky : null;
    const counters = delta !== null && jank !== null && delta >= 0 && jank >= 0 && jank <= delta;
    const newFrames = [...current.frames].filter(frame => frame > highWater).length;
    const elapsed = measured - priorAt;
    const rss = totals(memory, /\bTOTAL RSS:\s*(\d+)/g);
    samples.push({ atMs: Math.round(measured - startedAt), source: 'android-dumpsys',
      fps: (current.frames.size || (counters && delta === 0)) && elapsed >= 250 ? 1000 * newFrames / elapsed : null,
      frameCount: counters ? delta : null, jankyFrameCount: counters ? jank : null,
      rssBytes: rss === null ? null : rss * 1024, cpuPct: totals(cpu, cpuRows),
      energyMahSinceCharge: uidPattern ? number(battery.match(uidPattern)?.[1]) : null });
    highWater = Math.max(highWater, ...current.frames);
    if (measured >= end) break;
    prior = current;
    priorAt = measured;
  }
  return samples;
}

function iosCollector(args, source, normalize, config, { acceptUnavailable = false } = {}) {
  let pending = '', latest, started, rows = [];
  const stream = startStream(config.iosTool(), ['developer', 'dvt', ...args, '--udid', config.target, ...config.tunnel], {
    ...config, env: { PYTHONUNBUFFERED: '1', NO_COLOR: '1' },
    onData: (chunk, channel) => {
      if (channel !== 'stdout') return;
      pending += chunk.toString();
      let newline;
      while ((newline = pending.indexOf('\n')) >= 0) {
        const line = pending.slice(0, newline);
        pending = pending.slice(newline + 1);
        let data;
        try { data = JSON.parse(line); } catch { continue; }
        const row = normalize(data);
        if (row && (acceptUnavailable || Object.values(row).some(Number.isFinite))) {
          latest = { ...row, source };
          if (started !== undefined) rows.push({ atMs: Math.round(performance.now() - started), ...latest });
        }
      }
      if (pending.length > 1024 * 1024) fail('BACKEND_FAILED', 'DVT stream emitted an oversized line');
    },
  });
  return { stream, ready: () => !!latest, begin: time => { started = time; rows = [{ atMs: 0, ...latest }]; }, rows: () => rows };
}

async function iosPerf(bundle, seconds, context, signal) {
  const { pmd, id } = context;
  let pid;
  if (bundle) {
    const app = await iosApps(pmd, bundle);
    if (!app?.Path || !app.CFBundleExecutable) fail('APP_NOT_FOUND', 'iOS bundle executable could not be resolved');
    const result = await pmd(['developer', 'dvt', 'sysmon', 'process', 'single']);
    let rows;
    try { rows = JSON.parse(commandOutput(result, 'iOS process lookup')); }
    catch (error) { if (error.kind) throw error; fail('BACKEND_FAILED', 'DVT process lookup did not return JSON'); }
    const executable = path.posix.join(app.Path, app.CFBundleExecutable);
    const matches = rows.filter(row => row.execName?.replace(/^\/private\/var\//, '/var/') === executable.replace(/^\/private\/var\//, '/var/'));
    if (matches.length !== 1 || !Number.isInteger(matches[0].pid) || matches[0].pid <= 0) {
      fail('PROCESS_NOT_RUNNING', 'DVT did not find one process matching the installed iOS bundle');
    }
    pid = matches[0].pid;
  }
  signal.throwIfAborted();
  requireTime(context.checkLease, (seconds + 24) * 1000);
  const config = { ...context, signal, tunnel: id === 'iphone11' ? ['--userspace'] : [] };
  const streams = [];
  try {
    streams.push(iosCollector(['graphics'], 'ios-dvt-graphics', row => ({ fps: finite(row.CoreAnimationFramesPerSecond),
      gpuPct: finite(row['Device Utilization %']) }), config));
    if (pid) {
      streams.push(iosCollector(['sysmon', 'process', 'monitor', 'process', '--filter', `pid=${pid}`, '--key', 'cpuUsage', '--key', 'memResidentSize'],
        'ios-dvt-sysmon', row => ({ cpuPct: finite(row.cpuUsage), rssBytes: finite(row.memResidentSize) }), config));
      streams.push(iosCollector(['energy', String(pid)], 'ios-dvt-energy', row => {
        const cost = row?.[pid]?.['energy.cost'];
        // Legacy DVT returns a negative cost when app energy is unavailable, even while samples arrive.
        return Number.isFinite(cost) ? { energyScore: finite(cost) } : null;
      }, config, { acceptUnavailable: true }));
    }
    const startup = performance.now() + 18_000;
    while (!streams.every(item => item.ready())) {
      for (const item of streams) if (item.stream.closed) {
        streamOutput(await item.stream.done, 'DVT sampler');
        fail('BACKEND_FAILED', 'DVT sampler exited before producing samples');
      }
      if (performance.now() >= startup) fail('TIMEOUT', 'DVT samplers did not produce initial samples');
      await delay(100, undefined, { signal });
    }
    const start = performance.now();
    for (const item of streams) item.begin(start);
    await Promise.race([delay(seconds * 1000, undefined, { signal }), ...streams.map(async item => {
      const result = await item.stream.done;
      if (!result.stoppedAt) {
        streamOutput(result, 'DVT sampler');
        fail('BACKEND_FAILED', 'DVT sampler stopped before the sample window ended');
      }
    })]);
    signal.throwIfAborted();
    return streams.flatMap(item => item.rows().filter(row => row.atMs <= seconds * 1000)).sort((a, b) => a.atMs - b.atMs);
  } finally {
    for (const item of streams) item.stream.stop();
    await Promise.all(streams.map(item => item.stream.done));
  }
}

async function perfetto(adb, checkLease, out, seconds) {
  const remote = `/data/misc/perfetto-traces/res-${randomUUID()}.pftrace`;
  let issue, metadata;
  const dir = fs.mkdtempSync(path.join(path.dirname(out), '.device-trace-'));
  const staged = path.join(dir, 'trace.pftrace');
  try {
    commandOutput(await adb(['shell', 'perfetto', '-o', remote, '-t', `${seconds}s`, 'sched', 'freq', 'idle'],
      { timeout: (seconds + 20) * 1000 }), 'Perfetto capture');
    commandOutput(await adb(['pull', remote, staged], { timeout: 30_000 }), 'Perfetto pull');
    const verified = await artifact(staged);
    fs.chmodSync(staged, 0o600);
    fs.linkSync(staged, out);
    metadata = verified;
  } catch (error) { issue = error; }
  let removed = false;
  try { checkLease(); removed = await removeRemote(adb, remote); } catch { /* Lease lost; do not issue more device commands. */ }
  fs.rmSync(dir, { recursive: true });
  const evidence = { ...(metadata && { ...metadata, path: out }), deviceCopy: removed ? 'REMOVED' : 'UNVERIFIED' };
  if (issue || !removed) fail(issue?.kind ?? 'CLEANUP_UNVERIFIED', issue?.message ?? 'Perfetto device-copy removal could not be verified', evidence);
  return evidence;
}

export async function perf(opts, context) {
  const { id, checkLease, adb } = context;
  const android = id === 's21';
  if (!android && !['iphone8', 'iphone11'].includes(id)) fail('UNSUPPORTED', `performance sampling is unsupported on ${id}`);
  if (!android && opts.perfetto) fail('UNSUPPORTED', '--perfetto requires Android');
  const bundle = android || opts.bundle !== undefined ? requireBundle(opts.bundle) : undefined;
  const seconds = secondsArg(opts.seconds, 10);
  const out = outputPath(opts.out, ['.json']);
  const tracePath = opts.perfetto && outputPath(out + '.pftrace');
  requireTime(checkLease, (seconds + (tracePath ? 60 : 45)) * 1000);
  const started = Date.now();
  let trace, samples;
  if (android) {
    const results = await withSignals(signal => Promise.allSettled([androidPerf(bundle, seconds, adb, signal),
      tracePath && perfetto(adb, checkLease, tracePath, seconds)]));
    if (results[1].status === 'rejected') throw results[1].reason;
    trace = results[1].value;
    if (results[0].status === 'rejected') {
      const issue = results[0].reason;
      if (trace) issue.details = { ...issue.details, trace };
      throw issue;
    }
    samples = results[0].value;
  } else samples = await withSignals(signal => iosPerf(bundle, seconds, context, signal));
  const summary = summarize(samples);
  const header = { action: 'perf', device: id, ...(bundle && { bundle }), requestedSeconds: seconds, summary, ...(trace && { trace }) };
  writeJson(out, { ...header, samples });
  return { status: 'PASS', ...header, ...await artifact(out), sampleCount: samples.length, elapsedSeconds: (Date.now() - started) / 1000 };
}
