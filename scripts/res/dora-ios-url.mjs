import { createHash } from 'node:crypto';
import fs from 'node:fs';
import { open, unlink } from 'node:fs/promises';
import path from 'node:path';
import { Readable, Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { DoraError, need } from './dora-common.mjs';

// This independent budget covers the local hash-verification fetch, not BDC.
export const urlFetchMs = 30 * 60_000;
const maxReceiptAgeMs = 60 * 60_000;
const maxBytes = 2 * 1024 ** 3;
const hashUrl = url => createHash('sha256').update(pinnedIpaUrl(url)).digest('hex');

export function pinnedIpaUrl(input) {
  let url;
  try { url = new URL(input); } catch { /* Do not echo invalid inputs. */ }
  need(url?.origin === 'https://voffline.byted.org' && url.href === input
    && !url.username && !url.password && !input.includes('?') && !input.includes('#')
    && url.pathname.endsWith('.ipa') && url.pathname.split('/').some(part => /^\d{6,}$/.test(part)),
  'expected a credential-free HTTPS IPA URL on internal job artifact storage');
  return url.href;
}

export async function downloadPinnedIpa(input, file, pin, fetchArtifact = fetch) {
  const url = pinnedIpaUrl(input);
  const signal = AbortSignal.timeout(urlFetchMs);
  const startedAt = new Date().toISOString();
  const started = performance.now();
  let handle, created = false, response;
  try {
    response = await fetchArtifact(url, { redirect: 'error', signal, headers: { 'accept-encoding': 'identity' } });
    need(response.status === 200 && response.body && (!response.headers.get('content-encoding')
      || response.headers.get('content-encoding') === 'identity'), 'internal IPA download did not return an identity-encoded HTTP 200');
    const length = response.headers.get('content-length');
    if (length !== null) need(/^\d+$/.test(length) && Number(length) > 0 && Number(length) <= maxBytes,
      'internal IPA download exceeds the allowed size');
    handle = await open(file, 'wx', 0o600);
    created = true;
    const digest = createHash('sha256');
    let bytes = 0;
    const hashStream = new Transform({
      transform(chunk, _encoding, done) {
        bytes += chunk.length;
        if (bytes > maxBytes) return done(new DoraError('internal IPA download exceeds the allowed size'));
        digest.update(chunk);
        done(null, chunk);
      },
    });
    await pipeline(Readable.fromWeb(response.body), hashStream, handle.createWriteStream(), { signal });
    const sha256 = digest.digest('hex');
    need(bytes > 0 && (length === null || Number(length) === bytes) && sha256 === pin,
      'internal IPA download does not match the SHA-256 pin');
    return { startedAt, finishedAt: new Date().toISOString(), elapsedMs: Math.round(performance.now() - started),
      bytes, sha256, urlSha256: hashUrl(url) };
  } catch (error) {
    try { await response?.body?.cancel(); } catch { /* The pipeline may own the stream. */ }
    await handle?.close().catch(() => {});
    if (created) await unlink(file);
    if (error instanceof DoraError) throw error;
    throw new DoraError(signal.aborted ? 'internal IPA download timed out' : 'internal IPA download failed');
  }
}

export async function preparePinnedIpa(url, artifact, receipt, sha256) {
  need(path.dirname(artifact) === path.dirname(receipt) && path.isAbsolute(artifact)
    && fs.realpathSync(path.dirname(artifact)) === path.dirname(artifact)
    && artifact.endsWith('.ipa') && receipt.endsWith('.json') && /^[a-f0-9]{64}$/.test(sha256),
  'expected canonical IPA and receipt destinations and a SHA-256 pin');
  const fd = fs.openSync(receipt, 'wx', 0o600);
  try {
    const result = { version: 1, artifact, ...await downloadPinnedIpa(url, artifact, sha256) };
    fs.writeFileSync(fd, JSON.stringify(result, null, 2) + '\n');
    return result;
  } finally { fs.closeSync(fd); }
}

export function readPinnedIpaReceipt(file, { url, artifact, sha256 }, now = Date.now()) {
  let record;
  try {
    need(fs.realpathSync(file) === file, 'IPA verification receipt must be canonical');
    const fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
    try {
      const stat = fs.fstatSync(fd);
      need(stat.isFile() && stat.uid === process.getuid() && (stat.mode & 0o777) === 0o600
        && stat.size > 0 && stat.size <= 4096, 'IPA verification receipt must be private and bounded');
      record = JSON.parse(fs.readFileSync(fd, 'utf8'));
    } finally { fs.closeSync(fd); }
  } catch (error) {
    if (error instanceof DoraError) throw error;
    throw new DoraError('IPA verification receipt cannot be read');
  }
  const finish = Date.parse(record?.finishedAt);
  const start = Date.parse(record?.startedAt);
  need(record?.version === 1 && record.artifact === artifact && record.sha256 === sha256
    && record.urlSha256 === hashUrl(url) && Number.isSafeInteger(record.bytes) && record.bytes > 0 && record.bytes <= maxBytes
    && Number.isSafeInteger(record.elapsedMs) && record.elapsedMs >= 0 && record.elapsedMs <= urlFetchMs + 10_000
    && finish >= start && finish <= now && now - finish <= maxReceiptAgeMs,
  'IPA verification receipt is stale or does not match this URL, artifact and SHA-256 pin');
  return { startedAt: record.startedAt, finishedAt: record.finishedAt, elapsedMs: record.elapsedMs,
    bytes: record.bytes, sha256: record.sha256, urlSha256: record.urlSha256 };
}
