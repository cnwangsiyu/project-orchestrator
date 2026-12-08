import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { artifact, fail, outputPath, requireTime, secondsArg } from './device-observe-common.mjs';
import { startStream, streamOutput, withSignals } from './device-observe-stream.mjs';

const wdaRunner = 'com.example.T44WDA.xctrunner';
const durationTolerance = target => Math.max(0.75, Math.min(3, target * 0.10));
const local = async (exe, args, opts) => streamOutput(await startStream(exe, args, { timeout: 20_000, ...opts }).done, exe);

async function probe(file) {
  let data;
  try {
    data = JSON.parse(await local('ffprobe', ['-v', 'error', '-show_format', '-show_streams', '-of', 'json', file]));
  } catch (error) {
    if (error.kind === 'TOOL_MISSING') throw error;
    fail('RECORDING_INVALID', 'ffprobe did not verify the recording');
  }
  return { durationSeconds: Number(data.format?.duration), video: data.streams?.some(s => s.codec_type === 'video') === true,
    audio: data.streams?.some(s => s.codec_type === 'audio') === true };
}

async function ephemeralPort() {
  const server = net.createServer();
  await new Promise((resolve, reject) => server.once('error', reject).listen(0, '127.0.0.1', resolve));
  const port = server.address().port;
  await new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
  return port;
}

async function ownsListener(port, parent) {
  try {
    const data = await local('lsof', ['-nP', `-iTCP@127.0.0.1:${port}`, '-sTCP:LISTEN', '-Fp'], { timeout: 1500 });
    const matches = [...data.matchAll(/^p(\d+)$/gm)];
    return matches.length === 1 && Number((await local('ps', ['-o', 'ppid=', '-p', matches[0][1]], { timeout: 1500 })).trim()) === parent;
  } catch { return false; }
}

async function hasMjpeg(url, signal) {
  try {
    const result = await fetch(url, { redirect: 'error', signal: AbortSignal.any([signal, AbortSignal.timeout(800)]) });
    await result.body?.cancel();
    return result.ok && /^multipart\/x-mixed-replace\b/i.test(result.headers.get('content-type') ?? '');
  } catch { return false; }
}

async function iosRecording(raw, seconds, { target, iosTool, checkLease, fds }, signal) {
  const port = await ephemeralPort();
  const url = `http://127.0.0.1:${port}/`;
  const proxy = startStream('iproxy', ['-u', target, '-l', '-s', '127.0.0.1', `${port}:9100`], { checkLease, fds, graceful: false });
  let runner;
  try {
    const until = Date.now() + 4000;
    while (!proxy.closed && !await ownsListener(port, proxy.pid) && Date.now() < until) {
      signal.throwIfAborted();
      await delay(100);
    }
    if (proxy.closed) streamOutput(await proxy.done, 'serial-bound MJPEG forward');
    if (!await ownsListener(port, proxy.pid)) fail('BACKEND_FAILED', 'serial-bound MJPEG forward did not bind');
    if (!await hasMjpeg(url, signal)) {
      signal.throwIfAborted();
      runner = startStream(iosTool(), ['developer', 'dvt', 'xcuitest', wdaRunner, '--udid', target, '--userspace'], { checkLease, fds });
      const startup = Date.now() + 20_000;
      while (!await hasMjpeg(url, signal)) {
        signal.throwIfAborted();
        if (runner.closed) streamOutput(await runner.done, 'WDA runner');
        if (proxy.closed || Date.now() >= startup) fail('BACKEND_FAILED', 'WDA MJPEG stream on port 9100 did not become ready');
        await delay(200);
      }
    }
    signal.throwIfAborted();
    const began = Date.now();
    const result = await startStream('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-n', '-rw_timeout', '4000000',
      '-use_wallclock_as_timestamps', '1', '-f', 'mpjpeg', '-i', url, '-an', '-vf', 'scale=trunc(iw/2)*2:trunc(ih/2)*2,fps=15',
      '-c:v', 'libx264', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p', ...(seconds ? ['-t', String(seconds)] : []), raw],
    { signal, checkLease, fds, timeout: seconds && (seconds + 12) * 1000 }).done;
    streamOutput(result, 'WDA MJPEG recorder', result.stoppedAt ? [0, 255] : [0]);
    return { expected: result.stoppedAt ? (result.stoppedAt - began) / 1000 : seconds, stoppedBySignal: !!result.stoppedAt };
  } finally {
    proxy.stop();
    runner?.stop();
    await Promise.all([proxy.done, runner?.done]);
  }
}

