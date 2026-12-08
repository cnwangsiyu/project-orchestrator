import { StringDecoder } from 'node:string_decoder';

export const dvtInstallTotalMs = 18 * 60_000;
export const dvtInstallReconcileMs = 75_000;

export function dvtInstallProgress(fileName) {
  const decoders = [new StringDecoder('utf8'), new StringDecoder('utf8')];
  const tails = ['', ''];
  const seen = new Set();
  let phase = 'Preparing', percent = -1;
  const advance = next => {
    if (seen.has(next)) return false;
    seen.add(next);
    phase = next;
    percent = -1;
    return true;
  };
  const observe = text => {
    const line = text.replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, '').trim();
    const stage = /(?:^|\s)Stage: ([A-Za-z][A-Za-z0-9]{0,63})$/.exec(line)?.[1];
    if (stage) return advance(stage);
    if (/(?:^|\s)Upload complete\.$/.test(line)) return advance('UploadComplete');
    if (line.endsWith('Uploading ' + fileName + '...')) return advance('Uploading');
    // Rich redraws the same progress line; only an increased percentage is progress.
    const prefix = phase === 'Uploading' || phase === 'Preparing' ? fileName : 'install';
    if (!line.startsWith(prefix + ' ')) return false;
    const value = Number(/(?:^|\s)([0-9]{1,3})%(?:\s|$)/.exec(line.slice(prefix.length))?.[1]);
    if (!Number.isInteger(value) || value > 100 || value <= percent) return false;
    percent = value;
    return true;
  };
  return {
    idleMs: () => ['VerifyingApplication', 'UploadComplete'].includes(phase) ? 8 * 60_000 : 4 * 60_000,
    ingest(channel, bytes) {
      const parts = (tails[channel] + decoders[channel].write(bytes)).split(/[\r\n]/);
      tails[channel] = parts.pop().slice(-4096);
      let progressed = false;
      for (const part of parts) progressed = observe(part) || progressed;
      return progressed;
    },
    details: () => ({ stage: phase, ...(percent >= 0 && { percent }) }),
  };
}

const identity = app => app && { bundle: app.bundle, name: app.name, version: app.version };
const equal = (one, other) => one && other
  && one.bundle === other.bundle && one.name === other.name && one.version === other.version;

export function dvtTimeoutIdentity(previous, candidate, first, second) {
  if (first === null && second === null) return { installedState: 'NOT_INSTALLED', installed: null };
  if (!equal(first, second) || !first.url || first.url !== second.url) return { installedState: 'UNVERIFIED' };
  const installed = identity(second);
  if (equal(second, candidate) && !equal(previous, candidate)) return { installedState: 'INSTALLED', installed };
  if (equal(second, previous) && !equal(previous, candidate)) return { installedState: 'NOT_INSTALLED', installed };
  return { installedState: 'UNVERIFIED', installed };
}
