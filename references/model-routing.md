# Model and effort routing

Use `build-run` to execute a procedure and monitor a long run without code changes; duration alone does not make it `implement-hard`.

Why `scripts/route.mjs` routes the way it does, and the quota policy behind it. The script is the source of truth;
this file is its rationale. Researched 2026-11-03 (Claude Code 2.1.317,
codex-cli 0.166); re-check `claude --help`, `codex debug models` and the sources at the bottom when a model changes.

## Provider switch

`workerProviders` in `references/kit-config.json` limits which providers may start workers. While it is set, it overrides
every order, tier table, fallback and standing grant below. Missing or `null` means no limit; a malformed value stops routing.

| Field | Meaning |
|---|---|
| `allow` | Provider kinds that may start workers: `claude`, `ttadk`, `trae`, `cursor`, `chatgpt` (personal Codex accounts) |
| `since`, `reason`, `reviewOn` | Decision date, its source and the review date; `route.mjs` and `quota.mjs` print them |
| `models` | Claude alias for `simple`, `ordinary` and `hard` tasks |
| `simple` | What counts as simple: categories, status polling (`--browser-kind poll`, `--watcher`) and low-stakes edits (`--stakes low`) |

With `allow: ["claude"]`:

- Every category gets a Claude background launch. Simple tasks use `sonnet`; ordinary and hard tasks use `opus`. A simple
  task that is hard-tier, high-stakes or has failed on quality uses `opus`.
- The switch is the standing approval for Claude quota. Max effort, Fable, `--signing`, content restrictions and review
  classification keep their own gates.
- `--signing` goes to an `opus` writing worker in Bypass mode, whatever the task size. Read-only and review tasks are refused.
- Reviews use a fresh Claude session that did not write the change, because no other vendor is available.
- When Claude is denied or only the orchestrators' reserve is left, the route is blocked and asks the user. It never falls
  back to another provider. Unreadable usage does not block.
- Claude has no proven desktop-control or image-generation tool. Those briefs tell the worker to check first and report BLOCKED.
- `codex-worker.mjs start`, `turn` and `probe`, tracked one-shots, automatic reroutes, continuations, compaction and hub
  quota probes are refused or skipped for the other providers. Status, wait, ack, dispose, mine, steer and interrupt still work.

## The lineup at a glance

Relative cost is the output-token price normalized to Sol 6.1 = Sonnet 5.5 = 1 (Codex: plan credits; Claude: API
price, since Anthropic publishes no plan multipliers). The two vendors are separate subscription pools: cost decides
the model inside a pool, quota decides the pool.

| Model | Rel. cost | Strength (public benchmarks) | Use for | Don't use for |
|---|---|---|---|---|
| Claude **Opus 5.5** | 2 | Top or tied on most coding (FrontierCode 54%, CursorBench 58%), knowledge work (GDPval 1846), HLE with tools 67.7%; `medium` is the sweet spot | Open-ended or ambiguous work, design, hard-debugging escalation, high-stakes review, analysis-heavy reports | Routine bulk work; `max` by default |
| Claude **Sonnet 5.5** | 1 | Near Opus on well-scoped work: Terminal-Bench 4 70.6% (vendor), OSWorld 80%, GDPval 1844, SWE-bench Pro subset 87.6% at $0.11 per solved task | Well-specified coding, computer use, browser, docs and reports, Artifact/Docs work, research | `max` (costs as much as Opus `max`, scores lower); open-ended design |
| Claude **Haiku 5.5** | 0.05 | Cheapest Claude; beats Luna on code (TB4 33–39%, FrontierCode 46%) | Lookups, file finding, summaries, polling (as a background worker) | Anything needing judgment |
| Claude **Fable 5.1** | 5 | Long-horizon reasoning, but at or below Opus 5.5 on most coding benchmarks for ~3x the cost; its own weekly cap (≤50% of the week, and it also counts toward the all-models week) | Only after Opus `xhigh` visibly fell short, or the longest single-thread reasoning; tell the user first | Default anything |
| Codex **Sol 6.1** | 1 | Near Astra at ~1/5 the usage (AA index: `high` 50 at $0.59/task, `xhigh` 52 at $0.76; Opus `high` 52 at $3.46); 500K context | The coding workhorse: implementation, build/test/deploy runs, debugging, code review, log analysis | `low` effort for any coding (TB4 31%) |
| Codex **Astra** | 5 (10x on cached input) | Frontier, +2–5 points over Sol; best on Terminal-Bench-Science (64.6%) | Hard work on a qualified company lane; normal TRAE overflow under C-20261204-astra-normal; escalation after Sol; a strongest-GPT second opinion; numerical or scientific work | Personal default without scoped OK; small tasks (it over-tests and asks questions) |
| Codex **Terra 6.1** | 0.5 | Writing and visual understanding; not a coding model (TB4 32% at `medium`) | Bulk prose drafts, translation, reading screenshots or images, writing when Claude has no spare | Coding; desktop work (Terra is not qualified for the supported TTADK/ChatGPT runtime) |
| Codex **Luna** (`gpt-6-luna`, personal ChatGPT) | 0.05 | Extraction and classification; very weak at coding (TB4 13% at `max`) | Personal lookup/extract; image-gen starts at low because the image tool does the work (standing permission, no question) | Any code change or code reasoning |

