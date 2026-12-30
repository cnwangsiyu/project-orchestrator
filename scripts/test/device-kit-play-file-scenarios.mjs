import '../lib/suite-direct-hint.mjs';
import '../lib/suite-entry.mjs';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { setTimeout as delay } from 'node:timers/promises';
import { mp4Header, uuid, withPlayFixture } from './fixtures/device-kit-play-setup.mjs';
import { expectedVideoFrames } from '../res/device-play-frames.mjs';
import { frameReport, lanAddress, pictureVerdict, playFolder, playerPrompt } from '../res/device-play-file.mjs';
import { startPlayServer } from '../res/device-play-page.mjs';

const refuse = (kind, message) => { throw Object.assign(Error(message), { kind }); };
assert.equal(playFolder('/sdcard/Movies/res-play-file-' + uuid), '/sdcard/Movies/res-play-file-' + uuid);
for (const bad of ['/sdcard/Movies', '/sdcard/Movies/res-play-file-', '/sdcard/Movies/res-play-file-*', '/sdcard/DCIM/res-play-file-' + uuid,
  `/sdcard/Movies/res-play-file-${uuid}/..`, `/sdcard/Movies/res-play-file-${uuid} /sdcard/DCIM`]) assert.throws(() => playFolder(bad), /refused/);
assert.equal(lanAddress({ lo0: [{ family: 'IPv4', internal: true, address: '127.0.0.1' }], utun8: [{ family: 'IPv4', address: '10.255.0.1' }],
  en8: [{ family: 'IPv4', address: '169.254.1.2' }], en1: [{ family: 'IPv6', address: 'fe80::1' }, { family: 'IPv4', address: '10.0.0.7' }] }), '10.0.0.7');
assert.equal(lanAddress({ en8: [{ family: 'IPv4', address: '169.254.1.2' }] }), undefined);
const grid = (value, litPercent = 100) => ({ size: 12, litPercent, cells: Array.from({ length: 144 }, () => [value, value, value]) });
assert.equal(pictureVerdict([grid(10), grid(90)]).picture, 'changing');
assert.equal(pictureVerdict([grid(90), grid(90)]).picture, 'frozen');
assert.equal(pictureVerdict([grid(0, 0), grid(0, 0)]).picture, 'black');
assert.equal(pictureVerdict([grid(90)]).picture, 'UNVERIFIED');
const button = grid(90); button.cells[5 * 12 + 5] = [0, 0, 0]; button.cells[6 * 12 + 6] = [0, 0, 0];
assert.equal(pictureVerdict([grid(90), button]).picture, 'frozen', 'a play button in the centre is not motion');
const node = (label, box = [0, 0, 100, 40]) => ({ label, clickable: true, box });
assert.equal(playerPrompt([node('Deny'), node('Allow'), node('Allow all')], refuse).button, 'Allow all');
assert.equal(playerPrompt([node('Share')], refuse), null);
for (const text of ['Buy storage', 'Delete all items?', 'Enter your password']) assert.throws(() => playerPrompt([node('OK'), { label: text }], refuse), { kind: 'PROMPT_REFUSED' });

// Frames that nobody saw are named as such, only after a full playback.
const report = (state, expected = { frames: 281, frameRate: 30 }, ended = true) => frameReport(state, expected, ended);
assert.deepEqual([report({ presentedFrames: 234, playback: { totalFrames: 234, droppedFrames: 0 } }).framesNotSeen, report({ presentedFrames: 240, repeatedFrames: 1 }).framesNotSeen,
  report({ presentedFrames: 282, repeatedFrames: 1 }).framesNotSeen], [47, 42, 0]);
for (const unknown of [report({ presentedFrames: null }), report({ presentedFrames: 9 }, null), report({ presentedFrames: 9 }, undefined, false)]) assert.equal(unknown.framesNotSeen, null);

// Runs the page's own script with a video whose counter lags at the end.
async function pageCounts(html) {
  const posts = [], listeners = {}, frames = [], raf = [];
  let total = 0, now = 0;
  const video = { dataset: {}, videoWidth: 1, videoHeight: 1, currentTime: 0, duration: 1, paused: true, ended: false,
    addEventListener: (name, act) => { listeners[name] = act; }, requestVideoFrameCallback: act => frames.push(act),
    getVideoPlaybackQuality: () => ({ totalVideoFrames: total, droppedVideoFrames: 0 }), pause() {}, play: async () => { video.playing = true; } };
  const show = (gap, mediaTime, presentedFrames) => { now += gap; for (const act of frames.splice(0)) act(now, { mediaTime, presentedFrames }); };
  const timers = [];
  const context = vm.createContext({ document: { querySelector: () => video, visibilityState: 'visible' }, addEventListener() {}, navigator: {}, URL,
    requestAnimationFrame: act => raf.push(act), setTimeout: (act, ms) => { const timer = setTimeout(act, ms); timers.push(timer); return timer; },
    fetch: async (_name, options) => { posts.push(JSON.parse(options.body)); return { json: async () => context.command ?? {} }; } });
  vm.runInContext(/<script nonce="\w+">([\s\S]*)<\/script>/.exec(html)[1], context);
  show(0, 0, 1);
  for (let at = 0; at <= 520; at += 20) { for (const act of raf.splice(0)) act(at); }
  while (!video.playing) await delay(5);
  listeners.playing();
  show(900, 0, 2); show(400, 0.033, 3); show(33, 0.066, 4); show(120, 0.1, 5);
  total = 2;
  listeners.ended();
  show(33, 0.133, 6);
  await delay(300);
  total = 5;
  while (!posts.at(-1)?.playback) await delay(20);
  context.command = { seq: 1, kind: 'seek', at: 0.5 };
  show(5000, 0.5, 7);
  await delay(250);
  timers.forEach(clearTimeout);
  return posts.at(-1);
}

