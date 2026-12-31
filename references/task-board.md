# Task Board And Shared User Queue

Current task status has one source of truth: `~/.claude/orchestrator/<project>/board.json`.
Each orchestrator answers its project's status and ledger questions from tools:
`scripts/status.mjs` for current status and the project ledger for resource maps, history and decisions.
Do not copy current tasks or the shared user queue into ledgers.

## Ownership And Storage

- Tools write `auto`: worker identity, activity, progress and results. No model turn is needed.
- The orchestrator writes title, next action, blocker, dependencies, deadline, note and state judgement.
- The owning orchestrator raises its cards directly and writes queue card/answer/close events; answers preserve the user's words verbatim.
- Stop hooks use the board to surface work the orchestrator needs to advance. Worker inbox delivery remains the first priority.

Set `ORCH_ROOT` to replace `~/.claude/orchestrator`; shared storage defaults to `<root>/_shared`.
Existing `RULES_SHARED` overrides are honored. With a standalone scratch `RULES_SHARED` directory,
boards are isolated in its `projects/` child; when it ends in `_shared`, boards use its parent.
Tests must set scratch paths and never use real hubs or live orchestrator data.

Board writes use a directory lock plus a same-directory temporary file, fsync and rename.
Orchestrator mutations (`set`, `link`, `unlink`, `remove`) wait at most 1.8 seconds for the board lock,
then fail with `lock busy` rather than hanging. Refresh discovers workers and parses rollout/result
files outside that lock, then attempts a non-blocking compare-and-swap. Concurrent mutations
are preserved by recomputing from the latest board; a busy board defers facts to the next refresh.
One project-scoped single-flight marker coalesces overlapping refreshes, with a pending follow-up
for events that arrive during discovery. Stale locks recover after 30 seconds; refresh markers
also check the owner PID so a slow, still-live refresh is never evicted.
Queue and archive logs are logically append-only JSONL: locked atomic replacement preserves the
entire prior log plus new events, so concurrent readers cannot see a partial append. Unknown
board schema versions and malformed boards fail without overwriting data.

## Board Schema (Version 1)

```json
{
  "schemaVersion": 1,
  "project": "example",
  "updatedAt": "2026-11-16T20:00:00.000Z",
  "tasks": [{
    "id": "T1", "title": "Build feature", "state": "running",
    "next": "Inspect result", "blocker": "", "deps": [], "deadline": null, "note": "",
    "orchestratorUpdatedAt": null, "stateUpdatedAt": "2026-11-16T20:00:00.000Z",
    "stateSource": "worker", "updatedAt": "2026-11-16T20:00:00.000Z",
    "auto": { "updatedAt": "2026-11-16T20:00:00.000Z", "workers": [{
      "name": "feature-worker", "thread": "thread-id", "account": "ttadk",
      "model": "gpt-6.1-sol", "effort": "high", "state": "running",
      "startedAt": "2026-11-16T20:00:00.000Z", "lastActivityAt": "2026-11-16T20:00:00.000Z",
      "currentStep": "running: npm test", "lastProgress": "", "eta": null,
      "tokens": null, "result": null, "finishedAt": null
    }] }
  }]
}
```

States: `queued|running|blocked|waiting-user|review|done|parked|cancelled`. Worker state is its
last lifecycle fact, not the orchestrator's judgement. Internal `runId`, `eventAt`, `updatedAt`
and `_rollout`/`_session`/`_result` cache fields retain merge identity, event precedence and mtime/size caches.
Manual `links` hold `{thread, account?}`. All times except internal event milliseconds are ISO.
An authored source row emptied by `link` retains `aliasOf: "target-task"` and its authored fields;
aliases are omitted from `show` and `status`, including JSON output.

Project defaults: explicit `--project`, then `ORCHESTRATOR_PROJECT`, then the project of the
owner's latest saved worker launch (`ORCHESTRATOR_OWNER`/`CODEX_WORKER_OWNER`). If none resolves,
pass a project; the CLI does not guess another owner's project.

```sh
node scripts/board.mjs set T1 --project example --title "Build feature" --state queued --next "Dispatch" --deps T0 --deadline 2026-11-18T20:00:00Z
node scripts/board.mjs show --project example --task T1 --json
node scripts/board.mjs link T1 --project example --thread thread-id
node scripts/board.mjs refresh --project example --thread thread-id
node scripts/board.mjs set T1 --project example --state done
node scripts/board.mjs archive --project example --done-older-than 7
node scripts/board.mjs remove accidental-task --project example
```