On personal ChatGPT accounts, don't pick `gpt-6-sol` or `gpt-5.6-*` (older at the same or higher cost); the approved
TRAE choices below are a separate company-quota policy. Don't pick Codex `ultra` (fans out its own sub-agents
and multiplies usage), the Fast/Ultrafast tiers (2.5x+ usage), or the alias `spark`.

## Candidate pipeline

`route.mjs` is a thin CLI over `scripts/lib/pipeline`. The sole selection path is:
strict TaskSpec parsing → public-cache snapshot → complete tuple enumeration →
capability/content/quality/approval filters → completion estimates → ordered
choice and reviewer-set construction → final validation → one notes/command
renderer. `route.mjs --table` reads static category metadata only.

The clock, quota, model capabilities, restrictions, attempts and review history
are pinned inputs. `ROUTE_NOW` supports deterministic fixtures. Quota and lane
telemetry expire after 30 minutes; identity/catalog facts after 10 minutes.
Malformed nested state becomes UNKNOWN for that account. Before a live browser,
ui-browser or desktop decision, TTADK and ChatGPT need a fresh local runtime check:
ChatGPT.app exists, the account's configured node_repl command is executable,
and browser work has a connected Chrome extension host. Cached browser flags
cannot override a failed check. The route explains the excluded account's reason
and keeps the usual fallback order and personal-quota approvals. Desktop does
not require the Chrome host; TRAE and Claude have no desktop path. Offline replay
uses supplied runtime observations without host probes. Runtime facts expire
after 30 seconds and contain no environment or provider configuration values.
`quota.mjs` text/JSON and `codex-worker status` expose fresh per-account Codex
browser runtime readiness independently of the usage cache.

Personal accounts use their newest qualified catalog release. Company TRAE pools
are independent first-class candidates within the Sol/Astra tier: TRAE offers
`gpt-6.2-sol`, `gpt-6.1-sol` and `gpt-6-astra`, plus `gpt-6.2-astra`.
`gpt_6_2` maps to `gpt-6.2-sol`, `gpt_6_1` to `gpt-6.1-sol`,
`gpt_6` to `gpt-6-astra`, and `gpt_6_2_astra` to `gpt-6.2-astra`, including
when the provider omits its model-to-quota mapping. Do not hide a same-tier
older release with its own daily bucket. On TRAE, `gpt-6.2-sol` precedes
`gpt-6.1-sol` (user decision 2026-12-07), even when 6.1 would finish sooner or
its daily bucket is about to expire. Use 6.1 when 6.2 cannot serve: for example,
6.2 has lost priority capacity and 6.1 has it, the predicted 6.2 wait exceeds
20 minutes, the queue has stalled, or 6.2 is restricted, excluded, or fails
another existing eligibility check. A wait of exactly 20 minutes is admitted.
An already queued 6.2 turn does not automatically switch to TRAE 6.1 for ETA
alone; unless a capacity exception occurs sooner, confirm no work at the
20-minute deadline, exclude the 6.2 lane and rerun. Explicit owner choices
still apply. Expiry is not a TRAE Sol ranking signal. Astra and the other rungs keep their
existing order; light and background work keep their existing model lists and
use this precedence only when both TRAE Sol releases qualify. TTADK offers
`gpt-6.1-sol`; its expiry policy is unchanged.
Personal account eligibility follows the current registry, including main and b;
historical c entries do not declare a current account. GPT-5.6-Sol has its own
bucket and counts as a downgrade for normal/hard work, alongside Terra and Flash.
Actual quality-failure floors and independent approval gates remain binding.

On 2026-11-24 the user directed “继续推进所有遗留任务吧，不用等公司额度重置” and “以效率优先，不以节省额度优先”.
After checking approvals, tier and actual effort floors, compare start delay plus runtime. Three confirmed, successful, attributable outcomes for the category, account, model and effort supply a median. Historic outcomes measure launch through acceptance and may include queue time. Use category/effort history or the tier heuristic when the cohort is sparse. Prefer company within three minutes of the fastest estimate. Measured starts precede unmeasured alternatives. A stalled queue has no finite start estimate.
Only absent/stale telemetry uses the optimistic unknown fallback. A reset decision includes deferUntil, an owner and ledger/timer
instructions. Queued, unknown or delayed company lanes on either provider carry bounded queue patience and qualified company alternatives. No resource is
held while waiting for a model response or an automatic replacement.

