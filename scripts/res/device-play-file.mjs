import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { setTimeout as delay } from 'node:timers/promises';
import { expectedVideoFrames } from './device-play-frames.mjs';
import { playMime, startPlayServer } from './device-play-page.mjs';

const UNKNOWN = 'UNVERIFIED';
export const playLimits = { files: 12, fileBytes: 512 * 1024 * 1024, totalBytes: 1024 * 1024 * 1024, seconds: 180 };
const defaultSeconds = 60;
const cleanupMs = 90_000;
const playShares = [0.1, 0.35, 0.6, 0.85];
// The phone side of the Chrome tunnel. A fixed kit port lets the next run
// recognise and remove a tunnel that a killed run left behind.
export const playDevicePort = 47683;
const players = {
  gallery: { device: 's21', bundle: 'com.sec.android.gallery3d', label: 'Gallery' },
  chrome: { device: 's21', bundle: 'com.android.chrome', label: 'Chrome' },
  internet: { device: 's21', bundle: 'com.sec.android.app.sbrowser', label: 'Internet' },
  safari: { device: 'iphone11', bundle: 'com.apple.mobilesafari', label: 'Safari' },
};

const folderPattern = /^\/sdcard\/Movies\/res-play-file-[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/;
const mediaVideo = 'content://media/external/video/media';
const mediaFiles = 'content://media/external/file';
const storedFolder = folder => folder.replace('/sdcard/', '/storage/emulated/0/');

export function playFolder(folder) {
  if (!folderPattern.test(folder)) throw Error('refused: not a play-file folder of this kit');
  return folder;
}

const leftoversScript = `
for d in /sdcard/Movies/res-play-file-*; do
  if [ -d "$d" ] && [ ! -L "$d" ]; then printf '%s\\n' "$d"; fi
done
`;
// The shell repeats the host's path check before the only recursive delete.
const removeFolderScript = `
d=$1
printf '%s\\n' "$d" | grep -Eq '^/sdcard/Movies/res-play-file-[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$' || exit 2
[ ! -L "$d" ] || exit 2
rm -rf -- "\${d:?}"
if [ -e "$d" ]; then echo PRESENT; else echo REMOVED; fi
`;

const cleanName = (file, index) => {
  const extension = path.extname(file).toLowerCase();
  const stem = path.basename(file, path.extname(file)).replace(/[^A-Za-z0-9._-]+/g, '-').replace(/^[.-]+|[.-]+$/g, '').slice(0, 48) || 'video';
  return `${String(index + 1).padStart(2, '0')}-${stem}${extension}`;
};

export function openPlayFiles(requested, fail) {
  if (!Array.isArray(requested) || !requested.length || requested.length > playLimits.files) {
    fail('USAGE', `play-file requires 1–${playLimits.files} --file options`);
  }
  const files = [];
  const close = () => { for (const { fd } of files) fs.closeSync(fd); };
  try {
    let total = 0;
    for (const [index, file] of requested.entries()) {
      const refuse = reason => fail('PLAY_FILE_REFUSED', `${path.basename(file)}: ${reason}`, { file, reason });
      if (!path.isAbsolute(file)) refuse('use an absolute path');
      if (!/\.(?:mp4|mov)$/i.test(file)) refuse('only .mp4 and .mov files are accepted');
      if (!fs.lstatSync(file, { throwIfNoEntry: false })?.isFile()) refuse('not an existing regular file');
      const fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
      files.push({ fd });
      const { size, ino, dev } = fs.fstatSync(fd);
      if (!fs.fstatSync(fd).isFile()) refuse('not an existing regular file');
      if (!size) refuse('file is empty');
      if (size > playLimits.fileBytes) refuse(`larger than ${playLimits.fileBytes / 1024 / 1024} MiB`);
      if ((total += size) > playLimits.totalBytes) refuse(`files together exceed ${playLimits.totalBytes / 1024 / 1024} MiB`);
      const hash = createHash('sha256'), bytes = Buffer.alloc(1024 * 1024);
      for (let at = 0, n; (n = fs.readSync(fd, bytes, 0, bytes.length, at)); at += n) hash.update(bytes.subarray(0, n));
      Object.assign(files[index], { file, size, ino, dev, sha256: hash.digest('hex'), name: cleanName(file, index), mime: playMime(file),
        expected: expectedVideoFrames(fd, size) });
    }
    return { files, close };
  } catch (error) { close(); throw error; }
}

export function playOptions(opts, id, fail) {
  const player = Object.hasOwn(players, opts.player ?? '') && players[opts.player];
  if (!player) fail('USAGE', '--player must be gallery, chrome, internet or safari');
  if (player.device !== id) fail('DEVICE_UNSUPPORTED', `--player ${opts.player} is supported only on ${player.device}`);
  if (opts.seconds !== undefined && (!/^[1-9]\d{0,2}$/.test(opts.seconds) || Number(opts.seconds) > playLimits.seconds)) {
    fail('USAGE', `--seconds must be 1–${playLimits.seconds}`);
  }
  const at = opts.at === undefined ? [] : opts.at.split(',').map(value => /^\d{1,4}(?:\.\d{1,3})?$/.test(value) ? Number(value) : NaN);
  if (at.length > 10 || at.some(Number.isNaN)) fail('USAGE', '--at takes up to 10 comma-separated seconds, for example 3,7.5');
  return { ...player, player: opts.player, seconds: Number(opts.seconds ?? defaultSeconds), at };
}

// Mean colour per grid cell of the part of the screen that shows the video.
// The edges, the status bar and a player's controls stay outside the region.
export function pictureGrid(png, video) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'res-play-frame-'));
  try {
    const source = path.join(tmp, 'frame.png'), target = path.join(tmp, 'frame.bmp');
    fs.writeFileSync(source, png, { mode: 0o600 });
    if (spawnSync('sips', ['-s', 'format', 'bmp', source, '--out', target], { timeout: 8000 }).status !== 0) return null;
    const bmp = fs.readFileSync(target);
    // sips writes a PNG with alpha as BGRA behind explicit channel masks.
    const plain = bmp.length >= 70 && (bmp.readUInt32LE(30) === 0 || bmp.readUInt32LE(30) === 3
      && bmp.readUInt32LE(54) === 0xff0000 && bmp.readUInt32LE(58) === 0xff00 && bmp.readUInt32LE(62) === 0xff);
    if (!plain || bmp.toString('ascii', 0, 2) !== 'BM') return null;
    const width = png.readUInt32BE(16), height = png.readUInt32BE(20);
    const offset = bmp.readUInt32LE(10), depth = bmp.readUInt16LE(28) / 8, topDown = bmp.readInt32LE(22) < 0;
    const stride = Math.ceil(width * depth / 4) * 4;
    if (![3, 4].includes(depth) || offset + stride * height > bmp.length) return null;
    const scale = video?.width > 0 && video.height > 0 ? Math.min(width / video.width, height / video.height) : 0;
    const shownWidth = scale ? video.width * scale : width, shownHeight = scale ? video.height * scale : height / 4;
    const left = (width - shownWidth * 0.76) / 2, right = width - left;
    const top = Math.max(height * 0.15, (height - shownHeight * 0.76) / 2), bottom = Math.min(height * 0.72, (height + shownHeight * 0.76) / 2);
    const size = 12, cells = [];
    let lit = 0, sampled = 0;
    for (let row = 0; row < size; row++) for (let col = 0; col < size; col++) {
      const x0 = Math.floor(left + (right - left) * col / size), x1 = Math.max(x0 + 1, Math.floor(left + (right - left) * (col + 1) / size));
      const y0 = Math.floor(top + (bottom - top) * row / size), y1 = Math.max(y0 + 1, Math.floor(top + (bottom - top) * (row + 1) / size));
      const sum = [0, 0, 0];
      let count = 0;
      for (let y = y0; y < y1; y += 2) for (let x = x0; x < x1; x += 2) {
        const at = offset + (topDown ? y : height - 1 - y) * stride + x * depth;
        const [b, g, r] = [bmp[at], bmp[at + 1], bmp[at + 2]];
        sum[0] += r; sum[1] += g; sum[2] += b; count++;
        if (54 * r + 183 * g + 19 * b > 20 * 256) lit++;
      }
      sampled += count;
      cells.push(sum.map(value => value / count));
    }
    return { cells, size, litPercent: Math.round(1000 * lit / sampled) / 10 };
  } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
}

