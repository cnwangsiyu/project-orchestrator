# Land a kit change

Run from the kit checkout (or use its absolute script path):

```sh
node scripts/land.mjs --preflight --task "$PWD"  # worker, after committing
node scripts/land.mjs --ready --dry-run
node scripts/test/run-all.mjs --list-suites
node scripts/land.mjs --ready
node scripts/land.mjs --tasks A,B,C --commit A=SHA --commit B=SHA --commit C=SHA
node scripts/land.mjs --task /absolute/path/to/task-or-worktree --commit SHA --suites land-scenarios.mjs,res:test_bytecode.py
```

Except for `--preflight` and `--dry-run`, `land` is the rules owner's publishing command. It uses normal Git access, pushes to kit `origin/main` without force, and, for the installed submodule, updates the parent skills gitlink only after live smoke passes. Give it a task directory with a `worktree` child or one unambiguous Git checkout. Pass the intended worktree explicitly if there are multiple candidates. The commit defaults to its HEAD; an abbreviation resolves to a full commit once, before integration. The board defaults to `orchestrator`; use `--project` for a different board. `--message` records the landing summary and parent pin commit message; it does not rewrite the task commit.

Prefer `--ready` when multiple kit fixes are ready. It scans `$RULES_SHARED/tasks` for
task directories whose `report.md` starts with exactly `DONE`, resolves their kit worktrees
with the same origin as the live kit, and selects HEAD commits not yet landed on freshly fetched
`origin/main`. A task is already landed if its commit is an ancestor, every task-only commit has a patch
equivalent, its tree matches a commit reachable from main, merging it would leave main's tree
unchanged, or its exact task SHA has a publication mapping to a commit reachable from main.
`--dry-run` uses the existing origin/main ref and prints a `SKIP` reason for each already-landed task.
Other repositories, unfinished tasks and ambiguous worktree directories are excluded. `--tasks`
selects explicit task names under that directory or absolute task/worktree paths, without
requiring DONE reports. Repeated `--commit TASK=SHA` pins individual members; omitted members
default to HEAD. Unknown task mappings and duplicate tasks are refused. Every member is pinned
and registered before acquiring the landing lock, and `BATCH MEMBERS` prints the chosen set.
Use one common gate/publication policy for the batch; `--suites`, `--all`, `--accept-not-run`
and the other landing options apply to all selected tasks.

- The ready queue, detached chain state and isolated integration checkouts are under `$RULES_SHARED/kit-landings` (default shared dir: `~/.claude/orchestrator/_shared`). Checkouts and named suite receipts remain there for diagnostics. The checkout paths in a conflict message contain the conflicted index; do not resolve it in the live kit.
- The default `--changed` gate selects related tests and falls back to the full gate for unclassified code changes. A change to code under `scripts/res/`, `scripts/devbox*` or `scripts/lib/devbox*` selects every devbox and res suite of the full gate. `--all` requests the full registry; `--suites` selects exact names from `run-all.mjs --list-suites`. For example, `res:build.mjs` uses the res harness, while `res:test_placement.py` uses isolated unittest discovery. All landing suites go through run-all with remote placement, explicit placement-sized shards and workers, and no local retries. One devbox is preferred; split only when two eligible smaller claims increase concurrency. Removed or changed assertion lines are advisory; review them before accepting the change.
- Both modes use the same placement planner. By default, the plan finishes after one or two failures, so one run finds every failure and leaves receipts for the rest; the third failure stops new suites from being scheduled and lets in-flight suites finish. The gate still fails on any failure. `run-all.mjs --stop-on-failure` stops at the first one; there, multiple devboxes dispatch bounded waves and check receipts before starting the next wave. `--keep-going` runs all selected suites. By default, every observed failure (not skipped suites) is compared in isolation on the clean base; use `--no-explain-failures` to skip that comparison.
- A moving `main` is re-merged under the publication lock. Every selected suite is checked against its recorded input fingerprint after re-merge, including dependencies changed by an upstream commit. Only missing or changed inputs run again. The runner and the transport are inputs of every suite, with each file they load through an import, a URL, a path helper, Python or shell. A computed path that names no file prints `SUITES UNRESOLVED` and makes every production file an input; name the file literally, or review it in `suite-receipts.mjs`. A Git non-fast-forward rejection is still a guard after recheck. No source from the task's dirty working directory is merged.
- `--no-switch` publishes kit main only; it neither installs a release nor publishes the parent pin. A normal landing requires the versioned installation below. It never waits for project runners or checks out files in place.
- The exact pushed commit gets a detached, read-only worktree. Help probes and the two `res` readbacks run **there, before it is visible**. Failed smoke leaves the old release serving, no live-smoke success entry or parent pin, and an updater hold. Successful smoke exchanges the public directory with a prepared directory in one filesystem operation, verifies the new HEAD, then publishes the skills gitlink. An exchange readback failure exchanges back; a later parent-publish failure leaves the hold for inspection (the remote pin might already have advanced). Remote main is never rewound.
- `--rules-push` sends the verified live rules digest. Hubs are left alone unless `--reload-hubs` is explicitly given; tell VAK first. A successful main push records each accepted task SHA and the published batch SHA in the ledger before the live switch. Successful completion writes the landing outcome and marks the task done with the full SHA. Once a push succeeds a later failure names the published revision even if local smoke, pin, or bookkeeping failed.

