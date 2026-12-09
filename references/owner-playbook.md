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

When briefing a reviewer:
- Run kit fixtures through node scripts/test/run-all.mjs (--files NAME,... for a selection), not individual suite entry files.
- PID-only stops: signal only the exact PIDs of your own processes; never use pkill or killall.

Before hand-writing a script for a recurring step, grep references/ and the ledger for an existing command.
