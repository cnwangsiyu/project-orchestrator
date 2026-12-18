# Global Rules Enforcement

User-approved 2026-11-13: four layers. `global-rules.md` is the versioned, <=60-line single injection source;
its `Worker Rules` section is extracted, not maintained as a second copy. Nothing below installs automatically.

## Injection And Acknowledgement

`rules-digest-hook.mjs` handles SessionStart startup/resume/compact/fork/clear. The existing
`worker-inbox-hook.mjs` delivers mid-session version changes at Stop or SessionStart, combining pending inbox
items and rule changes into one block reason. `stop_hook_active` skips all continuation delivery.
Both reuse `lib/rules-delivery.mjs` and the same orchestrator detection: title/name aliases ending in 主对话,
`_shared/orchestrators.txt`, cached recognition, the skill cwd, or a skill-load marker in the first/last 16 KiB
of an allowed Claude `projects/*.jsonl` transcript. Explicit agent/worker identity and exact session matches in
public `_shared/worker-context/<account>/<thread>.json` exclude workers before those hints. No login/auth stores
or network queries are read. Prefer named orchestrators; bounded transcript windows can miss a first marker.

The first digest injection contains all rules; subsequent versions deliver only added/changed and removed/replaced
bullet lines since the seen snapshot. Unchanged rules are omitted. An unchanged SessionStart digest hook only
reports no changes. Snapshot absence, corrupt seen state, invalid input, I/O failures and lock contention fail open
(exit 0); they never reset the saved acknowledgement. Hard timers bound all asynchronous I/O: 700 ms for the digest
hook and 1500 ms for the inbox hook, within the existing two-second settings timeouts (and five-second Stop budget).
The inbox, reply-language (1500 ms) and tool-guard (3000 ms) budgets are defined in `scripts/lib/hook-deadline.mjs`;
`HOOK_DEADLINE_MS` overrides them with a positive integer number of milliseconds for fixtures. Internal timers
start after static module loading. The digest can use up to 1.6 seconds for worker pushes and output; inbox pushes
retain their shorter sub-budget and defer to the watcher.

The reply-language hook adds a Chinese reminder on prompt submission and independently checks Stop for
orchestrator replies, including turns triggered by task notifications. It uses supplied reply text or a bounded
transcript tail, retrying briefly if the final row has not flushed. Oversized prompt/task data does not bypass
Stop; oversized reply text falls back to the transcript. On a Stop continuation, only the language hook's own
block in the immediately preceding Stop of that turn suppresses another rewrite request.

`_shared/rules-seen.json` is the acknowledgement file, keyed by session id with `host`, `title`, optional `project`,
`version`, `at` (epoch milliseconds) and cached `orchestrator` recognition. A nonblocking lock serializes merged
updates. State is staged before output and atomically renamed after successful stdout delivery; a crash or failed
commit leaves the version eligible for retry. Exit cleanup removes owned temporary files/locks. Keep at most 128
recent sessions, eight recent snapshots plus snapshots still referenced by those sessions, bounded to 4 MiB.
Recording the seen version IS acknowledgement; orchestrators no longer write ledger `rules-ack` lines by hand.
`node scripts/rules-worker-digest.mjs --acks` prints session, host, project/title, version and time (`--json` also
available). Nightly audits prefer these hook receipts, accepting legacy ledger `rules-ack` records as fallback;
roster-only sessions and missing evidence remain UNKNOWN. Run the listing on each machine: shared files are local,
so remote acknowledgements are not inferred. The owner sends separate messages only for required actions such as
stop/re-route/re-run or a remote checkout update; no settings edits or new hook entries are needed for delivery.

The official Claude hooks reference confirms `hookSpecificOutput.hookEventName="SessionStart"` and
`additionalContext`; `session_title` is optional. Source: `https://code.claude.com/docs/en/hooks.md`.
Local native CLI help, Claude Code 2.1.323, confirms `--bg` and `--append-system-prompt` are not print-only.
Routed Claude workers receive `--append-system-prompt` from `launch-claude-worker.mjs`;
Codex threads and one-shot execs receive the same worker section as developer instructions. Every start, one-shot exec and resumed thread receives the latest worker digest, including no delegation or requests to switch models.
On each orchestrator wake, also `tail -n 20 ~/.claude/orchestrator/_shared/idle-hints.jsonl` when present and match
its exact target/name. This passive file-delivery path is documented in SKILL.md; no Claude messaging session is needed
and the hook does not auto-dispatch or change its bounded injection implementation.