await withPlayFixture(async ({ media, clip, moving, next, args, play, phoneCalls, blocked, lease }) => {
  // Refusals reach no phone: no lease, wrong phone, wrong player, bad files.
  play();
  const before = phoneCalls();
  blocked('LEASE_REQUIRED', 'play-file', 's21', ...args('gallery'));
  for (const id of ['s21', 'iphone11', 'iphone8']) lease(id);
  blocked('DEVICE_UNSUPPORTED', 'play-file', 'iphone8', ...args('safari'));
  blocked('DEVICE_UNSUPPORTED', 'play-file', 'iphone11', ...args('gallery'));
  blocked('DEVICE_UNSUPPORTED', 'play-file', 's21', ...args('safari'));
  blocked('DEVICE_FORBIDDEN', 'play-file', 'iphone15pm', ...args('safari'));
  blocked('USAGE', 'play-file', 's21', ...args('youtube'));
  blocked('USAGE', 'play-file', 's21', ...args('gallery', [moving], next(), '--seconds', '181'));
  blocked('USAGE', 'play-file', 's21', ...args('gallery', [moving], next(), '--at', '3,x'));
  blocked('USAGE', 'play-file', 's21', '--player', 'gallery', '--out', next());
  blocked('USAGE', 'play-file', 's21', ...args('gallery', Array(13).fill(moving)));
  blocked('EVIDENCE_PATH', 'play-file', 's21', ...args('gallery', [moving], media));
  blocked('EVIDENCE_PATH', 'play-file', 's21', ...args('gallery', [moving], '/tmp/res-play-file-outside'));
  const link = path.join(media, 'link.mp4'); fs.symlinkSync(moving, link);
  fs.mkdirSync(path.join(media, 'folder.mp4'));
  const large = clip('large.mp4'); fs.truncateSync(large, 513 * 1024 * 1024);
  for (const bad of [link, path.join(media, 'folder.mp4'), path.join(media, 'absent.mp4'), clip('page.html'), clip('empty.mp4', ''), large, 'moving.mp4']) {
    blocked('PLAY_FILE_REFUSED', 'play-file', 's21', ...args('gallery', [moving, bad]));
  }
  assert.equal(phoneCalls(), before, 'a refused request sent a command to a phone');
  lease('s21', { until: '+2m' });
  blocked('LEASE_EXPIRED', 'play-file', 's21', ...args('gallery'));
  lease('s21');

  // The server answers only below its random path and to its first client.
  const headers = [[mp4Header([[200, 1000], [81, 1000]]), { frames: 281, frameRate: 30 }], [mp4Header([[10, 1000]], [[10, 1000]]), null], [mp4Header(), null],
    [mp4Header([[281, 1000]]).subarray(0, -9), null], [mp4Header([[0, 0]]), null], ['clip', null]];
  for (const [bytes, expected] of headers) {
    const file = fs.openSync(clip('header.mp4', bytes), 'r');
    assert.deepEqual(expectedVideoFrames(file, fs.fstatSync(file).size), expected);
    fs.closeSync(file);
  }

  const fd = fs.openSync(moving, 'r');
  const server = await startPlayServer([{ fd, size: 4, mime: 'video/mp4' }], { address: '127.0.0.1', origin: port => `http://127.0.0.1:${port}` });
  const url = server.url(0);
  assert.ok(server.owns(url) && !server.owns(url + 'file') && !server.owns('https://example.com/'));
  for (const wrong of [new URL('/', url), new URL('/' + '0'.repeat(32) + '/1/', url), url.replace(/1\/$/, '2/'), url + '../../etc/passwd', url + 'other']) {
    assert.equal((await fetch(wrong)).status, 404, String(wrong));
  }
  assert.equal(await (await fetch(url + 'file', { headers: { Range: 'bytes=-2' } })).text(), 'ip');
  assert.equal((await fetch(url + 'file', { headers: { Range: 'bytes=9-' } })).status, 416);
  assert.equal(await (await fetch(url + 'file')).text(), 'clip', 'a finished request must not close the shared descriptor');
  const counted = await pageCounts((await (await fetch(url)).text()).replace('data-blob="1"', ''));
  assert.deepEqual(counted.playback, { totalFrames: 5, droppedFrames: 0, totalAtEnded: 2 }, 'the counter is read after it settled');
  assert.deepEqual([counted.presentedFrames, counted.repeatedFrames, counted.startGapMs, counted.largestFrameGapMs, counted.largestFrameGapAt, counted.displayHz],
    [6, 1, 400, 120, 0.066, 50], 'neither the start nor a seek counts as a hitch');
  assert.equal(await server.close(), true);
  fs.closeSync(fd);
});
console.log('device-kit play-file refusal scenarios passed');
