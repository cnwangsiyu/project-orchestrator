// Fake phone parts for play-file: a small /sdcard, its media index, Gallery,
// a browser page client and frames that say how their picture looks.
const fs = require('node:fs');
const path = require('node:path');
const { spawn, spawnSync } = require('node:child_process');
const { createHash } = require('node:crypto');

const root = process.env.RES_DIR;
const card = path.join(root, 'sdcard');
const local = file => file.replace(/^\/sdcard\//, card + '/').replace(/^\/storage\/emulated\/0\//, card + '/');
const packages = { gallery: 'com.sec.android.gallery3d', chrome: 'com.android.chrome', internet: 'com.sec.android.app.sbrowser' };

// One browser tab: loads the page and its file, then reports like the real page.
if (require.main === module) {
  const [url, mode, eventsFile] = process.argv.slice(2);
  const note = event => fs.appendFileSync(eventsFile, JSON.stringify({ event, url, at: Date.now() }) + '\n');
  const post = (name, body) => fetch(url + name, { method: 'POST', body: JSON.stringify(body) });
  (async () => {
    const html = await (await fetch(url)).text();
    if (!/<video muted playsinline /.test(html)) throw Error('page is not a muted inline player');
    const part = await fetch(url + 'file', { headers: { Range: 'bytes=0-3' } });
    note(`file ${part.status} ${Buffer.from(await part.arrayBuffer()).toString()}`);
    const bad = mode === 'broken', started = Date.now(), duration = 1.2;
    let ack = 0, seek = null;
    for (;;) {
      const played = Math.min(duration, (Date.now() - started) / 1000), ended = !bad && played >= duration;
      // Like Safari: at the end the counter is still six frames behind for a moment.
      const settled = ended && Date.now() - started > duration * 1000 + 400, frames = Math.floor(played * 30);
      const quality = { totalFrames: settled ? frames : Math.min(30, frames), droppedFrames: 2 };
      const response = await post('state', { ack, started: !bad, endedCount: Number(ended), stalls: 0, currentTime: seek ?? played, duration,
        videoWidth: 1280, videoHeight: 720, error: bad ? { code: 3, message: 'fixture decode error' } : null, quality,
        playback: settled ? { ...quality, totalAtEnded: 30 } : null, visible: true,
        presentedFrames: bad ? 0 : frames - 3, repeatedFrames: Number(!bad), frameCallbacks: frames, startGapMs: 300, largestFrameGapMs: 90, largestFrameGapAt: 0.5, displayHz: 60 });
      const command = await response.json();
      if (command.seq > ack) {
        if (command.kind === 'seek') { seek = command.at; note('seek ' + seek); }
        if (command.kind === 'close') { note('close'); await post('closed', {}); return; }
        ack = command.seq;
      }
      await new Promise(resolve => setTimeout(resolve, 40));
    }
  })().catch(error => note('gone ' + (error.cause?.code ?? error.message)));
}

module.exports = ({ tool, args, s, save, out, error }) => {
  const play = s.play;
  const events = path.join(root, 'play-events.jsonl');
  const event = value => fs.appendFileSync(events, JSON.stringify({ event: value, at: Date.now() }) + '\n');
  const openTab = (url, name) => {
    if (play.unreachable) return;
    const index = Number(url.split('/').at(-2)) - 1;
    const tab = spawn(process.execPath, [__filename, url, play.modes?.[index] ?? 'moving', events], { detached: true, stdio: 'ignore' });
    tab.unref();
    event(`open ${name} ${tab.pid}`);
  };
  // 34th byte: brightness seed of the frame. 0 is a black picture.
  const frame = () => {
    play.shots = (play.shots ?? 0) + 1;
    save();
    if (play.interruptAtShot === play.shots) fs.writeFileSync(path.join(root, 'play-shot'), String(play.shots));
    const seed = play.picture === 'black' ? 0 : play.picture === 'frozen' ? 90 : 40 + play.shots * 25 % 200;
    const header = Buffer.from('89504e470d0a1a0a0000000d49484452000000780000010e0800000000000000', 'hex');
    return Buffer.concat([header, Buffer.from([0, seed]), Buffer.from('0000000049454e44ae426082', 'hex')]);
  };
  if (tool === 'sips') {
    const png = fs.readFileSync(args[3]);
    const width = png.readUInt32BE(16), height = png.readUInt32BE(20), stride = Math.ceil(width * 3 / 4) * 4;
    const bmp = Buffer.alloc(54 + stride * height, png[33]);
    bmp.fill(0, 0, 54);
    bmp.write('BM'); bmp.writeUInt32LE(54, 10); bmp.writeInt32LE(height, 22); bmp.writeUInt16LE(24, 28);
    fs.writeFileSync(args[args.indexOf('--out') + 1], bmp);
    return true;
  }
  if (tool === 'pymobiledevice3' && args[2] === 'screenshot') { fs.writeFileSync(args.at(-1), frame()); return true; }
  if (tool === 'xcrun' && args[0] === 'devicectl') {
    const safari = 'com.apple.mobilesafari', url = 'file:///Applications/MobileSafari.app/';
    if (args[3] === 'apps' && args.some(arg => arg.includes(safari))) {
      out(JSON.stringify({ result: { apps: [{ bundleIdentifier: safari, name: 'Safari', version: '18.5', bundleVersion: '1', url }] } }));
      return true;
    }
    if (args[3] === 'processes') {
      out(JSON.stringify({ result: { runningProcesses: play.safariPid ? [{ processIdentifier: play.safariPid, executable: url + 'MobileSafari' }] : [] } }));
      return true;
    }
    if (args[3] === 'launch') {
      if (args.at(-1) !== safari) error('play-file launched another app');
      play.safariPid ||= 700; save();
      openTab(args[args.indexOf('--payload-url') + 1], 'safari');
      return true;
    }
    if (args[3] === 'terminate') {
      if (args[args.indexOf('--pid') + 1] !== String(play.safariPid)) error('play-file stopped another process');
      play.safariPid = 0; save();
      return true;
    }
    return false;
  }
  if (tool !== 'adb' || args[1] !== 'FAKEANDROID') return false;
  const [,, verb, request, extra] = args;
  if (verb === 'reverse' && request?.startsWith('tcp:')) {
    s.netroute = { ...s.netroute, reverse: [...s.netroute?.reverse ?? [], `UsbFfs ${request} ${extra}`] }; save();
    return true;
  }
  if (verb === 'push') {
    if (play.failPush === path.basename(extra)) error('fixture push failure');
    fs.copyFileSync(request, local(extra));
    return true;
  }
  if (verb === 'exec-out' && request === 'screencap') { process.stdout.write(frame()); return true; }
  if (verb !== 'shell') return false;
  if (args[4]?.startsWith('uiautomator dump')) { process.stdout.write(play.ui ?? '<hierarchy/>'); return true; }
  const words = [...request.matchAll(/'((?:[^']|'\\'')*)'/g)].map(match => match[1].replaceAll("'\\''", "'"));
  const front = play.front ?? 'com.example.launcher';
  const line = words.join(' ');
  if (line.startsWith('pm list packages -e')) {
    if (!play.missing) out('package:' + words.at(-1));
  } else if (line === 'dumpsys window' && front) {
    const prompt = play.prompt && Object.values(packages).includes(front);
    out(`WINDOW MANAGER DISPLAY CONTENTS (dumpsys window displays)\n  Display: mDisplayId=0\n  mCurrentFocus=Window{f00 u0 ${front}/${play.activity ?? '.Main'}}\n  mFocusedApp=ActivityRecord{f01 u0 ${front}/${play.activity ?? '.Main'} t1}`);
    if (prompt) return true;
  } else if (line === 'dumpsys activity activities') out(`topResumedActivity=ActivityRecord{f00 u0 ${front}/${play.activity ?? '.Main'} t1}`);
  else if (words[0] === 'dumpsys' && words[1] === 'activity') {
    const names = play.overview ? ['toolbar', 'recycler_view_item', 'recycler_view_item'] : play.prompt ? ['button'] : ['viewer_layout', 'film_strip_view_container'];
    out(names.map(name => `  android.view.View{a1b2 V.ED..... ........ 0,0-9,9 #7f0a0001 app:id/${name}}`).join('\n'));
  } else if (words[0] === 'mkdir') fs.mkdirSync(local(words[1]));
  else if (words[0] === 'sha256sum') out(createHash('sha256').update(fs.readFileSync(local(words[1]))).digest('hex') + '  ' + words[1]);
  else if (words[0] === 'sh' && words[3]?.startsWith('res-play-file-')) {
    // Run the kit's own script on the fixture card, so its path check is real.
    if (play.failRemove && words[3] === 'res-play-file-remove') { out('PRESENT'); return true; }
    const result = spawnSync('/bin/sh', ['-c', words[2].replaceAll('/sdcard/', card + '/'), ...words.slice(3).map(local)], { encoding: 'utf8' });
    process.stdout.write(result.stdout.replaceAll(card + '/', '/sdcard/'));
    process.stderr.write(result.stderr);
    process.exitCode = result.status;
  } else if (words[0] === 'content') {
    const where = words[words.indexOf('--where') + 1];
    const rows = play.media ?? [];
    const matches = row => [...where.matchAll(/_data(=| LIKE )'([^']*)'/g)].some(([, operator, value]) =>
      operator === '=' ? row.path === value : row.path.startsWith(value.slice(0, -1)));
    if (words[1] === 'call') { play.media = [...rows, { id: 300 + rows.length, path: words.at(-1) }]; save(); out('Result: Bundle[]'); }
    else if (words[1] === 'delete') { play.media = rows.filter(row => !matches(row)); save(); }
    else {
      const found = rows.filter(matches);
      out(found.length ? found.map((row, index) => `Row: ${index} _id=${row.id}, duration=1200, width=1280, height=720, orientation=0, mime_type=video/mp4`).join('\n') : 'No result found.');
    }
  } else if (words[0] === 'am' && words[1] === 'start') {
    const url = words[words.indexOf('-d') + 1];
    const component = words.includes('-n') ? words[words.indexOf('-n') + 1].split('/') : [words[words.indexOf('-p') + 1], '.CustomTab'];
    if (play.interruptAtOpen) fs.writeFileSync(path.join(root, 'play-shot'), 'open');
    play.front = component[0]; play.activity = component[1]; save();
    event('start ' + component[0] + ' ' + url.replace(/\/[a-f0-9]{32}\//, '/TOKEN/'));
    if (url.startsWith('http:')) {
      const row = (s.netroute?.reverse ?? []).map(value => value.split(' ')).find(value => url.includes(value[1].replace('tcp:', '127.0.0.1:') + '/'));
      if (!row) error('no tunnel for this port');
      openTab(url.replace(/:\d+\//, ':' + row[2].slice(4) + '/'), 'tab');
    }
    out('Status: ok');
  } else if (words[0] === 'input' && words[1] === 'tap') { event(`tap ${words[2]},${words[3]}`); play.prompt = false; delete play.ui; save(); }
  else if (words[0] === 'input' && /^KEYCODE_(?:BACK|HOME)$/.test(words[2])) {
    event(words[2]);
    if (!play.stuck) {
      // Leaving a browser window ends its tab.
      if (fs.existsSync(events)) for (const row of fs.readFileSync(events, 'utf8').trim().split('\n').map(JSON.parse)) {
        const pid = Number(/^open tab (\d+)$/.exec(row.event)?.[1]);
        if (pid) try { process.kill(pid); } catch { /* This tab already ended. */ }
      }
      play.front = 'com.example.launcher'; play.activity = '.Main'; save();
    }
  } else return false;
  return true;
};
