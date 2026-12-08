# Router pipeline

`scripts/route.mjs` is the sole CLI router. It strictly parses input, reads public
status observations and task metadata through `lib/route-data.mjs`, calls
`routePure(taskSpec, snapshot)`, renders compatible worker commands, and logs the
result. There is no legacy selector, shadow mode or staged category switch.

The pipeline enumerates every declared account/model/lane/effort tuple, applies
named admission predicates, estimates completion using `lib/eta.mjs`, ranks
qualified candidates, constructs required reviewer seats, and validates the
whole plan. `policy.mjs` owns category qualification and preferences;
`review-policy.mjs` owns review rounds, optional review budget and project profiles.

The pure API returns an immutable LaunchPlan, BlockedPlan or DeferPlan. All time
comes from the snapshot. `ROUTE_NOW` and `ROUTE_REQUEST_ID` support reproducible
CLI fixtures; `ROUTE_SNAPSHOT_FILE` injects sanitized snapshot metadata. Cache
facts have a ten-minute TTL; TRAE quota and lane telemetry have a thirty-minute
TTL. Malformed, stale and future evidence becomes UNKNOWN. Explicitly absent desktop tools or vision block a launch. Browser-ready TTADK
and ChatGPT provide the desktop runtime; TRAE and Claude do not.

Fresh positive queue position with zero drain, or a fresh waiting state without
progress, is STALLED with no finite ETA. Runnable lanes rank first, including
when background quota preference would otherwise favor the stalled lane. If the
only qualified lane/reviewer set is stalled, defer until progress and replan.
Missing/stale telemetry remains UNKNOWN and uses the bounded optimistic fallback.

Company capacity is preferred; no runnable company work waits for a future reset.
On a device with a registered TTADK/TRAE account, if no company lane can start, needsUserOK/tellUser ask whether to use personal
quota now or wait until the named reset/progress trigger. `--urgent --user-ok
<reference>` records the user's answer and permits the personal command. Image
generation and Claude-only tools retain standing permission. Max effort outside
TTADK, personal ChatGPT Astra, Fable and reset redemption keep their separate decisions. Blocked
proposals contain no executable commands; gated second reviewers do not stop
an eligible company primary, and remain required before acceptance.
On devices without company accounts, personal ChatGPT is the normal lane with
standing permission. A provider denial removes the affected account. Rank main and b by remaining weekly percentage per hour until reset. Known weekly readings precede unknown, with main first on ties. The owning orchestrator raises any reset card directly with the user under the standing approval of 2026-11-24.

The by-quota exclusive window covers all configured personal accounts. Compare qualified lanes by expected finish, with a three-minute company tie band. Measured starts take precedence over unknown starts. Confirm an infrastructure interruption before rerouting the original task.
The window stays active across card resets until its explicit expiry or revocation.
`personal-priority.mjs add FROM none REF QUOTE --mode exclusive` creates the open-ended by-quota window. Use `--account <id>` with `--mode prefer-first` to name a configured personal account.
Existing single-account files and prefer-first windows retain their original scope.
New Codex threads recheck account availability at launch audit and immediately before `thread/start`.

`--actual vendor:model:effort[@account]` supplies sanitized actual attempt evidence.
An omitted account stays UNKNOWN while its explicit model/effort floor remains
binding. Personal Astra needs its own scoped OK on every device; runnable
non-Astra escalations launch first and identify Astra as a gated alternative.
TRAE Astra remains ungated for qualified hard work.
Inferred history applies only to `--failures > 0` and requires actual accepted or
terminal launches of the same project, name and category. Route decisions,
planned/dry/unlaunched records and outcomes alone never establish a floor. With
no matching launch records, assume the category's first rung and say so in why.
Explicit actuals apply even with zero failures. Known actual floors and
contradictions remain authoritative. Full rejected predicates stay in trace;
the human blocked explanation names one candidate and one concrete blocker.
Automatic no-work reroutes retain cancellation receipts, owner and lane exclusions.