On the main mini, direct Node suite entries warn when at least two peers are running. The warning does not take a resource, change admission, or stop a suite. The runner preloads the hint for every registered Node suite; existing source-level imports also cover bare `node` invocations outside the runner. Manual origin/main pushes from a retained integration checkout also warn; only land’s own push child gets `KIT_LAND=1`.


## Worker preflight and priority requests

Before writing `DONE`, a kit-change worker commits the final patch and runs
`node scripts/land.mjs --preflight --task "$PWD"` from the worktree. It fetches
current `origin/main` into a private integration checkout, merges the pinned
commit, runs declared CLI smoke and the same selection as `run-all.mjs --changed`,
and prints `PREFLIGHT OK <preflight.json>`. Include that path and commit in the
report. Focused iteration checks do not replace it. Preflight never pushes, installs,
updates hubs, or marks a task done. If the commit changes, repeat preflight.

For a peer waiting on a change, the owner can use `land.mjs --task DIR --priority`
or set the peer request flag with `board.mjs set TASK --project PROJECT --landing-priority`
(`--normal-landing` clears it). The publisher reads that flag at submission; peers
may tell the worker to use `--preflight --priority` too. Priority uses the changed
suite gate plus smoke, goes first among waiters in devbox/Mini2 admission and among
publishable candidates, and never preempts work or bypasses capacity, cleanup or
suite requirements. An explicitly requested batch with a priority member uses the
priority policy for the whole batch. Do not combine it with suite overrides or waivers.

Only commands declared in `scripts/landing-cli.json` get landing help probes. Declare
new user-facing commands there (normally `--help`); internal positional helpers
stay off the manifest and are exercised through their callers' suites. The final
release smoke still includes both `res` live readbacks.

## Concurrent landing gates and receipts

The CLI pins the task commit and starts a detached `land.mjs` owner. Its request,
verified process identity, terminal result and log live under
`$RULES_SHARED/kit-landings/chains`. Repeating the same command follows the same
owner and prints `CHAIN FOLLOW` with its state file while running. A terminal request prints
`CHAIN REPLAY <status> from <time>; no new gate ran; pass --retry to start a fresh gate`
and returns that recorded result without printing old gate output. `--retry` archives the old
terminal receipt and log and starts a new chain for the identical request. It reuses verified
passing suite receipts whose inputs still match, running only failed or incomplete suites.
On a running chain it follows the existing owner.
Closing or killing the caller
leaves that owner and its gate running. `--cancel` on the same command signals only
the verified owner, waits for the gate's existing cleanup path and records failure.
A terminal chain is retried only with `--retry`; it cannot be combined with `--cancel`.
An independent chain watcher survives the caller. An owner lost without a terminal
receipt is marked `orphaned`, not retryable: inspect the named receipt, main and
any retained leases before recovery. Failure or owner loss opens
`TASK-landing-failed` on the task's owning project board, even if other batch
members publish.

The complete `--ready` or `--tasks` set is registered before any lock wait. Other
compatible ready requests registered while the landing lock is occupied are
claimed together. Compatibility includes installation, switch/publication options,
digest lint and accepted native skips. The owner integrates their pinned commits,
runs the union of their requested gates once, then updates every passing task's
board and ledger with the same published SHA. A definitive merge conflict or test
failure splits the batch into smaller groups. Passing groups are checked together;
an interaction failure isolates the conflicting addition. Rejected tasks retain
failure receipts while passing peers can publish. Missing transport evidence,
resource admission and lint failures stop the batch without test bisection.

`BATCH WARN` names a different-policy landing already gating, or a singleton batch
with other ready submissions. It prints each differing flag and value (including
`--accept-not-run` lists) so owners can align the next batch. Warnings are advisory;
running gates and other owners' policies remain under their existing owners.

