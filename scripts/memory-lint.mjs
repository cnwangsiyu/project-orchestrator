#!/usr/bin/env node
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { isMain } from './lib/is-main.mjs';

const defaultDir = path.join(os.homedir(), '.claude/projects/-Users-bytedance/memory');
const link = /\[([^\]]+)\]\((?:\.\/)?([\w.-]+\.md)\)/g;
// "Pending" is a stale label only next to a date; titles such as "Poll pending items" are rules.
const staleWord = /\b(?:superseded|retired|tonight[ -]only|only tonight|one-off.*\bnight\b|pending(?=\s+(?:since\s+|until\s+|on\s+|for\s+)?(?:20\d\d-)?\d\d?-\d\d?\b))\b/i;
// A note whose description or a line of its body opens with the marker, not one that mentions it in passing.
const supersededLine = /^(?:description:)?[\s>*#_"'-]*(?:(?:superseded|retired|obsolete)\b|已废弃|已作废|作废|已失效|已被.{1,12}取代)/i;
// Claude Code loads the first 200 lines or 25 KB of MEMORY.md, whichever comes first, and drops the rest.
export const INDEX_MAX_LINES = 200;
export const INDEX_MAX_BYTES = 25_000;
const dateRe = /\b(?:(20\d\d)-)?(\d\d?)-(\d\d?)\b/g;
const labels = /\b(queue|handoff|timeout|memory|disk|PPE|prod(?:uction)?|release|review|deploy|login|SSO|warning|notice|reset|expiry|retirement)\b/gi;
const duration = /\b(every|each|at most|within|after|over|above|under|max(?:imum)?|once per|per)?\s*(\d+(?:\.\d+)?|one|two|three)?\s*(?:releases?\s+per\s+)?(min(?:ute)?s?|h(?:rs?)?|hours?|days?|GiB|GB|TB|%)(?=$|[^\w])/gi;
const wordCount = { one: 1, two: 2, three: 3 };

const calendarDay = (year, month, day) => {
  const date = `${year}-${month.padStart(2, '0')}-${day.padStart(2, '0')}`, at = Date.parse(`${date}T00:00:00Z`);
  return Number.isFinite(at) && new Date(at).toISOString().startsWith(date) ? { date, at } : null;
};
// A date without a year means the nearest one: in January, "12-22" is last month.
export function nearestDay(year, month, day, now) {
  if (year) return calendarDay(year, month, day);
  const current = new Date(now).getUTCFullYear();
  return [current - 1, current, current + 1].map(y => calendarDay(y, month, day)).filter(Boolean)
    .sort((a, b) => Math.abs(a.at - now) - Math.abs(b.at - now))[0] ?? null;
}
const dates = (text, now) => [...text.matchAll(dateRe)].flatMap(match => nearestDay(match[1], match[2], match[3], now) ?? []);

function titleWords(title) {
  return new Set((title.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [])
    .map(word => ({ never: 'no', downloads: 'download', installs: 'install', replies: 'reply' }[word] ?? word))
    .filter(word => !['a', 'an', 'the', 'of', 'to', 'and', 'for'].includes(word)));
}

function nearTitle(a, b) {
  const left = titleWords(a), right = titleWords(b);
  const common = [...left].filter(word => right.has(word)).length;
  return common >= 3 && (common / new Set([...left, ...right]).size >= 0.7 || common === Math.min(left.size, right.size));
}

function comparableFacts(text, now) {
  const facts = new Map();
  const add = (key, value) => {
    const values = facts.get(key) ?? new Set();
    values.add(value);
    facts.set(key, values);
  };
  for (const line of text.split(/\n|[;。]|(?<=[.!?])\s+/)) {
    // Only compare labelled claims. A historical or illustrative value is not a current rule.
    if (/\b(?:formerly|previously|used to|superseded|example|historical|old rule)\b/i.test(line)) continue;
    const subjects = [...line.matchAll(labels)].map(match => ({ word: match[1].toLowerCase().replace(/^production$/, 'prod'), index: match.index }));
    const subject = index => subjects.filter(row => row.index < index).at(-1)?.word ?? subjects[0]?.word;
    for (const match of line.matchAll(duration)) {
      const label = subject(match.index);
      if (!label || (!match[2] && !/\b(?:once per|per)\b/i.test(match[0]))) continue;
      const amount = wordCount[match[2]?.toLowerCase()] ?? Number(match[2] ?? 1);
      if (!Number.isFinite(amount)) continue;
      const unit = match[3].toLowerCase();
      const minutes = unit.startsWith('m') ? 1 : unit.startsWith('h') ? 60 : unit.startsWith('d') ? 1440 : 0;
      // Retain scope when the text explicitly distinguishes prod from PPE.
      const scope = subjects.find(row => ['ppe', 'prod'].includes(row.word))?.word;
      const normalized = scope && /(?:every|each|at most|releases?\s+per|once per|per\s)/i.test(match[0]) ? `${scope} cadence` : label;
      add(`${normalized} (${minutes ? 'minutes' : unit})`, String(minutes ? amount * minutes : amount));
    }
    for (const match of line.matchAll(/\b(expires?(?:\s+(?:on|at))?|valid until|deadline(?:\s+is)?|starts?(?:\s+on)?|ends?(?:\s+on)?)\s+(\d{4}-\d\d-\d\d)\b/gi)) {
      const label = subject(match.index);
      const type = match[1].toLowerCase().split(' ')[0].replace(/s$/, '');
      const date = dates(match[2], now)[0];
      if (label && date) add(`${label} ${type} (date)`, date.date);
    }
  }
  return facts;
}

export function checkMemoryIndex(dir, { now = Date.now() } = {}) {
  const index = 'MEMORY.md';
  const files = new Set(fs.readdirSync(dir, { withFileTypes: true }).filter(entry => entry.isFile() && entry.name.endsWith('.md')).map(entry => entry.name));
  if (!files.delete(index)) throw Error(`${index} is not a regular file in ${dir}`);
  const lines = fs.readFileSync(path.join(dir, index), 'utf8').split(/\r?\n/);
  const texts = new Map(), read = file => {
    if (!texts.has(file)) texts.set(file, fs.readFileSync(path.join(dir, file), 'utf8'));
    return texts.get(file);
  };
  const bodyFactsOf = file => comparableFacts(read(file).replace(/^---\r?\n[\s\S]*?\r?\n---\r?\n/, ''), now);
  const findings = [], entries = [], indexed = new Set();
  const add = (code, line, file, message, extra) => findings.push({ code, line, file, message, ...extra });
  for (const [i, line] of lines.entries()) for (const match of line.matchAll(link)) {
    const [, title, file] = match, number = i + 1;
    const description = line.slice(match.index + match[0].length).replace(/^\s*[—:–-]\s*/, '').trim();
    indexed.add(file);
    const entry = { title, file, number };
    if (!files.has(file)) { add('missing-file', number, file, 'indexed file is missing or not a regular file'); continue; }
    entries.push(entry);
    const marker = `${title} ${description}`.match(staleWord);
    if (marker) {
      const dated = dates(description, now);
      const past = dated.find(({ at }) => at + 86_400_000 <= now);
      if (past || !dated.length && /superseded|retired/i.test(marker[0])) {
        add('stale-description', number, file, `description says ${marker[0].replace(/^one-off.*night$/i, 'one-off night')}${past ? ` (${past.date})` : ''}`);
      }
    }
    const indexFacts = comparableFacts(description, now);
    if (!indexFacts.size) continue;
    const bodyFacts = bodyFactsOf(file);
    for (const [subject, values] of indexFacts) {
      const other = bodyFacts.get(subject);
      const [expected] = values;
      if (values.size !== 1 || !other?.size || other.size === 1 && other.has(expected)) continue;
      if (other.size > 1 && !subject.includes(' cadence ')) continue;
      add('index-body-drift', number, file, `${subject}: index ${expected}; body ${[...other].join(' / ')}${other.size > 1 ? ' (which is current?)' : ''}`);
    }
  }
  // An index-*.md that MEMORY.md links is a sub-index: its links count too.
  for (const file of [...indexed]) if (file.startsWith('index-') && files.has(file))
    for (const [, , target] of read(file).matchAll(link)) indexed.add(target);
  for (const file of [...files].sort()) if (!indexed.has(file)) add('unindexed-file', null, file, 'Markdown file is not linked from MEMORY.md or one of its index-*.md files');
  for (const [i, entry] of entries.entries()) for (const other of entries.slice(i + 1)) {
    if (entry.file === other.file || !nearTitle(entry.title, other.title)) continue;
    add('near-title', other.number, other.file, `review near-duplicate title on line ${entry.number} (${entry.file})`, { otherFile: entry.file });
    const left = bodyFactsOf(entry.file), right = bodyFactsOf(other.file);
    for (const [subject, values] of left) {
      const against = right.get(subject);
      if (values.size !== 1 || against?.size !== 1 || against.has([...values][0])) continue;
      add('entry-conflict', other.number, other.file, `${subject}: ${[...against][0]} here; ${[...values][0]} in ${entry.file}`, { otherFile: entry.file });
    }
  }
  for (const file of [...files].sort()) {
    const body = read(file).split(/\r?\n/);
    const marked = body.findIndex(line => supersededLine.test(line));
    // The index already says so: stale-description covers that entry.
    if (marked >= 0 && !findings.some(row => row.code === 'stale-description' && row.file === file))
      add('superseded-entry', null, file, `line ${marked + 1} marks this note, or the text above it, superseded`, { bodyLine: marked + 1 });
    for (const [n, line] of body.entries()) for (const [, , target] of line.matchAll(link))
      if (target !== index && !files.has(target)) add('missing-link', null, file, `line ${n + 1} links to missing ${target}`, { bodyLine: n + 1 });
  }
  let bytes = 0, cut = lines.length;
  for (const [i, line] of lines.entries()) {
    bytes += Buffer.byteLength(line) + (i < lines.length - 1 ? 1 : 0);
    if (i >= INDEX_MAX_LINES && line || bytes > INDEX_MAX_BYTES) { cut = i; break; }
  }
  if (cut < lines.length) {
    const lost = new Set(lines.slice(cut).flatMap(line => [...line.matchAll(link)].map(match => match[2]))).size;
    add('index-truncated', cut + 1, index, `index is over the load limit (${INDEX_MAX_LINES} lines or ${INDEX_MAX_BYTES} bytes); ${lost} entries from here on are not fully loaded`);
  }
  return findings.sort((a, b) => (a.line ?? Infinity) - (b.line ?? Infinity) || a.file.localeCompare(b.file) || a.code.localeCompare(b.code));
}

if (isMain(import.meta.url)) {
  try {
    const [dir, ...extra] = process.argv.slice(2);
    if (dir === '--help' || extra.length) {
      console.log('usage: node scripts/memory-lint.mjs [memory-dir]');
      process.exitCode = extra.length ? 2 : 0;
    } else {
      const findings = checkMemoryIndex(dir ?? defaultDir);
      for (const { line, file, code, message } of findings) console.log(`${line ? `MEMORY.md:${line}: ` : ''}${file} [${code}] ${message}`);
      if (findings.length) process.exitCode = 1;
    }
  } catch (error) { console.error(`memory-lint: ${error.message}`); process.exitCode = 2; }
}
