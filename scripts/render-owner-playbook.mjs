#!/usr/bin/env node
import { WORKER_NOTES } from './lib/fixed-worker-notes.mjs';
import { QUEUE_NO_WORK_DEADLINE_MIN } from './lib/pipeline/policy.mjs';
import { isMain } from './lib/is-main.mjs';

export function ownerPlaybook() {
  return [
    '# Owner playbook (from the kit checkout)',
    '',
    '```sh',
    'node scripts/land.mjs --task "$task_dir" --dry-run  # then repeat without --dry-run',
    'node scripts/test/run-all.mjs --on devbox --files NAME,...  # --list-suites for names',
    'node scripts/new-brief.mjs --kind kit-change --task "$task" --dir "$task_dir"',
    'node scripts/codex-worker.mjs watch --owner "$ORCHESTRATOR_OWNER"  # arm in the background',
    'scripts/launch --strict-brief --route implement --impact service --project "$project" --name "$task" --cwd "$workspace" --task-dir "$task_dir" --owner "$ORCHESTRATOR_OWNER"',
    'node scripts/board.mjs show --project "$project" --task "$task"',
    "node scripts/tiktok-unattended.mjs run --dry-run --help  # lowercase host branch + tiktok_vesdk WIP carrier ttbuild (Android -dv optional); host CI/coverage-off Build Package fallback; mandatory package verification; references/tiktok-unattended.md",
    'node scripts/codex-worker.mjs rules-push --owner "$ORCHESTRATOR_OWNER"',
    'less ~/.claude/orchestrator/_shared/rules-owner-ledger.md',
    '```',
    '',
    'Direct `launch-audit.mjs` checks now require the recorded `--account`, `--model`, `--effort` and `--sandbox`; use the correction command printed by `scripts/launch` when a contract is refused.',
    '',
    `In a confirmed no-work queue, \`queue-choice --option wait\` is capped at ${QUEUE_NO_WORK_DEADLINE_MIN} minutes from queue entry. An eligible company handoff proceeds automatically when due, even after a prior wait.`,
    '',
    'When briefing a reviewer:',
    `- ${WORKER_NOTES.kitSuites}`,
    `- ${WORKER_NOTES.pidOnly}`,
    '',
    'Before hand-writing a script for a recurring step, grep references/ and the ledger for an existing command.',
    '',
  ].join('\n');
}

if (isMain(import.meta.url)) {
  if (process.argv.length > 2) console.log('Usage: render-owner-playbook.mjs  # print generated references/owner-playbook.md');
  else process.stdout.write(ownerPlaybook());
}
