export const cleanupTrigger = 'TTK_UNATTENDED_CLEANUP';
const marker = 'TTK_CLEANUP';
const count = value => Number.isSafeInteger(value) && value >= 0;
const bucketNames = new Set(['cache', 'caches', 'codeCache', 'externalCache', 'tmp', 'effects', 'models',
  'resources', 'stickers', 'logs', 'traces', 'testDrafts']);

export function cleanupMarker(line) {
  const payload = /^TTK_CLEANUP\s+(\{.*\})$/.exec(line?.trim?.() ?? '')?.[1];
  if (!payload) return;
  let row;
  try { row = JSON.parse(payload); } catch { return; }
  const { bytesBefore, bytesAfter, buckets } = row;
  if (!count(bytesBefore) || !count(bytesAfter) || !buckets || typeof buckets !== 'object' || Array.isArray(buckets)) return;
  const entries = Object.entries(buckets);
  if (!entries.length || !entries.every(([name, bytes]) => bucketNames.has(name) && count(bytes))) return;
  return { bytesBefore, bytesAfter, buckets: Object.fromEntries(entries) };
}

export function readCleanupMarker(result, pid, ios, since) {
  if (!result || result.code !== 0 && !result.timedOut || result.truncated || !Number.isSafeInteger(pid) || pid <= 0) return;
  if (!ios && !/^\d{10}\.\d{3,9}$/.test(since ?? '')) return;
  let found;
  for (const line of result.stdout.toString().split(/\r?\n/).slice(0, -1)) {
    if (line.length > 4096 || !line.includes(marker)) continue;
    if (ios) {
      let row;
      try { row = JSON.parse(line); } catch { continue; }
      if (row?.pid === pid) found = cleanupMarker(row.message) ?? found;
    } else {
      const row = /^\s*(\d{10}\.\d{3,9})\s+(\d+)\s+\d+\s+I\s+TTK_CLEANUP\s*:\s*(.*)$/.exec(line);
      if (row && Number(row[2]) === pid && row[1].padEnd(20, '0') >= since.padEnd(20, '0')) {
        found = cleanupMarker(row[3]) ?? found;
      }
    }
  }
  return found;
}
