import { createReadStream } from 'node:fs';
import { createInterface } from 'node:readline';

const object = (value) => value && typeof value === 'object' && !Array.isArray(value);

export function iso(value) {
  if (typeof value === 'number' && value > 0 && value < 1e11) value *= 1000;
  const date = new Date(value ?? NaN);
  return Number.isFinite(+date) ? date.toISOString() : null;
}

export async function ndjson(file, signal, visit, { optional = false, invalid } = {}) {
  const input = createReadStream(file, { signal, encoding: 'utf8' });
  const lines = createInterface({ input, crlfDelay: Infinity });
  try {
    for await (const line of lines) {
      if (!line.trim()) continue;
      let row;
      try { row = JSON.parse(line); } catch { invalid?.(); continue; }
      if (object(row)) visit(row);
      else if (invalid) invalid();
    }
  } catch (error) { if (!optional || error.code !== 'ENOENT') throw error; }
  finally { lines.close(); input.destroy(); }
}