`set` never replaces auto fields. Omitting a field preserves it; `--deps ""` clears dependencies.
`set` on an alias refuses the edit and prints a hint naming the canonical target.
`link` moves the thread's cached worker entry immediately to the target and overrides inference
on later refreshes. An emptied, purely automatic source row is deleted; an authored source row
is retained as a hidden alias. Rows with other attached workers/links remain ordinary tasks.
Relinking flattens aliases to the new target. A best-effort asynchronous refresh fills facts for
a previously unseen thread without delaying `link`.
Task numbers repeat between projects, so `link` first looks up the session's working directory in
`claude agents --json --all`, the listing the board reads for Claude workers. If it is in the
`tasks/<X>` directory of another project, `link` refuses and names that project and task. Project
aliases count as one project, and `_shared/tasks` belongs to `orchestrator` and `rules`.
`--force --reason "TEXT"` links anyway and records the reason on the link (`forced`). If the
directory is unknown (not listed, listing failed, or `--account` names a hub) or is no task
directory, `link` proceeds and says that the project was not checked.

```sh
node scripts/board.mjs unlink T1 --project example --thread thread-id
```

`unlink` removes that one link from the task, with the worker facts that only the link held on it.
The id is full or short, as in `link`; `--account` narrows it. Other links, the task state and its
authored fields stay. An unknown link is an error and changes nothing. A worker whose launch record
or events name the task itself is still found by refresh. A row that `link` created stays; use
`remove` if it should not exist.

`remove <task>` deletes an orchestrator-owned row created by mistake and records the complete row
with `action: "remove"` in `board-archive.jsonl`. Purely automatic rows must first be adopted with
`set`. A live attached worker requires `--force`; force removes the board row, not the worker.
Aliases pointing to the removed task are also archived and deleted. Removal tombstones prevent
old linked workers from reappearing under inferred names; newer lifecycle events or explicit
`set`/`link` can reopen them.
`archive` moves sufficiently old done rows into `board-archive.jsonl`; old worker events cannot
resurrect them. Its aliases are archived too, preventing dangling targets. A new launch/event
after archival, or an explicit `set`, can reopen the task.

## Automatic Worker Facts

Use `codex-worker start/turn --task T1`; the task is saved in public launch metadata and inherited
on continuation. `route.mjs --task T1` passes it to the worker. Without `--task`, the exact launch
name is the task id. A worker start creates an unknown row with title=name and state=running.
Manual links override inferred names. When creating/importing rows, refresh skips workers whose
latest terminal lifecycle event is `finished`/`failed` more than 24 hours old, unless explicitly
linked or observed live. Recent completions (including exactly 24 hours old) enter review;
recent failures enter blocked. Later notes do not make an old completion recent. Existing rows
are not retroactively removed when they age past the cutoff; live/running workers still import.

Every event written by `codex-worker` requests a bounded, non-blocking refresh child, including
start/turn, notes, asks and terminal events. Refresh failure never fails the worker. `show` and
`status` request latest facts even when refresh requests are coalesced for 500 ms off the setup
critical path; terminal events and command exit flush pending requests immediately. Rerouted
workers are inactive; a detached follower is UNKNOWN until new evidence arrives. `show` only
reads: it computes the facts in memory and writes nothing. `status` refreshes first, waiting up to
five seconds for an overlapping refresh before falling back to the latest persisted board; use
`refresh` to persist facts without it. Lifecycle children use non-blocking `refresh --background` and
request a follow-up instead of waiting; rollout parsing reads at most 128 KiB and skips unchanged mtime/size.
`currentStep` is a single line of at most 120 characters; password/token/secret/key/credential
values are masked. Progress is the latest info/progress note. Final results use the worker's
separate `--out`/`codex-last.md` summary, commit hash and pass/fail counts, when present.

A newer running event moves the row to running, finished to review, failed/stalled to blocked
with a provisional worker blocker. The orchestrator reconciles that blocker when processing the result. Parked rows stay parked until the orchestrator changes their state. A newer orchestrator state wins, including blocked/waiting-user; editing
only `next` or `note` does not suppress later lifecycle transitions. Done is an orchestrator
acceptance decision, never inferred from a completed worker. Local PID/activity observations
use `running-workers.mjs`; passive reads never contact hubs, and missing evidence is UNKNOWN.

## Shared User Queue

```sh
node scripts/user-queue.mjs add --project example --task T1 --raised-by OWNER_SESSION_ID --question "Which target?" --option A --option B --recommended A --default "Stay queued" --deadline 2026-11-18T20:00:00Z
node scripts/user-queue.mjs list --open --project example --json
node scripts/user-queue.mjs card QUESTION_ID
node scripts/user-queue.mjs answer QUESTION_ID --choice "The user's exact answer" --note "Optional context"
node scripts/user-queue.mjs close QUESTION_ID
```

`_shared/user-queue.jsonl` folds add/card/answer/ack/close events by id. Open means neither closed
nor acknowledged; an answered item remains visible until its owner receives it. `--all` includes
history. Answers cannot replace an existing answer; choices may be free text, not just an option.

