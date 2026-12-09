# Owner playbook (from the kit checkout)

```sh
node scripts/land.mjs --task "$task_dir" --dry-run  # then repeat without --dry-run
node scripts/test/run-all.mjs --on devbox --files NAME,...  # --list-suites for names
node scripts/new-brief.mjs --kind kit-change --task "$task" --dir "$task_dir"
node scripts/codex-worker.mjs watch --owner "$ORCHESTRATOR_OWNER"  # arm in the background
scripts/launch --strict-brief --route implement --impact service --project "$project" --name "$task" --cwd "$workspace" --task-dir "$task_dir" --owner "$ORCHESTRATOR_OWNER"
node scripts/board.mjs show --project "$project" --task "$task"
node scripts/tiktok-unattended.mjs run --dry-run --help  # lowercase host branch + tiktok_vesdk WIP carrier ttbuild (Android -dv optional); host CI/coverage-off Build Package fallback; mandatory package verification; references/tiktok-unattended.md
node scripts/codex-worker.mjs rules-push --owner "$ORCHESTRATOR_OWNER"
less ~/.claude/orchestrator/_shared/rules-owner-ledger.md
```

Direct `launch-audit.mjs` checks now require the recorded `--account`, `--model`, `--effort` and `--sandbox`; use the correction command printed by `scripts/launch` when a contract is refused.

In a confirmed no-work queue, `queue-choice --option wait` is capped at 20 minutes from queue entry. An eligible company handoff proceeds automatically when due, even after a prior wait.

When briefing a reviewer:
- Run kit fixtures through node scripts/test/run-all.mjs (--files NAME,... for a selection), not individual suite entry files.
- PID-only stops: signal only the exact PIDs of your own processes; never use pkill or killall.

Before hand-writing a script for a recurring step, grep references/ and the ledger for an existing command.

## Night mode

[Kit config](kit-config.json) enables 23:00–07:00 America/Los_Angeles every night. The shared hook denies orchestrator user cards; never wait for one. Make routine decisions using the recommended or most reasonable option and record `user-queue.mjs decide-night --project PROJECT --what ... --why ... --undo ...`. Continue independent work. Worker-to-owner asks still work.

The [must-ask list](global-rules.md#orchestrator-rules) covers the user's name, credentials/secrets, unapproved spend/quota, irreversible data actions, product/privacy, approved scope/acceptance changes, production release of new capabilities, and physical presence. Park just that item with `user-queue.mjs defer-night --project PROJECT [--task TASK] --kind CATEGORY --question ...` (run `--help` for categories; record no secrets). The queue has a typed `night-deferred` blocker; it does not change the parent task's state or turn the board red. No deadline fires for a user card overnight. Do not propose quota top-ups or reset-card redemptions at night.

At 07:00 run `user-queue.mjs morning --project PROJECT`. Send one Chinese card covering every item in `batch`, and include the exact `batch.marker` in a question so the hook records the batch once. With no reply, keep only those items parked; do not approve them by default. Record any actual approval with its usual scope; the batch is not blanket authorization. Include `decisions` (what/why/undo) in the morning report. The continuation hook nudges owners with pending batches.
