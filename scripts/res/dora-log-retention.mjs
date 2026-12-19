import { maskLogText } from '../lib/nightly-audit.mjs';

const footerBudget = 4096;
const batchBytes = 256 * 1024;
const privateLine = /\b(?:authorization|bearer|set-cookie|cookie|password|passwd|secret|credential|(?:access|refresh|session|auth)[_-]?token|api[_-]?key)\b/i;
const privateStart = /-----BEGIN [^-\r\n]*PRIVATE KEY-----/i;
const privateEnd = /-----END [^-\r\n]*PRIVATE KEY-----/i;
const maskedLine = '[MASKED LINE]';

export const defaultLogMiB = 64;

// One insertion-ordered tail with a separate eviction queue. The first quarter
// after the latest open-url is protected from later screenshot/idle noise.
export function logRetention(cap, filter) {
  const rows = new Set(), phases = [], reserveBytes = Math.floor((cap - footerBudget) / 4);
  const uids = filter.uids ?? (filter.uid ? [filter.uid] : undefined);
  let evictable = [], head = 0, bytes = 0, protectedBytes = 0, protecting = false, inPrivateBlock = false;
  let phase, dropBytes = 0, dropLines = 0, firstDroppedEpoch, lastDroppedEpoch;
  const payloadCap = cap - footerBudget;
  const epochRange = (stats, epoch) => {
    if (!epoch) return;
    if (!stats.firstDroppedEpoch || Number(epoch) < Number(stats.firstDroppedEpoch)) stats.firstDroppedEpoch = epoch;
    if (!stats.lastDroppedEpoch || Number(epoch) > Number(stats.lastDroppedEpoch)) stats.lastDroppedEpoch = epoch;
  };
  const dropped = {};
  const boundary = (action, epoch) => {
    if (phase) phase.endEpoch = epoch;
    phase = { action, startEpoch: epoch, endEpoch: null, receivedLines: 0, receivedBytes: 0, filteredLines: 0,
      keptLines: 0, droppedLines: 0, droppedBytes: 0, firstDroppedEpoch: null, lastDroppedEpoch: null };
    phases.push(phase);
    if (action === 'open-url') {
      evictable = [...rows];
      head = 0;
      protectedBytes = 0;
      protecting = true;
    }
  };
  const drop = (row, kept = true) => {
    if (kept) row.phase.keptLines--;
    row.phase.droppedBytes += row.bytes;
    row.phase.droppedLines++;
    dropBytes += row.bytes;
    dropLines++;
    epochRange(row.phase, row.epoch);
    epochRange(dropped, row.epoch);
  };
  const add = (line, row, structural = false) => {
    const originalBytes = Buffer.byteLength(line) + 1;
    phase.receivedLines++;
    phase.receivedBytes += originalBytes;
    const omit = !structural && (filter.tags && !filter.tags.includes(row?.tag) || uids && !uids.includes(row?.uid));
    if (privateStart.test(line)) inPrivateBlock = true;
    if (inPrivateBlock) {
      if (privateEnd.test(line)) inPrivateBlock = false;
      line = maskedLine;
    }
    if (omit) { phase.filteredLines++; return; }
    const text = Buffer.from(line + '\n');
    const entry = { text, bytes: originalBytes, cost: Math.max(originalBytes, text.length), epoch: row?.time, phase };
    phase.keptLines++;
    bytes += entry.cost;
    rows.add(entry);
    if (protecting && protectedBytes + entry.cost <= reserveBytes) protectedBytes += entry.cost;
    else { protecting = false; evictable.push(entry); }
    while (bytes > payloadCap && evictable.length > head) {
      const removed = evictable[head];
      evictable[head++] = undefined;
      bytes -= removed.cost;
      rows.delete(removed);
      drop(removed);
    }
    if (head > 4096 && head * 2 >= evictable.length) { evictable = evictable.slice(head); head = 0; }
  };
  const omitLongLine = (bytes, epoch) => {
    phase.receivedLines++;
    phase.receivedBytes += bytes;
    drop({ bytes, epoch, phase }, false);
  };
  const flush = (fd, write, rowOf, endEpoch) => {
    phase.endEpoch = endEpoch ?? null;
    let batch = [], allow = 0, batchSize = 0, lastPersistedEpoch = null, keptBytes = 0;
    const flushBatch = () => {
      if (!batch.length) return;
      const raw = Buffer.concat(batch.map(row => row.text), batchSize).toString();
      const text = maskLogText(raw).text.split('\n').map(line => privateLine.test(line) ? maskedLine : line).join('\n');
      const safe = Buffer.from(text);
      // Rare masking expansion must not make a capped artifact exceed its budget.
      if (safe.length > allow + footerBudget / 2 - (keptBytes - flushedBudget)) {
        for (const row of batch) drop(row);
      } else {
        write(fd, safe);
        keptBytes += safe.length;
        const lines = text.trimEnd().split('\n');
        for (let i = lines.length - 1; i >= 0; i--) {
          const row = rowOf(lines[i]);
          if (row) { lastPersistedEpoch = row.time; break; }
        }
      }
      flushedBudget += allow;
      batch = []; allow = 0; batchSize = 0;
    };
    let flushedBudget = 0;
    for (const row of rows) {
      batch.push(row);
      allow += row.cost;
      batchSize += row.text.length;
      if (batchSize >= batchBytes) flushBatch();
    }
    flushBatch();
    rows.clear(); evictable = [];
    ({ firstDroppedEpoch = null, lastDroppedEpoch = null } = dropped);
    if (dropLines) write(fd, Buffer.from(`[res dora logcat TRUNCATED: dropped ${dropBytes} input bytes / ${dropLines} lines, device epochs ${firstDroppedEpoch ?? 'unknown'} through ${lastDroppedEpoch ?? 'unknown'}; details by phase in receipt]\n`));
    return { keptBytes, lastPersistedEpoch, droppedBytes: dropBytes, droppedLines: dropLines, firstDroppedEpoch, lastDroppedEpoch, phases,
      openUrlReservedBytes: reserveBytes, truncated: dropLines !== 0 };
  };
  // Used only after collection, when a fence resolves after a replay began.
  const clipAfter = end => {
    const upper = end.padEnd(20, '0');
    for (const row of rows) {
      if (!row.epoch || row.epoch.padEnd(20, '0') <= upper) continue;
      rows.delete(row);
      row.phase.keptLines--;
      row.phase.filteredLines++;
    }
  };
  return { boundary, add, omitLongLine, flush, clipAfter, hasRows: () => rows.size > 0 };
}
