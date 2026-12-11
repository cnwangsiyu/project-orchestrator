#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';
import { fileURLToPath } from 'node:url';

// Rollouts only: usage counters and tool kinds are consumed; bodies never leave
// the parser. All output is numeric aggregates grouped by caller-named lane/day.
const pollingTool = item => {
  const name = item.name ?? item.tool_name ?? '';
  let args = item.arguments ?? item.input ?? {};
  if (typeof args === 'string') { try { args = JSON.parse(args); } catch { args = { command: args }; } }
  if (/wait-done\.mjs/.test(args.cmd ?? args.command ?? '')) return false;
  if (/(?:^|__)(?:sleep|write_stdin|wait)$/.test(name)) return true;
  if (item.type === 'TerminalInteraction') return !item.stdin;
  const command = args.cmd ?? args.command ?? item.command ?? '';
  return typeof command === 'string' && (/\bsleep\s+\d/.test(command)
    || /tools\.(?:write_stdin|clock__sleep)\s*\(/.test(command)
    || /\bkill\s+-0\b/.test(command) || /^\s*(?:res\s+status|codex-worker.*\sstatus\b|tail\s)/.test(command));
};
export async function rolloutCost(file, lane, groups = new Map(), { since = '' } = {}) {
  let lastTotal, pendingPoll = false, turnId = null;
  const seenItems = new Set();
  const lines = readline.createInterface({ input: fs.createReadStream(file), crlfDelay: Infinity });
  try {
    for await (const line of lines) {
      let row; try { row = JSON.parse(line); } catch { continue; }
      const p = row.payload ?? row.params ?? row;
      if (row.type === 'turn_context' || row.method === 'turn/started') turnId = p.turn_id ?? p.turnId ?? p.turn?.id ?? null;
      const items = row.type === 'history_mutation' ? p.items ?? []
        : row.type === 'response_item' ? [p]
        : row.method === 'item/started' || row.type === 'event_msg' && p.type === 'item_completed' ? [p.item] : [];
      for (const item of items) {
        if (!item || !['function_call', 'custom_tool_call', 'toolCall', 'tool_call', 'CommandExecution', 'TerminalInteraction'].includes(item.type)) continue;
        const id = item.call_id ?? item.id;
        if (id && seenItems.has(id)) continue;
        if (id) seenItems.add(id);
        pendingPoll ||= pollingTool(item);
      }
      if (!((row.type === 'event_msg' && p.type === 'token_count') || row.method === 'thread/tokenUsage/updated')) continue;
      const info = p.info ?? p.tokenUsage;
      const total = info?.total_token_usage ?? info?.total;
      const usage = info?.last_token_usage ?? info?.last;
      if (!total || !usage) continue;
      const fingerprint = JSON.stringify(total);
      if (fingerprint === lastTotal) continue; // duplicate usage notifications aren't requests
      lastTotal = fingerprint;
      const context = usage.input_tokens ?? usage.inputTokens;
      const date = new Date(row.timestamp ?? p.timestamp);
      if (!Number.isFinite(context) || context < 0 || !Number.isFinite(date.getTime())) continue;
      const day = date.toISOString().slice(0, 10);
      const poll = pendingPoll; pendingPoll = false;
      if (day < since) continue;
      const key = JSON.stringify([lane, day]);
      if (!groups.has(key)) groups.set(key, { lane, day, requests: 0, sumContext: 0, longRequests: 0,
        pollingRequests: 0, turns: new Map(), inferredTurns: 0 });
      const group = groups.get(key);
      group.requests++; group.sumContext += context;
      group.longRequests += Number(context > 272000); group.pollingRequests += Number(poll);
      const turn = turnId ? `${file}:${turnId}` : `${file}:request:${group.requests}`;
      if (!turnId) group.inferredTurns++;
      group.turns.set(turn, (group.turns.get(turn) ?? false) || poll);
    }
  } finally { lines.close(); }
  return groups;
}
export const costRows = groups => [...groups.values()].map(g => ({ lane: g.lane, day: g.day, requests: g.requests,
  meanContext: Math.round(g.sumContext / g.requests), shareOver272K: g.longRequests / g.requests,
  pollingRequestShare: g.pollingRequests / g.requests, turns: g.turns.size,
  pollingTurnShare: [...g.turns.values()].filter(Boolean).length / g.turns.size, inferredTurns: g.inferredTurns,
})).sort((a, b) => a.day.localeCompare(b.day) || a.lane.localeCompare(b.lane));

async function* rollouts(root) {
  for (const entry of await fs.promises.readdir(root, { withFileTypes: true })) {
    const file = path.join(root, entry.name);
    if (entry.isDirectory() && /^\d+$/.test(entry.name)) yield* rollouts(file);
    else if (entry.isFile() && /^rollout-.*\.jsonl$/.test(entry.name)) yield file;
  }
}
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const args = process.argv.slice(2), lanes = [], groups = new Map();
  let since = '', json = false;
  const usage = 'usage: worker-cost.mjs --lane NAME=SESSION_DIR [--lane NAME=SESSION_DIR ...] [--since YYYY-MM-DD] [--json]';
  try {
    if (args.length === 1 && args[0] === '--help') { console.log(usage); }
    else {
      for (let i = 0; i < args.length; i++) {
        if (args[i] === '--json') json = true;
        else if (args[i] === '--since') { since = args[++i]; if (!/^\d{4}-\d{2}-\d{2}$/.test(since ?? '')) throw Error(usage); }
        else if (args[i] === '--lane') {
          const value = args[++i] ?? '', at = value.indexOf('=');
          if (at < 1 || at === value.length - 1 || !/^[\w.-]+$/.test(value.slice(0, at))) throw Error(usage);
          lanes.push([value.slice(0, at), path.resolve(value.slice(at + 1))]);
        } else throw Error(usage);
      }
      if (!lanes.length || new Set(lanes.map(([name]) => name)).size !== lanes.length) throw Error(usage);
      const seen = new Set();
      for (const [lane, dir] of lanes) for await (const file of rollouts(dir)) {
        const canonical = await fs.promises.realpath(file);
        if (seen.has(canonical)) throw Error('overlapping rollout directories');
        seen.add(canonical); await rolloutCost(canonical, lane, groups, { since });
      }
      const rows = costRows(groups);
      if (json) console.log(JSON.stringify(rows));
      else {
        console.log('lane\tday(UTC)\trequests\tmean context\t>272K share\tpolling turn share\tinferred turns');
        for (const r of rows) console.log([r.lane, r.day, r.requests, r.meanContext,
          (100 * r.shareOver272K).toFixed(1) + '%', (100 * r.pollingTurnShare).toFixed(1) + '%', r.inferredTurns].join('\t'));
        console.log('Polling is a tool-pattern heuristic; without turn IDs each request is an inferred turn. Input includes cached input.');
      }
    }
  } catch (error) { console.error(error.message); process.exitCode = 2; }
}