// A play or pause button sits in the centre, so those cells never count.
const changedCells = (a, b) => a.cells.filter((cell, index) => {
  const row = Math.floor(index / a.size), col = index % a.size, middle = value => value >= a.size / 3 && value < a.size * 2 / 3;
  return !(middle(row) && middle(col)) && cell.some((value, channel) => Math.abs(value - b.cells[index][channel]) > 4);
}).length;

export function pictureVerdict(grids) {
  const usable = grids.filter(Boolean);
  if (usable.length && usable.every(grid => grid.litPercent < 0.5)) return { picture: 'black', changedCells: [] };
  if (usable.length < 2) return { picture: UNKNOWN, changedCells: [] };
  const changes = usable.slice(1).map((grid, index) => changedCells(usable[index], grid));
  return { picture: changes.some(count => count >= 2) ? 'changing' : 'frozen', changedCells: changes };
}

// A browser's own counters do not have to cover the file: frames that never
// reached the screen can be missing without being called dropped.
export function frameReport(state, expected, playedToEnd) {
  const { totalFrames = null, droppedFrames = null, totalAtEnded = null } = state.playback ?? state.quality ?? {};
  const { presentedFrames = null, repeatedFrames = 0, frameCallbacks = null, startGapMs = null, largestFrameGapMs = null, largestFrameGapAt = null, displayHz = null, stalls } = state;
  return { expectedFrames: expected?.frames ?? null, fileFrameRate: expected?.frameRate ?? null, presentedFrames,
    framesNotSeen: playedToEnd && expected && presentedFrames !== null ? Math.max(0, expected.frames - (presentedFrames - repeatedFrames)) : null,
    repeatedFrames, startGapMs, largestFrameGapMs, largestFrameGapAt, frameCallbacks, displayHz, totalFrames, totalAtEnded, droppedFrames, stalls };
}