async function androidRecording(raw, seconds, audio, { target, adbTool, checkLease, fds }, signal) {
  const launched = Date.now();
  let started, reachedLimit = false, log = '';
  const result = await startStream('scrcpy', ['--serial', target, '--no-window', '--no-control',
    ...(audio ? ['--no-audio-playback', '--require-audio', '--audio-source=output', '--audio-codec=opus'] : ['--no-audio']),
    ...(seconds ? [`--time-limit=${seconds}`] : []), `--record=${raw}`], {
    env: { ADB: adbTool() }, signal, fds, checkLease, timeout: seconds && (seconds + 20) * 1000,
    onData: chunk => {
      log = (log + chunk).slice(-8192);
      if (!started && /(?:^|\n)INFO: Recording started\b/.test(log)) started = Date.now();
      reachedLimit ||= /(?:^|\n)INFO: Time limit reached\r?(?:\n|$)/.test(log);
    },
  }).done;
  streamOutput(result, 'scrcpy recorder');
  const ended = result.stoppedAt ?? Date.now();
  const recorderElapsedSeconds = (ended - launched) / 1000;
  const expected = result.stoppedAt ? (ended - (started ?? launched)) / 1000 : seconds;
  // The first frame and its log message can arrive after scrcpy starts its timer.
  if (!result.stoppedAt && (!reachedLimit || recorderElapsedSeconds + durationTolerance(seconds) < seconds)) {
    fail('RECORDING_INVALID', 'scrcpy did not verify the requested capture window');
  }
  return { expected, recorderElapsedSeconds, stoppedBySignal: !!result.stoppedAt, mayPad: !audio && !!started };
}

async function doraRecording(raw, seconds, { target, checkLease }, signal) {
  const result = await startStream('bytedcli', ['--no-auto-upgrade', '--json', 'dora', 'device', 'screen', 'export',
    '--serial', target, '--format', 'mp4', '--duration-sec', String(seconds), '--output', raw],
  { checkLease, signal, graceful: false, timeout: (seconds + 25) * 1000 }).done;
  streamOutput(result, 'Dora screen export');
  return { expected: seconds, stoppedBySignal: false };
}

export async function record(opts, context) {
  const { id, checkLease } = context;
  const android = id === 's21', dora = id === 'dora-android';
  if (!android && !dora && id !== 'iphone11') fail('UNSUPPORTED', `screen recording is unsupported on ${id}`);
  if (opts.audio && !android) fail('UNSUPPORTED', `${id} recording is video only`);
  const seconds = secondsArg(opts.seconds, dora ? 10 : null);
  if (dora && seconds > 300) fail('USAGE', 'Dora MP4 export supports at most 300 seconds');
  const out = outputPath(opts.out, android && opts.audio ? ['.mp4', '.mkv'] : ['.mp4']);
  requireTime(checkLease, ((seconds ?? 0) + (android ? 25 : 35)) * 1000);
  const dir = fs.mkdtempSync(path.join(path.dirname(out), '.device-record-'));
  const raw = path.join(dir, android && opts.audio ? 'raw.mkv' : 'raw.mp4');
  const started = Date.now();
  try {
    const capture = await withSignals(signal => android ? androidRecording(raw, seconds, !!opts.audio, context, signal)
      : dora ? doraRecording(raw, seconds, context, signal) : iosRecording(raw, seconds, context, signal));
    let validated = raw, media = await probe(raw);
    const expected = capture.expected;
    if (!media.video || !(media.durationSeconds > 0) || opts.audio && !media.audio || !(expected > 0)) {
      fail('RECORDING_INVALID', 'recording is missing a required stream or has no measurable duration');
    }
    const pad = capture.mayPad && expected - media.durationSeconds > durationTolerance(expected);
    if (pad || path.extname(raw) !== path.extname(out)) {
      validated = path.join(dir, 'final.mp4');
      const filters = pad ? ['-vf', `fps=24,tpad=stop_mode=clone:stop_duration=${expected}`, '-t', String(expected),
        '-c:v', 'libx264', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p'] : ['-c', 'copy'];
      await local('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-n', '-i', raw, ...filters, '-movflags', '+faststart', validated],
        { timeout: Math.max(20_000, expected * 2000) });
      media = await probe(validated);
    }
    if (!media.video || opts.audio && !media.audio || !Number.isFinite(media.durationSeconds)
      || Math.abs(media.durationSeconds - expected) > durationTolerance(expected)) {
      fail('RECORDING_INVALID', 'ffprobe media duration or streams did not match the capture');
    }
    const result = await artifact(validated);
    fs.chmodSync(validated, 0o600);
    fs.linkSync(validated, out);
    fs.rmSync(dir, { recursive: true });
    return { status: 'PASS', action: 'record', device: id, backend: android ? 'scrcpy' : dora ? 'dora-screen-export' : 'wda-mjpeg',
      ...(opts.bundle && { bundle: opts.bundle }), ...result, path: out, ...media, requestedSeconds: seconds, captureSeconds: expected,
      stoppedBySignal: capture.stoppedBySignal, paddedStaticVideo: !!pad,
      ...(android && { recorderElapsedSeconds: capture.recorderElapsedSeconds }), elapsedSeconds: (Date.now() - started) / 1000 };
  } catch (error) {
    const rawArtifact = await artifact(raw).catch(() => undefined);
    if (!rawArtifact && !fs.readdirSync(dir).length) fs.rmdirSync(dir);
    fail(error.kind ?? 'RECORDING_FAILED', error.kind ? error.message : 'recording could not be completed',
      { artifactDirectory: fs.existsSync(dir) ? dir : null, raw: rawArtifact ?? null });
  }
}
