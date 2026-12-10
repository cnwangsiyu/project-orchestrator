import { createHash } from 'node:crypto';
import { open, unlink } from 'node:fs/promises';
import { Readable, Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { DoraError, need } from './dora-common.mjs';

// This independent budget covers the local hash-verification fetch, not BDC.
export const urlFetchMs = 15 * 60_000;
const maxBytes = 2 * 1024 ** 3;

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
    return { startedAt, finishedAt: new Date().toISOString(), bytes, sha256, urlSha256: createHash('sha256').update(url).digest('hex') };
  } catch (error) {
    try { await response?.body?.cancel(); } catch { /* The pipeline may own the stream. */ }
    await handle?.close().catch(() => {});
    if (created) await unlink(file);
    if (error instanceof DoraError) throw error;
    throw new DoraError(signal.aborted ? 'internal IPA download timed out' : 'internal IPA download failed');
  }
}