export function lanAddress(interfaces = os.networkInterfaces()) {
  return Object.entries(interfaces).filter(([name]) => /^en\d+$/.test(name)).flatMap(([, rows]) => rows)
    .find(row => row.family === 'IPv4' && !row.internal && !row.address.startsWith('169.254.'))?.address;
}

export async function playFiles({ id, device, opts, out, lease, fail, checkLease, beginCleanup, screenReady, tap, note }) {
  const plan = playOptions(opts, id, fail);
  const { files, close: closeFiles } = openPlayFiles(opts.file, fail);
  const report = { schema: 'res-play-file-v1', device: id, player: plan.player, bundle: plan.bundle, startedAt: new Date().toISOString(),
    prompts: [], files: [], cleanup: {} };
  let issue, folder, server, reversed = false, safari, left = true, cleaning = false, outReady = false;
  const interrupted = signal => { issue ??= Object.assign(Error(`play-file interrupted by ${signal}`), { kind: 'CANCELLED' }); };
  const onInt = () => interrupted('SIGINT'), onTerm = () => interrupted('SIGTERM');
  process.on('SIGINT', onInt); process.on('SIGTERM', onTerm);
  const guard = () => { if (issue) throw issue; checkLease(); };
  const pause = async ms => {
    for (const until = Date.now() + ms; Date.now() < until;) { if (issue) throw issue; await delay(Math.min(100, Math.max(1, until - Date.now()))); }
  };
  const until = async (ready, ms) => {
    for (const end = Date.now() + ms; ;) {
      if (issue && !cleaning) throw issue;
      if (ready()) return true;
      if (Date.now() >= end) return false;
      await delay(50);
    }
  };
  const fits = ms => { if (Date.now() + ms + cleanupMs > lease.deadline) fail('LEASE_EXPIRED', 'the lease must cover playback and clean-up; renew it or pass fewer files'); };
  const save = (file, png) => fs.writeFileSync(path.join(out, file), png, { flag: 'wx', mode: 0o600 });

  // Android helpers. Every path below is checked against this kit's own prefix.
  const removeFolder = async target => {
    playFolder(target);
    const state = await device.shell(['sh', '-c', removeFolderScript, 'res-play-file-remove', target], 'play folder removal', { timeout: 20_000 });
    const where = `_data LIKE '${storedFolder(target)}/%' OR _data='${storedFolder(target)}'`;
    await device.shell(['content', 'delete', '--uri', mediaFiles, '--where', where], 'play media index removal', { timeout: 20_000 });
    const rows = await device.shell(['content', 'query', '--uri', mediaFiles, '--projection', '_id', '--where', where], 'play media index readback', { timeout: 20_000 });
    return { folderRemoved: state === 'REMOVED', indexRemoved: /^No result found/i.test(rows) };
  };
  const reverseSelector = 'tcp:' + playDevicePort;
  const reverseListed = async () => {
    const result = await device.adb(['reverse', '--list'], { timeout: 5000 });
    if (result.code !== 0 || result.timedOut) throw Error('adb reverse list unavailable');
    return result.stdout.toString().split(/\s+/).includes(reverseSelector);
  };
  const removeReverse = async () => {
    if (await reverseListed()) await device.adb(['reverse', '--remove', reverseSelector], { timeout: 5000 });
    return !await reverseListed();
  };
  const focus = async (wait = false) => device.launchForeground(plan.bundle, { wait });
  // Only the shade itself is closed; a notification is never opened.
  const closeShade = async () => {
    if ((await focus()).focus.mCurrentFocus?.dialog !== 'NOTIFICATION_SHADE') return;
    await device.shell(['cmd', 'statusbar', 'collapse'], 'close notification shade', { operation: true });
    (report.screenActions ??= []).push('collapse-shade');
    await delay(800);
    if ((await focus()).focus.mCurrentFocus?.dialog !== 'NOTIFICATION_SHADE') return;
    await device.shell(['wm', 'dismiss-keyguard'], 'dismiss insecure keyguard', { operation: true });
    report.screenActions.push('dismiss-keyguard');
    await delay(800);
  };
  const requirePlayer = async () => {
    const observed = await focus(), { mCurrentFocus: current, topResumedActivity: resumed } = observed.focus;
    if (current?.user === 0 && !current.dialog && current.packageName === plan.bundle && (!resumed || resumed.packageName === plan.bundle)) return observed;
    fail('FOREGROUND_MISMATCH', `${plan.label} is not the only window in front`, { focus: observed.focus });
  };
  const leaveAndroid = async () => {
    const gone = async () => {
      const { mCurrentFocus: current, topResumedActivity: resumed } = (await focus()).focus;
      return !!(current?.packageName && resumed?.packageName) && current.packageName !== plan.bundle && resumed.packageName !== plan.bundle;
    };
    for (const key of ['BACK', 'BACK', 'BACK', 'HOME']) {
      if (await gone()) return true;
      await device.shell(['input', 'keyevent', 'KEYCODE_' + key], 'leave player', { operation: true });
      await delay(700);
    }
    return gone();
  };
  // Nodes of the player's own window only; other packages never leave the parser.
  const playerNodes = async () => {
    const view = await device.approvedUi(plan.bundle, 'ui-owned-dump', null);
    const decode = text => text.replace(/&#(\d+);/g, (_m, code) => String.fromCodePoint(Number(code))).replace(/&quot;/g, '"')
      .replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&');
    return [...(view.dump ?? '').matchAll(/<node\b([^>]*)>/g)].map(match => {
      const get = name => decode(match[1].match(new RegExp(`(?:^|\\s)${name}="([^"]*)"`))?.[1] ?? '');
      const box = get('bounds').match(/^\[(\d+),(\d+)\]\[(\d+),(\d+)\]$/)?.slice(1).map(Number);
      return { label: (get('text') || get('content-desc')).trim(), id: get('resource-id').split('/').at(-1),
        clickable: get('clickable') === 'true' && get('enabled') !== 'false', box };
    });
  };

  const shoot = async (file, live, clock) => {
    guard();
    await live();
    const from = clock?.();
    const result = await device.screenshot(false, device.ios ? { directDvt: true, retry: false } : { retry: false });
    const to = clock?.();
    if (result.code !== 0 || result.timedOut) fail('SCREENSHOT_FAILED', 'the screenshot command failed');
    // A window that came in front during the capture must not be kept.
    await live();
    if (result.stdout.length < 33 || result.stdout.toString('latin1', 1, 4) !== 'PNG') fail('SCREENSHOT_FAILED', 'the screenshot is not a PNG');
    save(file, result.stdout);
    return { png: result.stdout, path: path.join(out, file), clock: [from, to] };
  };

  const playPage = async (file, index, row) => {
    const page = server.pages[index], url = server.url(index);
    const live = async () => {
      if (!(page.state?.visible && !page.closed && Date.now() - page.stateAt < 3000)) fail('FOREGROUND_MISMATCH', 'the page of this file is not visible in the browser');
      if (!device.ios) await requirePlayer();
    };
    left = false;
    await openUrl(url);
    if (!await until(() => page.opened, 5000) && !device.ios) await acceptPrompts();
    if (!await until(() => page.state, 15_000)) {
      fail('PAGE_NOT_OPENED', !device.ios ? `${plan.label} did not load the page` : server.connections() ? 'Safari reached this Mac but did not load the page'
        : 'no request from the phone reached this Mac; check that its Wi-Fi is on and joined, and that the phone is awake',
        { address: server.address, connections: server.connections() });
    }
    row.opened = true;
    const failed = () => page.state.error || page.state.playError || page.state.loadError;
    await until(() => page.state.started || failed(), 25_000);
    const grids = [], video = () => ({ width: page.state.videoWidth, height: page.state.videoHeight });
    if (page.state.started) {
      const seconds = Math.min(plan.seconds, page.state.duration ?? plan.seconds);
      row.watchedSeconds = seconds;
      const done = () => page.state.endedCount > 0 || page.state.currentTime >= seconds;
      const end = Date.now() + seconds * 1000 + 10_000;
      for (const [shot, share] of playShares.entries()) {
        if (!await until(() => done() || page.state.currentTime >= seconds * share || failed(), Math.max(0, end - Date.now()))) break;
        if (done() && shot || failed()) break;
        const taken = await shoot(`${file.stem}-play-${shot + 1}.png`, live, () => page.state.currentTime);
        grids.push(pictureGrid(taken.png, video()));
        row.screenshots.push({ path: taken.path, during: 'playback', videoTime: taken.clock, litPercent: grids.at(-1)?.litPercent ?? null });
      }
      row.playedToEnd = await until(() => page.state.endedCount > 0, Math.min(Math.max(0, end - Date.now()), plan.seconds < page.state.duration ? 0 : Infinity));
      if (row.playedToEnd) await until(() => page.state.playback, 3000);
      Object.assign(row, frameReport(page.state, file.expected, row.playedToEnd));
      // A clip shorter than a few captures ends before two pictures exist.
      const extra = grids.length < 2 && page.state.duration ? [0.2, 0.8].map(share => Math.round(page.state.duration * share * 100) / 100) : [];
      for (const [index, at] of failed() ? [] : [...extra, ...plan.at].entries()) {
        const seq = server.order(page, 'seek', { at }), compared = index < extra.length;
        if (!await until(() => page.state.ack >= seq, 10_000)) { row.screenshots.push({ requestedSecond: at, status: 'SEEK_FAILED' }); continue; }
        const taken = await shoot(`${file.stem}-${compared ? 'compare' : 'at'}-${String(at).replace('.', '_')}s.png`, live);
        if (compared) grids.push(pictureGrid(taken.png, video()));
        row.screenshots.push({ path: taken.path, during: compared ? 'compare' : 'seek', requestedSecond: at, videoTime: page.state.currentTime });
      }
    } else {
      const taken = await shoot(`${file.stem}-not-playing.png`, live);
      row.screenshots.push({ path: taken.path, during: 'not-playing' });
    }
    const { state } = page;
    Object.assign(row, { videoWidth: state.videoWidth, videoHeight: state.videoHeight, duration: state.duration, currentTime: state.currentTime,
      playerError: state.error ?? (state.playError || state.loadError ? { message: state.playError ?? state.loadError } : null) });
    return grids;
  };
  // Closed means that the page itself said so or that it stopped reporting.
  const closePage = async index => {
    const page = server.pages[index];
    server.order(page, 'close');
    const gone = () => page.closed || page.state && Date.now() - page.stateAt > 2500;
    if (device.ios) return !!page.state && until(gone, 6000);
    return await leaveAndroid() && (!page.state || await until(gone, 6000));
  };

  const acceptPrompts = async () => {
    for (let round = 0; round < 6; round++) {
      const observed = await focus();
      const owner = observed.focus.mCurrentFocus;
      let choice;
      if (owner?.dialog === 'RUNTIME_PERMISSION') {
        const view = await device.approvedUi(owner.packageName, 'permission-controls', { name: plan.label });
        if (!view.point) fail('PROMPT_REFUSED', 'the player shows a permission prompt that the kit cannot accept', { text: view.text, buttons: view.buttons });
        choice = { point: view.point, button: view.button, text: view.text };
      } else {
        if (observed.foreground !== true) return;
        const nodes = await playerNodes().catch(error => { if (/^(?:LEASE|CANCELLED|PREEMPTED)/.test(error.kind ?? '')) throw error; return []; });
        choice = playerPrompt(nodes, fail);
        if (!choice) return;
      }
      guard();
      await tap(choice.point);
      report.prompts.push({ button: choice.button, text: choice.text?.slice(0, 300) });
      note(choice.button);
      await pause(1200);
    }
  };

  const openUrl = async url => {
    if (!server.owns(url)) fail('URL_REFUSED', 'play-file opens only a page of its own running server');
    guard();
    if (device.ios) {
      const result = await device.devicectl(['process', 'launch', '--device', lease.target, '--activate', '--payload-url', url, plan.bundle],
        { timeout: 40_000, stagger: true, contention: true, operation: true, privateValues: [url] });
      if (result.code !== 0 || result.timedOut) fail('LAUNCH_UNVERIFIED', 'CoreDevice did not open the page in Safari', result.failureDetails?.());
      return;
    }
    // The session extra asks Chrome for a Custom Tab: a separate page that
    // closes with Back and never joins the user's own tabs.
    await startActivity(['-a', 'android.intent.action.VIEW', '-d', url, '-p', plan.bundle, '--es', 'android.support.customtabs.extra.SESSION', ''], [url]);
  };
  const startActivity = async (intent, privateValues) => {
    const result = await device.shellResult(['am', 'start', '-W', '--user', '0', ...intent], { operation: true, timeout: 25_000, privateValues });
    if (result.code !== 0 || result.timedOut || !/^Status:\s+ok\s*$/mi.test(result.stdout.toString())) {
      fail('LAUNCH_UNVERIFIED', `${plan.label} did not open the file`, result.failureDetails?.());
    }
  };

  // Names of the visible views in Gallery's front activity. Unlike UIAutomator
  // this also works while a video plays, and it carries no text.
  const galleryViews = async () => {
    const activity = (await requirePlayer()).focus.mCurrentFocus.activity;
    if (!/^[\w.$]+$/.test(activity ?? '')) return [];
    const dump = await device.shell(['dumpsys', 'activity', `${plan.bundle}/${activity}`], 'Gallery view names', { timeout: 6000 });
    return [...dump.matchAll(/\{[a-f0-9]+ V[^}\r\n]* app:id\/(\w+)\}/g)].map(match => match[1]);
  };
  // Gallery starts the clip by itself, muted, as soon as its viewer opens.
  const playGallery = async (file, row) => {
    guard();
    left = false;
    await startActivity(['-a', 'android.intent.action.VIEW', '-d', `${mediaVideo}/${file.media.id}`, '-t', file.media.mime,
      '-n', plan.bundle + '/com.samsung.android.gallery.app.activity.external.GalleryExternalActivity', '--grant-read-uri-permission']);
    const opened = Date.now(), elapsed = () => (Date.now() - opened) / 1000;
    if ((await focus(true)).foreground !== true) await acceptPrompts();
    // Only the viewer of this one item may be captured, never an overview.
    let views = await galleryViews();
    if (!views.includes('film_strip_view_container')) { await acceptPrompts(); views = await galleryViews(); }
    if (views.filter(name => name === 'film_strip_view_container').length !== 1 || views.includes('recycler_view_item')) {
      fail('WRONG_PAGE', 'Gallery did not open the viewer of this one file; no screenshot was taken');
    }
    row.opened = true;
    row.duration = file.media.seconds;
    const seconds = row.watchedSeconds = Math.min(plan.seconds, file.media.seconds ?? 10);
    const asked = plan.at.map(at => ({ at, requested: true }));
    const moments = [...asked, ...playShares.map(share => ({ at: seconds * share })).filter(({ at }) => asked.every(other => Math.abs(other.at - at) > Math.min(2, seconds / 5)))]
      .sort((first, second) => first.at - second.at);
    const grids = [];
    for (const { at, requested } of moments) {
      await pause(Math.max(0, (at - elapsed()) * 1000));
      const taken = await shoot(requested ? `${file.stem}-at-${String(at).replace('.', '_')}s.png` : `${file.stem}-play-${grids.length + 1}.png`, requirePlayer, elapsed);
      grids.push(pictureGrid(taken.png, file.media));
      row.screenshots.push({ path: taken.path, during: 'playback', ...(requested && { requestedSecond: at }), secondsSinceOpen: taken.clock, litPercent: grids.at(-1)?.litPercent ?? null });
    }
    if (file.media.seconds && plan.seconds >= file.media.seconds) {
      await pause(Math.max(0, (seconds + 1.5 - elapsed()) * 1000));
      const text = Object.fromEntries((await playerNodes().catch(error => { if (/^(?:LEASE|CANCELLED|PREEMPTED)/.test(error.kind ?? '')) throw error; return []; }))
        .filter(node => /^text_(?:elapsed|duration)$/.test(node.id)).map(node => [node.id, node.label]));
      row.playerClock = text.text_elapsed && text.text_duration ? { elapsed: text.text_elapsed, duration: text.text_duration } : null;
      // Gallery shows a full clock for a file that it cannot decode, too.
      row.playedToEnd = !row.playerClock ? null : pictureVerdict(grids).picture === 'changing' && text.text_elapsed === text.text_duration;
    }
    return grids;
  };

  const prepareAndroid = async () => {
    const packages = await device.shell(['pm', 'list', 'packages', '-e', '--user', '0', plan.bundle], 'player package', { timeout: 8000 });
    if (!packages.split(/\r?\n/).includes('package:' + plan.bundle)) fail('APP_NOT_INSTALLED', `${plan.label} (${plan.bundle}) is not installed on ${id}; nothing was opened`);
    const before = await device.volume();
    const after = await device.volume(0);
    report.volume = { before: before.value, value: after.value };
    report.screen = await screenReady();
    await closeShade();
    const names = await device.shell(['sh', '-c', leftoversScript, 'res-play-file-leftovers'], 'play folder leftovers', { timeout: 8000 });
    report.recovered = [];
    // The exclusive device lock is ours, so any other run folder is abandoned.
    for (const name of names.split(/\r?\n/).filter(value => folderPattern.test(value))) report.recovered.push({ folder: name, ...await removeFolder(name) });
    if (!await removeReverse()) fail('PLAY_CLEANUP_UNVERIFIED', 'an old play-file tunnel could not be removed');
    if (plan.player !== 'gallery') {
      server = await startPlayServer(files, { address: '127.0.0.1', origin: () => `http://127.0.0.1:${playDevicePort}` });
      reversed = true;
      const result = await device.adb(['reverse', reverseSelector, 'tcp:' + server.port], { timeout: 8000, operation: true });
      if (result.code !== 0 || !await reverseListed()) fail('TUNNEL_FAILED', 'adb reverse could not be set up');
      return;
    }
    folder = playFolder('/sdcard/Movies/res-play-file-' + randomUUID());
    report.deviceFolder = folder;
    await device.shell(['mkdir', folder], 'play folder', { operation: true });
    for (const file of files) {
      guard();
      const now = fs.lstatSync(file.file);
      if (now.ino !== file.ino || now.dev !== file.dev || now.size !== file.size) fail('PLAY_FILE_REFUSED', `${path.basename(file.file)} changed during the run`);
      const target = `${folder}/${file.name}`;
      const pushed = await device.adb(['push', file.file, target], { timeout: 180_000, operation: true });
      if (pushed.code !== 0 || pushed.timedOut) fail('PUSH_FAILED', `${file.name} could not be copied to the phone`, pushed.failureDetails?.());
      const digest = await device.shell(['sha256sum', target], 'play file digest', { timeout: 60_000 });
      if (digest.split(/\s+/)[0] !== file.sha256) fail('PUSH_FAILED', `${file.name} differs on the phone`);
      await device.shell(['content', 'call', '--uri', 'content://media', '--method', 'scan_file', '--arg', storedFolder(target)], 'play media scan', { timeout: 30_000 });
      const rows = await device.shell(['content', 'query', '--uri', mediaVideo, '--projection', '_id:duration:width:height:orientation:mime_type',
        '--where', `_data='${storedFolder(target)}'`], 'play media index', { timeout: 15_000 });
      const field = name => rows.match(new RegExp(`\\b${name}=([^,\\r\\n]*)`))?.[1];
      const value = name => /^\d+$/.test(field(name) ?? '') ? Number(field(name)) : null;
      const turned = [90, 270].includes(value('orientation'));
      if (value('_id')) file.media = { id: value('_id'), seconds: value('duration') === null ? null : value('duration') / 1000,
        width: value(turned ? 'height' : 'width'), height: value(turned ? 'width' : 'height'), mime: field('mime_type')?.startsWith('video/') ? field('mime_type') : file.mime };
    }
  };
  const prepareSafari = async () => {
    const screen = await device.screen();
    if (screen.locked !== false) fail('SCREEN_LOCKED', 'unlock the phone before play-file', { screen });
    const address = lease.target.startsWith('FAKE') && process.env.RES_DIR ? '127.0.0.1' : lanAddress();
    if (!address) fail('HOST_UNAVAILABLE', 'this Mac has no local network address that the phone could reach');
    safari = { app: await device.installed(plan.bundle, { includeSystemApp: true, bounded: true }) };
    if (!safari.app) fail('APP_NOT_INSTALLED', 'Safari was not found on the phone');
    safari.before = await device.pids(plan.bundle, safari.app);
    server = await startPlayServer(files, { address, origin: port => `http://${address}:${port}` });
    report.volume = { value: 'page muted' };
  };

  try {
    fits(files.length * 45_000);
    fs.mkdirSync(out, { mode: 0o700 });
    outReady = true;
    guard();
    await (device.ios ? prepareSafari() : prepareAndroid());
    for (const [index, file] of files.entries()) {
      file.stem = path.basename(file.name, path.extname(file.name));
      const row = { file: file.file, name: file.name, bytes: file.size, sha256: file.sha256, opened: false, screenshots: [] };
      report.files.push(row);
      let grids = [];
      try {
        guard();
        fits((Math.min(plan.seconds, file.media?.seconds ?? plan.seconds) + 30) * 1000);
        if (plan.player === 'gallery') {
          if (!file.media) fail('NOT_INDEXED', 'Android did not index this file as a video');
          grids = await playGallery(file, row);
        } else grids = await playPage(file, index, row);
      } catch (error) {
        // One unplayable file must not hide the others; a lost lease must.
        if (issue || /^(?:LEASE|CANCELLED|PREEMPTED)/.test(error.kind ?? '')) throw error;
        row.status = error.kind ?? 'FAILED';
        row.message = error.message;
        if (error.details) row.details = error.details;
        // Every further attempt would only leave one more dead tab in Safari.
        if (device.ios && error.kind === 'PAGE_NOT_OPENED') throw error;
      }
      Object.assign(row, pictureVerdict(grids));
      row.status ??= row.playerError ? 'PLAYER_ERROR' : { changing: 'PLAYED', frozen: 'PICTURE_FROZEN', black: 'PICTURE_BLACK' }[row.picture] ?? UNKNOWN;
      if (!left) left = row.closed = await (server ? closePage(index) : leaveAndroid());
    }
  } catch (error) { issue ??= error; }
  finally {
    // From here on a waiting holder or a repeated Ctrl-C must not stop the clean-up.
    beginCleanup();
    cleaning = true;
    const failure = issue;
    const attempt = async (name, action) => {
      for (let round = 0; ; round++) {
        try { report.cleanup[name] = await action(); return; }
        catch (error) {
          if (error.kind === 'CANCELLED' && round < 3) continue;
          report.cleanup[name] = UNKNOWN; (report.cleanup.errors ??= []).push(`${name}: ${error.message}`); return;
        }
      }
    };
    if (!device.ios && !left) await attempt('playerLeft', leaveAndroid);
    if (safari && report.files.length) await attempt('safari', async () => {
      const last = report.files.length - 1;
      if (!left) left = report.files[last].closed = await closePage(last);
      const closed = report.files.every(row => row.closed);
      const pids = await device.pids(plan.bundle, safari.app);
      if (safari.before.length || !pids.length) return { tabsClosed: closed, stopped: !pids.length, runningBefore: safari.before.length > 0 };
      // Give Safari time to store its tab list, then stop the process this run started.
      await delay(2000);
      for (const pid of pids) await device.devicectl(['process', 'terminate', '--device', lease.target, '--pid', String(pid)], { operation: true });
      return { tabsClosed: closed, stopped: !(await device.pids(plan.bundle, safari.app)).length, runningBefore: false };
    });
    if (folder) await attempt('deviceFiles', () => removeFolder(folder));
    if (reversed) await attempt('reverseRemoved', removeReverse);
    if (server) await attempt('serverStopped', () => server.close());
    try { closeFiles(); } catch { /* The descriptors end with this process. */ }
    issue = failure;
    process.removeListener('SIGINT', onInt); process.removeListener('SIGTERM', onTerm);
  }
  const cleaned = value => value === true || value && typeof value === 'object' && Object.entries(value).every(([key, item]) => key === 'runningBefore' || item === true || key === 'stopped' && value.runningBefore);
  report.cleanup.status = Object.entries(report.cleanup).every(([key, value]) => key !== 'errors' && cleaned(value)) ? 'PASS' : UNKNOWN;
  report.endedAt = new Date().toISOString();
  report.status = issue ? issue.kind ?? 'FAILED' : report.cleanup.status !== 'PASS' ? 'PLAY_CLEANUP_UNVERIFIED' : 'DONE';
  if (outReady) {
    report.report = path.join(out, 'report.json');
    save('report.json', JSON.stringify(report, null, 2) + '\n');
  }
  if (issue) fail(issue.kind ?? 'FAILED', issue.message, { ...issue.details, ...report });
  if (report.status !== 'DONE') fail(report.status, 'play-file ran, but its clean-up could not be verified', report);
  return report;
}