Retries use the actual prior tuple (`--actual vendor:model:effort[@account]`, or
sanitized task-owned attempt metadata), never a ladder rebuilt from the current
catalog. Missing history falls back to the first category rung with an explicit
why note. Inferred history is used only with `--failures > 0`, and only actual
accepted/terminal launches of the same project, name and category count. Route
decisions and planned/dry/unlaunched records never establish a retry floor.
Explicit `--actual` applies even at zero failures. Every replacement must satisfy all actual
floors, exclusions and confirmed-cancellation requirements. Automatic hops preserve the owner and are capped at two. A confirmed no-work
handoff can use an eligible personal lane under the standing quota decision when
company cannot serve; it must pass the same launch gates as initial routing.

The standing personal Codex policy defaults to `references/personal-fallback.json`;
`_shared/personal-fallback.json` overrides it (`PERSONAL_FALLBACK_FILE` selects an
alternate or fixture). `enabled: false` revokes the policy. The stored
`queueWaitMinutes` normalizes to the fixed enabled queue handoff deadline of 20 minutes.
`personalQueueWaitMinutes` preserves the historical five-minute threshold for
the older personal fallback grants and forecasts. Older overrides that only
set `queueWaitMinutes` keep that number for the historical grants, not as a
way to shorten or extend the live company handoff deadline.

User rule 2026-12-03 “个人模型的授权也不取消吧，只是优先走公司额度，走不了时再走个人吧”:
when qualified company lanes cannot serve, eligible personal ChatGPT lanes use
`standing:personal-when-company-cannot-serve-2026-12-03` at the ordinary tier and
effort. Company options with an estimated start strictly above the admission
boundary cannot serve, including TTADK. Admitted short company queues keep
priority. Unknown/stale status alone cannot establish unavailability; explicit
current denial, restrictions, exclusions or task incompatibility can.
Environment recovery keeps its model/effort floor and may use the same standing
personal fallback when every company lane cannot serve; an environment failure
does not advance the quality ladder.

The policy retains `allowHardPersonalAstra`, `hardAstraDecisionRef` and the user's
hard-task decision “特别难的任务用 astra 也不用问我，直接用吧”. Card
**C-20261204-hard-company-sol** replaces that grant's old scheduling preference:
qualified company Sol precedes personal Astra in hard-tier dispatch and
`queue-choice --best`. Personal Astra outside
that hard-tier grant still requires its own decision. Personal Claude/Fable,
personal max, reset redemption and explicit review/security classes retain their
separate gates. Historical snapshots before 2026-12-03 retain the prior
`standing:personal-fallback-2026-11-17` behavior. Routed fallback seats carry the
applicable approval reference without adding an invented `--user-ok`.

Without company accounts, personal ChatGPT is the default lane with standing
permission; eligible accounts with deadlines within 48 hours rotate under the
CLI counter, otherwise the earliest deadline wins. Ordinary Claude still asks. `--urgent --user-ok <reference>` only references a real matching scoped approval; it does not establish one; image generation and Claude-only tools retain standing
permission. Astra on personal ChatGPT needs its own scoped OK outside the enabled
hard-tier standing fallback. Hard-tier Astra also has standing permission on a
personal-only device; normal-tier Astra still asks there.
A runnable non-Astra escalation wins and
identifies Astra as a gated alternative; qualified TRAE Astra stays ungated.
Account-less explicit actuals keep the account UNKNOWN and retain the supplied
model/effort floor. Max effort outside company accounts (TTADK and TRAE), Fable and reset redemption keep separate
authorization. An eligible company primary launches while a gated personal
second reviewer awaits the user's answer before acceptance.

The exclusive window with `account: "by-quota"` admits all configured personal accounts. Among otherwise qualified personal lanes, prefer the larger remaining weekly percentage divided by hours until reset. Known weekly headroom precedes unknown, and equal scores prefer main, then registry order. Infrastructure retries retain confirmed execution floors and require terminal evidence before starting another worker.
Claude-only tools retain their route. Hard-tier Astra on either account uses its separate enabled
standing decision; max effort, reset redemption and explicit review approvals
retain their separate gates.

A TRAE provider denial scoped to one model keeps that account/model out of
ordinary routing until its claimed recovery probe succeeds. After the first
30 minutes, a denied probe increases the wait (60, 120, then at most 240
minutes), capped at the provider daily reset. Normal quota checks can dispatch
one read-only probe; tasks continue on qualified company alternatives. The
route explanation names the paused lane and its next probe time. Explicit 983
and cyberPolicy signals retain their separate family-wide recovery rules.

The recorded decision lives in `_shared/personal-priority-window.json`; keep
its fields and the user's verbatim quote. Its inclusive start and optional
exclusive expiry (`until: null` means until revoked) bound the window. Main weekly use and its projected use at reset appear in route output. A provider denial sends eligible work to the best available company lane. Reset-card redemption requires an independent user decision.
A timed `prefer-first` window keeps its specified expiry. It requires a fresh
weekly observation with used and projected usage and a future reset. A reset
more than 60 seconds before expiry pauses the preference; a reset at or after
expiry (including a later reset reported for an unused account) does not extend it.
Only install a window for a recorded user decision. Use the same
`RULES_SHARED` as the router, or omit it for the default shared directory.

