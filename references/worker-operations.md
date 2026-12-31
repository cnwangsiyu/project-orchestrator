# Worker operations

Execution reference for workers and targeted orchestrator lookups. route.mjs and codex-worker.mjs
support `--help`; outcome.mjs and heavy-build.sh use this reference/targeted source headers,
and `res take-build --help` is also available. Keep planning/acceptance decisions
in [SKILL.md](../SKILL.md); do not load this file merely to repeat launcher output.

- [Identity, launch and follow](#identity-launch-and-follow)
- [Workspaces](#workspaces)
- [Lifecycle and recovery](#lifecycle-and-recovery)
- [Orchestrator models](#orchestrator-models)
- [Outcome corrections](#outcome-corrections)
- [Brief inputs and reports](#brief-inputs-and-reports)

## Identity, launch and follow

The rules owner upgrades shared global CLIs at one controlled point when no worker is running.

For irreversible external work, launch with `--no-auto-continue`; otherwise proven `transport-failed` turns receive one 60-second same-thread continuation, with `[transport-retry]` owner alerts and a manual command after a second failure (transport failures never advance the quality ladder).

Load deferred SendMessage/ListAgents when using Claude messaging; ListAgents names this session.
Prefix worker names with the project slug. `claude agents --json` lists live workers; `--all` includes
finished ones. Treat missing status fields defensively. Codex/TRAE use
`node <skill>/scripts/codex-worker.mjs --account <account> status`; [codex-workers.md](codex-workers.md#launch-resume-follow) documents start/turn/wait.

Run `node <skill>/scripts/route.mjs --table` for categories. The supported option lists are the short
BOOLEANS/VALUES declarations in `scripts/lib/pipeline/taskspec.mjs` (lines 6–11).
Pass project/name/cwd/task-dir/owner and task facts so the command is executable.
Browser and ui-browser routes require `--browser-origins <comma list>` (`--origins`
is an alias); computer-use accepts `--computer-use-apps <bundle IDs>` (`--apps`
is an alias). These scope flags survive the worker launch and saved route args.
Arm `node scripts/codex-worker.mjs watch --owner "$ORCHESTRATOR_OWNER"` through a
harness-tracked background task (`run_in_background`). Use the same owner for routing and watch.

For one task, use the detached launcher from the skill directory with the normal route flags.

```bash
scripts/launch --route implement --impact service --project "$project" \
  --name "$task" --cwd "$workspace" --task-dir "$task_dir" --owner "$ORCHESTRATOR_OWNER"
```

For a batch, save each live `route.mjs CATEGORY ... --json` result as its task directory's
`route.out`, then pass all the prepared directories to the launcher.

```bash
scripts/launch "$first_task_dir" "$second_task_dir" "$third_task_dir"
```

Each task launches independently. The launcher saves the routed command in `launch.sh` and
appends diagnostics to `launch.log`. It prints `LAUNCH` with the detached supervisor PID and
`THREAD` when worker events identify a hub thread within 30 seconds. After startup, check board
and `codex-worker mine` for outcomes, including threads that take longer to appear. On
restart, re-arm the watch for the same owner and reconcile those records. The launcher
protects a task directory against a second launch while an earlier attempt may still be active.
Use `--relaunch` only after checking the existing worker and its output paths. This override
can start another attempt against the same outputs. Use separately routed task directories
for independent reviewer seats.

Dry output is a preview. For a manual harness-tracked launch, use the live route's
printed `launch:` command, keeping its wrappers and arguments intact.

For a **new watcher turn** that only observes an already-running job and reports checkpoints,
add `--watcher` to its normal route (e.g. `scripts/launch --route build-run --watcher ...`).
Give it a distinct task name and directory with the existing job/PID, progress and report
paths, and the next stage or deadline to report. Do not relaunch, switch or interrupt the
underlying job. `wait --thread … --turn …` reattaches to an existing hub turn without another
model launch; a same-thread `turn` uses the original account and is not a new routed watcher.
The watcher route prefers the shortest qualified company start within three minutes, using
normal order for ties. If none is measured short, admitted company lanes with unknown ETA
can still serve; if none qualifies, the normal route and approval policy applies. This is a
start preference, not a new live handoff deadline. Prefer exit/event notifications. If
passive job/log polling is necessary, default to 30–60 seconds, shortening only for a
specific stage or deadline; leave required safety and cleanup checks unchanged.

For Claude-in-Chrome, the launcher starts `node scripts/browser-identity.mjs serve --once` on the
target machine and gives the URL/expected token to the worker. It proves the machine in a new tab
before task actions, trying current connected ids; no exact token match is BLOCKED. Names,
`isLocal`, remembered ids alone and a sole listed browser are insufficient. Stay on the browser
after proof. See [browser evidence](model-evidence.md) for the complete verification procedure.
If a browser worker has no browser tool, re-run `route.mjs browser --browser-origins <sites>
--exclude-account <failed> --exclude-reason REF` with the saved task facts and optional `--browser-kind poll`.
Use the full printed Claude command, including `--chrome`, model, effort and Bypass mode;
never select a Claude browser model by hand. The [browser row](model-evidence.md) defines the lane policy.

Claude commands start in the task directory, explicitly name the workspace in the prompt, and include
`--bg --settings '{"remoteControlAtStartup":false}' --permission-mode bypassPermissions`, plus the routed model/effort.
Workers run in Bypass (user decision 2026-11-13) and without Remote Control (user decision 2026-12-28). The override is
needed because the user's settings turn Remote Control on at startup for main conversations, which keep it; the launcher
merges it with its own hook settings. Both are independent of settings/defaultMode; `--mode` is compatibility-only. If Claude rejects task-directory
trust, the user decides whether to grant it. Do not construct a
replacement command that omits its audit or digest injection. Codex writers default full access;
reviewers stay read-only, test-generated files may use workspace-write, and explicit narrower sandboxes
remain available. See [Codex workers](codex-workers.md#permissions-and-environment).

The launcher injects fixed Worker Rules extracted from [global-rules.md](global-rules.md) and applicable
operational clauses, including one-shot developer instructions and resume turns. Copy only task-specific
notes into briefs. Lean output retains model/effort/account, why, actionable notes and gates;
`--verbose` exposes fixed diagnostics, and `--json` separates notes/fixedNotes. Follow-up turns inherit
saved launch context. [Rules enforcement](rules-enforcement.md) documents audit limits and provenance.

Subscribe to Claude idle notifications with `SendMessage(to=<worker>, message="", notify_when_idle=true)`;
renew while the task stays open. For Codex/TRAE, reconcile worker events after an
orchestrator restart. Detached followers remain attached. Reattach a start/turn/wait follower
only when the prior follower is gone and the hub evidence calls for it. An armed owner-scoped
`codex-worker watch` continuously streams detached-worker events and pending asks/risk notes. Handle
finished workers first; the same watcher stays armed after each batch. `--once` exits after one wake
for callers that need the prior behavior. Stop the tracked watcher when the owner ends. Info/progress notes do not wake, risk/scope/ask do; default debounce is 45 s.
Use [worker inbox](worker-inbox.md) for identity, `mine`, reply and durable recovery.

A report opens with `DONE` or `BLOCKED`, then `## Summary` (at most 20 lines); `report-summary.mjs <task dir>` prints <=3 KB. Delegate
full transcripts, multi-file evidence and long reports to a worker. The nightly `orch-usage.mjs`
measures own output, edits, tests/builds, browser/screenshots, polling and compactions. No foreground
sleep loops. A tracked exit watcher is notification, not an excuse to poll from the main session.

## Routing exclusions

Use `--exclude-account`, `--exclude-model`, or `--exclude-lane` only with
`--exclude-reason REF`. One comma-separated list of refs can support several
selectors; a ref covers only the selectors in its evidence. Use the queue/stall
notice ID for its exact lane, a worker failure receipt from the controller, or a
scoped repair code from a launch error. An approved board card may explicitly
list selectors (for example `routeExclusions: ["exclude-lane:trae:gpt-6.2-sol"]`
on the card), or the recorded approved choice can name the flags and values.
Browser routes also accept `capability:browser-host-proof` for account/lane
selectors whose runtime cannot prove the requested `--browser-host`, or
`capability:browser-runtime` for account/lane selectors with a current negative
runtime observation. They do not cover a ready runtime in an unbound task, an
unknown runtime, or a broad `--exclude-model`. For a terminal environment
block in a routed browser turn, use the controller's `capability:<uuid>`
receipt as printed: it covers only the exact lane, project, task, owner and
browser category for up to 60 minutes. Do not broaden it into an account-wide
exclusion. None of these refs replace any personal-quota or launch approval.

Missing, unrecognized or older-than-60-minute refs trigger a fresh provider and
queue check. If a restored lane would actually be selected and has a confirmed
start within 20 minutes (inclusive), `EXCLUSION_UNJUSTIFIED` reports its queue ETA
and a command with the unjustified exclusions removed. Otherwise routing keeps
the exclusions and warns, including when the ETA could not be confirmed. Check
`why:` or the routed-seat `exclusions` array and route log for what was honoured
and why. Queue commands printed before a stall have a placeholder; take the
concrete command from the queue/stall notice rather than inventing a ref.

## Workspaces

Choose task base and git scope before launch. Create an isolated writer workspace with
`git -C <repo> worktree add -b <branch> <path> <base>`, usually under `.claude/worktrees/`; retain an
existing accepted repo convention. If needed, exclude `.claude/worktrees/` through local
`.git/info/exclude`, not tracked `.gitignore`. `claude --worktree` / EnterWorktree(name=...) branch from
the remote default, which can silently discard the selected task base.

Tell a worker given a prepared workspace: `Your workspace is <path>, already prepared. Never create
a worktree; if asked to isolate, call EnterWorktree(path="<path>"); if that fails, continue in place.`
No-repo workers skip it. Builds count as writers. Do not stash/reset user changes or stage other files.
Before `--reference`, `--shared`, a local-path clone, alternates or submodule
initialization borrows a donor's objects, check `remote.*.promisor`,
`extensions.partialClone` and the donor's recursive alternates chain. A partial
donor may have the pinned commit but lack its blobs. In a task-owned borrower,
use normal Git to hydrate the pin (for an existing partial clone,
`git fetch --refetch --no-filter --no-tags --no-recurse-submodules <remote> <sha>`),
then require `GIT_NO_LAZY_FETCH=1 git rev-list --objects --missing=print <sha>`
to succeed with no `?` objects. A plain `fetch <remote> <sha>` may leave already
promised blobs missing. If completeness cannot be established, use a fresh full
clone from the official remote and explain why borrowing was declined.
A verified local project-owned merge uses `git merge --ff-only` in the target branch's checkout, after
the worker rebases and verifies the actual target tip. Safe merged-branch deletion uses `git branch -d`;
worktree removal never uses `--force`.

User rule 2026-12-30: a session that edits together with the user stays in its current worktree. A worker task may
get its own; reuse a finished task's worktree when it fits. When the task ends, its orchestrator removes the worktree
if every commit is pushed, no uncommitted or untracked file is needed, and no process uses it; otherwise it stays, with
the reason on the board. Keep one only for a named next task. Before removal also check:
- ignored files (`git status --porcelain --ignored`): removal deletes them without a warning, so logs and evidence go to the task directory first;
- commits that only its reflog holds: save them in a verified bundle or pack;
- other repositories that borrow its objects: no `objects/info/alternates` of a repository that stays, including nested ones and submodules, may point
  into it. Removing a lender breaks the borrower (seen 2026-12-30).
Git refuses to remove a worktree with a checked-out submodule; leave it and report it.

Research uses separate small worker topics with short question lists and known official URLs.
The historical WebSearch budget was 200 calls/session shared with subagents, refilling ~100/hour;
workers never fan out subagents. Current provider limits come from tools, not that historical estimate.

## Lifecycle and recovery

Use `claude stop <id>` to stop a worker while preserving conversation. Resume from its trusted root,
state its workspace and changed facts, and retain the router's model/effort/audit/digest. Public
`claude agents --json --all` has sessionId; task-owned `jobs/<short id>/state.json` can recover an offline
worker's sessionId/cwd without reading credential stores. A changed-flags resume can create a copy:
address the live `name [ref]` from ListAgents and stop the stale duplicate. A message cannot change a
running model/effort. Stop an accidental replacement before resuming the eligible original and have
it reconcile any shared state the replacement touched. `claude rm` may delete its workspace: use only
after merge/abandonment and retention approval.

Same-task rework routes first and checks [thread eligibility](../SKILL.md#rework-thread-rule). Offline
context reuse never overrides actual floors, exclusions, capabilities, quota approvals or site denials.
Codex/TTADK/TRAE lifecycle and queued-turn recovery are in [codex-workers.md](codex-workers.md).
Never duplicate a live/unconfirmed turn or adopt another wrapper's hold. A disconnected device keeps
its holder's ownership while BLOCKED, within the <=2 h lease; replug/unlock/trust is reported precisely.

## Orchestrator models

Current rule (2026-11-16): every 主对话 uses the **`opus` alias** and routes strong reasoning to
Astra/Fable workers. Astra/Fable personal quota gates still apply. The rules owner manages persistent
`jobs/<id>/state.json` `respawnFlags`; a transient `/model` does not change the next respawn.

Historical assignments: VAK/routing used Fable, Webview/Lynx switched to Opus on 2026-11-11, and a
user check on/after 2026-11-17 09:00 PST was scheduled to consider restoring Fable. These assignments
and that proposed restoration are superseded by the 2026-11-16 all-Opus decision; retain the record,
not an automatic restoration. The 2026-11-10 request for the strongest main conversation expressed
whole-project judgment, now fulfilled by lean Opus coordination plus routed strong workers.

Claude settings are documented only (user, 2026-11-13):
`env.CLAUDE_CODE_DISABLE_BG_SHELL_PRESSURE_REAP=1` prevents background-shell pressure reaping.
Idle-stop has no switch; pin or keep working. Do not mutate settings as part of that rule.

## Outcome corrections

Launch followers record outcomes, actual model evidence, queue-inclusive elapsed time and reviewer
yield automatically. Exit-0 proven completions give provisional pass; launcher/hub errors give infra
failure. Environment blockers record `result: blocked-environment`, `failureKind: infra`, no accepted
tuple and no added fix round, including exit-0 turns. Workers include exactly one standalone
`WORKER-RESULT: blocked-environment` line when a tool, access or resource precondition stops work;
put it before the final `REVIEW-RESULT` line for a review seat. An explicit `WORKER-RESULT: completed`
suppresses legacy inference. For older reports without a valid marker, inference requires a BLOCKED
or STOPPED status label and a concrete missing-tool/login/access/network/resource precondition in
the same paragraph. Bare BLOCKED, rejected work and narrative mentions do not qualify.
Other BLOCKED/FAILED/needs-user reports remain unresolved. A continued provisional pass adds rework;
reattachment does not duplicate a turn. Missing actual evidence or review marker is UNKNOWN.
Routing joins the terminal signal to its own launch/actual tuple and excludes these turns from the
quality-failure count. During explicit infra or environment recovery, raw `--failures` never advances
the quality ladder or effort. Completed personal turns without rejection evidence do not establish
a quality floor: a category-qualified company model may take over from a personal-only model reached
by an earlier mislabelled escalation. Actual company tuples, rejected quality work and explicit
quality profiles keep their floors; unknown execution identity is not assumed to be personal.
Company environment retries stay on company lanes and the same tier; only real quality failures may advance to a personal-only model, with the
quality reason stated in `why`. Explicit `--failure-kind` takes precedence over environment inference;
manual outcome metadata/corrections retain their existing precedence.
The launcher requests a final `REVIEW-RESULT: blocking` or `REVIEW-RESULT: none` line for review seats;
seat yield is separate from author outcome. See `scripts/lib/worker-outcome.mjs` for the state machine.

Use `node <skill>/scripts/outcome.mjs` only when judgment corrects automatic evidence; its source
header (lines 1–17) documents the CLI. Example:
`node <skill>/scripts/outcome.mjs --project <slug> --name <task> --correct --result rework --rounds 1 --cause code`.
Causes code/spec/process/infra/scope distinguish fixes, retries and changed requirements; retries and
scope-change counters remain separate. Use `--reviewed` for verified independent acceptance and
`--review-result blocking|none` only to correct a seat's yield. Repeat `--actual vendor:model:effort@account`
in launch order only when execution evidence is wrong. Manual fields override auto records, including
newer continuations; `--correct` overrides previous manual fields, omitted fields inherit. Keep log
lines intact. Acceptance checks can overturn an automatic pass; execution success is not release proof.

## Brief inputs and reports

Relevant memory inputs are task-selected, not the whole index: quote preferences, pitfalls and
user decisions the worker must not miss, then absolute paths with an explicit required-reading
order. A bare path list may be skipped by light workers. Reports include Durable lessons; retain
only supported facts under the applicable memory policy. Do not edit generated memory files.

Use `node scripts/new-brief.mjs --kind kit-change|device|review|research --task ID` for the standard
brief. `scripts/launch` warns about missing boundaries; pass `--strict-brief` to refuse launch until
the brief passes. The lint is a checklist, not authorization. These one-line sentences are the
source for the generator:

- <!-- brief:kit-suite --> Run `node scripts/test/run-all.mjs --changed` (base `origin/main`) for kit fixtures, or `--files NAME,...` for an exact list. Run at most three focused suites locally; larger selections and full sweeps go to leased CN devboxes and mini2. Commit before offloading; never use `--no-claim` without recording the reason.
- <!-- brief:pid-stops --> PID-only stops: stop only the exact PIDs of your own processes; never stop by name, pattern, or process group.
- <!-- brief:git-commit --> Local commits only on the task branch; no push and no attribution or tool trailers.
- <!-- brief:git-readonly --> Do not commit; no push.
- <!-- brief:device-lease --> Take and return the device through `res` with a lease of at most 2 hours; yield when another project queues, restoring and reading back the declared baseline before return.
- <!-- brief:worker-ending --> End with a statement, never with a question: a question at the end leaves the session waiting for the user. Put open decisions in report.md under "For the orchestrator".

A task keeps brief.md/report.md; the report opens with `DONE` or `BLOCKED`, then `## Summary` (at most 20 lines): outcome, changes/commits,
verification, user decisions and risks. Final starts `[<id>] DONE | QUESTION | BLOCKED | FAILED`,
with concrete model/effort/account. --out is separate from requested deliverables. A QUESTION or
BLOCKED report is not an accepted result; resume eligible context with the resolved answer.

Company-account reminders include the historical TTADK SSO expiry 2026-11-21 19:37 PST and the
72-hour warning by 2026-11-18 19:37 PST unless renewed. Current state comes from authenticated
status tools, never auth files. Nightly owns TRAE login, Codex reset cards and Claude/Fable weekly
projections; no speculative credential reads or settings changes.

### Cursor CLI company lane

Cursor handles unattended reviews, lookups and extracts using GPT-6.2 Sol for normal tasks, GPT-6.2 Astra or Sol for hard tasks, and GPT-6.1 Terra for light tasks. Ready TRAE and TTADK lanes have precedence. A ready Cursor lane comes before personal quota. Pass `--needs-steering` for tasks that need mid-turn input. The Cursor lane excludes explicit network policies, browser and desktop tasks, security routes, signing, resource-bound work and releases. It cannot write Git metadata. Route implementation and integration that creates commits or worktrees as `implement` or `implement-hard`; on another category, pass `--needs-git-write` to exclude Cursor. This applies to initial routing, automatic reroutes and queue-choice.

Install from the existing pilot with `sh scripts/install-cursor-worker.sh /absolute/path/to/pilot/cursor-install`. The installer pins Cursor CLI `2026.12.02-8b70b6c`, disables auto-update and registers the lane under `$RULES_SHARED/cursor-worker`. When `RULES_SHARED` is unset, the default is `~/.claude/orchestrator/_shared`. The install retains a path to the pilot's existing Cursor state directory. Keep that directory at the path in `state-path`. If Cursor requests sign-in, the account owner runs `$RULES_SHARED/cursor-worker/bin/run-cursor login` and completes sign-in to the company team.

`lane.json` controls `concurrency` (default four) and `cooldownMinutes` (default 30). A provider usage-limit error closes admission during cooldown and triggers the existing bounded company reroute. Cursor uses its workspace sandbox for edits and read-only mode for read-only tasks. The follower writes stream JSON and the final reply to the routed task paths.

Use `codex-worker --account cursor interrupt --owner <session-id> --thread <chat-id>` to cancel a live turn. Use `codex-worker --account cursor turn --owner <session-id> --thread <chat-id> '<follow-up>'` for a new one-shot turn with the original routed workspace, model, effort and sandbox. The task board and `codex-worker mine` report the chat ID.

### Worker process cleanup

Kit-launched Claude workers get launch-scoped `Stop` and `SessionEnd` hooks; no user settings merge is needed. `Stop` reaps leftover recorded Bash tool sessions, including background Bash, without closing admission for a later turn. `SessionEnd` closes the worker's scope. A successful `--bg` launch does not close it.

Cursor records its fresh CLI session and the shell sessions admitted during each one-shot turn. The follower reaps them when the CLI exits, before declaring cleanup verified. For an existing Cursor installation, the owner must refresh only its wrapper from the landed kit (`install -m 700 scripts/run-cursor-worker.sh "$RULES_SHARED/cursor-worker/bin/run-cursor"`, using the default shared path if unset). Do not reinstall the payload or change `state-path`. The updated wrapper carries the scoped shell bootstrap through the isolated environment; the old wrapper drops it and only the CLI session can be recorded.

TRAE can start a task-notification turn before the preceding turn's follower exits. Its shell scope stays open and is reused on resume for the same thread and task. A terminal turn only sweeps tool sessions born before its reported completion second. A tool attached to the boundary second is left for a later sweep rather than risk stopping the notification turn. If an existing thread still has a closed legacy scope, wait for its active turn to end and submit a fresh turn; probe with `/usr/bin/true` and `/bin/pwd -P` on macOS before resuming work.

Process cleanup signals only PIDs with matching recorded session or lineage evidence. Live `res` claims and other workers are protected. A cwd-only match is diagnostic and remains the unclaimed-load watchdog's responsibility.

### Worker context and compaction

Codex hub workers and one-shot exec use the same client policy in `scripts/lib/worker-context-policy.mjs`: set `model_context_window` to the catalog ceiling and `model_auto_compact_token_limit` to 90% of that raw window, rounded down. The limits below describe catalog/configuration support, not a guarantee that a backend will accept an input at that size. New or unlisted models keep provider defaults. `--context large` is retained for existing routes, but known model policies apply without it and do not change routing, quota, or approval.

| Lane | Raw context windows in the policy | In-place compaction |
| --- | --- | --- |
| TRAE | 1,000,000: GPT-6.2-Sol/Astra, DeepSeek-V4.1-Flash/V4-Pro, GLM-5.4, Seed-Code-UltraFast, Seed-Evolving; 800,000: GPT-6.1-Sol, GPT-6-Astra, GPT-5.6-Sol/Terra/Luna; 200,000: Seed-2.1-Pro-0915/Turbo, Seed-Dogfooding-2.0; 116,000: Seed-Code. | TRAE app-server `thread/compact/start`; catalog ceiling comes from `model/list`. |
| TTADK | 1,048,576: Gemini-4-Neon/Hydrogen; 1,000,000: GPT-6.2-Sol, GPT-6.1-Sol, GPT-5.6-Terra, DeepSeek-V4.1-Flash/V4-Pro-0813/V4-Flash-0731, GLM-5.3/Flash, Kimi-K3; 872,000: other listed GPT-6.x/GPT-5.6 models; 272,000: GPT-5.4/5.5; 262,144: Kimi-K2.5. | Codex app-server `thread/compact/start`; ceiling comes from TTADK's Codex catalog. |
| Personal (`main`, `b`, `c`) | 872,000 for listed GPT models (account `c` catalog lists GPT-6-Luna and GPT-5.6-Luna only). | Codex app-server `thread/compact/start`; ceiling comes from the personal Codex catalogs. |
| Cursor | Provider-managed. The registered CLI lists exact model variants (including marked 1M variants); it does not expose a verified per-model auto-compaction threshold. | No supported explicit compaction operation found in the registered non-interactive CLI. Do not send `/compact` as a plain user prompt. |

## Automatic lifecycle continuation

A confirmed terminal TTADK quota denial or oversized-thread rejection starts a fresh successor
through the saved route, preserving the task directory, worktree, actual floor and exclusions.
The failed quota account is excluded. Initial `start` turns as well as resumed `turn` and
reattached `wait` turns can hand off oversized work. The owner receives the reroute event and
can find the successor in `codex-worker mine`. An automatic handoff brief in the task directory
carries bounded, masked report/output context, recent notes and Git status/diff statistics.
The successor must inspect the original brief and current workspace before repeating side effects.

There are at most two automatic reroute hops. Unconfirmed source state, held resources,
signing, background work and route approval/deferral gates retain their existing stop behavior.
Use `--no-auto-handoff` for manual oversized-thread handoffs or `--no-auto-continue` to disable
terminal automatic continuation for irreversible work.

When another process owns the same task/role dispatch, a new launcher queues in FIFO order
before hub setup. It prints its position and an ETA relative to predecessor exit; the exact
completion time is unknown. It acquires automatically within one second after the predecessor
and delegated followers release or exit. Waiting owns no task, device or compute lease.
Cancellation removes its queue entry; exited waiters are pruned by process identity. Unrelated
tasks and reviewer roles remain independently dispatchable. An invalid inherited cutover
receipt fails immediately rather than waiting on its own controller.
