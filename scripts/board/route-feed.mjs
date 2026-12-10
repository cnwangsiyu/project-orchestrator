import fs from 'node:fs/promises';
import { MODEL_NOT_FOUND } from '../lib/model-availability.mjs';
import { iso } from './read-data.mjs';

export const ROUTE_LOOKBACK_BYTES = 64 * 1024 * 1024;
const MAX_LINE = 2 * 1024 * 1024;
const ACTIVITY_WINDOW = 12 * 3600_000;

// Route decisions carry large scheduler snapshots. The board needs only
// recent launch events and the last explanation for each recent worker.
export function makeRouteFeed({ limit = ROUTE_LOOKBACK_BYTES } = {}) {
  let cached;
  return async (file, now, signal) => {
    let fd;
    try { fd = await fs.open(file, 'r'); }
    catch (error) {
      if (error.code !== 'ENOENT') throw error;
      cached = undefined;
      return { present: false, events: [], routes: [] };
    }
    try {
      const { dev, ino, size } = await fd.stat();
      const identity = `${file}:${dev}:${ino}`;
      const fresh = cached?.identity === identity && cached.offset <= size && size - cached.offset <= limit;
      const routes = new Map(fresh ? cached.routes : []);
      const cutoff = now - ACTIVITY_WINDOW;
      const events = fresh ? cached.events.filter(row => Date.parse(iso(row.t)) >= cutoff) : [];
      let position = fresh ? cached.offset : Math.max(0, size - limit);
      let skip = !fresh && position > 0, offset = position;
      let prefix = Buffer.alloc(0);
      const chunk = Buffer.allocUnsafe(512 * 1024);
      const visit = bytes => {
        let row;
        try { row = JSON.parse(bytes.toString('utf8')); } catch { return; }
        if (!row || typeof row !== 'object') return;
        const t = Date.parse(iso(row.t));
        if (row.kind === 'launch-model' || row.kind === MODEL_NOT_FOUND) {
          if (t >= cutoff) {
            const { kind, project, name, account, model, state, actualStatus } = row;
            events.push({ t: row.t, kind, project, name, account, model, state, actualStatus });
          }
        } else if ((!row.kind || row.kind === 'route') && row.name && Array.isArray(row.why)) {
          const { project, name } = row, key = JSON.stringify([project, name]);
          const before = routes.get(key);
          if (before && !(row.t >= before.t)) return;
          routes.delete(key);
          routes.set(key, { t: row.t, project, name, why: row.why.filter(text => typeof text === 'string').slice(0, 40).map(text => text.slice(0, 600)) });
          if (routes.size > 4096) routes.delete(routes.keys().next().value);
        }
      };
      while (position < size) {
        signal?.throwIfAborted();
        const { bytesRead } = await fd.read(chunk, 0, Math.min(chunk.length, size - position), position);
        if (!bytesRead) break;
        let start = 0, end;
        while ((end = chunk.subarray(0, bytesRead).indexOf(10, start)) !== -1) {
          const suffix = chunk.subarray(start, end);
          if (!skip && prefix.length + suffix.length <= MAX_LINE) visit(prefix.length ? Buffer.concat([prefix, suffix]) : suffix);
          offset = position + end + 1;
          start = end + 1;
          prefix = Buffer.alloc(0);
          skip = false;
        }
        if (!skip && start < bytesRead) {
          const suffix = chunk.subarray(start, bytesRead);
          if (prefix.length + suffix.length > MAX_LINE) { skip = true; prefix = Buffer.alloc(0); }
          else prefix = Buffer.concat([prefix, suffix]);
        }
        position += bytesRead;
      }
      cached = { identity, offset, events: events.slice(-20_000), routes };
      return { present: true, events: cached.events, routes: [...routes.values()] };
    } finally { await fd.close(); }
  };
}
