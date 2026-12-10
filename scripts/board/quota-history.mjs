import { createReadStream } from 'node:fs';
import fs from 'node:fs/promises';
import { HISTORY_LIMIT } from './history.mjs';

const collectorStart = /^\{"at":"[^"]+","version":1,/;
const blocksStart = Buffer.from(',"blocks":{');
const collectorEnd = Buffer.from('}}');

function parse(text) {
  try { return JSON.parse(text); }
  catch { return null; }
}

function snapshot(parts, last, complete, legacy) {
  const first = parts[0] ?? last;
  // Collector snapshots put the event inputs before blocks, which includes
  // the previous quota history. Decode only that prefix for complete records
  // in the collector's format. Older or partial records use the full parser.
  if (legacy && complete && last.subarray(-2).equals(collectorEnd) && collectorStart.test(first.toString('utf8', 0, 80))) {
    const end = first.indexOf(blocksStart);
    if (end !== -1) {
      const prefix = parse(first.toString('utf8', 0, end) + '}');
      if (prefix?.quota) return prefix;
    }
  }
  // No legacy fallback should decode a gigantic or corrupt source block.
  if (parts.reduce((sum, part) => sum + part.length, last.length) > (legacy ? 512 * 1024 : HISTORY_LIMIT)) return null;
  const line = parts.length ? Buffer.concat([...parts, last]) : last;
  return parse(line.toString('utf8'));
}

export async function readQuotaSnapshots(file, signal, visit) {
  const parts = [], legacy = !file.endsWith('.compact.ndjson');
  let size;
  try { size = (await fs.stat(file)).size; } catch (error) { if (error.code === 'ENOENT') return; throw error; }
  if (!size) return;
  const startAt = Math.max(0, size - HISTORY_LIMIT);
  let skipPartial = startAt > 0;
  const input = createReadStream(file, { signal, start: startAt, end: size - 1, highWaterMark: 1024 * 1024 });
  try {
    for await (const chunk of input) {
      let start = 0;
      let end;
      while ((end = chunk.indexOf(10, start)) !== -1) {
        if (!skipPartial) visit(snapshot(parts, chunk.subarray(start, end), true, legacy));
        skipPartial = false;
        parts.length = 0;
        start = end + 1;
      }
      if (start < chunk.length && !skipPartial) parts.push(chunk.subarray(start));
    }
    if (parts.length) visit(snapshot(parts, Buffer.alloc(0), false, legacy));
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  } finally {
    input.destroy();
  }
}
