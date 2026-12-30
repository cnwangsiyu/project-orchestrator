import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import { Readable } from 'node:stream';
import { promisify } from 'node:util';
import { setTimeout as delay } from 'node:timers/promises';

// Below this size the page loads the whole file first, so a slow link cannot
// look like a playback stall. Larger files stream with range requests.
const blobLimit = 100 * 1024 * 1024;
const stateLimit = 16 * 1024;
const read = promisify(fs.read);

const pageScript = `
const v = document.querySelector('video');
const s = { ack: 0, started: false, endedCount: 0, stalls: 0, playError: null, loadError: null, playback: null, displayHz: null };
// Frames of the first normal playback only: never a seek.
const seen = { presentedFrames: 0, repeatedFrames: 0, frameCallbacks: 0, startGapMs: null, largestFrameGapMs: null, largestFrameGapAt: null };
let lastFrame, lastTime, firstTime, counting = true;
const onFrame = (now, frame) => {
  if (!counting) return;
  seen.presentedFrames = frame.presentedFrames;
  seen.frameCallbacks++;
  // Safari shows the first frame once when it loads and again when it plays.
  if (frame.mediaTime === lastTime) seen.repeatedFrames++;
  const gap = Math.round(now - lastFrame);
  firstTime ??= frame.mediaTime;
  // The pause before the second frame is the start of playback, not a hitch.
  if (lastTime === firstTime && gap >= 0) seen.startGapMs = Math.max(seen.startGapMs ?? 0, gap);
  else if (gap > (seen.largestFrameGapMs ?? 0)) { seen.largestFrameGapMs = gap; seen.largestFrameGapAt = lastTime; }
  lastFrame = now;
  lastTime = frame.mediaTime;
  v.requestVideoFrameCallback(onFrame);
};
if (v.requestVideoFrameCallback) v.requestVideoFrameCallback(onFrame); else Object.assign(seen, { presentedFrames: null, frameCallbacks: null });
// iOS low-power mode halves this rate.
const displayRate = () => new Promise(done => {
  let first, count = 0;
  const step = now => { first ??= now; if (now - first < 500) { count++; requestAnimationFrame(step); } else done(Math.round(1000 * count / (now - first))); };
  requestAnimationFrame(step);
  setTimeout(() => done(null), 2000);
});
const quality = () => { const q = v.getVideoPlaybackQuality?.(); return q ? { totalFrames: q.totalVideoFrames, droppedFrames: q.droppedVideoFrames } : null; };
const snap = () => ({ ...s, ...seen, currentTime: v.currentTime, duration: Number.isFinite(v.duration) ? v.duration : null,
  videoWidth: v.videoWidth, videoHeight: v.videoHeight, readyState: v.readyState, paused: v.paused, ended: v.ended,
  error: v.error && { code: v.error.code, message: String(v.error.message || '').slice(0, 300) },
  quality: quality(), visible: document.visibilityState === 'visible' });
const play = () => v.play().catch(e => { s.playError = String(e).slice(0, 300); });
v.addEventListener('playing', () => { s.started = true; });
v.addEventListener('waiting', () => { if (s.started && !v.seeking) s.stalls++; });
v.addEventListener('ended', () => { s.endedCount++;
  if (s.playback) return;
  // The last frame can reach the screen after the event.
  const atEnd = quality();
  setTimeout(() => { counting = false; s.playback = { ...quality(), totalAtEnded: atEnd?.totalFrames ?? null }; }, 600);
});
const shown = () => new Promise(done => {
  const settle = () => requestAnimationFrame(() => requestAnimationFrame(done));
  if (v.requestVideoFrameCallback) v.requestVideoFrameCallback(settle);
  setTimeout(settle, 1500);
});
let busy = false;
async function obey(c) {
  if (!c || !(c.seq > s.ack) || busy) return;
  busy = true;
  try {
    if (c.kind === 'seek') {
      counting = false;
      v.pause();
      const frame = shown();
      const seeked = new Promise(done => { v.addEventListener('seeked', done, { once: true }); setTimeout(done, 5000); });
      v.currentTime = Math.min(c.at, Math.max(0, (v.duration || 0) - 0.05));
      await seeked; await frame;
    } else if (c.kind === 'close') { s.ack = c.seq; await post(); window.close(); return; }
    s.ack = c.seq;
  } finally { busy = false; }
}
const post = async () => { const r = await fetch('state', { method: 'POST', body: JSON.stringify(snap()) }); return r.json(); };
addEventListener('pagehide', () => navigator.sendBeacon('closed'));
(async () => {
  for (;;) { try { void obey(await post()); } catch { /* The kit stopped its server. */ } await new Promise(r => setTimeout(r, 200)); }
})();
(async () => {
  try {
    if (v.dataset.blob) {
      const r = await fetch('file');
      if (!r.ok) throw Error('HTTP ' + r.status);
      v.src = URL.createObjectURL(await r.blob());
    } else v.src = 'file';
    s.displayHz = await displayRate();
    // The first frame already shows while the page waits; start gaps with playback.
    lastFrame = undefined;
    await play();
  } catch (e) { s.loadError = String(e).slice(0, 300); }
})();
`;

