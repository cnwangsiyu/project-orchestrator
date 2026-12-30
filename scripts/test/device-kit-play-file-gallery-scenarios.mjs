import '../lib/suite-direct-hint.mjs';
import '../lib/suite-entry.mjs';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { uuid, withPlayFixture } from './fixtures/device-kit-play-setup.mjs';

await withPlayFixture(async ({ dir, card, moving, broken, next, args, play, events, failure, folders, cleanCard, interrupt, stopAtShot, read, calls, blocked, pass, lease }) => {
  lease('s21');

  // Gallery: the kit's folder and index rows go, everything else stays.
  const lookalike = path.join(card, 'res-play-file-mine'); fs.mkdirSync(lookalike);
  fs.writeFileSync(path.join(card, 'holiday.mp4'), 'user file');
  const abandoned = path.join(card, 'res-play-file-' + uuid); fs.mkdirSync(abandoned); fs.writeFileSync(path.join(abandoned, '01-old.mp4'), 'old');
  const userRow = { id: 7, path: '/storage/emulated/0/Movies/holiday.mp4' };
  play({ media: [userRow, { id: 8, path: `/storage/emulated/0/Movies/res-play-file-${uuid}/01-old.mp4` }] });
  const from = calls().length, out = next();
  const gallery = pass('play-file', 's21', ...args('gallery', [moving, broken], out, '--at', '0.5'));
  assert.equal(gallery.status, 'DONE');
  assert.deepEqual(gallery.files.map(row => [row.name, row.status, row.opened, row.picture, row.closed]),
    [['01-moving-clip-1.mp4', 'PLAYED', true, 'changing', true], ['02-broken.mov', 'PLAYED', true, 'changing', true]]);
  assert.deepEqual(gallery.volume, { before: 7, value: 0 });
  assert.equal(gallery.recovered[0].folderRemoved, true);
  assert.ok(gallery.files[0].screenshots.some(row => row.requestedSecond === 0.5));
  for (const row of gallery.files.flatMap(file => file.screenshots)) assert.equal(fs.statSync(row.path).mode & 0o777, 0o600);
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(out, 'report.json'))).files.length, 2);
  assert.deepEqual(folders(), ['res-play-file-mine'], 'only this kit\'s own folders are removed');
  assert.equal(fs.readFileSync(path.join(card, 'holiday.mp4'), 'utf8'), 'user file');
  assert.deepEqual(read().play.media, [userRow]);
  const native = calls().slice(from).map(row => row.args.slice(2).join(' '));
  assert.ok(native.findIndex(line => line.includes("'--set' '0'")) < native.findIndex(line => line.startsWith('push')), 'volume 0 comes before the first file');
  assert.ok(!native.some(line => /force-stop|pm' 'clear|uninstall|reboot|install /.test(line)));
  assert.ok(events().filter(row => row.startsWith('start')).every(row => /^start com\.sec\.android\.gallery3d content:\/\/media\/external\/video\/media\/\d+$/.test(row)));
  fs.rmdirSync(lookalike);

  // A frozen or black picture is named; an overview is never captured.
  play({ picture: 'frozen' });
  assert.equal(pass('play-file', 's21', ...args('gallery')).files[0].status, 'PICTURE_FROZEN');
  play({ picture: 'black' });
  assert.equal(pass('play-file', 's21', ...args('gallery')).files[0].status, 'PICTURE_BLACK');
  play({ overview: true });
  const overview = pass('play-file', 's21', ...args('gallery'));
  assert.equal(overview.files[0].status, 'WRONG_PAGE');
  assert.equal(read().play.shots, undefined, 'no screenshot of another Gallery page');
  cleanCard(overview);

  // First-start prompts: accepted and logged, except for the refused kinds.
  const prompt = (text, label) => `<hierarchy rotation="0"><node package="com.sec.android.gallery3d" text="${text}" bounds="[0,0][400,90]"><node package="com.sec.android.gallery3d" text="${label}" clickable="true" enabled="true" bounds="[100,200][300,240]"/></node></hierarchy>`;
  play({ prompt: true, ui: prompt('Welcome to Gallery', 'Continue') });
  const accepted = pass('play-file', 's21', ...args('gallery'));
  assert.equal(accepted.files[0].status, 'PLAYED');
  assert.deepEqual(accepted.prompts.map(row => row.button), ['Continue']);
  assert.ok(events().includes('tap 200,220'));
  assert.match(fs.readFileSync(path.join(dir, 'log.tsv'), 'utf8'), /action=play-file .*prompt button="Continue"/);
  play({ prompt: true, ui: prompt('Buy more storage', 'Continue') });
  assert.equal(pass('play-file', 's21', ...args('gallery')).files[0].status, 'PROMPT_REFUSED');
  assert.ok(!events().some(row => row.startsWith('tap')));

  // A failure or an interrupt in the middle still removes the copied files.
  play({ failPush: '02-broken.mov' });
  const pushFailed = failure(blocked('PUSH_FAILED', 'play-file', 's21', ...args('gallery', [moving, broken])));
  assert.match(pushFailed.deviceFolder, /res-play-file-/);
  cleanCard(pushFailed);
  play({ interruptAtShot: 1 });
  const stopped = await interrupt('s21', ...args('gallery'));
  cleanCard(stopped);
  assert.equal(stopped.cleanup.playerLeft, true);
  assert.equal(read().play.front, 'com.example.launcher');

  // Another holder asks for the phone: playback stops, the clean-up does not.
  play({ interruptAtShot: 1 });
  const hold = path.join(dir, 'locks', 's21.d'), started = Math.floor(Date.now() / 1000);
  lease('s21', { start: started });
  fs.writeFileSync(path.join(hold, 'priority'), 'low');
  const notice = JSON.stringify({ by: 'device-kit-fixture', pid: String(process.pid), start: String(started), waiter: 'normal-waiter' });
  const preempted = await stopAtShot('PREEMPTED', () => fs.writeFileSync(path.join(hold, 'preempt.json'), notice), 's21', ...args('gallery'));
  cleanCard(preempted);
  assert.equal(preempted.cleanup.status, 'PASS');
  for (const name of ['preempt.json', 'priority']) fs.rmSync(path.join(hold, name));

  // An unproven clean-up fails the command, and the next run repairs it.
  play({ failRemove: true });
  const dirty = failure(blocked('PLAY_CLEANUP_UNVERIFIED', 'play-file', 's21', ...args('gallery')));
  assert.equal(dirty.cleanup.deviceFiles.folderRemoved, false);
  assert.equal(folders().length, 1);
  play();
  const repaired = pass('play-file', 's21', ...args('gallery'));
  assert.equal(repaired.recovered.length, 1);
  cleanCard(repaired);
});
console.log('device-kit play-file gallery scenarios passed');
