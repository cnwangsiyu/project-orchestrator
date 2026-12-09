#!/usr/bin/env node
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { orchestratorTitle } from './lib/hook-context.mjs';
import { isMain } from './lib/is-main.mjs';
import { rulesShared } from './lib/global-rules.mjs';
import { QUEUE_NO_WORK_DEADLINE_MIN } from './lib/pipeline/policy.mjs';
import { TRAE_LOW_PRIORITY_LOAD_SKIP_PERCENT } from './lib/pipeline/estimate.mjs';

export const digestPath = 'references/global-rules.md';
const maxLines = 60, maxLineBytes = 400, maxBytes = 8192;
const kit = fileURLToPath(new URL('..', import.meta.url));
const normalize = text => text.toLowerCase().replace(/[`*]/g, '').replace(/[^\p{L}\p{N}%]+/gu, ' ').trim();
const sentences = line => line.split(/(?<=[.!?。！？])(?=\s|$)/u).map(s => s.replace(/^\s*[-*>]\s*/, '').trim()).filter(Boolean);
const duplicates = [
  ['install project dependencies without a card', /(?:project (?:dependencies|tooling)|package managers|sdk\/toolchain)/i, /(?:install|fetch)/i, /(?:without|no|never ask for) (?:a )?(?:card|approval)|do not ask/i],
  ['use res place or claim-any before naming a host', /res place/i, /claim-any/i, /name a machine/i],
  ['allow permission and trust prompts for our apps on shared test phones', /registered shared test phones|iphone\s*8.*iphone\s*11.*s21/i, /permission|prompt|dialog/i, /\b(?:allow|authorize|trust)\b/i],
];
const queuePatterns = [
  /(?:above|over|within|strictly above|exactly)\s+(\d+)\s*[- ]?\s*min(?:ute)?s?(?:\s+queue\b|\s+(?:remains admitted|and exclude))?/gi,
  /(?:TRAE low-priority waiting|predicted start strictly above)\s*[> ]*\s*(\d+)\s*-?\s*min(?:ute)?s?/gi,
  /(?:confirmed\s+)?(\d+)-minute\s+(?:queue|start deadline)/gi,
];
const queueContext = /TRAE|company (?:provider|lane)|predicted start|exhausted quota/i;
const thresholdSpecs = [
  { name: 'company queue admission', expected: QUEUE_NO_WORK_DEADLINE_MIN, unit: 'min', patterns: queuePatterns,
    include: (s, match) => queueContext.test(s) && !/remaining wait|without work|no-work|expires after|probes/i.test(s)
      && /queue|start|waiting|within.*(?:load|confirmed)/i.test(match[0] + ' ' + s) },
  { name: 'confirmed no-work handoff', expected: QUEUE_NO_WORK_DEADLINE_MIN, unit: 'min', patterns: [
    /(\d+)\s*-\s*minute\s+(?:automatic patience|(?:confirmed\s+)?no-work(?:\s+handoff|\s+deadline)?)/gi,
    /\bat\s+(\d+)\s+minutes?\s*without work/gi,
  ] },
  { name: 'TRAE low-priority load cutoff', expected: TRAE_LOW_PRIORITY_LOAD_SKIP_PERCENT, unit: '%', patterns: [
    /(?:skip(?:s)? only above|exclude load strictly above|load\s*>)\s*(\d+)\s*%/gi,
    /(?:TRAE low-priority load cutoff)\s*:?\s*(\d+)\s*%/gi,
  ] },
];

export function checkRulesDigest(text, { now = Date.now(), orchestrators = [] } = {}) {
  const issues = [], add = (code, line, message) => issues.push({ code, line, message });
  const lines = text.replace(/\r\n/g, '\n').replace(/\n$/, '').split('\n');
  const byteLength = Buffer.byteLength(text);
  if (lines.length > maxLines) add('line-count', null, `${lines.length} lines; maximum ${maxLines}`);
  if (byteLength > maxBytes) add('digest-bytes', null, `${byteLength} bytes; maximum ${maxBytes}`);
  const seen = new Map(), semantic = new Map(), thresholds = new Map(), named = new Map();
  let history = false;
  for (const [i, line] of lines.entries()) {
    const lineNo = i + 1, bytes = Buffer.byteLength(line);
    if (/^##\s+/.test(line)) history = /^##\s+(?:changes|changelog|history)\b/i.test(line);
    if (bytes > maxLineBytes) add('line-bytes', lineNo, `${bytes} bytes; maximum ${maxLineBytes}`);
    if (!history) for (const [label, ...patterns] of duplicates) {
      if (!patterns.every(pattern => pattern.test(line))) continue;
      if (semantic.has(label)) add('duplicate-rule', lineNo, `duplicates line ${semantic.get(label)}: ${label}`);
      else semantic.set(label, lineNo);
    }
    for (const sentence of sentences(line)) {
      const key = normalize(sentence);
      if (!history && key.length >= 36) {
        if (seen.has(key)) add('duplicate-sentence', lineNo, `same sentence as line ${seen.get(key)}`);
        else seen.set(key, lineNo);
      }
      for (const spec of thresholdSpecs) for (const pattern of spec.patterns) for (const match of sentence.matchAll(pattern)) {
        if (spec.include && !spec.include(sentence, match)) continue;
        const facts = thresholds.get(spec) ?? new Map();
        const hits = facts.get(Number(match[1])) ?? new Set();
        hits.add(lineNo);
        facts.set(Number(match[1]), hits);
        thresholds.set(spec, facts);
      }
      if (!history) {
        const fact = sentence.replace(/`/g, '').match(/^([\p{L}][\p{L}\p{N} /-]*?\b(?:threshold|timeout|cutoff|deadline|budget|limit))\s*(?:is|=|:)\s*(\d+(?:\.\d+)?)\s*(minutes?|mins?|%)(?=\W|$)/iu);
        if (fact) {
          const unit = fact[3] === '%' ? '%' : 'min', subject = normalize(fact[1]);
          const id = `${subject}:${unit}`, past = named.get(id);
          if (past && past.value !== Number(fact[2])) add('threshold-conflict', lineNo,
            `${subject}: ${past.value}${unit} on line ${past.line}, ${fact[2]}${unit} here`);
          else if (!past) named.set(id, { value: Number(fact[2]), line: lineNo });
        }
      }
      if (!history) for (const date of sentence.matchAll(/\b(?:expires?(?: at| on)?|valid until|remind by)\s+(\d{4}-\d\d-\d\d)\b/gi)) {
        if (Date.parse(`${date[1]}T23:59:59.999Z`) < now) add('past-date', lineNo, `${date[1]} is in the past; remove the dated current status`);
      }
    }
    if (!history && /respawnFlags|all\s+.*(?:主对话|orchestrators).*\b(?:use|run)\b/i.test(line)) {
      const model = (line.match(/--model(?:\s+|=)`?([\w.-]+)/)?.[1]
        ?? line.match(/\buse (?:the )?`?([\w.-]+)`? alias\b/i)?.[1])?.replace(/\.$/, '');
      const effort = line.match(/--effort(?:\s+|=)`?([\w-]+)/)?.[1];
      const named = orchestrators.filter(live => line.includes(live.name));
      for (const live of named.length ? named : orchestrators) {
        if (model && live.model && model !== live.model) add('live-model', lineNo, `${live.name}: respawnFlags model is ${live.model}, not ${model}`);
        if (effort && live.effort && effort !== live.effort) add('live-effort', lineNo, `${live.name}: respawnFlags effort is ${live.effort}, not ${effort}`);
      }
    }
  }
  for (const [spec, facts] of thresholds) {
    for (const [value, hits] of facts) if (value !== spec.expected) {
      const other = [...facts.keys()].filter(number => number !== value);
      add('threshold-conflict', [...hits][0], `${spec.name}: ${value}${spec.unit} on line(s) ${[...hits].join(', ')}; live policy ${spec.expected}${spec.unit}${other.length ? ` (other digest values: ${other.map(n => `${n}${spec.unit}`).join(', ')})` : ''}`);
    }
  }
  return issues.sort((a, b) => (a.line ?? 0) - (b.line ?? 0) || a.code.localeCompare(b.code));
}

