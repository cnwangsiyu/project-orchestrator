#!/usr/bin/env node
// Move the old dated entries of one ledger into a file beside it. Nothing is deleted: the archive is read back and
// compared by hash before the ledger changes, and an index line in the ledger says where the entries went.
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { nearestDay } from './memory-lint.mjs';
import { isMain } from './lib/is-main.mjs';
import { readRegularFile, replaceRegularFile, withLock } from './lib/shared-file.mjs';
import { parseOptions } from './lib/task-storage.mjs';

const DAY = 86_400_000;
const usage = `usage: ledger-archive.mjs --ledger FILE (--before YYYY-MM-DD | --keep-days N) [--apply]
Moves dated entries older than the date to ledger-archive/ beside the ledger. Without --apply it only reports.`;
const sha256 = data => createHash('sha256').update(data).digest('hex');
// "- 2026-12-09 …", "## 2026-12-09T10:00Z …", "- 12-09 14:20 …", "- B-12 | 12-09 14:20 | …".
const entryStart = /^(?:#{2,6} |[-*] |\| ?)?(?:\*\*)?(?:[\w-]{1,12} (?:\| )?)?\[?(?:(20\d\d)-(\d\d)-(\d\d)(?!\d)|(\d\d)-(\d\d)(?= ~?\d\d:\d| ?[:|—]))/;
// Other kit tools look these rows up in the live ledger.
export const machineRow = /^- \S+ (?:published|landed) [a-f0-9]{40}|\brules-ack\b|\bOrchestrator session:/;

export function entryDay(line, now) {
  const match = entryStart.exec(line);
  if (!match) return null;
  const [, year, month, date, shortMonth, shortDate] = match;
  const found = nearestDay(year, month ?? shortMonth, date ?? shortDate, now);
  // A log has no future entries: a date without a year that lands ahead belongs to last year.
  return found && !year && found.at > now + DAY ? nearestDay(String(new Date(found.at).getUTCFullYear() - 1), shortMonth, shortDate, now) : found;
}

// An entry runs to the next entry, heading or blank line. Undated text, such as resource maps, stays.
export function splitLedger(text, before, now = Date.now()) {
  const kept = [], moved = [], dates = [];
  let moving = false, first = null, entries = 0;
  for (const line of text.match(/[^\n]*\n|[^\n]+$/g) ?? []) {
    const found = entryDay(line, now);
    if (found) moving = found.at < before && !machineRow.test(line) && !line.startsWith('#');
    else if (/^#{1,6} /.test(line) || !line.trim() || machineRow.test(line)) moving = false;
    if (!moving) { kept.push(line); continue; }
    first ??= kept.length;
    if (found) { entries++; dates.push(found.date); }
    moved.push(line);
  }
  dates.sort();
  return { kept, moved: moved.join(''), first, entries, from: dates[0], to: dates.at(-1) };
}

export function archiveLedger(ledger, { before, apply = false, now = Date.now(), beforeReplace } = {}) {
  if (!Number.isFinite(before)) throw Error('a valid cut-off date is needed');
  const file = fs.realpathSync(ledger);
  const run = () => {
    const original = readRegularFile(file), text = original.toString('utf8');
    if (!Buffer.from(text).equals(original)) throw Error('ledger is not valid UTF-8; nothing changed');
    const split = splitLedger(text, before, now), size = Buffer.byteLength(split.moved);
    const result = { ledger: file, bytes: original.length, entries: split.entries, from: split.from ?? null, to: split.to ?? null, movedBytes: size, applied: false };
    if (!split.entries) return { ...result, bytesAfter: original.length };
    const hash = sha256(split.moved);
    const name = `${path.basename(file, path.extname(file))}-${split.from}-to-${split.to}-${hash.slice(0, 8)}.md`;
    const archive = path.join(path.dirname(file), 'ledger-archive', name);
    const index = `- Older entries: ${split.entries} from ${split.from} to ${split.to} are in ledger-archive/${name} (sha256 ${hash}).\n`;
    const next = Buffer.from([...split.kept.slice(0, split.first), index, ...split.kept.slice(split.first)].join(''));
    Object.assign(result, { archive, sha256: hash, bytesAfter: next.length });
    if (!apply) return result;
    fs.mkdirSync(path.dirname(archive), { recursive: true, mode: 0o700 });
    // The name carries the hash, so a file left by an interrupted run is this same part.
    if (!fs.existsSync(archive)) replaceRegularFile(archive, split.moved, { exclusive: true });
    if (sha256(readRegularFile(archive)) !== hash) throw Error(`archive does not match its hash: ${archive}; ledger unchanged`);
    beforeReplace?.();
    // Orchestrators append without this lock. Carry over what they added; stop if anything else changed.
    const current = readRegularFile(file), mode = fs.statSync(file).mode & 0o777;
    if (!current.subarray(0, original.length).equals(original)) throw Error('ledger changed during the run; archive written, ledger unchanged. Run it again');
    replaceRegularFile(file, Buffer.concat([next, current.subarray(original.length)]));
    fs.chmodSync(file, mode);
    return { ...result, applied: true };
  };
  return apply ? withLock(file, run, { ownerPid: true }) : run();
}

function main(argv) {
  if (argv.includes('--help') || argv.includes('-h')) { console.log(usage); return; }
  const { opts, pos } = parseOptions(argv, { values: ['ledger', 'before', 'keep-days'], booleans: ['apply'] });
  const keep = opts['keep-days'];
  if (pos.length || !opts.ledger || (opts.before === undefined) === (keep === undefined)) throw Error(usage);
  if (opts.before !== undefined && !/^\d{4}-\d\d-\d\d$/.test(opts.before) || keep !== undefined && !/^\d+$/.test(keep)) throw Error(usage);
  const before = opts.before ? Date.parse(opts.before) : Math.floor(Date.now() / DAY) * DAY - Number(keep) * DAY;
  const row = archiveLedger(opts.ledger, { before, apply: opts.apply });
  console.log(JSON.stringify(row, null, 2));
  if (!row.applied) console.log(row.entries ? 'Dry run: nothing changed. Add --apply to move these entries.' : 'Nothing older than the cut-off.');
}
if (isMain(import.meta.url)) try { main(process.argv.slice(2)); } catch (error) { console.error(`ledger-archive: ${error.message}`); process.exitCode = 2; }
