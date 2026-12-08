import fs from 'node:fs';
import path from 'node:path';
import { checkedMaskPath } from './masking-scope.mjs';
import { maskLogText } from './nightly-audit.mjs';
import { resLaunchOutputDir } from './launch-paths.mjs';
import { readEventHistory } from './worker-events.mjs';

const TASK_BYTES = 8192;
const SCAN_BYTES = 65536;
const FINAL_BYTES = 2048;
const FINAL_LINES = 12;
const INVENTORY_LIMIT = 20;
const SHA_LIMIT = 16;
const PREAMBLE_BYTES = 24 * 1024;
const mask = text => maskLogText(text).text;
const clip = (text, bytes) => {
  const buffer = Buffer.from(text);
  return buffer.length <= bytes ? text : buffer.subarray(0, bytes).toString().replace(/\uFFFD$/, '');
};
const display = (value, bytes = 1024) => clip(JSON.stringify(value), bytes);

// Inspect only named task artifacts. Do not follow links or block on a special file.
const readPrefix = file => {
  let fd;
  try {
    fd = fs.openSync(checkedMaskPath(file), fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
    const stat = fs.fstatSync(fd);
    if (!stat.isFile() || stat.nlink !== 1) return null;
    const buffer = Buffer.alloc(Math.min(stat.size, SCAN_BYTES));
    const bytes = fs.readSync(fd, buffer, 0, buffer.length, 0);
    const text = buffer.toString('utf8', 0, bytes);
    const truncated = bytes < stat.size;
    // Do not redact or quote half a line from a file cut at the read limit.
    return { size: stat.size, text: mask(truncated ? text.slice(0, text.lastIndexOf('\n') + 1) : text), truncated };
  } catch { return null; }
  finally { if (fd !== undefined) fs.closeSync(fd); }
};

const artifactList = dir => {
  try {
    const names = fs.readdirSync(checkedMaskPath(dir), { withFileTypes: true })
      .filter(entry => entry.isFile() && /\.(?:md|txt|prompt)$/i.test(entry.name)
        && /(?:^|[._-])(?:brief|report|review|prompt|turn\d*)(?:[._-]|$)/i.test(entry.name))
      .map(entry => entry.name).sort();
    const lines = names.slice(0, INVENTORY_LIMIT).flatMap(name => {
      try {
        const stat = fs.lstatSync(path.join(dir, name));
        return stat.isFile() ? [`- ${display(name, 260)} (${stat.size} bytes)`] : [];
      } catch { return []; }
    });
    if (names.length > INVENTORY_LIMIT) lines.push('[More task artifacts omitted]');
    return lines.join('\n');
  } catch { return ''; }
};

const predecessorFinal = (dir, out) => {
  const fallback = path.join(dir, 'codex-last.md');
  const outputDir = out && path.dirname(path.resolve(out));
  const preferred = [dir, resLaunchOutputDir(dir)].includes(outputDir) && /\.(?:md|txt)$/i.test(out)
    ? path.resolve(out) : null;
  for (const file of new Set([preferred, fallback].filter(Boolean))) {
    const final = readPrefix(file);
    if (final) return { file, ...final };
  }
  return { file: fallback, text: '', truncated: false };
};

const commitShas = (from, final) => {
  let notes = [];
  if (from.account && from.threadId) try {
    notes = readEventHistory().filter(row => row.event === 'message' && row.account === from.account
      && row.thread === from.threadId && typeof row.text === 'string').slice(-32)
      .map(row => mask(row.text.slice(0, 500)));
  } catch { /* An unavailable event history must not block replacement. */ }
  const shas = new Set();
  for (const text of [final, ...notes]) {
    let commitSection = false;
    for (const line of text.split('\n')) {
      // Recognize reported Git IDs, not arbitrary hex values copied out of a note.
      const commitContext = /\b(?:commit(?:s|ted)?|shas?|landed|cherry-pick(?:ed)?)\b/i.test(line);
      if (/^#+\s/.test(line)) commitSection = commitContext;
      if (!commitContext && !commitSection) continue;
      for (const [sha] of line.matchAll(/(?<![\w-])(?:[a-f0-9]{64}|[a-f0-9]{7,40})(?![\w-])/gi)) {
        shas.add(sha.toLowerCase());
        if (shas.size >= SHA_LIMIT) return [...shas];
      }
    }
  }
  return [...shas];
};

export function successorPreamble({ name, taskDir, brief, out, from, reason, laneSummary }) {
  const dir = path.resolve(taskDir);
  const taskFile = path.join(dir, 'task.md');
  const task = readPrefix(taskFile);
  const standing = task?.text.split(/\r?\n/).find(line => /\b(?:no push|do not push|local(?: commit)? only|local-only|no live)\b/i.test(line));
  const { file, text, truncated } = predecessorFinal(dir, out);
  const excerpt = clip(text.split('\n').slice(0, FINAL_LINES).join('\n'), FINAL_BYTES).trim();
  const shas = commitShas(from, text);
  const inventory = artifactList(dir);
  const sections = mask([
    '# Fresh-thread handoff',
    `Task: ${display(name ?? path.basename(dir))}\nTask directory: ${display(dir)}`,
    `Prior thread: ${clip(from.threadId ?? '(not created)', 200)}\nReplacement reason: ${clip(reason, 128)}`,
    brief ? `Original brief: ${display(brief)}` : null,
    inventory ? `## Task artifacts (names and sizes only)\n${inventory}` : null,
    task?.size <= TASK_BYTES && !task.truncated
      ? `## Original task.md (${display(taskFile)})\n${clip(task.text, TASK_BYTES)}`
      : `Original task instructions: ${display(taskFile)} (contents not included)`,
    standing ? `Standing constraints: ${clip(standing.trim(), 512)}` : null,
    `## Prior final message: ${display(file)}\n${excerpt || '(unavailable)'}${truncated || excerpt !== text.trim() ? '\n[Prior final truncated]' : ''}`,
    shas.length ? `Commit SHAs mentioned by the predecessor: ${shas.join(', ')}. They may be local-only, not on origin/main. Run \`git worktree list\` in the skill repo and \`git -C <worktree> rev-parse --verify <sha>^{commit}\` to locate and verify them.` : null,
    'Verify what the prior thread already did before redoing side effects. Follow the new turn message below for what to do next.',
    laneSummary ? clip(laneSummary, 512) : null,
  ].filter(Boolean).join('\n\n'));
  const heading = '\n\n## New turn message';
  const omitted = '\n[Handoff truncated]';
  return Buffer.byteLength(sections + heading) <= PREAMBLE_BYTES ? sections + heading
    : clip(sections, PREAMBLE_BYTES - Buffer.byteLength(omitted + heading)) + omitted + heading;
}

// Keep the existing masking of the latest message when resuming an oversized thread.
export const maskSuccessorMessage = mask;