const pageHtml = (nonce, blob) => `<!doctype html><html><head><meta charset="utf-8"><title>res play-file</title>
<meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover"><link rel="icon" href="data:,">
<style nonce="${nonce}">html,body{margin:0;height:100%;background:#000;overflow:hidden}video{position:fixed;inset:0;width:100%;height:100%;object-fit:contain;background:#000}</style>
</head><body><video muted playsinline preload="auto" ${blob ? 'data-blob="1"' : ''}></video><script nonce="${nonce}">${pageScript}</script></body></html>`;

async function* readChunks(fd, start, end) {
  for (let at = start; at <= end;) {
    const chunk = Buffer.alloc(Math.min(256 * 1024, end - at + 1));
    const { bytesRead } = await read(fd, chunk, 0, chunk.length, at);
    if (!bytesRead) throw Error('file became shorter');
    yield chunk.subarray(0, bytesRead);
    at += bytesRead;
  }
}

function sendFile(file, request, response) {
  const range = /^bytes=(\d*)-(\d*)$/.exec(request.headers.range ?? '');
  let start = 0, end = file.size - 1;
  if (range && (range[1] || range[2])) {
    if (range[1]) { start = Number(range[1]); if (range[2]) end = Math.min(end, Number(range[2])); }
    else start = Math.max(0, file.size - Number(range[2]));
    if (start > end) { response.writeHead(416, { 'Content-Range': `bytes */${file.size}` }); response.end(); return; }
    response.statusCode = 206;
    response.setHeader('Content-Range', `bytes ${start}-${end}/${file.size}`);
  }
  response.setHeader('Content-Type', file.mime);
  response.setHeader('Accept-Ranges', 'bytes');
  response.setHeader('Content-Length', end - start + 1);
  if (request.method === 'HEAD') { response.end(); return; }
  // Read the descriptor opened at validation time, never the path again. A
  // file stream would close that shared descriptor when one request ends.
  const stream = Readable.from(readChunks(file.fd, start, end), { objectMode: false });
  stream.on('error', () => response.destroy());
  response.on('close', () => stream.destroy());
  stream.pipe(response);
}

// Serves exactly the opened files below one random path, to one client address.
// `address` is where it listens; `origin` is how the phone reaches that socket.
export async function startPlayServer(files, { address, origin }) {
  const token = randomBytes(16).toString('hex');
  const pages = files.map(file => ({ file, state: null, stateAt: 0, opened: false, closed: false, command: null }));
  let client, connections = 0;
  const server = http.createServer((request, response) => {
    response.setHeader('Cache-Control', 'no-store');
    response.setHeader('X-Content-Type-Options', 'nosniff');
    response.setHeader('Referrer-Policy', 'no-referrer');
    const refuse = code => { response.statusCode = code; response.end(); };
    const match = /^\/([a-f0-9]{32})\/(\d{1,2})\/(state|closed|file)?$/.exec(request.url);
    const page = match?.[1] === token && pages[Number(match[2]) - 1];
    if (!page) return refuse(404);
    client ??= request.socket.remoteAddress;
    if (request.socket.remoteAddress !== client) return refuse(403);
    const action = match[3];
    if (action === 'state' || action === 'closed') {
      if (request.method !== 'POST') return refuse(405);
      let body = '';
      request.on('data', chunk => { body += chunk; if (body.length > stateLimit) request.destroy(); });
      request.on('end', () => {
        if (action === 'closed') { page.closed = true; return refuse(204); }
        try { page.state = JSON.parse(body); } catch { return refuse(400); }
        page.stateAt = Date.now();
        page.closed = false;
        response.setHeader('Content-Type', 'application/json');
        response.end(JSON.stringify(page.command ?? {}));
      });
      return;
    }
    if (!['GET', 'HEAD'].includes(request.method)) return refuse(405);
    if (action === 'file') return sendFile(page.file, request, response);
    page.opened = true;
    const nonce = randomBytes(12).toString('hex');
    response.setHeader('Content-Type', 'text/html; charset=utf-8');
    response.setHeader('Content-Security-Policy',
      `default-src 'none'; script-src 'nonce-${nonce}'; style-src 'nonce-${nonce}'; media-src 'self' blob:; connect-src 'self'; img-src data:`);
    response.end(request.method === 'HEAD' ? '' : pageHtml(nonce, page.file.size <= blobLimit));
  });
  server.on('connection', () => { connections++; });
  await new Promise((resolve, reject) => { server.once('error', reject); server.listen(0, address, resolve); });
  const port = server.address().port;
  const base = origin(port);
  let seq = 0;
  return {
    address,
    port,
    pages,
    // Zero means that the phone never reached this Mac at all.
    connections: () => connections,
    url: index => `${base}/${token}/${index + 1}/`,
    // The launch path accepts only a URL that this running server owns.
    owns: url => pages.some((_page, index) => url === `${base}/${token}/${index + 1}/`),
    order(page, kind, fields = {}) { page.command = { seq: ++seq, kind, ...fields }; return seq; },
    async close() {
      server.closeAllConnections();
      await Promise.race([new Promise(resolve => server.close(resolve)), delay(2000)]);
      return !server.listening;
    },
  };
}

export const playMime = file => path.extname(file).toLowerCase() === '.mov' ? 'video/quicktime' : 'video/mp4';
