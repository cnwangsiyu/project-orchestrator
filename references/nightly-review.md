# Nightly routing review
Worker launchers automatically redact their log, final output and Codex rollout at each confirmed idle turn end (counts plus a non-waking info note); manual `redact-log` remains for other logs.

The existing 03:07 local schedule runs `scripts/nightly-review.sh`. The launcher computes the daily numbers in
code, compares them with explicit thresholds, and publishes the report before requesting model analysis.
A model runs only for model-requiring findings or the Monday weekly review (user approved 2026-11-16). The lane/devbox imbalance check and its inbox advice are script-only. A quiet night
ends with the script table and no messages. The same entry point first starts the [reading of memory, boards and
ledgers](state-hygiene.md#the-nightly-reading) and the [night run of the moved suites on mini2](../docs/suite-placement.md#the-night-run-on-mini2), and waits for neither. No scheduler, launchd or settings change is part of this workflow.

## Stages and ownership

1. **Collect:** gather `review-data.mjs --hours 24 --json --cached`, its 168-hour counterpart,
   `orch-usage.mjs --hours 24 --json`, the 24/96-hour resource reviews and the read-only resource snapshot.
   Freeze the full resource `log.tsv` and `resources.tsv` read-only, including history before the 24h window so crossing holds/waits can be paired. Save local `claude agents --json` and the roster for recipient resolution. Every collector output/error is
   attempt-local. `--cached` consumes the public quota cache and never refreshes authentication or quota.
   Failed collectors and missing coverage remain UNKNOWN. Do not contact hubs to manufacture health evidence.
2. **Compute:** `scripts/lib/nightly-metrics.mjs` consumes the frozen JSON and resource TSVs, writes `metrics.json` and a compact
   table of at most 40 lines, then writes `<date>.md` immediately. The full metric rows and evidence pointers
   remain in `<date>.metrics.json`, including rows omitted from the compact display.
3. **Analyze when needed:** route `analysis --stakes high` through the ordinary router and its existing hub.
   The brief contains only triggered finding objects and their evidence paths, with instructions to explain
   causes and propose concrete actions. Monday adds a `weekly-full-review` finding with the weekly evidence
   paths. The model writes `report.md` and `notify.json` inside its attempt. It proposes changes; it does not
   edit policy/source, commit, push, clean up, sign packages, message sessions, or ask user cards.
4. **Publish and deliver:** the launcher combines the script table/findings with the model analysis in
   `routing-review/<date>.md`. It queues each orchestrator's own items in the worker-event inbox. All user
   decisions go directly to the global-rules owner's worker-event inbox as one nightly bundle. The owner
   raises the cards directly with the user. No finisher or relay worker runs.

`NIGHTLY_MODE=auto` follows these stages. `dry` uses a read-only worker only if findings/Monday require it,
then publishes its final text without delivery. `plan` prints a dry route and the conditional workflow without
collecting data or launching a model. `claude` requests a routed Claude analysis after the same threshold gate;
its personal-quota approval still comes from the router. `NIGHTLY_USER_OK` is a real scoped approval reference,
never a boolean override of a blocked route. The launcher never opens automatic quota-approval sessions.
Use `NIGHTLY_EXCLUDE_REASON=REF[,REF]` with operator-provided `NIGHTLY_EXCLUDE`,
`NIGHTLY_EXCLUDE_MODEL`, or when `claude` mode would otherwise suppress a startable lane.
Automatic retries record their own failure receipts; mode selection is not evidence.

## Thresholds and metric definitions

All nightly comparison thresholds live in [nightly-thresholds.json](../scripts/lib/nightly-thresholds.json).
JSON has no comments; the following table documents each key. These thresholds trigger analysis/proposals,
not automatic enforcement or permission to change another owner's work.

| Metric/config key | Trigger | Basis and limits |
|---|---|---|
| `unroutedMax` | More than 3 in 24h | Uses attributed audit rows; attribution identifies the recipient and does not retroactively create a route. If an explicit owner or project cannot be resolved, its delivery is recorded as unresolved. |
| `mismatchesMax` | More than 5 in 24h | Actual launch versus routed tuple; retain historical evidence. |
| `missingPersonalApprovalMax` | Any missing approval reference | A metadata finding, never proof that approval was absent outside the collected records. |
| `inboxP90MinutesMax`, `inboxP90SamplesMin` | p90 above 30 minutes with at least 5 samples | Counts timed delivery acknowledgements per session. Excludes `nightly-review-*` messages from latency and retains them in inbox totals. Reports the sample count. |
| `laneWaitP90MinutesMax`, `devboxIdlePctMin` | Mini lane p90 >15 min AND devbox heavy-pool occupancy <50% | Script-only `lane-devbox-imbalance` finding, delivered to the top five projects by mini claim-minutes. Suggest moving only portable (non-macOS) steps to `res wait-pool devbox-cn`; never move macOS-only work or reclaim holds. Despite its historical name, `devboxIdlePctMin` is the maximum occupied percentage for this check. |
| `staleRulesHoursMax` | A live session has an out-of-date acknowledgement after 24h | The grace period begins when both the digest and the session exist. The report also shows digest age and the count of stale receipts skipped because their session is absent from the live roster. |
| `overGateHoursMax`, `overGateSpanMinutesMin` | Above 1 h total or at least 30 min continuously | Uses observed admission-gate intervals. Open readings and telemetry gaps break a continuous span. |
| `expiryWarningHours` | SSO or quota entitlement expiry within 72h | TTADK/TRAE public cached expiry metadata only, including already-expired access. Routine daily reset is replenishment and is reported separately. Missing expiry stays UNKNOWN. |
| `autoOutcomeCoveragePctMin` | Below 80% | Named finished/failed task families in worker-event evidence form the denominator; matched deduplicated automatic outcomes form the numerator. Missing outcomes remain in the denominator. Reviews and may-still-run failures are excluded; missing terminal identity/source remains UNKNOWN. |
| `resourceCoveragePctMin` | Below 80% | Coverage of sampled intervals; metric-specific coverage, CPU idle/readiness, memory/pressure, queue, local claim-hours and quota-at-reset estimates are also recorded. |
| `overdueQuestionsMax` | Any overdue question still requiring owner action | Worker asks: deadline passed, no reply or default, same turn still tracked and unsettled, and item not disposed. User cards follow their existing deadline and night-mode rules. |
| `catalogChangesMax` | Any added/removed catalog model | Collected catalog delta; a change prompts assessment and never authorizes adoption. |
| `orchestratorUsage` | Above the configured field limit | Own output 500KB, browser 20, screenshots 10, sleep polls 10, edits 5, tests/builds 3, tools 500, foreground blocked union 30min. Compactions trigger above 2, using the same configured limit as the collector; `blockedCallMinutes` is not elapsed blocked time. |
| `newUnknownClassesMax` | Any newly missing evidence class | Compare stable class names with the metrics of the last seven days and list only the new classes' own evidence. First run establishes the baseline and flags missing classes; recurring unchanged gaps do not start another daily worker. Every Monday still reviews the full evidence. |
| `weeklyDay` | Monday (`1`, local calendar) | Full review even if all daily thresholds are clear. |

Review yield, mandatory/second/re-review counts, outcome first-pass/code rework/non-code rework/failure counts,
resource coverage/idle/queue/memory, TTADK unused reset tokens, TRAE unused model units and rules/inbox coverage
are computed or summarized from collector aggregates. UNKNOWN is never converted to a clean result or zero waste.
Quota reset estimates require near-reset observations; units, tokens, personal weekly percentages and dollars stay
separate. Review budget findings never authorize removing explicitly justified A–D protection. Review round caps,
model/account eligibility, signing requirements and all other policy constraints remain in the current
[global rules](global-rules.md), [model routing](model-routing.md) and [review rubric](review-rubric.md).

Resource log metrics replay take/return pairs, reclaim/rollback ends and open holds to collection time,
clipping occupancy to the last 24h. For weighted local compute, use claim-minutes, not a numbered slot denominator. For fixed resources, occupancy is held time / 24h per resource; devbox pool occupancy is
the capacity-weighted mean over registered `remote` `devbox-cn-<number>` rows, excluding light.
Completed `waiter-start`/`waiter-acquire` waits ending in the window use their full duration and nearest-rank
p90 for `heavy-lane-any` and `devbox-cn-any`; rejoin does not restart a wait and timeouts do not enter p90.
Full computed history is in `metrics.json.resourceHistory`, with evidence pointers to the frozen TSVs.
Missing/malformed history or no heavy pool remains UNKNOWN, not idle capacity. No model computes this
check; an imbalance alone skips routing and still uses the ordinary owned inbox delivery path.
If its recipient is unavailable, retain BLOCKED delivery evidence without a fallback model relay.

## Existing signing scope

The user's 2026-11-13 authorization permits signing only OUR OWN TEST packages registered by manifest and hash
in `~/.claude/orchestrator/_shared/user-signing/registry.json`, using identities on the dated user-approved
allowlist `identities.json`. Existing identities are H6 for iPhone 8; the iOS cosign team `DH59R4RNRY` development
certificate and provisioning profile `3JVMQQBHUR` for iPhone 11, valid to `2027-09`; and the repo's Android debug
keystore. Only orchestrators write registry entries. Signing workers treat `registry.json` and `identities.json`
as read-only. Workers needing new entries or an unlisted identity report BLOCKED.
New identities require a new user approval card and an allowlist entry. Never sign production/release packages or touch other keychains.
Designated passwords use stdin/file descriptors, never argv, environment or logs; never export/copy/print keys.
Record PASS/FAIL, fingerprints, hashes and a receipt, and re-lock the designated keychain unless another registered
signing run is active. The resident signing worker remains retired. A nightly review uses only public manifest,
allowlist and receipt metadata and reports missing provenance; it never opens signing inputs or changes the registry.

## Model artifacts

The brief requests a concise causal analysis and this `notify.json` shape:

```json
{
  "actions": [
    {"orchestrator": "Exact 主对话 name", "findingIds": ["review-share/video-agent"], "text": "Concrete action for this owner"}
  ],
  "decisions": [
    {
      "id": "2026-11-16-1",
      "question": "中文、自包含的问题？",
      "options": [
        {"label": "保持现状", "description": "继续当前策略"},
        {"label": "调整", "description": "按建议另行实施"}
      ],
      "recommended": 0,
      "default": "不回答则保持现状"
    }
  ]
}
```

Actions must reference findings owned by the named recipient. Prefer the full session ID when shown. Global
findings must name the rules owner. The launcher rejects ambiguous or retired recipients and entire actions
that reference unrelated finding IDs; these are recorded separately from inbox delivery in `delivery.json`.
Monday reviews list `weekly-full-review/<owner>` findings with an exact recipient session ID before the
model proposes actions. Use that ID and session, and cite a listed evidence path (optionally followed by
`#field`). If `projects` is nonempty, also supply one of those projects; otherwise omit `project` and only
propose work attributable to the exact recipient in the evidence. Weekly findings do not transfer across
sessions, and the unscoped analysis-only finding cannot be used in an action.
Decisions have 2–4 options, a valid recommendation index and one explicit default: `不回答则保持现状`, or
`不回答则 <明确日期时间和时区> 起按推荐项执行`. A deadline does not authorize actions requiring a separate explicit
approval. The global-rules owner handles cards, responses and follow-up; the nightly launcher never waits for answers.

## Delivery and identity

`scripts/lib/nightly-delivery.mjs` uses the **unmodified existing API** from `scripts/lib/worker-events.mjs`:
`appendEvent`, `readEvents` and valid owner checks. It does not modify inbox code or hooks. Each record is a
`message`, `kind=info`, `wake=false`, addressed to the recipient's actual session ID. Existing Stop/SessionStart
hooks deliver on the recipient's next natural turn. The record contains a report/outbox pointer. For a message
longer than the hook's 2000-character rendering cap, the complete recipient-only bundle remains in a separate outbox text file, and the hook
message explicitly instructs the recipient to read it, including every option/default.

Recipients use the existing union of ledger/rules acknowledgement names, local named sessions and
`_shared/orchestrators.txt` (one exact name per line, `#` comments). Session IDs come from hook acknowledgements or
local public session metadata. Usage collection carries the full session ID; a legacy eight-character job ID
is expanded only at findings computation, when it matches exactly one current roster owner. Delivery does not
expand prefixes. Resolve the global-rules
owner by its exact title (`全局规则主对话`) or routing project metadata, as for deadline/failure notices.
Offline or remote orchestrators without a usable inbox identity are recorded unresolved; never guess a target.

There is one compact findings message per affected orchestrator, containing only its items. Unattributed/global
items and the single nightly decision bundle go to the routing/global-rules owner. Failed resolution of a
scoped owner never makes an item global. Retained event
run IDs deduplicate replays after a receipt-write interruption. A receipt records **queued in inbox, recipient
confirmation unknown**. It does not acknowledge the recipient's event or claim acceptance. A delivery-only retry
reuses the analysis and event IDs, and does not start another review worker.

## Reports, recovery and deadline

`<date>.run/attempt-N/` retains collector files/errors, `metrics.json`, `script-report.md`, `route.json`, worker
identity/log/final result, model `report.md`/`notify.json`, `published-report.md`, `outbox.json`, status history and
`delivery.json`. Day-level `<date>.md`, `<date>.metrics.json` and `<date>.notify.json` are compatibility artifacts.
Failures preserve the script report. Prior attempts and pre-migration evidence are archived, never overwritten.
`report-summary.mjs` reads the short Summary section without loading analysis into the orchestrator's context.

Atomic status records the stage, state, attempt, thread/turn/account/model/effort and last completed step. Accepted
hub turns are reattached; an unknown turn is BLOCKED rather than duplicated. There is no worker wall-clock limit.
Only owned observer/follower clients can be closed on failed probes. Completed-result retrieval gets three bounded
recovery attempts (`NIGHTLY_RESULT_RETRIES`), then report/failed with worker/done. RPC and liveness limits use
`NIGHTLY_PROBE_MS` and `NIGHTLY_LIVENESS_RETRIES`; they never kill a working turn or real Claude session.
Infrastructure retries retain the normal three-attempt ceiling and account/model exclusions. Policy blocks stop
without a GPT retry. Successful same-day runs are idempotent; `NIGHTLY_RERUN=1` requests a fresh archived attempt
and does not authorize personal quota or duplicate a running/unknown worker.

The existing 05:00 checker (`--deadline-check`, override `NIGHTLY_DEADLINE=HH:MM`) records an unfinished run's state
and queues it to the routing owner's inbox. It never terminates a worker, starts a notification finisher or raises
cards. Completed/script-only/dry runs send no deadline message. Failure status also uses that inbox. Missing
recipient identity leaves a durable blocked receipt. No launchd installation/change is performed by this work.

## Verification

`node scripts/nightly-review.mjs scan-log --file /absolute/worker.log` reports secret-like field locations only; `.log`, `.out`, `.txt` and `.jsonl` are supported.
Run `node scripts/nightly-review.mjs redact-log --file /absolute/worker.jsonl` after the worker's turn ended when a risk note says secrets were printed; it atomically masks values and prints counts only, refusing logs modified in the last 120 s unless `--force`.
For retained task/build logs, name external files explicitly: `node scripts/mask-logs.mjs --force --task-dir <task-dir> <log-file>...`.
No path means an error, never cwd. `--force` bypasses only the 120-second age check, not worktree/path checks.
Directory walks require the run's freshly claimed output directory and matching ownership marker (`--run-dir DIR --run-id ID`).
The masker refuses git worktree targets, except untracked git-ignored files under that owned run directory; tracked files are never allowed.
It follows no symlinks, skips binaries/files above 256 MiB, and never rewrites JSONL rollouts. Dry-run prints names/counts without writes;
normal mode prints rewritten names and retains a `mask-rewrites-*.txt` inventory in the task directory.
The named-log CLI caps regex input at 64 Ki characters per physical line and 64 MiB per file. It runs only the existing private-key marker pass on overlong lines (or the entire file above 64 MiB), streaming the large-file case. A `not fully masked` warning is a coverage limit, not evidence that the file is safe to publish or read unfiltered.
Before commits after any masking incident, run `node scripts/find-mask-artifacts.mjs --repo <repo> --untracked-dir <named-directory>`.
For a non-git source snapshot, use `node scripts/find-mask-artifacts.mjs --snapshot-dir /absolute/path/to/source` to list affected filenames and matching-line counts across text file extensions.
Named directories include ignored dependency fixtures; the detector prints names/counts and directory totals only. Turn-end checks
compare a startup baseline against tracked diffs and a bounded untracked `.txt`/`.log` scan, and note new artifacts to the owner.

All validation uses isolated fixture HOME/shared directories, mocked CLIs and public test metadata. Never write
the real shared directory or contact real hubs while developing this stage. Focused suites are
`nightly-metrics-scenarios.mjs`, `nightly-review-scenarios.mjs` and `review-data-scenarios.mjs`; then run every
`scripts/test/*-scenarios.mjs` once. The resource suites can time out under machine load; the reroute suite permits
one load-related rerun. No local heavy-build lock belongs on remote/CI entry scripts.


Catalog comparisons describe the main Codex account only. Validate a fresh, nonempty
model catalog before `review-data --save-catalog`; failed or malformed observations
retain the baseline and emit UNKNOWN. A validated refresh acknowledges those deltas
for subsequent reviews. Check company provider metadata separately: a main Codex
removal does not remove the same identifier from TTADK or TRAE, nor change historical
attempt floors or defaults for missing metadata. Personal release selection uses
the validated current Sol/Astra catalog.

Resource readiness and queues use current task boards from the canonical state root,
with legacy data roots as a fallback. They remain independent of process attribution
from historical ledgers and route logs. Samples record gate and task observation times;
the gate probe has a separate ten-second budget and accepts the controller's documented
CPU diagnostic suffix. Missing observations retain UNKNOWN. This changes telemetry
collection only; it does not change controller thresholds or admission.
