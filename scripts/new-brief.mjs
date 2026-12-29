#!/usr/bin/env node
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { isMain } from './lib/is-main.mjs';
import { parseOptions, publicId } from './lib/task-storage.mjs';
import { replaceRegularFile } from './lib/shared-file.mjs';

const kinds = new Set(['kit-change', 'device', 'review', 'research']);
const usage = 'Usage: new-brief.mjs --kind kit-change|device|review|research --task ID [--dir TASK_DIR]';
const source = new URL('../references/worker-operations.md', import.meta.url);

export function renderBrief(kind, task, text = fs.readFileSync(source, 'utf8')) {
  if (!kinds.has(kind)) throw Error(usage);
  publicId(task, 'task');
  const sentences = [...text.matchAll(/^- <!-- brief:([\w-]+) --> (\S[^\n]*)$/gm)];
  const get = id => {
    const matches = sentences.filter(([, name]) => name === id);
    if (matches.length !== 1) throw Error(`worker-operations.md needs exactly one brief:${id} sentence`);
    return matches[0][2];
  };
  const isKit = kind === 'kit-change', isDevice = kind === 'device', isReview = kind === 'review';
  const scope = isKit ? '- Work only in the named task worktree.\n- [Allowed paths and non-goals.]'
    : isDevice ? '- [Exact registered device, approved app, path, lease owner and baseline.]\n- [Preconditions, expected readbacks and precise cleanup.]'
    : isReview ? '- Review the pinned artifact read-only; workspace-write is only for test-generated files if permitted.\n- Review scope: [stable feature key]\n- Accepted artifact: [same value as --artifact-ref]\n- Acceptance: [PASS only after verification on the real target]\n- Acceptance target: [device, PPE or test runner]\n- Acceptance steps: [exact business steps and expected readback]\n- Acceptance evidence: [receipt or named output]\n- Shipped path: [real production path]\n- Load path: [how the host loads it]\n- [For code, add Feature base and First accepted source as full Git commits; for a re-check, add Blocking findings to re-check.]'
    : '- Read-only.\n- [Questions, permitted sources, and evidence to collect.]';
  const verification = isKit ? `- ${get('kit-suite')}\n- [List focused iteration suites.]\n- After committing the final patch, run \`node scripts/land.mjs --preflight --task "$PWD"\` from the kit worktree. DONE requires PREFLIGHT OK; include the commit and preflight.json path in the report.`
    : isReview ? `- If this review permits kit fixtures: ${get('kit-suite')}\n- [List allowed checks, or state no test execution.]`
    : isDevice ? '- [Sequence of checks and stop conditions; list any allowed fixtures.]'
    : '- [How to distinguish verified from unverified claims. No test execution unless explicitly scoped here.]';
  return `# ${task}\n<!-- brief-kind: ${kind} -->\n\n## Objective\n[What to deliver, and why.]\n\n## Scope\n${scope}\n- ${get(isKit ? 'git-commit' : 'git-readonly')}\n${isDevice ? `- ${get('device-lease')}\n` : ''}\n## Required reading\n1. [Absolute path or pinned artifact.]\n\n## Verification\n${verification}\n- ${get('pid-stops')}\n\n## Handoff\nWrite report.md with exact commands, results and limitations; first line DONE or BLOCKED. Include the concrete model, effort and account.\n${get('worker-ending')}\n`;
}

function main(argv) {
  if (!argv.length || argv.includes('--help') || argv.includes('-h')) { console.log(usage); return; }
  const { opts, pos } = parseOptions(argv, { values: ['kind', 'task', 'dir'] });
  if (pos.length || !opts.task) throw Error(usage);
  const body = renderBrief(opts.kind, opts.task);
  const shared = process.env.RULES_SHARED ?? path.join(os.homedir(), '.claude/orchestrator/_shared');
  const requested = path.resolve(opts.dir ?? path.join(shared, 'tasks', opts.task));
  if (fs.lstatSync(requested, { throwIfNoEntry: false })?.isSymbolicLink()) throw Error('task directory must not be a symlink');
  fs.mkdirSync(requested, { recursive: true, mode: 0o700 });
  const brief = path.join(fs.realpathSync.native(requested), 'brief.md');
  replaceRegularFile(brief, body, { exclusive: true });
  console.log(brief);
}

if (isMain(import.meta.url)) {
  try { main(process.argv.slice(2)); }
  catch (error) { console.error(`new-brief: ${error.message}`); process.exitCode = 1; }
}
