import fs from 'node:fs';
import path from 'node:path';
import { artifact, commandOutput, fail, outputPath, removeRemote, requireTime } from './device-observe-common.mjs';

const timeout = 360_000;
const reportPath = /^(?:\/bugreports|\/data\/user_de\/0\/com\.android\.shell\/files\/bugreports|\/data\/data\/com\.android\.shell\/files\/bugreports)\/[A-Za-z0-9_.-]+\.zip$/;

export async function bugreport(opts, { id, adb, checkLease }) {
  if (id !== 's21') fail('UNSUPPORTED', `bugreport is unsupported on ${id}`);
  const out = outputPath(opts.out, ['.zip']);
  requireTime(checkLease, timeout + 45_000);
  const started = Date.now();
  const result = await adb(['shell', 'bugreportz'], { timeout });
  const remote = /^OK:(\/[^\r\n]+)\r?$/m.exec(result.stdout.toString())?.[1];
  if (!reportPath.test(remote ?? '')) {
    fail(result.timedOut ? 'TIMEOUT' : 'BACKEND_FAILED', 'bugreportz did not return a verified output path',
      { deviceCopy: 'UNVERIFIED' });
  }
  let stage, metadata, issue;
  try {
    commandOutput(result, 'bugreportz');
    stage = fs.mkdtempSync(path.join(path.dirname(out), '.device-bugreport-'));
    const file = path.join(stage, 'report.zip');
    commandOutput(await adb(['pull', remote, file], { timeout: 30_000 }), 'bugreport pull');
    const fd = fs.openSync(file, 'r');
    try {
      const header = Buffer.alloc(4);
      if (fs.readSync(fd, header) !== 4 || header.readUInt32BE() !== 0x504b0304) fail('INVALID_ARTIFACT', 'bugreport output is not a ZIP');
    } finally { fs.closeSync(fd); }
    const verified = await artifact(file);
    fs.chmodSync(file, 0o600);
    fs.linkSync(file, out);
    metadata = verified;
  } catch (error) { issue = error; }
  const removed = await removeRemote(adb, remote);
  if (stage) fs.rmSync(stage, { recursive: true });
  const receipt = { action: 'bugreport', device: id, ...(opts.bundle && { bundle: opts.bundle }),
    ...(metadata && { ...metadata, path: out }), deviceCopy: removed ? 'REMOVED' : 'UNVERIFIED', elapsedSeconds: (Date.now() - started) / 1000 };
  if (issue || !removed) fail(issue?.kind ?? 'CLEANUP_UNVERIFIED', issue?.message ?? 'bugreport device-copy removal could not be verified', receipt);
  return { status: 'PASS', ...receipt };
}