## Rules For Running Workers

The first hook that sees a version change pushes worker-only added or changed sentences to the orchestrator's
tracked hub turns. `codex-worker watch` pushes when it starts and checks the digest version every second. The hub
only accepts the message for the specified running turn. Launch records and version snapshots provide the baseline,
and a receipt advances the displayed version after the hub confirms the steer. A digest change that adds or changes
no worker sentences advances the receipt without sending a message.

Use `codex-worker mine --owner <session-id>` to see the recorded version and stale marks, and
`codex-worker rules-push --owner <session-id>` to retry. `--all` checks tracked workers across owners on this
machine. Failed or unsupported deliveries print `NOT DELIVERED` with the account and thread ID when available, and
leave the version unchanged. The orchestrator must act on those lines. Tracked one-shot execs and Claude background
sessions lack hub steer transport. A pre-upgrade worker with an unknown launch baseline needs owner follow-up.

Owner installation only: merge `templates/session-start-hook.json` into the existing `~/.claude/settings.json`
without replacing other hooks/settings. Its exact fragment uses an absolute Node binary; adjust if Node moves:

```json
{"hooks":{"SessionStart":[{"matcher":"startup|resume|compact|fork|clear","hooks":[{"type":"command","command":"/Users/bytedance/.nvm/versions/node/v22.17.0/bin/node \"$HOME/.agents/skills/project-orchestrator/scripts/rules-digest-hook.mjs\"","timeout":2}]}]}}
```

## Launch And Build Evidence

Worker completion records undisposed items before delivery. The [owner inbox and tracked watcher](worker-inbox.md)
can deliver notices; the Stop/idle hooks give bounded reminders for recognized orchestrators (undisposed results,
missing task fields or cards, ready work, and stale owner follow-ups). A reminder does not dispatch, land or dispose of work.
If workspace trust, session recognition or the hook fails, it may not remind. `session-health.mjs` compares
completed-turn activity with the last successful Stop/SessionStart inbox hook; a gap over 30 minutes produces
one owner inbox alert per outage and a line on the board. A hook input stamp without successful completion
is not proof of delivery.
The updated SessionStart template includes both digest and inbox hooks; merge it along with
`templates/stop-hook.json` after owner review. The older digest-only fragment above is insufficient for the inbox.
No hook was installed by the inbox task.

`codex-worker start` and routed Claude/one-shot launches check the last 24h of routing decisions for the same
name or task-prefix. Missing decisions warn `unrouted-launch` and append `kind: unrouted`; attempted launches
append `kind: launch` with actual account/model/vendor, timestamp and matched route timestamp. They don't block.
Pass `--user-ok <actual-card-or-ledger-reference>` after storing the matching scoped task/role/account/model/effort approval. Urgency/reference text alone is not consent; personal Astra/max/Fable/reset remain separate gates. Missing evidence stays unknown.
`review-data.globalRules` reports unrouted launches, personal-quota launches without recorded OK, TRAE GPT on
security routes, shared seen-version acknowledgements (legacy ledger fallback) vs the digest version, and pointers to orch-usage flags.