```sh
node scripts/personal-priority.mjs add 'FROM_UTC_ISO' 'UNTIL_UTC_ISO' 'standing:personal-priority-DECISION' 'VERBATIM_USER_QUOTE'
node scripts/personal-priority.mjs add 'FROM_UTC_ISO' none 'standing:personal-priority-DECISION' 'VERBATIM_USER_QUOTE' --mode exclusive
node scripts/personal-priority.mjs inspect
node scripts/personal-priority.mjs revoke 'standing:personal-priority-DECISION'
```

Older window files may contain `exhaustAtUsed`. Main's weekly usage and five-hour percentages are advisory. A fresh provider denial blocks dispatch. The existing scope, expiry and fresh telemetry checks still apply.


Review policy: Mandatory review is ONLY explicit --review-class A|B|C|D plus --review-reason: A a version that reaches external users and cannot be rolled back within hours; B login/auth/permission/signing logic; C irreversible data operations or billing/quota accounting; D a named adversarial review. High stakes, installation and fallback authorship alone do not qualify. Use `--review-reason` and optional stable `--review-scope`. Without a class, review-high downgrades with a note. Release impact is class A only; profiles without external release normalize other release requests to service. Internal-demo never blocks explicit classes or requires profile-override. Routine work uses tests, or one optional ordinary review when tests cannot cover it. Classified adversarial/review-high/release reviews require independent families; adversarial uses two non-GPT families. Required seconds are acceptance obligations and do not hold a runnable company primary.

User decision 2026-11-24: “A 可以，四类必审直接用 Claude 评审（不用每次问）”. For an explicit A–D review with `--review-reason` and `--author codex` or `--against codex`, the Claude Opus 5.5 catalog seat (`opus`, `medium`) has standing approval `standing:codex-mandatory-review-2026-11-24`; no per-use ask is needed. Ordinary classified reviews prefer this seat over ETA/quota preferences, including the personal routing window. Adversarial pairs retain their Kimi/DeepSeek primary order and prefer the approved independent Claude second. Class D still automatically carries adversarial/security labels; all content restrictions and reviewer-family checks remain. Explicit security reviews without a mandatory class retain their approval gates. If Claude is unavailable, denied, excluded or below an actual prior floor, retain the previous routing and explain the fallback. Optional reviews (including unclassified release impact), Claude-authored changes, other Claude models/efforts, Fable and max effort retain their existing behavior and gates. The router emits the existing approved-Claude background command with the standing decision in its reason and launch audit.

An independent review requires explicit A–D with a reason or `--user-requested-review REF`, and the same `--review-scope` feature key across renamed tasks. First accept the scenario on the real target; route the exact accepted `--artifact-ref`. One re-check of blocking items only; after two passes land or cut scope unless the user explicitly requests another. Review-share figures are observational. See the [review rubric](review-rubric.md) for the brief and verdict fields.

Profiles live in `references/project-risk-profiles.json`. Video-agent uses package tests/typecheck/SG prepare and has no external release by default; SSO/employee admission, real deletion/retention and quota charging/refunds use explicit B/C, future production release A. Vesdk-mainline target 20% covers explicitly classified shipped mainline, concurrency/locks, signing and pre-merge review. Credential/device/lock and production approval rules remain.

The API and acquisition boundary are documented in `scripts/lib/pipeline/README.md`.
There is no legacy mode, shadow runner or per-category switch.

## Company capacity and execution

TRAE foreground tier lists are:

| Tier | Qualified preference |
|---|---|
| Light | GPT-5.6-Terra, GPT-5.5, DeepSeek-V4.1-Flash |
| Normal | Serving TRAE Sol (6.2 then 6.1), TTADK Sol, scoped Cursor Sol, priority TRAE GPT-5.6-Sol, priority TRAE Astra (6.2 then 6), eligible personal Sol, then Terra/Flash |
| Hard | Admitted TRAE Astra (6.2 and 6), admitted TRAE Sol (6.2 and 6.1), TTADK Sol, scoped Cursor Astra/Sol, eligible personal Astra/Sol, then qualified downgrades |

For ordinary normal work, the company ladder above precedes personal Sol; personal Sol still precedes Terra/Flash. For hard work, rank a ready proper-tier personal Codex lane ahead of qualified light company fallback models. The standing decision of 2026-11-24 (“可以按照路由规则走个人的几个模型，不需要授权”) covers personal quota for this choice. The three-minute company finish tie still applies outside the hard-tier order. When both personal accounts are unavailable, the company fallback order applies. Personal max, Astra and Fable retain their separate approval rules.

Use the tier preference table to resolve equivalent qualified lanes. An admitted
same-tier TRAE lane precedes TTADK even with a slower finish estimate, including when TTADK quota is projected to expire unused on the normal tier. Actual retry
floors still apply to the hard-tier order. Admission is per TRAE model. With high-priority quota, ignore
load; only a measured/estimated queue strictly above 20 minutes or an observed
stall excludes the lane. With depleted, absent or unknown priority, a start
within 20 minutes must be confirmed. Load strictly above 100% excludes the lane
only without a fresh probe for that account and model. With a fresh probe, use
its start or queue result instead of load. Exactly 20 minutes and 100% remain
eligible if the other admission checks pass. Queue evidence expires after 10
minutes; family rollups do not establish admission, ETA, or stall.

