import '../lib/suite-direct-hint.mjs';
import '../lib/suite-entry.mjs';
import assert from 'node:assert/strict';
import { mp4Header, withPlayFixture } from './fixtures/device-kit-play-setup.mjs';

await withPlayFixture(async ({ clip, moving, broken, next, args, play, events, failure, interrupt, update, read, blocked, pass, lease }) => {
  for (const id of ['s21', 'iphone11']) lease(id);

  // Browsers: only the server's own page, through a tunnel that goes again.
  play({ missing: true });
  blocked('APP_NOT_INSTALLED', 'play-file', 's21', ...args('chrome'));
  assert.deepEqual(events(), []);
  for (const [player, bundle] of [['chrome', 'com.android.chrome'], ['internet', 'com.sec.android.app.sbrowser']]) {
    play({ modes: ['moving', 'broken'] });
    update({ netroute: { reverse: ['UsbFfs tcp:9000 tcp:9000', 'UsbFfs tcp:47683 tcp:1'] } });
    const web = pass('play-file', 's21', ...args(player, [moving, broken], next(), '--at', '0.3,0.9'));
    assert.deepEqual(web.files.map(row => row.status), ['PLAYED', 'PLAYER_ERROR']);
    assert.deepEqual([web.files[0].playedToEnd, web.files[0].totalFrames, web.files[0].totalAtEnded, web.files[0].droppedFrames, web.files[0].videoWidth], [true, 36, 30, 2, 1280]);
    assert.deepEqual([web.files[0].expectedFrames, web.files[0].framesNotSeen], [null, null], 'an unreadable header gives no expected number');
    assert.deepEqual(web.files[0].screenshots.filter(row => row.during === 'seek').map(row => [row.requestedSecond, row.videoTime]), [[0.3, 0.3], [0.9, 0.9]]);
    assert.deepEqual(web.files[1].playerError, { code: 3, message: 'fixture decode error' });
    assert.deepEqual(read().netroute.reverse, ['UsbFfs tcp:9000 tcp:9000'], 'another tunnel stays, both kit tunnels go');
    assert.deepEqual([web.cleanup.reverseRemoved, web.cleanup.serverStopped, web.cleanup.status], [true, true, 'PASS']);
    assert.deepEqual(events().filter(row => row.startsWith('start')), [1, 2].map(index => `start ${bundle} http://127.0.0.1:47683/TOKEN/${index}/`));
    assert.ok(events().includes('file 206 clip'));
  }
  play({ interruptAtShot: 1 });
  update({ netroute: {} });
  const webStopped = await interrupt('s21', ...args('internet'));
  assert.deepEqual([webStopped.cleanup.playerLeft, webStopped.cleanup.reverseRemoved, webStopped.cleanup.serverStopped], [true, true, true]);
  assert.deepEqual(read().netroute.reverse, []);

  // Safari: tabs close, and only a Safari that this run started is stopped.
  play({ modes: ['moving', 'broken'] });
  const safari = pass('play-file', 'iphone11', ...args('safari', [moving, broken], next(), '--at', '0.3'));
  assert.deepEqual(safari.files.map(row => [row.status, row.closed]), [['PLAYED', true], ['PLAYER_ERROR', true]]);
  assert.deepEqual(safari.cleanup.safari, { tabsClosed: true, stopped: true, runningBefore: false });
  assert.equal(events().filter(row => row === 'close').length, 2);
  play({ safariPid: 321 });
  const counted = pass('play-file', 'iphone11', ...args('safari', [clip('counted.mp4', mp4Header([[36, 1000]]))]));
  assert.deepEqual([counted.files[0].expectedFrames, counted.files[0].presentedFrames, counted.files[0].framesNotSeen, counted.files[0].droppedFrames], [36, 33, 4, 2]);
  assert.deepEqual(counted.cleanup.safari, { tabsClosed: true, stopped: false, runningBefore: true });
  assert.equal(read().play.safariPid, 321);
  play({ interruptAtShot: 1 });
  const safariStopped = await interrupt('iphone11', ...args('safari'));
  assert.deepEqual([safariStopped.cleanup.safari, safariStopped.cleanup.serverStopped], [{ tabsClosed: true, stopped: true, runningBefore: false }, true]);
  play({ unreachable: true });
  const unreachable = failure(blocked('PAGE_NOT_OPENED', 'play-file', 'iphone11', ...args('safari', [moving, broken])));
  assert.match(unreachable.files[0].message, /no request from the phone reached this Mac.*Wi-Fi/);
  assert.equal(unreachable.files[0].details.connections, 0);
  assert.equal(unreachable.files.length, 1, 'no further dead tab is opened');
  assert.equal(unreachable.cleanup.safari.tabsClosed, false);
  update({ rebootLocked: true });
  blocked('SCREEN_LOCKED', 'play-file', 'iphone11', ...args('safari'));
});
console.log('device-kit play-file browser scenarios passed');
