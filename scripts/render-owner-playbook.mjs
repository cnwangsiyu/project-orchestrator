#!/usr/bin/env node
import { WORKER_NOTES } from './lib/fixed-worker-notes.mjs';
import { QUEUE_NO_WORK_DEADLINE_MIN } from './lib/pipeline/policy.mjs';
import { readNightMode } from './lib/night-mode.mjs';
import { isMain } from './lib/is-main.mjs';

export function ownerPlaybook() {
  const nightMode = readNightMode();
  return [
    '# Owner playbook (from the kit checkout)',
    '',
    '```sh',
    'node scripts/land.mjs --task "$task_dir" --dry-run  # then repeat without --dry-run',
    'node scripts/test/run-all.mjs --on devbox --files NAME,... --shards 3 --parallel 3  # --list-suites for names',
    'node scripts/new-brief.mjs --kind kit-change --task "$task" --dir "$task_dir"',
    'node scripts/codex-worker.mjs watch --owner "$ORCHESTRATOR_OWNER"  # arm in the background',
    'scripts/launch --strict-brief --route implement --impact service --project "$project" --name "$task" --cwd "$workspace" --task-dir "$task_dir" --owner "$ORCHESTRATOR_OWNER"',
    'node scripts/board.mjs show --project "$project" --task "$task"',
    "node scripts/tiktok-unattended.mjs run --dry-run --help  # lowercase host branch + tiktok_vesdk WIP carrier ttbuild (Android -dv optional); host CI/coverage-off Build Package fallback; mandatory package verification; references/tiktok-unattended.md",
    'node scripts/codex-worker.mjs rules-push --owner "$ORCHESTRATOR_OWNER"',
    'less ~/.claude/orchestrator/_shared/rules-owner-ledger.md',
    '```',
    'Direct `launch-audit.mjs` checks now require the recorded `--account`, `--model`, `--effort` and `--sandbox`; use the correction command printed by `scripts/launch` when a contract is refused.',
    `In a confirmed no-work queue, \`queue-choice --option wait\` is capped at ${QUEUE_NO_WORK_DEADLINE_MIN} minutes from queue entry. An eligible company handoff proceeds automatically when due, even after a prior wait.`,
    'Dispatch independent tasks together. Run Android/Linux builds on devboxes while unsigned iOS builds run on mini2; collect device proof from an available baseline while a new build waits. Keep each resource in its own watched executor and return it before queueing. For any project repo, put independent test commands in a JSON list (strings or `{id, command}` entries), then run:',
    '',
    '```sh',
    'node scripts/devbox-run.mjs --project "$project" --task "$task" --repo "$workspace" --ref worktree --commands-file "$task_dir/commands.json" --shards 3 --cores 2 --memory 4 --disk-gib 2 --out "$task_dir/devbox" --need node',
    'node scripts/devbox-run.mjs --project "$project" --task "$task" --repo "$workspace" --units-file "$task_dir/test-files.txt" --shards 3 --cores 2 --mem-gib 4 --disk-gib 2 -- \'node --test {units}\'',
    'node scripts/board.mjs set "$task" --project "$project" --state queued --next "run focused tests" --ready-pool devbox-cn',
    '```',
    '',
    'Use at most the number of independent units for shards. --cores and --memory are per claim; with --workers they are per worker. Receipts retain each unit result and claim return. A devbox acquiring state precedes admission; preparing/launching records upload and setup; running requires a remote command-start marker. yield-requested is advisory demand, not permission to interrupt an active claim. Keep CPU/memory/disk and I/O admission floors. Independent remote full suites may overlap for one owner. A live temporary cap requires measured contention and a review deadline; propose its exact lift to the owner rather than editing shared configuration from a worker.',
    'Standalone iOS logs accept 1..7200 seconds within the remaining lease. Warm bound WDA screenshots and UI reads overlap that relay; cold setup and a second relay remain exclusive. launch --out has a separate 60-second attachment limit.',
    '',
    "1. Run the brief's business scenario on the real device, PPE or test target. On failure, identify environment (install, permission, device state, network) versus source before a source fix. Restore/retry the environment without opening a review for it.",
    '2. If explicitly A–D or requested by the user, route review of the exact accepted artifact. Use `--review-scope FEATURE` on every pass and fix, regardless of task name. Include the steps, target and real host loading path in the [review brief](review-rubric.md).',
    '3. After a valid BLOCK, fix only the listed shipped scenario, rerun acceptance, then re-check only those blockers. Backlog P2/notes/NIT without fixing them here. After two passes, land if the feature meets acceptance or cut scope; do not open another patch/review loop. A fresh explicit user request may authorize another pass.',
    '4. Pin `Feature base` and `First accepted source` as full Git commits. Use the same feature scope for fixes and `land.mjs --review-scope FEATURE`; the audit prints the base-to-first-accepted and base-to-candidate non-test source additions. If growth is more than 50% **or** more than 150 lines, stop, reduce the patch to the blocking scenario or cut scope and re-accept; never reset the baseline on a fix. For unreviewed features under repair, put those pins in the fix brief.',
    '',
    `- ${WORKER_NOTES.kitSuites}`,
    `- ${WORKER_NOTES.pidOnly}`,
    'Before hand-writing a script for a recurring step, grep references/ and the ledger for an existing command.',
    '',
    "## Night mode",
    '',
    `[Kit config](kit-config.json) enables ${nightMode.start}–${nightMode.end} ${nightMode.tz} every night. The shared hook denies orchestrator user cards; never wait for one. Make routine decisions using the recommended or most reasonable option and record \`user-queue.mjs decide-night --project PROJECT --what ... --why ... --undo ...\`. Continue independent work. Worker-to-owner asks still work.`,
    "The [must-ask list](global-rules.md#orchestrator-rules) covers the user's name, credentials/secrets, unapproved spend/quota, irreversible data actions, product/privacy, approved scope/acceptance changes, production release of new capabilities, and physical presence. Park just that item with `user-queue.mjs defer-night --project PROJECT [--task TASK] --kind CATEGORY --question ...` (run `--help` for categories; record no secrets). The queue has a typed `night-deferred` blocker; it does not change the parent task's state or turn the board red. No deadline fires for a user card overnight. Do not propose quota top-ups or reset-card redemptions at night.",
    "At 07:00 run `user-queue.mjs morning --project PROJECT`. Send one Chinese card covering every item in `batch`, and include the exact `batch.marker` in a question so the hook records the batch once. With no reply, keep only those items parked; do not approve them by default. Record any actual approval with its usual scope; the batch is not blanket authorization. Include `decisions` (what/why/undo) in the morning report. The continuation hook nudges owners with pending batches.",
  ].join('\n');
}

if (isMain(import.meta.url)) {
  if (process.argv.length > 2) console.log('Usage: render-owner-playbook.mjs  # print generated references/owner-playbook.md');
  else process.stdout.write(ownerPlaybook());
}