User, 2026-12-04: “降到 100% 吧”. In the 11:17–11:36 PT probes, Sol at
22–88% load started in about 5 seconds. GPT-6-Astra at 129% load stayed at
position 133 for about 10 minutes. GPT-6.2-Astra at 229% load moved from
position 214 to 192, implying about 50 minutes of queue wait.
The route explanation records the priority state, load, queue and threshold.

Card **C-20261204-astra-normal** (“普通任务也用”), narrowed by the user on
2026-12-04: “另外，普通任务中，优先 trae 的 sol 模型，然后 ttadk 的 sol 模型，没有其他模型可用再考虑用 astra 吧，因为 trae 的 astra 高优额度更稀缺一些，长时间都处于满负载状态”. For normal-tier work,
TRAE `gpt-6-astra` and `gpt-6.2-astra` with high-priority quota are eligible
only when no qualified modern TRAE, TTADK or scoped Cursor Sol, or priority
TRAE GPT-5.6-Sol, can serve. Priority GPT-5.6-Sol precedes priority Astra;
both precede personal. Cursor is not eligible for `implement`,
`implement-hard` or any route with `--needs-git-write` (commits or worktrees).
User decisions, 2026-12-07: “5.6-Sol 排到有优先额度的 Astra 之前吧”;
“算服务不了” (exhausted Sol with a long low-priority queue); and
“优先额度用完的 sol 如果 15 分钟内能开始就与有限额度没用完的 sol 优先级一样，不要靠后”.
A modern TRAE Sol lane with fresh priority units serves unless current queue
evidence shows a stall or a wait above 20 minutes. Ignore load and forecast
headroom while priority units remain. With zero priority units, fresh
exact-model evidence must confirm a start within 20 minutes.
The same threshold applies on each no-work hop; useful work still requires
an explicit continuation decision.
Serving Sol ranks 6.2 before 6.1 regardless of priority class; there is no
separate late low-priority Sol rung. Unknown or longer waits mean cannot serve.
The owner interprets GPT-5.6-Sol before personal from company-first and the
user's placement of 5.6-Sol before Astra, which already precedes personal.
This last placement is an owner interpretation, not a separate user quote.
Explicit queue choices, scoped personal windows, capability gates and actual
quality floors still apply; HARD order is unchanged.

Astra remains outside light-tier work. Astra's
fresh high-priority units plus healthy, non-stalled queue evidence can qualify it
without a load reading. Recent queue and worker-health records keep model
attribution; Sol progress does not clear an Astra stall.

Earlier decision, 2026-12-04: “把十分钟的排队等待时间改成 15 分钟吧”. For TRAE Sol,
“只有排队超过 15 分钟、额度用完才优先 6.1 sol”. The 2026-12-09 **20-minute** admission
boundary applies to all company providers; a supported forecast strictly above
20 minutes can disqualify a lane before launch. An unknown forecast does not.
A live initial company turn moves only after **20 minutes without work** (also
on the second hop), or earlier when remaining wait strictly exceeds 20 minutes from non-zero drain
measured over at least five minutes, or after five minutes without movement.
Exhausted priority quota permits an earlier switch when that measured wait is
too long, the queue is stalled, or remaining wait is unknown after five minutes.
A depleted lane with a measured remaining wait within 20 minutes still serves. A five-minute notice
for a moving queue is advisory. Notice count and a faster-lane comparison do not themselves
authorize interrupting a live source.

Exclude only the source lane and rank eligible replacements in the normal
order for the task. Verify the replacement and obtain a dispatch receipt before
interrupting the source, rechecking live work and tools immediately before
interruption. Once sent, read back through the settlement deadline; transient work does not roll back a replacement when the source ends interrupted or failed. If the source remains unconfirmed, the follower keeps observing and resolves overlap before settling. A rejected dispatch retains the source and re-arms the notice.
Same-account switches need a fresh thread because the source is still in flight.
Automatic selection may use personal only when it is genuinely next under the
standing company-cannot-serve grant. Explicit initial-queue waits are capped at that deadline. Active/mid-turn work,
signing, review gates and the two-hop limit remain protected. For a paused mid-turn switch, validate
the route and confirm the source interrupted with no tools running before
starting a new thread in the same worktree with a handoff. Hard Astra with an
unknown or longer-than-20-minute queue can continue on serving company Sol at
the same or higher effort; prior genuine quality retries keep their floors.
`queue-choice --best` records the ranked option and uses the same dispatch claim and
cutover as an explicit option. A pending response includes `resultCommand` to read
its durable result. A refusal names the failing check and prints the retry command
when the notice is still actionable. The separate fresh-route relaunch command is
for a task that still needs work after all involved turns are confirmed terminal.
An explicit park may stop a safely paused turn and returns an exact relaunch command. Legacy fallback
policy disabled or optimistic unknown-capacity routes use a bounded patience
calculation with a **30-minute maximum**; it never extends the enabled initial
no-work deadline or terminates a working turn.

