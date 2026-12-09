# Land a kit change

Run from the kit checkout (or use its absolute script path):

```sh
node scripts/land.mjs --task /absolute/path/to/task-or-worktree --dry-run
node scripts/test/run-all.mjs --list-suites
node scripts/land.mjs --task /absolute/path/to/task-or-worktree --commit SHA --suites land-scenarios.mjs,res:test_bytecode.py
```

`land` is the rules owner's publishing command, not a worker test command. It uses normal Git access, pushes to kit `origin/main` without force, and, for the installed submodule, updates the parent skills gitlink only after live smoke passes. Give it a task directory with a `worktree` child or one unambiguous Git checkout. Pass the intended worktree explicitly if there are multiple candidates. The commit defaults to its HEAD; an abbreviation resolves to a full commit once, before integration. The board defaults to `orchestrator`; use `--project` for a different board. `--message` records the landing summary and parent pin commit message; it does not rewrite the task commit.

- The queue and isolated integration checkouts are under `$RULES_SHARED/kit-landings` (default shared dir: `~/.claude/orchestrator/_shared`). Checkouts and named suite receipts remain there for diagnostics. The checkout paths in a conflict message contain the conflicted index; do not resolve it in the live kit.
- The default `--changed` gate selects related tests and falls back to the full gate for unclassified code changes. `--all` requests the full registry; `--suites` selects exact names from `run-all.mjs --list-suites`. For example, `res:build.mjs` uses the res harness, while `res:test_placement.py` uses isolated unittest discovery. All landing suites go through run-all with remote placement, explicit placement-sized shards and workers, and no local retries. One devbox is preferred; split only when two eligible smaller claims increase concurrency. Removed or changed assertion lines are advisory; review them before accepting the change.
- A moving `main` is re-merged. A same-file overlap reruns the gate; a disjoint update reuses the receipt. A Git non-fast-forward rejection is still a guard after recheck. No source from the task's dirty working directory is merged.
- `--no-switch` skips the live switch (and parent pin publication), not the kit push. The regular SessionStart updater is still independent of this operator choice. The live switch waits for the installed runners, checks the live checkout is clean and detached, and checks out the exact tested commit under Git's normal worktree locking. Do not edit the installed checkout during a landing.
- The post-switch smoke invokes help for changed CLI entries and reads `res status` and a no-lease placement probe. On a smoke failure the command restores the prior live revision; it never force-rewinds remote main. The printed auto-update hold prevents another SessionStart from putting the unverified revision back. Land a repair through the same command to clear it. If restore fails, inspect live HEAD and the printed hold before doing anything else.
- `--rules-push` sends the verified live rules digest. Hubs are left alone unless `--reload-hubs` is explicitly given; tell VAK first. Successful completion writes the ledger and marks the task done with the full SHA. Once a push succeeds a later failure names the published revision even if local smoke, pin, or bookkeeping failed.

On the main mini, direct Node suite entries warn when at least two peers are running. The warning does not take a resource, change admission, or stop a suite. The runner preloads the hint for every registered Node suite; existing source-level imports also cover bare `node` invocations outside the runner. Manual origin/main pushes from a retained integration checkout also warn; only land’s own push child gets `KIT_LAND=1`.
# Digest lint mode

When the merged candidate changes `references/global-rules.md`, landing runs
`checkRulesDigestChange` through that candidate's `scripts/rules-lint.mjs` and
prints every finding and the count. It checks advancing candidates again even
when suite receipts can be reused. `_shared/kit-landing.json` has one switch:
`{"rulesLint":"advisory"}` (default) or `{"rulesLint":"blocking"}`. Advisory
findings continue; blocking findings stop before suites or push. The existing
digest-budget scenario remains a blocking suite in either mode. The rules owner
owns the later digest rewrite and switch; this integration changes no live config.