Full-package build briefs use `heavy-build.sh` or the equivalent atomic res
protocol. Supply a [portable recipe](resources.md#full-package-build-placement)
for Linux or unsigned macOS compute. For example:

```bash
HEAVY_BUILD_BY="<unique-session-holder>" HEAVY_BUILD_PROJECT="<slug>" HEAVY_BUILD_TASK="<task-id>" \
HEAVY_BUILD_NEED=cmake-native HEAVY_BUILD_DEVBOX_REPO="$PWD" \
HEAVY_BUILD_DEVBOX_COMMAND='make package' HEAVY_BUILD_DEVBOX_OUT="/absolute/task/devbox-build" \
bash "$HOME/.agents/skills/project-orchestrator/scripts/heavy-build.sh" -- make package
```

`res claim-any` chooses devbox, then mini2, then main among compatible open
recipes. A structured `--needs signing|device|private-inputs|simulator-gui`
explicitly pins main and logs the reason. Only main's execution obtains an
atomic build/lane pair, whose IDs are opaque. The watched wrapper binds the
workload to its acquired build ID and returns the pair by holder/PID on exit,
after owned process-group cleanup. It holds neither half while waiting; never
nest wrappers or pin a numbered lane by convention. Remote compute uses its
own host claim; remote pipelines and CI do not take local locks.
When `HEAVY_BUILD_LOG` is set, it must name a fresh absolute `.log`, `.txt` or `.out`; masking runs atomically
after capture closes, reports counts only and preserves the build exit. Equivalent wrappers must apply
`node scripts/mask-logs.mjs --force` only after their own log writers close.
Other local heavy tasks use `res wait-lane` and return the acquired handle. The [resource sampler](resources.md) independently detects builds
without holders; denied probes remain UNKNOWN and telemetry never reclaims locks/restarts hubs. The wrapper doesn't enforce signing safety by sandboxing;
the injected adjacent login-material/test-signing rules and the brief remain mandatory. A signing task uses
`--signing` (full access), a registry-listed manifest/hash and designated identity, secret-safe stdin/file descriptors,
a receipt, masked log scan and keychain re-locking; everything outside that scope is BLOCKED. Identities must
be on the user-approved `~/.claude/orchestrator/_shared/user-signing/identities.json` allowlist, maintained by
the rules owner with dated user approval: H6 keychain identity (iPhone 8), cosign team DH59R4RNRY development
certificate + profile 3JVMQQBHUR (iPhone 11, valid to 2027-09), or repo-committed Android debug keystore.
Only orchestrators write registry.json entries; signing workers treat registry.json and identities.json as
read-only. New identities need a new user approval card and an allowlist entry; workers needing a new entry
or an unlisted identity report BLOCKED. Nightly receipts must match allowlisted identities and registered packages.

## Opt-In launchd Hubs

Templates cover ttadk (including its proxy), trae, and configured personal accounts. Each runs `codex-worker hub --foreground` with
RunAtLoad/KeepAlive, 10-second launchd throttling, an explicit Node PATH, HOME cwd and separate logs. Foreground
supervisors additionally use persistent exponential backoff and BLOCKED standby after five consecutive failures;
their 8 MiB rotating logs/state are checked in the nightly resource review (see resources.md). Foreground
mode probes `list --limit 1` before starting a hub, owns its foreground hub/proxy children, and exits on their
failure so launchd restarts them independently of Claude daemon/session restarts. A reachable existing hub is
retained in standby, never restarted or duplicated. A missing/unusable sign-in remains BLOCKED; no credential
files or sessions are copied into templates. These are per-user agents, not system daemons; they survive Claude
restarts, not user logout. Automatic account login is not attempted.

Hub unreachable rule: probe with list, start with codex-worker hub only if unreachable, tell the global-rules owner.
Do not confuse an empty successful list with an unreachable hub. Installation commands for the owner only:

```bash
skill="$HOME/.agents/skills/project-orchestrator"
node "$skill/scripts/render-hub-launchd.mjs" --out /tmp/po-hub-launchd --skill "$skill"
plutil -lint /tmp/po-hub-launchd/*.plist
mkdir -p "$HOME/Library/LaunchAgents" "$HOME/.claude/orchestrator/_shared/hub-launchd"
for template in /tmp/po-hub-launchd/dev.project-orchestrator.hub.*.plist; do
  label="$(basename "$template" .plist)"
  cp "$template" "$HOME/Library/LaunchAgents/$label.plist"
  launchctl bootstrap "gui/$(id -u)" "$HOME/Library/LaunchAgents/$label.plist"
  launchctl print "gui/$(id -u)/$label"
done
```

Confirm each account profile/bin/proxy configuration exists first; no auth files need inspection. Inspect existing
labels before bootstrap; don't overwrite an existing agent without review. To remove an installed agent, use
`launchctl bootout gui/$(id -u)/dev.project-orchestrator.hub.<account>`; it stops only owned children, not a reachable
unmanaged hub retained in standby. No install/bootstrap/bootout command was run by this task.

<a id="reload-hubs-after-a-live-switch"></a>
### Hub dispatch after a live switch

`land.mjs` automatically publishes the verified live revision after SWITCH.
It preserves the provider app-server PID and running turns. Every new `start`
or `turn` selects the current immutable worker entry before admission; running
followers continue with the modules they loaded. Admission pins each release
until that exact turn is confirmed terminal. Lost acknowledgements and detached
followers keep their pins; a dead follower PID alone never permits collection.
The existing offline GC age, boot and process checks still apply after draining.

`codex-worker.mjs hub-reconcile --all` repeats the dispatch readback without
signals, an admission fence, or launchd operations. `land --reload-hubs` is a
compatibility alias for the automatic dispatch reconciliation.

Stopping a follower with SIGTERM, SIGINT or SIGHUP detaches observation and
leaves its provider turn running. Use `codex-worker.mjs interrupt --thread ID
--turn ID` to stop a turn explicitly; use `wait` to reattach observation.
Confirmed interrupted/failed turns return their exact dead device and devbox
holders through res. Active tools, foreign holders, changed lease instances,
unknown remote cleanup, and failed return readbacks retain their resources.
Device return reports baseline evidence as UNVERIFIED when unavailable.

`hub-reload` remains an explicit supervisor maintenance command. It waits for
confirmed idle activity, fences admission, and performs one owned launchd
restart with health readback. It is unnecessary for normal landings. Unknown
activity never counts as idle, and no unmanaged hub is restarted automatically.
After a reload process crash, an abandoned drain flag requires owner verification
of the dead PID, expired budget, and settled launchd/hub state before removal.

`quota.mjs`, worker `status`, and nightly resource health show the loaded supervisor, dispatch and live revisions. Health warns after
one hour of known dispatch mismatch; an older supervisor retained for active turns is visible separately. For TRAE scheduler changes also verify the scheduler-enabled line in
`hub-launchd/trae.log`. A new attempt in `<TRAE home>/low-priority-probes/<model>.json` is expected only for eligible
depleted models with a future reset and with neither `TRAE_PROBE` nor `TRAE_LOW_PRIORITY_PROBE` disabled.

The renderer defaults to absolute `process.execPath`; an explicit `--node` must be absolute, not `node` or a
relative path. Under nvm/zsh `command -v node` can return a bare shell-resolved name. If overriding, obtain the
binary with `node -p 'process.execPath'`; launchd cannot use the interactive shell's nvm function.

## Installed State

Owner-reported **2026-11-13** installation: SessionStart hook merged into `settings.json`; four hub agents
`dev.project-orchestrator.hub.{ttadk,trae,main,b}` installed. The owner verified that terminating idle hub b caused
restart in approximately **35 seconds**. `com.user.resource-sample` is installed at **300 seconds** and
`com.user.resource-cleanup` at **04:30 local time**, with **`MINI_CLEANUP_MODE=dry`**. These are host installation
facts from the brief, not live checks by this edit-only task. Reinstalling/reading settings or sign-in storage is out
of scope. The lane-3 contract request is separate and must not be confused with these installed agents.

## Never-Ask Dependency Installation

Project dependencies and build tools fetched through normal package managers and registries (npm/pnpm/yarn, pip/uv, gradle/maven, CocoaPods/SPM, cargo, go modules, brew formulae, and SDK/toolchain components the build asks for) are installed directly into the task workspace or user-level caches, without a card or question. No secrets/credentials, production changes without a card, unapproved personal quota, or system security changes; a required login the worker lacks is BLOCKED.

## H2 kit-only pilot

The kit's managed Git pre-push hook and `scripts/land.mjs`'s private integration
clone use the same H2 adapter. H2 is on by default for the pilot; it rejects
updates to `origin`'s `main`/`master` from a kit checkout unless the canonical
landing entry point is making the push. Task branches and unrelated repos are
not blocked. The existing Claude Bash hook also checks explicit kit pushes.
Existing H1/H3/H4/H5 settings are unchanged; native Codex/TRAE adapters stay off.
To pause the pilot, merge `"H2": false` into `_shared/tool-guard.json`; do not
replace other settings or register a hook in another repo.

`_shared/tool-guard-events.ndjson` contains rule decisions, Git pre-push outcomes,
and fail-open errors. Records contain only UTC time, a random event ID, surface,
rule (if known), a fixed reason code, outcome, and `selfTest`. Do not pass live
commands to test the guard: use the transport-free suite fixtures. A hook
invocation with `TOOL_GUARD_SELF_TEST=1` still makes its normal decision and logs
a marked receipt, but does not update `_shared/tool-guard-stats.json`. Filter
`outcome == "block" && !selfTest` for new operational catches; lifetime counters
cannot retroactively distinguish pre-pilot self-tests. `--dry-run` is read-only
and does not emit receipts. Unwritable telemetry does not change a decision.

New `hook-errors.log` lines distinguish empty, oversized, unreadable, invalid
JSON, invalid envelopes, bad Bash/card input, and invalid Git ref records from
settings, evaluation, deadline, and counter failures. These are diagnostics, not
catches. Old `input` lines lacked subcodes and cannot identify the original shape.
