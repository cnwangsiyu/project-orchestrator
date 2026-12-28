# Router pipeline

`scripts/route.mjs` is the sole CLI router. It strictly parses input, reads public
status observations and task metadata through `lib/route-data.mjs`, calls
`routePure(taskSpec, snapshot)`, renders compatible worker commands, and logs the
result. There is no legacy selector, shadow mode or staged category switch.

The pipeline enumerates every declared account/model/lane/effort tuple, applies
named admission predicates, estimates completion using `lib/eta.mjs`, ranks
qualified candidates, constructs required reviewer seats, and validates the
whole plan. `policy.mjs` owns category qualification and preferences;
`review-policy.mjs` owns review eligibility and feature-scoped round limits.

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
and target scopes remain mandatory. Independent review requires explicit intent and a stable feature scope.

`renderPlan(plan, context)` produces the established pick/secondOpinion,
needsUserOK/tellUser/why/notes, ETA, defer and queue fields, including tracked
launches and owner-scoped worker watches. `renderPlan(plan)` exposes the pure
plan envelope for validation tests. Preaction resource gates and post-write
acceptance reviews remain obligations of the owning orchestrator after real-target acceptance. Dispatch review only with explicit --review-class A–D and --review-reason or --user-requested-review REF. Class A release reaches external users and cannot be rolled back within hours; irreversible data operations use C. At most two rounds per feature scope unless explicitly requested by the user.

The acquisition adapter refreshes stale/missing/negative account status through
normal authenticated read-only commands. Successful hub usage is transport
evidence even if a large thread-list read times out. Account observations keep
individual timestamps; quota and telemetry keep their own timestamps. Frozen
ROUTE_NOW/snapshot fixtures perform no live acquisition. The adapter never opens
credentials, exports TTADK tokens, starts hubs, clears restrictions or claims
probes. --signing selects an ordinary full-access Codex company worker, or a
Claude writing worker while the provider switch allows Claude, for registered
own-test packages; workers check the existing package registry and identity
allowlist at action time. Routing never reads signing material.

Run `node scripts/test/pipeline-invariants.mjs` for fixed audit cases, real CLI
checks, 10,000 generated snapshots and 1,000 transition sequences. Development
budgets are `PIPELINE_SEEDS` and `PIPELINE_SEQUENCES`. The suite is auto-discovered
by `node scripts/test/run-all.mjs`.

TRAE priority admission compares task size with remaining model-bucket units.
`scripts/resource-policy.json` owns `traePriorityHeadroom.perTurnPerMin` (default
0.30 units/minute) and `safetyFactor` (default 0.8, minimum 0.8). Optional
`ROUTE_QUOTA_BURN_PER_TURN_MIN` and `ROUTE_QUOTA_SAFETY_FACTOR` overrides enter the
immutable `priorityQuotaPolicy` snapshot, so a replay uses the same settings.

Burn history keeps aggregate bucket rates distinct from per-turn rates. Quota-log
samples use the account's `trae.sampledAt`, aligning with warning samples rather
than the later log write. Counts refer to the sample time, reconstructed from
public worker lifecycle events when needed. Positive known counts provide worker
minutes over each interval; otherwise the rate remains aggregate. The estimator
uses a median of longer 30–60-minute windows when available, falling back to
5–60-minute windows. A short peak is not every worker's burn rate.

The new task uses an attributable per-turn rate or the configured default.
Existing live turns reserve only their own remaining estimate (estimate minus
elapsed, floor zero, capped at 90 minutes), using recorded route/work estimates or
the existing account/model/category timing fallbacks. Unknown ordinary turns use
the 30-minute category fallback, rather than the new task's duration. An aggregate
rate is reserved once across those remaining turn-minutes, never multiplied as a
per-turn rate. All work is prorated to time before the bucket reset; post-reset
work is not charged to the expiring bucket. Counter age is accounted separately.
JSON includes the estimates, remaining turn-minutes, rate basis and required units.

`QUOTA_HEADROOM` is an advisory forecast, not a priority admission gate. A lane with
priority quota left is not rejected for load or projected shortfall; observed stalls
and starts beyond 20 minutes can still skip it. If the bucket runs out, low-priority
admission uses fresh exact-model queue/start/probe facts and the 20-minute threshold,
or `--allow-low-priority-queue`. The planner's `quotaMode` records that capacity class;
it does not force a provider mode or redeem quota. If the exhausted lane cannot serve,
`pAvailable` reports `DAY_QUOTA_EXHAUSTED` and the low-priority reason.
TTADK's account-unit capacity and personal approval policies remain independent.

NORMAL uses `company-service.mjs` for dispatch, Astra's Sol guard, queue-option
qualification and personal fallback. Serving modern TRAE Sol ranks 6.2 before
6.1, including fresh <=20-minute low-priority starts after exhaustion. Then
TTADK Sol, scoped Cursor Sol, priority 5.6-Sol, priority
Astra and eligible personal. 5.6-Sol is a qualified NORMAL company rung; it
does not justify personal quota as a company downgrade. HARD keeps its prior
order. Unknown company status still cannot establish personal permission.

When no company row meets admission and no granted alternative can start,
NORMAL retains the best qualified company queue and explains that fallback.
Every NORMAL company launch keeps automatic 20-minute no-work patience.
LIGHT retains Terra/Flash preference; within Sol, fresh <=20-minute depleted
starts rank by release just like NORMAL. HARD order stays unchanged, while
known-negative company login can establish its existing personal grant.
Active overdue turns reserve at least one remaining minute, prorated to reset.

`assessment.mjs` shares capacity qualification between routing and plan
validation. In a NORMAL dead end, otherwise qualified TRAE rows blocked only
by headroom or bucket depletion can launch as fallback queues in ladder order.
The same decision controls queue choices; it is recomputed from the snapshot
and cannot be supplied through a route flag. A serving company lane prevents
the fallback. A fresh depleted-bucket probe that actually queued without a
measured drain qualifies even ahead of granted personal quota; it has an
unknown wait, not a confirmed short wait. Other fallback queues still require
that no granted alternative can start. Measured stalls, provider/login blocks,
restrictions, capabilities, resources and actual quality floors remain gates.
