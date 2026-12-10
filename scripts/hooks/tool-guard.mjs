#!/usr/bin/env node
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { evaluate } from '../lib/tool-guard-rules.mjs';
import { settings, count, hookError } from '../lib/tool-guard-state.mjs';
import { isNightMode, nightCardDenial } from '../lib/night-mode.mjs';
import { hookDeadlineMs } from '../lib/hook-deadline.mjs';

export function bashDecision(toolInput, cwd, { config, native = false, host = os.hostname(), env = process.env } = {}) {
  if (typeof toolInput?.command !== 'string' || !path.isAbsolute(cwd ?? '')) throw Error('bad Bash input');
  return evaluate({ tool: 'Bash', command: toolInput.command, cwd: toolInput.cwd || toolInput.workdir || cwd, host,
    background: native ? toolInput.run_in_background : toolInput.run_in_background === true,
    env: { GIT_DIR: env.GIT_DIR, GIT_WORK_TREE: env.GIT_WORK_TREE, KIT_LOCAL_SUITE: env.KIT_LOCAL_SUITE, KIT_LAND: env.KIT_LAND, KIT_ALLOW_PATTERN_KILL: env.KIT_ALLOW_PATTERN_KILL } }, config);
}
async function stdin() {
  const chunks = []; let size = 0;
  for await (const chunk of process.stdin) {
    if ((size += chunk.length) > 524288) throw Error('oversize input');
    chunks.push(chunk);
  }
  return Buffer.concat(chunks).toString();
}
async function main() {
  const [mode, arg] = process.argv.slice(2), replay = mode === '--dry-run', native = mode === '--native';
  let stage = 'input';
  const timer = setTimeout(() => { if (!replay) hookError('deadline'); process.exit(0); }, hookDeadlineMs('toolGuard'));
  try {
    const readConfig = () => settings();
    if (native && !readConfig().nativeHooks) return;
    let result;
    if (mode === '--shim') {
      result = evaluate({ tool: 'Bash', argv: [arg], env: { KIT_ALLOW_PATTERN_KILL: process.env.KIT_ALLOW_PATTERN_KILL } }, readConfig());
    } else if (mode === '--pre-push') {
      const refs = (await stdin()).trim().split('\n').map(line => line.split(' ')[2]);
      result = evaluate({ tool: 'pre-push', remote: arg, refs, env: { KIT_LAND: process.env.KIT_LAND } }, readConfig());
    } else {
      const input = JSON.parse(await stdin());
      if (!input || !['PreToolUse','PostToolUse'].includes(input.hook_event_name)) return;
      const pre = input.hook_event_name === 'PreToolUse';
      if (input.tool_name === 'Bash' && pre) result = bashDecision(input.tool_input, input.cwd, { config: readConfig(), native });
      else if (input.tool_name === 'AskUserQuestion' && !native) {
        const { cardOwner, checkMorningCard, recordCard, nightBatchMarker } = await import('../lib/tool-guard-cards.mjs');
        const owner = await cardOwner(input);
        if (!owner) return;
        const now = new Date(Date.now()), questions = input.tool_input?.questions;
        if (pre && isNightMode(now)) result = { action: 'block', rule: 'night-mode', kind: 'user-card', message: nightCardDenial() };
        else if (pre) {
          if (nightBatchMarker(questions)) result = checkMorningCard(questions, owner.project(), now);
          if (!result) result = evaluate({ tool: input.tool_name, sessionKind: 'orchestrator', questions }, readConfig());
        } else if (!replay && (nightBatchMarker(questions) || readConfig().H4) && recordCard(input, owner.project(), now)) {
          result = { action: 'allow', rule: 'H4', kind: 'card-recorded' };
        }
      }
    }
    if (!result) return;
    if (replay) { console.log(JSON.stringify({ action: result.action, rule: result.rule, kind: result.kind })); return; }
    stage = 'counters';
    // The independent command/git adapters must work even in worker sandboxes
    // with a read-only shared directory. Their anonymous counters are best effort.
    if (mode === '--shim' || mode === '--pre-push' || result.rule === 'night-mode') { try { count(result); } catch { hookError(stage); } }
    else count(result);
    if (result.action === 'block') {
      if (native) console.log(JSON.stringify({ hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: result.message } }));
      else { console.error(result.message); process.exitCode = mode === '--shim' ? 126 : 2; }
    } else if (result.action === 'hint') console.log(JSON.stringify({ hookSpecificOutput: { hookEventName: 'PreToolUse', additionalContext: result.message } }));
  } catch { if (!replay) hookError(stage); }
  finally { clearTimeout(timer); }
}
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) await main();
