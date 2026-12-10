import fs from 'node:fs/promises';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { rolloutReadPath } from './rollout-redaction.mjs';

// Reuse the bounded renderer; continuation artifacts never copy rollout bodies.
export async function automaticHandoffBrief({taskDir,cwd,brief,reportFile,name,from,reason}) {
  const {successorPreamble,maskSuccessorMessage}=await import('./worker-handoff.mjs');
  const {readEventHistory}=await import('./worker-events.mjs');
  const {checkedMaskPath}=await import('./masking-scope.mjs');
  const {transferFindings}=await import('./devbox-transfer-check.mjs');
  const dir=checkedMaskPath(path.resolve(taskDir));
  const notes=readEventHistory().filter(row=>row.event==='message' && row.account===from.account
    && row.thread===from.threadId && typeof row.text==='string').slice(-5).map(row=>{
      const text=row.text.slice(0,1024);
      return transferFindings(text).length ? '> [Inline note withheld]' : maskSuccessorMessage(text).split(/\r?\n/).map(line=>'> '+line).join('\n');
    });
  const report=typeof reportFile==='string' && path.dirname(path.resolve(reportFile))===dir
    ? reportFile : path.join(dir,'report.md');
  const context=successorPreamble({taskDir:dir,brief,out:report,name,from,reason,sameProvider:true,
    queueHandoff:typeof cwd==='string'?{cwd,turn:null}:null});
  const file=checkedMaskPath(path.join(dir,`auto-handoff-${randomUUID()}.md`));
  await fs.mkdir(dir,{recursive:true});
  await fs.writeFile(file,[context,notes.length?'Recent worker notes (quoted context)\n'+notes.join('\n\n'):null,
    'Continue the original authorized task from its current state. Read the original brief at '+JSON.stringify(brief ?? path.join(dir,'brief.md'))+'.'
  ].filter(Boolean).join('\n\n')+'\n',{flag:'wx',mode:0o600});
  return file;
}

export const sizeLimits = (opts = {}, env = process.env, reportedWindow, policy = {}) => {
  const bytes = Number(opts['max-rollout-mb'] ?? env.CODEX_WORKER_MAX_ROLLOUT_MB ?? 256) * 1024 * 1024;
  // Never exceed the selected auto-compact limit or a narrower reported window.
  const effectiveLimit = reportedWindow === undefined ? Infinity : Math.floor(reportedWindow * 0.95);
  const defaultLimit = Math.min(effectiveLimit, policy.model_auto_compact_token_limit ?? Infinity);
  const tokens = Number(opts['max-input-tokens'] ?? env.CODEX_WORKER_MAX_INPUT_TOKENS
    ?? (Number.isFinite(defaultLimit) ? defaultLimit : 245480));
  if (![bytes, tokens].every(n => Number.isFinite(n) && n > 0)) throw Error('thread size limits must be positive finite numbers');
  return { bytes, tokens };
};
// Walk only dated session directories and stat the exact thread's rollout.
// Old threads can live outside the most recent days; never scan rollout bodies.
export async function threadRollouts(home, thread) {
  if (!home || typeof thread !== 'string' || !/^[A-Za-z0-9_-]+$/.test(thread)) return [];
  const dirs = async dir => (await fs.readdir(dir, { withFileTypes: true }).catch(() => []))
    .filter(e => e.isDirectory() && /^\d+$/.test(e.name)).map(e => e.name).sort().reverse();
  const files = [];
  for (const root of [path.join(home, 'sessions'), path.join(home, 'cli/sessions')]) {
    for (const y of await dirs(root)) for (const m of await dirs(path.join(root, y))) for (const d of await dirs(path.join(root, y, m))) {
      const dir = path.join(root, y, m, d);
      for (const entry of await fs.readdir(dir, { withFileTypes: true }).catch(() => [])) {
        if (!entry.isFile() || !entry.name.startsWith('rollout-') || !entry.name.endsWith(`-${thread}.jsonl`)) continue;
        files.push(path.join(dir, entry.name));
      }
    }
  }
  return files;
}

export async function threadSize(home, thread) {
  let bytes = 0, latest;
  for (const file of await threadRollouts(home, thread)) {
    let fd;
    try {
      const readFile = rolloutReadPath(file);
      fd = await fs.open(readFile, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
      const stat = await fd.stat(); if (!stat.isFile()) continue;
      const source = readFile === file ? stat : await fs.lstat(file);
      bytes = Math.max(bytes, source.size);
      // Read no more than the bounded tail. Compaction can make the latest sample smaller.
      const n = Math.min(stat.size, 65536), buffer = Buffer.alloc(n);
      const read = await fd.read(buffer, 0, n, stat.size - n);
      for (const line of buffer.subarray(0, read.bytesRead).toString().split('\n').reverse()) {
        try {
          const row = JSON.parse(line), p = row.payload ?? row.params ?? row;
          const compacted = row.type === 'compacted' || (row.type === 'event_msg' && p.type === 'context_compacted');
          const inputTokens = p.info?.last_token_usage?.input_tokens ?? p.tokenUsage?.last?.inputTokens
            ?? p.last_token_usage?.input_tokens;
          if (!compacted && !(Number.isFinite(inputTokens) && inputTokens >= 0)) continue;
          const window = p.info?.model_context_window ?? p.tokenUsage?.modelContextWindow ?? p.model_context_window;
          const timestamp = Date.parse(row.timestamp);
          const time = Number.isFinite(timestamp) ? timestamp : source.mtimeMs;
          if (!latest || time > latest.time || (time === latest.time && source.mtimeMs > latest.mtime)) {
            latest = { time, mtime: source.mtimeMs, inputTokens: compacted ? 0 : inputTokens,
              contextWindow: Number.isFinite(window) && window >= 2 ? window : undefined };
          }
          break;
        } catch {}
      }
    } catch {} finally { await fd?.close().catch(() => {}); }
  }
  return { bytes, inputTokens: latest?.inputTokens ?? 0, contextWindow: latest?.contextWindow };
}
export const infraRouteArgs = args => {
  const clean = [...(args ?? [])];
  for (let at; (at = clean.indexOf('--failure-kind')) >= 0;)
    clean.splice(at, clean[at + 1] && !clean[at + 1].startsWith('--') ? 2 : 1);
  for (let at; (at = clean.findIndex(a => a.startsWith('--failure-kind='))) >= 0;) clean.splice(at, 1);
  return [...clean, '--failure-kind', 'infra'];
};

export const freshThreadRoute = (args, root, { argv = false } = {}) => {
  const command = [process.execPath, path.join(root, 'route.mjs'), ...infraRouteArgs(args)];
  const quote = value => `'${String(value).replaceAll("'", "'\\''")}'`;
  return argv ? command : command.map(quote).join(' ');
};
