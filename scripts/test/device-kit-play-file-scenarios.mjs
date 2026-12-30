import '../lib/suite-direct-hint.mjs';
import '../lib/suite-entry.mjs';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { uuid, withPlayFixture } from './fixtures/device-kit-play-setup.mjs';
import { lanAddress, pictureVerdict, playFolder, playerPrompt } from '../res/device-play-file.mjs';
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
  assert.equal(await server.close(), true);
  fs.closeSync(fd);
});
console.log('device-kit play-file refusal scenarios passed');