export function readOrchestratorModels({ jobs = path.join(process.env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), '.claude'), 'jobs'), shared = rulesShared() } = {}) {
  const optional = (read, absent) => { try { return read(); } catch (error) { if (error.code === 'ENOENT') return absent; throw error; } };
  const roster = new Set(optional(() => fs.readFileSync(path.join(shared, 'orchestrators.txt'), 'utf8'), '').split('\n').map(line => line.trim()).filter(line => line && !line.startsWith('#')));
  const rows = new Map();
  const flag = (flags, key) => {
    const index = flags.indexOf(key), value = index >= 0 ? flags[index + 1] : flags.find(f => typeof f === 'string' && f.startsWith(`${key}=`))?.slice(key.length + 1);
    return typeof value === 'string' && /^[\w.-]{1,64}$/.test(value) ? value : undefined;
  };
  for (const entry of optional(() => fs.readdirSync(jobs, { withFileTypes: true }), [])) {
    if (!entry.isDirectory()) continue;
    let row;
    try { row = optional(() => JSON.parse(fs.readFileSync(path.join(jobs, entry.name, 'state.json'), 'utf8')), null); }
    catch (error) { if (error instanceof SyntaxError) continue; throw error; }
    const name = row?.title || row?.name;
    if (!orchestratorTitle(name, roster) || !Array.isArray(row.respawnFlags) || ['stopped', 'failed', 'retired'].includes(row.state)) continue;
    const updatedAt = Date.parse(row.updatedAt) || 0;
    if (rows.has(name) && rows.get(name).updatedAt >= updatedAt) continue;
    rows.set(name, { name, updatedAt, model: flag(row.respawnFlags, '--model'), effort: flag(row.respawnFlags, '--effort') });
  }
  return [...rows.values()].sort((a, b) => a.name.localeCompare(b.name));
}

export function checkRulesDigestChange({ repo = kit, changedFiles, now, orchestrators } = {}) {
  if (!changedFiles?.includes(digestPath)) return [];
  return checkRulesDigest(fs.readFileSync(path.join(repo, digestPath), 'utf8'), { now, orchestrators: orchestrators ?? readOrchestratorModels() });
}

export function formatRulesFinding({ code, line, message }) {
  return `${digestPath}${line ? `:${line}` : ''} [${code}] ${message}`;
}

if (isMain(import.meta.url)) {
  try {
    const [file, ...extra] = process.argv.slice(2);
    if (extra.length) throw Error('usage: node scripts/rules-lint.mjs [digest-file]');
    if (file === '--help' || file === '-h') console.log('usage: node scripts/rules-lint.mjs [digest-file]');
    else {
      const issues = file ? checkRulesDigest(fs.readFileSync(file, 'utf8'), { orchestrators: readOrchestratorModels() })
        : checkRulesDigestChange({ changedFiles: [digestPath] });
      for (const finding of issues) console.log(formatRulesFinding(finding));
      if (issues.length) process.exitCode = 1;
    }
  } catch (error) { console.error(`rules-lint: ${error.message}`); process.exitCode = 2; }
}