Browser order is observed free TRAE Playwright Extension, TTADK, browser-ready personal ChatGPT
(ask), then Claude in Chrome (ask). Desktop order is TTADK then browser-ready
personal ChatGPT (ask on company devices); ordinary Claude always asks.
No TRAE or Claude desktop path. Capability intersection
and target scopes remain mandatory. Optional review budget excess adds
"over review budget — prefer accepting on tests" and never blocks dispatch.

`renderPlan(plan, context)` produces the established pick/secondOpinion,
needsUserOK/tellUser/why/notes, ETA, defer and queue fields, including tracked
launches and owner-scoped worker watches. `renderPlan(plan)` exposes the pure
plan envelope for validation tests. Preaction resource gates and post-write
acceptance reviews remain obligations of the owning orchestrator. Mandatory review uses only explicit --review-class A–D and --review-reason; class A release reaches external users and cannot be rolled back within hours. Local data reads/writes are not release; irreversible data operations use C. At most two rounds per scope; per-project targets and no-review/default settings come from project-risk-profiles.json.

The acquisition adapter refreshes stale/missing/negative account status through
normal authenticated read-only commands. Successful hub usage is transport
evidence even if a large thread-list read times out. Account observations keep
individual timestamps; quota and telemetry keep their own timestamps. Frozen
ROUTE_NOW/snapshot fixtures perform no live acquisition. The adapter never opens
credentials, exports TTADK tokens, starts hubs, clears restrictions or claims
probes. --signing selects an ordinary full-access Codex company worker for
registered own-test packages; workers check the existing package registry and
identity allowlist at action time. Routing never reads signing material.

Run `node scripts/test/pipeline-invariants.mjs` for fixed audit cases, real CLI
checks, 10,000 generated snapshots and 1,000 transition sequences. Development
budgets are `PIPELINE_SEEDS` and `PIPELINE_SEQUENCES`. The suite is auto-discovered
by `node scripts/test/run-all.mjs`.

TRAE priority admission also compares task size with remaining model-bucket units.
`QUOTA_HEADROOM` means priority quota is used up for this task, rather than a
provider denial or a claim that its counter has reached the limit. This capacity
failure follows the existing release, company and personal fallback rules. A
physically depleted bucket still uses the existing measured low-priority queue
admission; an expiring bucket does not override Sol release preference.

`scripts/resource-policy.json` configures the `traePriorityHeadroom` fields
`perTurnPerMin` (default 0.30 units/minute) and `safetyFactor` (default 0.8).
Recent same-account/model numeric
quota samples within two hours supply a measured rate (the highest positive rate
over intervals of at least five minutes, ignoring counter decreases and changed
limits/reset periods). Samples with matching positive concurrent-turn counts
are divided by that count; older aggregate samples remain a conservative upper
bound for one turn. The warning sampler records counts for future estimates.
No credentials, provider requests or live probes are needed for this calculation.

Required headroom is `task minutes × per-turn rate × safety factor`, plus the
full projected burn of existing live turns on this bucket over the same task
interval and the age of the quota sample. Existing turns are counted across
owners, deduplicated by thread/turn, and excluded once finished, reporting, known
queued/waiting or dead. Missing history uses the default. Timing history from
another effort on the same lane prevents missing history from reducing the
reservation. The default safety factor is 0.8, covering at least 80% of the task
estimate; `ROUTE_QUOTA_SAFETY_FACTOR` can override it (minimum 0.8), and
`ROUTE_QUOTA_BURN_PER_TURN_MIN` overrides the positive fallback rate. Both values enter
the immutable snapshot as `priorityQuotaPolicy` for deterministic replays.
JSON and text output show remaining units, estimated need, running-turn reserve
and `ADMITTED`/`QUOTA_HEADROOM`. TTADK's account units and personal quota gates
retain their existing policies.