For a device-scoped board card, use `node scripts/user-queue.mjs answer CARD_ID --choice "The user's exact answer" --approved yes|no`. The orchestrator records `yes` only for explicit permission in the user's words and `no` for refusal, deferral, or an answer that doesn't approve the operation. The board records a JSON boolean; only `approved: true` on the current `answered` event authorizes the exact card scope. A linked queue answer also requires the flag, but it does not replace the board answer. See the [card logging procedure](../scripts/board/README.md#card-event-logging).

Add with `--task` moves that task to waiting-user and remembers its prior state. Multiple open
items keep the task waiting until all are resolved. Close also releases a linked wait.
Queue-owned waits remain waiting-user while tools update auto fields; later worker events cannot
silently release an unanswered decision. An explicit orchestrator state judgement still wins.

The existing `worker-inbox-hook.mjs` Stop/SessionStart path delivers answered, unacknowledged
items to `raisedBy`, or to the project owner if no owner was supplied. Only recognized
orchestrator sessions receive them; the Stop-cycle guard still applies. Successful output is
followed by acknowledgement and restoration of linked task state using the latest worker facts
or its prior state. Lock contention leaves delivery pending; no extra daemon is installed.

## Stop And Idle Continuation

At Stop, the hook reads the routed owner's undisposed worker results and the recognized
orchestrator's board. It lists results oldest first (marking those over two hours old), then
prompts for independent ready tasks, stale orchestrator follow-ups, missing board fields and due user cards. Completion writes
these results before attempting delivery; an inbox acknowledgement or ordinary board edit does
not clear them. Use `codex-worker mine --owner <session-id>` to find each item id, then record
its outcome with `codex-worker dispose <item-id> --owner <session-id> --as landed --sha <sha>`
or `--as sent-back|cancelled|handed-off`. For `--as parked`, pass `--reason "why"` and
`--next "concrete follow-up"`. The command writes the linked board task's `next` before recording
the disposition, without changing its state or blocker. Omit `--next` only when the linked task is
already done or parked with a reason in its board note. The command does not create missing tasks.
Abbreviated commit IDs resolve in the current checkout; pass a full SHA outside the commit's repository. To apply
one decision to all of one owner's pending items for a task, replace the item ID with
`--task NAME --project SLUG`. Successful kit landings close pending items for that project and
task at the published commit. Answered asks and proven replacements close automatically;
parallel results are not treated as replacements on task name alone. Project resolution
uses explicit hook project/session metadata or `ORCHESTRATOR_PROJECT`, an exact project title or
board directory match, or the owner's saved worker launches. A session without a project
association can set `ORCHESTRATOR_PROJECT` in its own launch metadata or environment.

Keep a specific next action or a typed blocker for every open task. The board rejects writes
of `blocked`, `review` or `parked` without `dep:<task-id>`, `external:<reason>`,
`user:<decision>` or `resource:<resource or wait condition>`. Run `board.mjs lint` (optionally
with `--project`) to list old rows needing migration; old rows do not prevent unrelated edits.
A dependency must be done, including if archived, and all other dependencies must also be
done before dispatch. For deliberate deferral, set `--state parked --blocker "external:<reason>" --note "reason"`.
`board show` and `status` show the reason. The follow-up Stop after a hook interruption passes
through so the session can finish responding without a Stop loop.

Send user decisions with Chinese AskUserQuestion cards that include the unanswered default and
when it starts. Log the send with `user-queue.mjs card <id>` or an `asked` event in
`_shared/board/cards.ndjson` with `id`, `event`, `at`, `project`, `task`, `title`, `default`
and `defaultAt`. Use `queueId` when a native card represents a shared queue item.
Existing cards without a task id match only on an exact unique title within the project.
Registering a queue item by itself doesn't count as sending a card. The default re-ask interval
is 12 hours. Set `board.mjs set <task> --reask-hours <hours>` for a different interval.
At most four sends in a rolling 24 hours are requested per decision.

After more than two hours since the task's last board change, `review` and `blocked` items
waiting on the orchestrator itself get a follow-up reminder. Use `external:owner …` for an
owner-side blocker. A review with no blocker also qualifies if no linked worker is live and
no card is pending. Dependency, resource, third-party and user waits do not count as owner
follow-ups. Owner-only reminders can run at night; they never ask for a user card.

The existing async re-wake hook checks the board even with no active workers,
and returns a single wake with all the selected items. Stop re-arms it after every wake or
session restart. The synchronous Stop hook and async hook share a project-level nudge budget
of two per item in a rolling hour, at least 25 minutes apart. After three reminders for an
unchanged issue, the guard appends one owner-readable event to
`_shared/board/continuation-escalations.jsonl`. No message is sent to the user by the hook.
The counts in `status.mjs` and the mini duty board include items awaiting dispatch, result
processing or a card, and nudges still awaiting progress.

## Status And Migration

`node scripts/status.mjs [--project example] [--json]` renders one page per project: refreshed
tasks, local live/UNKNOWN workers, open queue items, project resource holds from bounded
`res status`, and mismatches. It flags running without a live worker for >30 minutes, unlinked
live workers, review older than 24 hours, waiting-user without an open item and overdue deadlines.
Unavailable resource observations are UNKNOWN, not free. Record a kit candidate explicitly with
`board.mjs set TASK --project orchestrator --commit SHA`; update or clear the pin (`--commit ''`)
when opening a different candidate. The duty board reconciles evidence-backed state changes only;
see [the reconciler contract and audit](../scripts/board/README.md#状态自动核对).

Once after installation, each orchestrator imports its current tasks with `board set`, links
existing worker threads, and moves outstanding user decisions into the queue. Remove those
current-status sections from the ledger, retaining historical decisions and resource maps.
Use `status`/`user-queue list` thereafter. Do not auto-import old prose or duplicate cards:
the owners reconcile each outstanding decision once.

### Board project aliases and retirement

The board combines the existing `_shared/project-aliases.json` mappings (old → canonical) with the
board-only slugs in `scripts/board/projects.json`: `vak` → `video-agent`, and `project-orchestrator`
and `routing` → `orchestrator`. Do not copy those entries into the global runtime file while both
project directories are present: non-board tools use that file for project-directory resolution.

Readers see the merged board immediately. The first successful canonical refresh or write imports
legacy rows and archive records under the board locks and records the imported slugs atomically in
the canonical board. Duplicate task IDs keep the state, note, next action and blocker from the row
with the newer `stateUpdatedAt`, falling back to that row's `updatedAt`. Owner-authored state wins
timestamp ties against worker-only state, then the canonical row wins ties. Cached worker facts
merge without reapplying old lifecycle events over that state. Subsequent lifecycle events work normally.
The legacy files stay untouched as evidence and are not reimported. After deployment run
`board.mjs refresh --project orchestrator` and `board.mjs refresh --project video-agent` to persist
both imports; do not use an older board writer afterward. Routing nightly review attempts share
`nightly-review-YYYY-MM-DD`; the worker records still retain their individual attempt identities.

The seven-day cutoff uses worker lifecycle timestamps, falling back to finish, activity and start
times when an event timestamp is absent. Rewriting a cached worker row does not make it recent.

Worker-only tasks with only finished/unknown facts strictly older than seven days are not ready
and do not generate task nudges. This does not hide authored tasks or clear worker dispositions.
The config marks `secretary` retired: historical worker facts cannot re-register it in dashboards,
status or continuation, and board writes cannot recreate its directory. Archival data is untouched.

### Project slug changes

The rules owner can preview a rename with `node scripts/project-rename.mjs --from OLD --to NEW --dry-run`.
Deploy alias-aware readers first. `--apply --allow-running` publishes the alias only, even if the
last worker just ended. Both names refer to the same identity, and the old directories remain in
place. Do not start writing through a new slug with older, non-alias-aware tools still active.

For the full `--apply`, pause project dispatch and state writers, including any manual updates
to shared cards or the signing registry, and verify no old or new project worker is live or
unresolved. The tool locks shared state, backs up changed files, moves each distinct project root,
and leaves an old-path link. It changes typed project keys and supported project paths, not free
text or approval fingerprints. Leave the links and alias in place for historical paths and
worker launch receipts. The owning session updates its own `ORCHESTRATOR_PROJECT` separately.
Re-run the same apply after an interruption; `--rollback` uses the journal and backups and
refuses to overwrite files changed since migration. Rollback of the move retains the alias.

## Ready transition evidence

Board writes and refreshes record `readyObserved`, `readySince`, and the latest 32
`readyTransitions` per task. Worker activity, typed blockers and unresolved dependencies
remove readiness; a later ready transition starts a new clock. Notes do not reset it.
Older boards begin the clock on their next observed write/refresh; unknown past ready time
is not inferred from `updatedAt`. Continuation counts include ready task ages.

Use `board.mjs set TASK --project PROJECT --ready-pool devbox-cn` (or
`devbox-cn-light`, `mini2`, `local`, `local-light`, `local-build`) for compatible compute work.
Continuation checks poll every five minutes; normal reminders keep their 25-minute cooldown.
A task ready over 10 minutes with a nonstale capacity block at most five minutes old can
receive an earlier reminder, within the two-per-hour bound. Unknown capacity or a task
without a declared pool cannot support the free-capacity claim. Executors still perform
claim admission. Device and user blockers remain on their own path.

Use `board.mjs set TASK --project PROJECT --landing-priority` for a kit peer request
that others are waiting on. The lander reads `landingPriority` at submission. Clear
it with `--normal-landing`. See [landing priority](landing.md#worker-preflight-and-priority-requests).
