import fs from 'node:fs';
import path from 'node:path';
import { pipeline } from 'node:stream/promises';
import { shellQuote } from './device-platform.mjs';
import { need } from './dora-common.mjs';

const MiB = 2 ** 20;
// A 0.2 MiB/s single stream cannot fit the existing 60 s + 1 s/MiB budget
// above ~15 MiB. Independent sync streams hide the per-packet round trip.
export const usesParallelTransfer = bytes => bytes >= 16 * MiB;
// The slowest stream determines completion. Allow ~0.74 MiB/s aggregate
// through the private tunnel, with a ceiling that still fits a 30-minute lease.
export const androidTransferTimeoutFor = bytes => Math.min(20 * 60_000, 60_000 + Math.ceil(bytes / MiB) * 1350);
export const androidStagePattern = /^\/data\/local\/tmp\/res-dora-apk-[a-f0-9]{32}$/;
// T517 exceeded 90 s on 677 MiB (<7.6 MiB/s). Budget at 4 MiB/s with
// 2x headroom for Package Manager verification, copying and native extraction.
export const stagedPackageTimeoutFor = bytes => Math.min(10 * 60_000, 60_000 + Math.ceil(bytes / MiB) * 500);
const maxStreams = 16;
const partNames = Array.from({ length: maxStreams }, (_, i) => `part.${String(i).padStart(2, '0')}`);
const shellCommand = (...args) => ['shell', args.map(shellQuote).join(' ')];
const outputText = value => value.toString().trim();

export async function androidStageAbsent(device, dir) {
  need(androidStagePattern.test(dir), 'invalid Dora Android staging directory');
  return outputText(await device(['shell', `if [ ! -e '${dir}' ] && [ ! -L '${dir}' ]; then printf absent; fi`])) === 'absent';
}

export async function removeAndroidStage(device, dir) {
  if (await androidStageAbsent(device, dir)) return;
  await device(['shell', `test -d '${dir}' && test ! -L '${dir}'`]);
  await device(shellCommand('rm', '-f', '--', ...[...partNames, 'app.apk'].map(name => `${dir}/${name}`)));
  await device(shellCommand('rmdir', '--', dir));
  need(await androidStageAbsent(device, dir), 'Dora Android staging absence is unverified');
}

export async function transferAndroidApk({ artifact, bytes, sha256, dir, timeout, device, checkpoint, timed }) {
  need(androidStagePattern.test(dir) && usesParallelTransfer(bytes), 'invalid Dora Android staged transfer');
  const names = partNames.slice(0, Math.min(maxStreams, Math.ceil(bytes / (4 * MiB))));
  const partSize = Math.ceil(bytes / names.length);
  const local = fs.mkdtempSync(path.join(path.dirname(artifact), 'parts-'));
  try {
    await timed('split', async () => {
      for (const [i, name] of names.entries()) {
        await pipeline(fs.createReadStream(artifact, { start: i * partSize, end: Math.min(bytes, (i + 1) * partSize) - 1 }),
          fs.createWriteStream(path.join(local, name), { flags: 'wx', mode: 0o600 }));
      }
    });
    await checkpoint();
    await device(shellCommand('mkdir', '-m', '700', '--', dir));
    const parts = names.map(name => `${dir}/${name}`);
    await timed('push', async () => {
      // Settle every writer before attempting cleanup, even if one stream fails.
      const pushed = await Promise.allSettled(names.map((name, i) => device(['push', '-Z', path.join(local, name), parts[i]], timeout)));
      for (const result of pushed) if (result.status === 'rejected') throw result.reason;
    });
    await checkpoint();
    const apk = `${dir}/app.apk`;
    await timed('assembleAndHash', async () => {
      await device(['shell', `umask 077; cat ${parts.map(shellQuote).join(' ')} > ${shellQuote(apk)}`], 30_000);
      const digest = outputText(await device(shellCommand('sha256sum', apk), 30_000)).match(/^([a-f0-9]{64})\s+\//)?.[1];
      need(digest === sha256, 'Dora staged APK SHA-256 differs from the exact signed APK');
      await device(shellCommand('rm', '-f', '--', ...parts));
    });
    return apk;
  } finally {
    fs.rmSync(local, { recursive: true, force: true });
  }
}
