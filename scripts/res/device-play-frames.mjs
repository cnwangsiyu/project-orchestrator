import fs from 'node:fs';

const headerLimit = 64 * 1024 * 1024;

// Direct child boxes of an ISO media container, as [type, start, end].
function* boxes(buffer, start, end) {
  for (let at = start; at + 8 <= end;) {
    let size = buffer.readUInt32BE(at), header = 8;
    if (size === 1) { if (at + 16 > end) return; size = Number(buffer.readBigUInt64BE(at + 8)); header = 16; }
    else if (size === 0) size = end - at;
    if (!Number.isSafeInteger(size) || size < header || at + size > end) return;
    yield [buffer.toString('latin1', at + 4, at + 8), at + header, at + size];
    at += size;
  }
}

function readMoov(fd, fileSize) {
  const head = Buffer.alloc(16);
  for (let at = 0; at + 8 <= fileSize;) {
    if (fs.readSync(fd, head, 0, 16, at) < 8) return null;
    let size = head.readUInt32BE(0);
    if (size === 1) size = Number(head.readBigUInt64BE(8));
    else if (size === 0) size = fileSize - at;
    if (!Number.isSafeInteger(size) || size < 8 || at + size > fileSize) return null;
    if (head.toString('latin1', 4, 8) === 'moov') {
      if (size > headerLimit) return null;
      const moov = Buffer.alloc(size);
      return fs.readSync(fd, moov, 0, size, at) === size ? moov : null;
    }
    at += size;
  }
  return null;
}

// The number of video samples that the file's own index lists. Null when the
// header is damaged, fragmented or has other than one video track.
export function expectedVideoFrames(fd, fileSize) {
  try {
    const moov = readMoov(fd, fileSize);
    if (!moov) return null;
    const child = (range, type) => range && [...boxes(moov, range[1], range[2])].find(box => box[0] === type);
    const root = child(['', 0, moov.length], 'moov');
    const videos = [...boxes(moov, root[1], root[2])].filter(box => box[0] === 'trak').map(trak => child(trak, 'mdia'))
      .filter(mdia => { const handler = child(mdia, 'hdlr'); return handler && moov.toString('latin1', handler[1] + 8, handler[1] + 12) === 'vide'; });
    if (videos.length !== 1) return null;
    const [mdia] = videos, header = child(mdia, 'mdhd'), stbl = child(child(mdia, 'minf'), 'stbl');
    const times = child(stbl, 'stts');
    let frames = 0, ticks = 0;
    for (let entry = 0; entry < moov.readUInt32BE(times[1] + 4); entry++) {
      const at = times[1] + 8 + entry * 8, count = moov.readUInt32BE(at);
      frames += count; ticks += count * moov.readUInt32BE(at + 4);
    }
    const scale = moov.readUInt32BE(header[1] + (moov[header[1]] === 1 ? 20 : 12));
    return frames && ticks && scale ? { frames, frameRate: Math.round(1000 * frames * scale / ticks) / 1000 } : null;
  } catch { return null; }
}