Failed suites are checked alone on clean main by default. A suite that passes
there runs once alone on the integration tree, with one shard and one worker, before
attribution. A confirmed isolated pass prints `FLAKE (passed in isolation)` and lets
that gate proceed if every other requirement passes. The gate receipt retains its
original failure and the isolated receipt path. Suites skipped because of a recovered flake
are dispatched to complete the same gate, retaining a continuation receipt. An isolated failure is
reported as `caused by this change`; a failing baseline is `pre-existing`.
For a failing baseline the gate also prints `MAIN RED` and queues a `landing-main-red-*` item on the
orchestrator board, which wakes the kit owner. It names the last recorded pass on main and the
commits since then, from stored receipts, without running more suites. Missing,
dirty or incomplete isolated evidence is `UNCONFIRMED` and still blocks the gate.
A known flake with the same base-input fingerprint reuses its isolated baseline
receipt and still requires one isolated candidate pass. A confirmed landing flake
creates a `landing-flake-*` board item. Flakes cannot populate the reusable
passing-receipt cache. `--no-explain-failures`
disables both baseline comparison and isolation; the original failure still blocks.

The landing lock protects integration and final recheck, push and atomic switch.
Candidates that need remote work release the lock, including during recheck.
A passing candidate with matching fingerprints retains its publication turn
through a merge-only recheck. Markdown-only upstream changes never rerun suites. Checkout update locks are acquired
only after the gate and final main check. A main advance triggers another short
integration/recheck and input validation; the non-force push remains the last race
guard. Rules publication, hub reload and task bookkeeping run after those locks
are returned.

Passing remote suite receipts are content-addressed, read-only JSON files under
`kit-landings/receipts`. A suite can print `SUITES REUSED` only when its suite source,
transitive literal imports, subprocess/fixture paths, runner closure, invocation
and Node version match a receipt from an ancestor commit, an identical tree, or a
preflight for a pinned task commit included in the candidate’s task history. Opaque
module expressions and Python sibling imports use conservative wider closures.
Missing files also enter the fingerprint. The runner publishes reusable receipts only after its cleanup broker confirms completion. Mutable, tampered, unrelated-history,
failed, local, flaky and NOT RUN receipts cannot supply a passing result. Verified passes
are saved even when other suites leave the aggregate gate infrastructure-incomplete. This includes
a place whose run fails after its suites passed: they become `INFRA RETRYABLE` with reason
`cleanup-unconfirmed` and run again, and the results of the other places are kept. When mini2's
second clean-up attempt succeeds and its receipts prove it, its results count. A partial
native gate therefore reuses passing devbox suites and still dispatches the missing
native checks; owner acceptance remains necessary for resource-busy native skips.

A worker's own `run-all.mjs --on devbox` run fills the same cache, split runs included,
so the gate does not repeat suites that passed on the same inputs. Commit first: the
run prints `RECEIPTS RECORDED`, or `RECEIPTS NOT RECORDED` with the reason (uncommitted
changes, a checkout edited during the run, a fixture clock, or a substituted transport).
A plain run only records; it always executes its suites. Two rules keep reuse strict:

- A definite failure on some inputs is kept in `kit-landings/receipts-failed`. Passing
  receipts for those same inputs are then ignored until an input changes, so rerunning
  a flaky suite until it passes does not make it reusable.
- Markdown that a suite or its code can read is compared too. A receipt from another run
  is refused after such a document changes. Only the recheck inside one landing ignores
  Markdown-only upstream changes.

The suite runner can also read the cache, using a clean committed source:

```sh
node scripts/test/run-all.mjs --on devbox --files land-scenarios.mjs,landing-concurrency-scenarios.mjs,run-all-scenarios.mjs --shards 1 --parallel 3 --receipt-dir /absolute/task/receipts --report /absolute/task/suites.json
```

It prints `REUSED` with the immutable receipt path and includes reused rows in its
report. Selected suites and fail-fast gates preserve placement-sized fanout;
fail-fast stops further work in each executing lane after a definite failure.
Already running independent placements can finish and return their leases.

## One-time owner migration

Use normal Node ESM resolution (do not enable `--preserve-symlinks` or `--preserve-symlinks-main`). The installed `~/.agents/skills/project-orchestrator` is a **real Git submodule directory**, not a replacement symlink: Git can remove a symlink at a `160000` entry during a nonrecursive parent fast-forward. Each entry inside the directory, including `.git`, links directly to one SHA's physical worktree. A single Darwin `RENAME_SWAP` / Linux `RENAME_EXCHANGE` switches the complete directory. There is no two-rename fallback, missing-path interval, or change to the parent repository schema. A process that had the public directory as its cwd keeps the intact old view. The release store is the ignored sibling `.project-orchestrator-releases/`.

1. Schedule **one** maintenance window for the legacy-to-versioned conversion. Pause new kit admissions and drain legacy callers, including launchd jobs, hub supervisors, hooks, wrappers and legacy sessions using kit paths. Do not blindly kill runners. The CLI also refuses known live caller PIDs; a snapshot of `pgrep` output does not establish quiescence. The owner controls admission; `--quiesced` is an explicit attestation, not an instruction to stop anything.
2. Bootstrap the release-aware commit using the **previous** reviewed `land.mjs` and its normal gate/clean/pin requirements in that window. This is the last in-place install. Keep the window closed through migration. Do not migrate a SHA containing legacy runner implementations. The source must be clean and detached at the parent gitlink. Only ignored Python bytecode caches are allowed; they stay in the original backup. Do not erase unrelated files to make a precheck pass.
3. Run the following on the installation host (no settings, plists, or `_shared/res` edits):