The route output (`plan.trace`) and a reroute's `reroute.json` hold candidate
pass/exclude codes, daily bucket names, priority, load and queue estimates. The
shared route log does not: that trace was 92% of its size and had no reader. First-work and cancellation events record timestamps,
cancellation readback results and each hop's observed wait, with unknown values
kept null. Only names and numbers are recorded.

Retries retain every actual model/effort floor. After Sol fails, prefer its next
effort on a free company lane, including ungated `max`, then qualified Astra at
an effort meeting the Sol floor. After Astra fails, increase Astra effort
(`high` → `xhigh` → `max`); Sol cannot satisfy an actual Astra floor. Exhausted
Astra `max` cannot restart on Sol or repeat its quality step automatically.
Personal Astra outside the hard-tier standing fallback and personal `max` still need independent scoped approvals.
Count-only retries without actual history retain the established Sol category/effort
assumption; the company preference never invents an earlier Astra attempt from today's catalog.
The retained Sol preference uses known actuals for the same task and role;
planned records and attempts from another task or role do not change it.

Exception (2026-12-09): a confirmed company infrastructure failure (quota,
capacity or transport) without a quality rejection does not impose that failed
model or effort as a floor on a non-HARD company retry. Use the same company
ladder and category effort floor as fresh work, preserving exclusions and any
separate quality/spec/process or explicit floor. HARD Astra/Sol rules are unchanged.

Vision uses its separate qualified catalog. DeepSeek is unsuitable for full builds,
executable/auth/storage acceptance or a large file in one output. Seed is vision
only. Public catalog, account and harness capabilities must all support the task.

Compare the expected finish of lanes that satisfy the model, capability and scope requirements. Bucket expiry, projected spend and the size of a remaining TTADK daily balance do not justify waiting. Reset redemption is
an independent scoped action followed by refreshed quota and a new plan; a reset
proposal is never an executable worker launch. Pure planning does not advance an
ambient rotation counter. Exact account selection is subject to capabilities,
current authorization and the actual attempt floor.

`--env test` describes the target, not execution location. Only an explicit remote
execution scope (`--no-local-build` / `--execution remote`) removes local resource
admission. Follow [resources.md](resources.md) and the injected worker digest for
res v1.5, one-process build wrappers, registered devices and restoration. Acquire
holds after the first model response and return them before a replacement.

