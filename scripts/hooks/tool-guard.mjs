#!/usr/bin/env node
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { evaluate } from '../lib/tool-guard-rules.mjs';
import { settings, count, hookError, receipt } from '../lib/tool-guard-state.mjs';
import { isNightMode, nightCardDenial } from '../lib/night-mode.mjs';
import { hookDeadlineMs } from '../lib/hook-deadline.mjs';

class InputError extends Error {}
const object = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const absolute = value => typeof value === 'string' && path.isAbsolute(value) && !value.includes('\0');

export function bashDecision(toolInput, cwd, { config, native = false, host = os.hostname(), env = process.env } = {}) {
  const workdir = toolInput?.cwd || toolInput?.workdir || cwd;
  if (typeof toolInput?.command !== 'string' || !absolute(cwd) || typeof workdir !== 'string' || workdir.includes('\0')) throw new InputError('invalid-bash');
  return evaluate({ tool: 'Bash', command: toolInput.command, cwd: path.resolve(cwd, workdir), host,
    background: native ? toolInput.run_in_background : toolInput.run_in_background === true,
    env: { GIT_DIR: env.GIT_DIR, GIT_WORK_TREE: env.GIT_WORK_TREE, KIT_LOCAL_SUITE: env.KIT_LOCAL_SUITE, KIT_LAND: env.KIT_LAND, KIT_ALLOW_PATTERN_KILL: env.KIT_ALLOW_PATTERN_KILL } }, config);
}
async function stdin() {
  const chunks = []; let size = 0;
  try {
    for await (const chunk of process.stdin) {
      if ((size += chunk.length) > 524288) throw new InputError('input-too-large');
      chunks.push(chunk);
    }
  } catch (error) { throw error instanceof InputError ? error : new InputError('input-read'); }
  return Buffer.concat(chunks).toString();
}
function envelope(raw) {
  if (!raw.trim()) throw new InputError('input-empty');
  let input;
  try { input = JSON.parse(raw); } catch { throw new InputError('invalid-json'); }
  if (!object(input) || typeof input.hook_event_name !== 'string' ||
      (['PreToolUse', 'PostToolUse'].includes(input.hook_event_name) && typeof input.tool_name !== 'string')) throw new InputError('invalid-envelope');
  return input;
}
function pushRefs(raw) {
  if (!raw.trim()) return [];
  return raw.trimEnd().split('\n').map(line => {
    const m = /^\S+ ([a-f0-9]{40}|[a-f0-9]{64}) (refs\/\S+) ([a-f0-9]{40}|[a-f0-9]{64})$/.exec(line);
    if (!m || m[1].length !== m[3].length) throw new InputError('invalid-git-refs');
    return m[2];
  });
}
async function main() {
  const [mode, arg] = process.argv.slice(2), replay = mode === '--dry-run', native = mode === '--native';
  const surface = mode === '--pre-push' ? 'git-pre-push' : mode === '--shim' ? 'shim' : native ? 'native' : 'claude';
  const selfTest = process.env.TOOL_GUARD_SELF_TEST === '1';
  let stage = 'input', rule = surface === 'git-pre-push' ? 'H2' : null;
  const failed = (stage, kind) => {
    if (replay) return;
    hookError(stage, kind);
    receipt(surface, { rule, action: 'fail-open', kind }, selfTest);
  };
  const timer = setTimeout(() => { failed('deadline', 'deadline'); process.exit(0); }, hookDeadlineMs('toolGuard'));
  try {
    let config;
    const readConfig = () => {
      stage = 'settings';
      config ??= settings();
      stage = 'evaluation';
      return config;
    };
    if (native && !readConfig().nativeHooks) return;
    stage = 'input';
    let result;
    if (mode === '--shim') {
      result = evaluate({ tool: 'Bash', argv: [arg], env: { KIT_ALLOW_PATTERN_KILL: process.env.KIT_ALLOW_PATTERN_KILL } }, readConfig());
    } else if (mode === '--pre-push') {
      const refs = pushRefs(await stdin());
      result = evaluate({ tool: 'pre-push', remote: arg, refs, cwd: process.cwd(), env: { KIT_LAND: process.env.KIT_LAND } }, readConfig());
    } else {
      const input = envelope(await stdin());
      if (!['PreToolUse','PostToolUse'].includes(input.hook_event_name)) return;
      const pre = input.hook_event_name === 'PreToolUse';
      if (input.tool_name === 'Bash' && pre) result = bashDecision(input.tool_input, input.cwd, { config: readConfig(), native });
      else if (input.tool_name === 'AskUserQuestion' && !native) {
        rule = 'H4'; stage = 'evaluation';
        const { cardOwner, checkMorningCard, recordCard, nightBatchMarker } = await import('../lib/tool-guard-cards.mjs');
        const owner = await cardOwner(input);
        if (!owner) return;
        const now = new Date(Date.now()), questions = input.tool_input?.questions;
        if (pre && isNightMode(now)) result = { action: 'block', rule: 'night-mode', kind: 'user-card', message: nightCardDenial() };
        else {
          if (!Array.isArray(questions) || questions.some(q => typeof q?.question !== 'string' || !Array.isArray(q.options) ||
              !q.options.length || q.options.some(o => typeof o?.label !== 'string'))) throw new InputError('invalid-card');
          if (pre) {
            if (nightBatchMarker(questions)) result = checkMorningCard(questions, owner.project(), now);
            if (!result) result = evaluate({ tool: input.tool_name, sessionKind: 'orchestrator', questions }, readConfig());
          } else if (!replay && (nightBatchMarker(questions) || readConfig().H4) && recordCard(input, owner.project(), now)) {
            result = { action: 'allow', rule: 'H4', kind: 'card-recorded' };
          }
        }
      }
    }
    if (!result) return;
    if (replay) { console.log(JSON.stringify({ action: result.action, rule: result.rule, kind: result.kind })); return; }
    if (result.rule) receipt(surface, result, selfTest);
    if (!selfTest && (surface !== 'git-pre-push' || result.action === 'block')) {
      try { count(result); } catch { hookError('counters', 'counters'); }
    }
    if (result.action === 'block') {
      if (native) console.log(JSON.stringify({ hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: result.message } }));
      else { console.error(result.message); process.exitCode = mode === '--shim' ? 126 : 2; }
    } else if (result.action === 'hint') console.log(JSON.stringify({ hookSpecificOutput: { hookEventName: 'PreToolUse', additionalContext: result.message } }));
  } catch (error) {
    if (error instanceof InputError) failed('input', error.message);
    else failed(stage, stage);
  }
  finally { clearTimeout(timer); }
}
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) await main();
