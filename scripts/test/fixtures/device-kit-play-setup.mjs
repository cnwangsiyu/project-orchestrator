// Shared set-up of the play-file suites: test clips, a fake /sdcard and an interrupt helper.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { setTimeout as delay } from 'node:timers/promises';
import { withDeviceFixture } from './device-kit.mjs';

export const uuid = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa';
const box = (type, ...parts) => {
  const body = Buffer.concat(parts), head = Buffer.alloc(8);
  head.writeUInt32BE(body.length + 8); head.write(type, 4, 'latin1');
  return Buffer.concat([head, body]);
};
const words = (...values) => { const bytes = Buffer.alloc(values.length * 4); values.forEach((value, index) => bytes.writeUInt32BE(value, index * 4)); return bytes; };
const track = (kind, runs) => box('trak', box('mdia', box('mdhd', words(0, 0, 0, 30000, 0, 0)), box('hdlr', words(0, 0), Buffer.from(kind)),
  box('minf', box('stbl', box('stts', words(0, runs.length, ...runs.flat()))))));
// An MP4 header without media: one sound track and the given video tracks.
export const mp4Header = (...videos) => Buffer.concat([box('ftyp', Buffer.from('isom')), box('free'),
  box('moov', track('soun', [[99, 1024]]), ...videos.map(runs => track('vide', runs)))]);
export const withPlayFixture = action => withDeviceFixture(async kit => {
  const { dir, env, context, res, update, read, calls } = kit;
  const media = path.join(dir, 'media'), card = path.join(dir, 'sdcard/Movies');
  fs.mkdirSync(media); fs.mkdirSync(card, { recursive: true });
  const clip = (name, bytes = 'clip') => { const file = path.join(media, name); fs.writeFileSync(file, bytes); return file; };
  const moving = clip('moving clip (1).mp4'), broken = clip('broken.mov');
  let count = 0;
  const next = () => path.join(dir, `play-${++count}`);
  const args = (player, files = [moving], out = next(), ...more) => ['--player', player, ...files.flatMap(file => ['--file', file]), '--out', out, ...more];
  const play = (fields = {}) => { fs.rmSync(path.join(dir, 'play-events.jsonl'), { force: true }); update({ awake: true, locked: false, volume: 7, play: fields }); };
  const events = () => fs.existsSync(path.join(dir, 'play-events.jsonl'))
    ? fs.readFileSync(path.join(dir, 'play-events.jsonl'), 'utf8').trim().split('\n').map(row => JSON.parse(row).event) : [];
  const failure = got => JSON.parse(got.stdout).details;
  const folders = () => fs.readdirSync(card).filter(name => name.startsWith('res-play-file-'));
  const cleanCard = report => {
    assert.deepEqual(folders(), []);
    assert.ok(!(read().play.media ?? []).some(row => row.path.includes('res-play-file-')));
    assert.deepEqual(report.cleanup.deviceFiles, { folderRemoved: true, indexRemoved: true });
  };
  const run = (id, ...argv) => {
    const child = spawn(res, ['device', 'play-file', id, ...context, ...argv], { cwd: dir, env, stdio: ['ignore', 'pipe', 'pipe'] });
    child.finished = new Promise(resolve => {
      let stdout = '', stderr = '';
      child.stdout.on('data', bytes => { stdout += bytes; }); child.stderr.on('data', bytes => { stderr += bytes; });
      child.on('close', status => resolve({ status, stdout, stderr }));
    });
    return child;
  };
  // Starts a run, acts at its first screenshot and returns the failure receipt.
  const stopAtShot = async (kind, act, id, ...argv) => {
    const shot = path.join(dir, 'play-shot');
    fs.rmSync(shot, { force: true });
    const child = run(id, ...argv);
    for (const end = Date.now() + 40_000; !fs.existsSync(shot);) {
      assert.ok(child.exitCode === null && Date.now() < end, 'play-file did not reach the interrupt point');
      await delay(20);
    }
    await act(child);
    const got = await child.finished;
    assert.notEqual(got.status, 0);
    assert.equal(JSON.parse(got.stdout).status, kind, got.stderr);
    return JSON.parse(got.stdout).details;
  };
  // A second Ctrl-C arrives while the clean-up is already running.
  const interrupt = (...argv) => stopAtShot('CANCELLED', async child => { child.kill('SIGINT'); await delay(150); child.kill('SIGINT'); }, ...argv);
  const phoneCalls = () => calls().filter(row => !(row.tool === 'adb' && row.args[0] === 'start-server')).length;
  return action({ ...kit, media, card, clip, moving, broken, next, args, play, events, failure, folders, cleanCard, interrupt, stopAtShot, phoneCalls });
});
