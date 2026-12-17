import fs from 'node:fs';
import path from 'node:path';

export const validNoteSource = source => source && typeof source === 'object'
  && typeof source.path === 'string' && path.isAbsolute(source.path) && source.path.length <= 4096
  && typeof source.event === 'string' && /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,199}$/.test(source.event)
  && typeof source.mtimeNs === 'string' && /^-?\d+$/.test(source.mtimeNs)
  && typeof source.size === 'string' && /^\d+$/.test(source.size);

// Identity comes from file metadata only; the source's contents are never read.
export function readNoteSource(file, event) {
  if (typeof file !== 'string' || !file || typeof event !== 'string')
    throw Error('note --source FILE requires --event NAME');
  const canonical = fs.realpathSync(file), stat = fs.statSync(canonical, { bigint: true });
  const source = { path: canonical, event, mtimeNs: String(stat.mtimeNs), size: String(stat.size) };
  if (!stat.isFile() || !validNoteSource(source)) throw Error('note source needs a regular file and a valid event name');
  return source;
}
