import { createReadStream } from 'node:fs';

const collectorStart = /^\{"at":"[^"]+","version":1,"tasks":\[/;
const blocksStart = Buffer.from(',"blocks":{');
const collectorEnd = Buffer.from('}}');

function parse(text) {
  try { return JSON.parse(text); }
  catch { return null; }
}

function snapshot(parts, last, complete) {
  const first = parts[0] ?? last;
  // Collector snapshots put the event inputs before blocks, which includes
  // the previous quota history. Decode only that prefix for complete records
  // in the collector's format. Older or partial records use the full parser.
  if (complete && last.subarray(-2).equals(collectorEnd) && collectorStart.test(first.toString('utf8', 0, 80))) {
    const end = first.indexOf(blocksStart);
    if (end !== -1) {
      const prefix = parse(first.toString('utf8', 0, end) + '}');
      if (prefix?.quota) return prefix;
    }
  }
  const line = parts.length ? Buffer.concat([...parts, last]) : last;
  return parse(line.toString('utf8'));
}

export async function readQuotaSnapshots(file, signal, visit) {
  const parts = [];
  const input = createReadStream(file, { signal, highWaterMark: 4 * 1024 * 1024 });
  try {
    for await (const chunk of input) {
      let start = 0;
      let end;
      while ((end = chunk.indexOf(10, start)) !== -1) {
        visit(snapshot(parts, chunk.subarray(start, end), true));
        parts.length = 0;
        start = end + 1;
      }
      if (start < chunk.length) parts.push(chunk.subarray(start));
    }
    if (parts.length) visit(snapshot(parts, Buffer.alloc(0), false));
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  } finally {
    input.destroy();
  }
}