const accept = ['Allow all', 'Allow access to all', 'Always allow', 'While using the app', 'Allow', 'Accept & continue', 'Accept and continue', 'Accept',
  'Agree', 'Agree and continue', 'Use without an account', 'Stay signed out', 'Continue', 'OK', 'Got it', 'No thanks', 'Not now', 'Skip',
  '全部允许', '始终允许', '允许', '接受并继续', '同意并继续', '同意', '接受', '继续', '确定', '知道了', '以后再说', '跳过'];
const refused = /\b(?:pay(?:ment)?|purchase|buy|subscri(?:be|ption)|delete|erase|reset|uninstall|password|passcode|pin code|verification code)\b|付款|支付|购买|订阅|删除|抹掉|重置|卸载|密码|验证码/i;
export function playerPrompt(nodes, fail) {
  for (const label of accept) {
    const matches = nodes.filter(node => node.box && node.clickable && node.label.toLowerCase() === label.toLowerCase());
    if (!matches.length) continue;
    const text = nodes.map(node => node.label).filter(Boolean).join(' | ');
    if (matches.length > 1 || refused.test(text)) fail('PROMPT_REFUSED', 'the player shows a prompt that play-file must not accept', { text: text.slice(0, 300) });
    const [x0, y0, x1, y1] = matches[0].box;
    return { button: matches[0].label, text, point: [Math.floor((x0 + x1) / 2), Math.floor((y0 + y1) / 2)] };
  }
  return null;
}