```sh
live="$HOME/.agents/skills/project-orchestrator"
previous=$(git -C "$live" rev-parse HEAD) && test "$previous" = "$(git -C "$HOME/.agents/skills" rev-parse HEAD:project-orchestrator)" || exit 1
node "$live/scripts/kit-release.mjs" migrate --dry-run &&
node "$live/scripts/kit-release.mjs" migrate --quiesced &&
test "$(git -C "$live" rev-parse HEAD)" = "$previous" &&
git -C "$live" rev-parse --show-toplevel --git-common-dir &&
git -C "$HOME/.agents/skills" status --porcelain --untracked-files=no &&
"$HOME/.claude/orchestrator/_shared/res" status
```

Expect a physical `.../trees/<previous>` toplevel, the **existing** submodule common Git directory, and no parent tracked edits. The local worktreeConfig migration moves only the primary's `core.worktree` to its per-worktree config; existing branches, task worktrees and object storage stay in place. An already-configured or ambiguous per-worktree setup is refused rather than overwritten. `original/` preserves the original checkout. For a standalone scratch installation without linked worktrees a separate permanent anchor is used. Once verified, reopen callers. Subsequent ordinary landings need **no maintenance window**.

### Rollback, undo and retention

For rollback use the full SHAs from `SWITCH OK <old> -> <new>`. It is a compare-and-swap to the immediately previous, previously active release, not a checkout of an arbitrary commit:

```sh
node "$live/scripts/kit-release.mjs" rollback --expect "$new" --to "$old" --dry-run &&
node "$live/scripts/kit-release.mjs" rollback --expect "$new" --to "$old" &&
test "$(git -C "$live" rev-parse HEAD)" = "$old"
```

To **undo the layout** (not just one landing), close admissions and drain again. This restores the original directory/inode and its bootstrap SHA, even if later kit main or the parent pin advanced. It does not rewrite either remote, or delete tasks, state or release history. A dirty parent gitlink after a deliberate rewind is expected. The durable updater hold printed by the command prevents an immediate legacy fast-forward. Resolve it with the owner before re-enabling automatic updates.

```sh
current=$(git -C "$live" rev-parse HEAD)
node "$live/scripts/kit-release.mjs" undo --expect "$current" --dry-run &&
node "$live/scripts/kit-release.mjs" undo --expect "$current" --quiesced &&
test "$(git -C "$live" rev-parse --show-toplevel)" = "$live"
```

Collection is a **separate, offline owner operation**, never on the landing critical path. `node "$live/scripts/kit-release.mjs" gc --dry-run --hours 48` shows eligible releases; after pausing admission and draining callers, substitute `--quiesced` for `--dry-run` to collect. Original, current, and immediate predecessor are retained. Last use must predate **both** the age threshold and this boot (verified by kernel boot ID, not inferred from wall time): Node can close all source FDs while still holding a physical helper path. `lsof` (files and cwd) and PID-only `pgrep` check both physical trees and their parked views; busy or inconclusive evidence retains the release. Worktree registration, generation inode, detached SHA, cleanliness (including ignored files) and view contents are checked before removal. Never use a wildcard `rm`, `git worktree remove --force`, or `git submodule update` on the serving checkout.

Public vs. physical paths: hooks, the launchd service arguments (including newly rendered hub/session-health templates), skill discovery, and the public `res` aliases continue to use the stable path. Per-run Node entrypoints, shard forks, Mini2 Python payloads, the `res` command used for claim/return, hub/watch children, launch supervision, and board/sampler probes use the physical checkout. The hub keeps its public launchd identity for reload comparisons but runs probes from its loaded release. `land` observes the public deployment under its publication lock; it never edits the old release. See `scripts/test/kit-release-scenarios.mjs` and `scripts/test/land-scenarios.mjs` for executable examples.

## Digest lint mode

When the merged candidate changes `references/global-rules.md`, landing runs
`checkRulesDigestChange` through that candidate's `scripts/rules-lint.mjs` and
prints every finding and the count. It checks advancing candidates again even
when suite receipts can be reused. `_shared/kit-landing.json` has one switch:
`{"rulesLint":"advisory"}` (default) or `{"rulesLint":"blocking"}`. Advisory
findings continue; blocking findings stop before suites or push. The existing
digest-budget scenario remains a blocking suite in either mode. The rules owner
owns the later digest rewrite and switch; this integration changes no live config.