Registered own-test signing uses ordinary full-access Codex-family workers subject to the applicable quota policy, or a Claude
writing worker in Bypass mode while the [provider switch](#provider-switch) allows Claude. They check the existing package registry and identity allowlist. The resident
Claude signer is retired. All workers use installed, signed-in tools without
opening credential or session files.

CLI launch output retains account/model/effort, sandbox, owner, route arguments,
tracked-launch/inbox notes, queue alternatives and audit hooks. Unknown flags,
missing values and invalid scopes fail before acquisition. `--fresh` refreshes account observations through authenticated status interfaces
without exporting tokens, reading credential files or clearing restrictions.

Current acquisition refreshes individual stale/negative account readings through
authenticated read-only status commands; it never exports credentials or clears
restriction generations. No runnable company lane waits for a future quota
reset. Before ETA ordering, browser and ui-browser prefer admitted TRAE Playwright capacity, then
usable TTADK → browser-ready personal ChatGPT → Claude in Chrome. Personal ChatGPT asks on company devices; ordinary Claude asks on every device. Desktop: TTADK → browser-ready personal ChatGPT (ask), never TRAE/Claude. --signing uses ordinary full-access Codex-family workers (Claude under the provider switch) subject to quota gates for registered
own-test packages and allowlisted identities; the resident Claude signer is retired.

When no browser channel can launch, offer an available channel awaiting scoped launch
approval before a channel that needs reset redemption and a fresh capacity check.
This lets Claude in Chrome be offered when TRAE pairing is absent, TTADK has failed
its browser tool check, main needs a reset card, and other personal runtimes are
unconfigured. Claude still requires scoped personal-quota approval; runtime
availability grants no approval. A tool failure should be recorded or excluded
with `--exclude-account <failed> --exclude-reason REF` when replanning. See
[Routing exclusions](worker-operations.md#routing-exclusions).

For work that must prove the signed-in browser is on the main mini (for example
W1490 on the Bits ENV console), route `browser` or `ui-browser` with
`--browser-host mini` and the exact `--browser-origins` for that task. This
intentionally does not infer machine identity from an origin, add wildcard
defaults, or consider mere Codex Chrome / TRAE Playwright readiness sufficient.
Claude-in-Chrome is the only supported proof harness. Run the routed launch on
the main mini; the launcher refuses another host and supplies its loopback proof.
The project orchestrator sends the scoped personal Claude quota card if needed
(no reset/redemption card; defer sending during night mode). Use the approved
card reference and expiry with `approval.mjs add --account claude`, then re-route
with its approval ID and launch the returned command. If already approved, no
new quota card is needed. Quota permission does not authorize console changes.

Main's browser bridge configures Playwright per thread for TRAE start and turn,
through scripts/playwright-extension-mcp.mjs. Only the launcher reads the pairing
file. There is no --allowed-origins flag: allowed sites and read/write scope are
stated to the worker and are not technically enforced on TRAE. Irreversible
actions retain user confirmation. Desktop tasks never use TRAE or Claude.

Launcher setup has a bounded deadline with connecting: output. Follow-up turns
inherit saved launch context through scripts/lib/worker-launch.mjs and print
inherited: evidence. scripts/lib/worker-model.mjs records requested, effective
and actual model provenance (actual-model:); reviewer model guards remain intact.
The hub supervisor preserves a live hub after a slow probe, and generated launchd
accounts retain their render-hub-launchd configuration.

Printed commands use `<workspace>` and `<task dir>` unless `--cwd`/`--task-dir`
provide absolute resolved paths. For bounded `--needs-res` workers, supply an
existing canonical orchestrator `tasks/<name>` directory matching `--name`.
The worker can write its report there. The launcher stores its final message
and JSONL in `tasks/.launcher/<name>/`. For a worker that will lease or operate
an attached or remote device, use `--needs-device` instead: it selects
`danger-full-access` for device transports and does not grant a device lease or
approval. `--needs-res` brokers targeted `res device status ID` reads only.
Brief lint warns if a bounded-only route asks for a device lease or test; the
CLI stops such device actions with `DEVICE_ROUTE_REQUIRED`. See [devices](devices.md). One-shot exec always includes
`--skip-git-repo-check`; failed startup prints the stderr tail and records a failed
worker event. `--network on|off` carries the requested access without widening
filesystem permissions, including read-only workers. Device/account notes follow
the resources registered here. Browser workers use the tools their own harness
lists; Claude-in-Chrome device IDs belong only in Claude briefs and are candidates until the
target-machine loopback URL/expected token proof succeeds. Start `browser-identity.mjs serve --once`
on the target for manual launches; the printed Claude browser launcher starts it
automatically and supplies the exact URL and marker in the worker prompt. It keeps
the listener until the first valid hit, ten-minute expiry or failed launch. Try
connected ids in new verification tabs, and block if no page matches. Names,
`isLocal`, remembered ids alone and a sole browser do not prove identity. After proof stay on that browser.
A thread whose
saved permission denies the target site needs a new thread with
`--browser-origins`.

Failed or partial account reads retain independent public last-good readings in
`quota.json.routing-last-good.json`, marked stale with the original sample time.
Atomic replacement and a nonblocking merge lock preserve that file across partial
or locked quota-cache writes. TTLs and current health/restriction gates still
apply; fallback never renews an observation or clears a denial. Claude's declared
harness catalog remains present when usage is UNKNOWN, so Claude-only work reports
the account-state blocker. No last-good observation means UNKNOWN.

Launch audits compare the project/name and routed seat (including second reviewer)
against account/model/effort/sandbox on start and continuation. A mismatch or an
unrouted new start is refused before provider work, with a typed error and reroute
command; `launch-mismatch` rows remain available to nightly audits. References
are recorded verbatim and identify a stored scoped approval or
the router's applicable standing personal-fallback policy; urgency alone never authorizes personal quota. Nightly
review launches the router's executable command/seat and records blocked plans;
it cannot supply its own personal-quota override.

### Launch contracts

Use `scripts/launch --route CATEGORY ... --cwd WORKSPACE --task-dir TASK_DIR`
or save its executable JSON route in `TASK_DIR/route.out` before `scripts/launch
TASK_DIR`. The recorded contract binds the command, task directory, owner and
account/model/effort/sandbox. Optional standalone `Model:`, `Effort:`, `Account:`
and `Sandbox:` lines in `brief.md` must match it; update declarations when routing
selects another tuple. Old or edited route files require a fresh route. The
launcher prints the effective tuple and writable roots before starting work.
Bounded hub workers receive a scoped task-directory grant, retained on later
turns, including read-only workers writing reports and notes. Keep worker reports
separate from launcher `--out` and `--log`; a read-only task directory must also
be separate from any source workspace it would otherwise cover. Bounded Git-write contracts (including
commits and worktree creation) are refused because the harness protects Git
metadata; the error prints a route command without explicit sandbox narrowing.
`--needs-git-write` selects full access for commits and worktree creation while
retaining the parent's sandbox ceiling, including reviewer routes.
`browser`, `ui-browser`, and `computer-use` select `danger-full-access` for
loopback identity and `res`, even with a narrower `--sandbox`. Read-only tasks
stay read-only by instruction and parent ceilings still apply. Browser and
desktop eligibility is unchanged by the sandbox (Cursor remains scoped one-shot).
`--needs-cli` still selects full access for the named CLIs; `--impact` does not
derive writable roots. Cursor cannot grant an outside task directory, so its
error prints a route excluding that lane. No global sandbox settings change.

Release impact means class A only: a version reaches external users and cannot be rolled back within hours. Reading/writing local or user data is not release; real irreversible data operations are class C. Personal/family apps, internal demos and PPE/test packages, or features that only read existing data are not release.

Project risk and target acceptance settings are in `references/project-risk-profiles.json`. Independent review eligibility is identical across projects.

## Failure and launch details (changed 2026-11-15)

`--failure-kind quality|tool|infra` defaults to quality and is recorded on the route. For browser/desktop tool failures, carry `--failures` and the known `--actual` tuple: the failed channel is excluded rather than raising effort there. Browser order remains observed free TRAE → TTADK → browser-ready personal ChatGPT (ask) → Claude (ask); desktop omits TRAE/Claude. Earlier quality failures keep their floor. `--dry` acquires and refreshes the same public observations as a live route; it skips route logging and account rotation. Frozen-clock or supplied-snapshot replay remains offline.

Browser routes require explicit `--browser-origins` (`--origins` alias); project `browserOrigins` merge with policy defaults and the supplied sites. Desktop scope accepts `--computer-use-apps` (`--apps` alias). These flags are preserved in worker launches and route args. Claude launches use `--trusted-cwd`, otherwise the configured project root; the prompt names the working directory. An unconfigured root keeps the supplied working directory and prints a note to verify trust or pass --trusted-cwd. Browser workers check the installed extension/host or the Playwright connect before the turn, within a few seconds; `--no-browser-preflight` skips it.

Read-only browser workers without a task-directory grant return their report in the final message. The launcher
writes `--out` (including codex-last.md), event logs and public status outside
the worker sandbox. A brief needing worker-created screenshots or other evidence
files must request `--sandbox workspace-write` and keep those files separate from
`--out`. Browser routing therefore retains read-only by default; report-only work
does not need a wider sandbox.

Historical benchmarks, bucket facts, Kimi-K3 rationale and dated user decisions are in [model-evidence.md](model-evidence.md). Its superseded policy passages are marked changed 2026-11-15; the current pipeline is authoritative.

Round-2 restoration, owner 2026-12-07: if no company lane meets the service
threshold and no granted alternative can start, keep the best qualified company
queue and explain why it is being launched. Every foreground NORMAL company
launch retains automatic 20-minute no-work patience. Actual availability,
capability and quality predicates still apply; this does not override a provider
denial. HARD's company order is unchanged; its existing personal grant accepts
known-negative company login evidence and names the unavailable/expired login.
LIGHT retains its Terra/Flash preference and expiry policy; within Sol, it now
uses the same fresh <=20-minute release order as NORMAL. Active overdue turns
reserve at least one remaining minute of burn, still capped and prorated to reset.

Owner 2026-12-07, NORMAL dead-end clarification: when no lane serves and no
granted alternative can start, a qualified TRAE row blocked only by an exhausted
bucket remains a fallback queue. Exhausted buckets use the same ladder:
Sol 6.2 then 6.1, 5.6-Sol, Astra 6.2 then 6.
The request is queued with automatic 20-minute no-work patience instead of an
8-hour reset defer. Login, provider denial, restriction, capability, actual-floor,
resource and observed-stall failures still forbid launch. Validation and queue
options recompute the same qualification from the snapshot.

Owner 2026-12-09: if no NORMAL company lane can serve, a fresh model-specific
probe that queued on a depleted TRAE bucket without a drain measurement is a
company option ahead of personal quota, reset redemption, max approval, or defer.
Its wait is unknown, not zero; launch with the automatic 20-minute no-work
handoff. Stale probes and measured stalls do not qualify for this exception.

When no better authorized lane can serve, including when company priority and
personal quotas are exhausted, keep dispatching on qualified TRAE low-priority
lanes. Rank confirmed start delay first; unknown starts lose to measured ones.
NORMAL and build-run can use Sol 6.2, 6.1 or 5.6; HARD Sol keeps its xhigh floor.
A low-priority queue does not cause a defer or personal top-up request. In this
scarce state, the 20-minute check switches only for a measurably faster start;
if the evidence is missing or tied, keep the source queued. This does not
relax actual-model, scope, login, provider or restriction checks. Reset-card
proposals are daytime-only under [night mode](global-rules.md#orchestrator-rules).
When falling back to personal, prefer a usable choice that needs neither
personal max approval nor reset redemption. A defer or approval request names
the company lanes considered and why they could not be used.

Two policy changes are explicit: the tier-routing tie/proper cases change from
main to company TRAE 5.6-Sol under the owner's reading of “company first”;
NORMAL removes the expiring-unused-TTADK exception from pipeline ordering, so
expiry cannot displace serving TRAE Sol. LIGHT keeps its existing expiry policy.
