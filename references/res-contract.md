# Shared res contract (v1.10, 2026-11-18) - owner: routing/global-rules orchestrator; users: all projects

Maintained source: this project-orchestrator repository, `scripts/res/res`. Ownership of the entire
tool (devices, checkouts, registry/notes, take/return/extend/add/note/log and heavy admission) transferred
from vesdk-mainline to the global-rules owner on 2026-11-13. The unmodified v1.2 contract is preserved
in `scripts/res/test/fixtures/contract-v1.2.md`. v1.10 takes effect at the owner's reviewed switch.

## Lease Observations (BC-161)

`res holder <id> [--by <holder>]` is the cheap lease-guard query. It prints exactly one
JSON line with `id`, `state` (`held`, `free`, or `pending`), `holder`, `project`, `task`,
`since`, `until`, `mine` (`yes`/`no`), `waiters`, `oldest-waiter` (`holder` and `since`),
and `yield-requested` (`yes` when a waiter or a device preempt notice is present). Free metadata is null.
New device leases also report `priority`, and a notice adds `preempted` and `preemptWaiter`.
It reads the registry, that resource's lock directory, and only the applicable
build/lane/pool/device waiter records. It never enumerates devices, reads host health,
checks build processes, takes an admission guard, or modifies leases/queues. Counted
build holds remain individually named: `holder heavy-build` does not adopt the
different lease at `heavy-build-2` or `heavy-build-3`.

The count means live queued requests compatible with that resource, not an eviction
order. Direct `res wait <id>` publishes a waiter for registered devices. Dead/expired
waiters are ignored. A guard uses `mine=yes` to confirm ownership; a waiter never grants ownership.

### Cooperative device priority

`res take <device> … --priority low` is for measurements, acceptance and tool tests.
Kit/fixture projects default to `low`; other projects default to `normal`. When a normal
request queues behind a low hold, `res take` prints the waiter message, publishes a
notice scoped to that hold and waits up to 120 seconds. `res wait … --timeout <minutes>`
uses its explicit bound (up to 120 minutes). Normal waiters precede low waiters; FIFO
applies within a priority. A timeout never steals, deletes or replaces the current lease.

The low holder gets `PREEMPTED` (exit 75) from `res check <device> --by <holder>` and
new `res device` commands. In-flight native commands retain their ownership checks;
the notice does not force-stop them. Use the existing exact restore/readback or verified
`hand-back` path, then return the lease. Untested cleanup readbacks remain UNVERIFIED.
`res status <device>` shows the recorded priority, first waiter and any notice. No
side message is needed in place of queueing.

Status/holder exit **0** means an observation was answered, not that the resource is
free, connected, or owned by the caller. Exit **1** is a real usage/read/state error
(unknown ID, unreadable registry/lease, or stable corrupt metadata); neither query
returns the take/wait contention code **2**. Publication and directory/info replacement
races retry internally five times, 20 ms apart. An incomplete publication still present
after that bound is `pending`, never `free`. Lease guards should retry a single failed
read or `pending` observation before deciding that ownership was lost; do not continue
device actions while ownership is unconfirmed. A confirmed different holder/free state
means the lease is lost.

`res status <id>` reads only that lease and its own notes. Remote/heavy status retains
the applicable host/capacity/queue diagnostics. A device query uses only its transport:
ADB for Android serials; usbmux, then devicectl only if needed, for iOS UDIDs/IDs.
Connectivity has a shared **650 ms** budget and an optional **3-second**, per-resource
cache at `status-cache/`; a contending cache reader waits within the same budget, not
an admission lock. Missing/failing/timed-out probes display `unknown` with exit 0.
Never-policy devices display `not probed` on the single-resource path. Connectivity
cache data never supplies ownership evidence. Normal fast-path targets are <1 second
for a device and <0.3 seconds for a non-device/holder; OS scheduling stalls remain
outside the subprocess timeout. Full `res status` still enumerates all transports.

## Temporary capacity limits

Use `res cap` to set, renew, or lift a temporary override:

```sh
res cap set devbox-host-box9 MAX_CLAIMS=1 --until +2d --lift-when 'storage queue returns to normal' --note 'one-worker canary'
res cap set main BUILD_MAX_CONCURRENCY=1 --until 2026-12-15 --lift-when 'build timing baseline is stable'
res cap set devbox-host-box9 policy=never --until +1d --lift-when 'maintenance checks pass'
res cap list
res cap lift devbox-host-box9 MAX_CLAIMS
```

Use a registered devbox resource ID or host address for host `MAX_CLAIMS`;
`devbox MAX_CLAIMS` is pool-wide. `main` accepts the build concurrency, load,
memory and disk-floor keys shown by `res cap set` error guidance. An exact
supported key can be addressed as `machine.conf KEY=VALUE`; a compute row can
also be addressed as `resources.tsv <resource-id>.policy=never`. Device rows
are not temporary compute limits.

The UTC review date and lift condition are required. The wrapper validates the
candidate with the current res config parser and updates the rules owner's
`orchestrator` board before publishing the override. Renewing updates the same
task; lifting restores the pre-cap value (or removes an additive override) and
resolves the task. The board is due at the end of the review day. An interrupted
publication with a pending record is retried by the next `set` or `lift`.

Full `res status` and the host sampler report `OVERDUE-LIMIT` after the review
day and `UNTRACKED-LIMIT <file>:<key>` for edits that differ from the last cap
record, unrecorded per-host `DEVBOX_MAX_CLAIMS` overrides, or legacy
`review-by` annotations without a record. Unrelated permanent settings are
not treated as caps. Initial edits to other keys/rows without a cap record or
annotation have no marker of temporary intent. The notices neither block
admission nor lift limits. `res cap list` shows the active records and notices.
## Scheduler Audit (2026-11-18)

`DEVBOX_RANK_BY_SPARE=1` is the default; `0` restores slot-count ranking.
With fresh five-minute admission metrics, candidates within each `prefer=` tier
rank by projected absolute spare cores: `CPU limit - charged cores - task cores`.
Memory headroom, fresh free disk and slot ID resolve ties. Slot/host affinity and
verified warm worktrees may lead only when spare cores are at least 50% of the
best free, admitted, compatible host in that tier. Input placement still honors
hard input requirements. When a measured host can admit the waiter now, only
hosts with at least half its best compatible spare cores compete on rebuild
cost, cached seeds or warm workspaces. FIFO continues to protect older waiters.
Without fresh metrics the labelled slot-count fallback remains. Hardware comes
from fresh metrics, a fresh probe, registry tags, or a labelled stale probe;
unknown hardware is shown as unknown, never fabricated as eight cores. Probe
disk facts expire after one hour. `res status` and pool diagnostics label stale
probes, their ages and the cores source.

`res audit [--json]` reads local state only: per-host hardware/source/age,
baseline/dynamic/never rows by pool, caps/prefer counts, current holds, trailing
24-hour takes/share versus cores/share, unused open rows, and mini lane/build
take counts. It never SSHs, acquires, reclaims or writes state. Take share is
start count, not measured CPU utilisation; a fresh registry capability is not
proof of the toolchain on untested slots. Registry/config changes remain owner-only.

## Forward-compatible waiter configuration (BC-140)

Unknown well-formed `KEY=value` records with keys matching
`^[A-Z][A-Z0-9_]*(\.[A-Za-z0-9_.-]+)?$` are ignored; each running waiter warns once
per key, naming no value. Malformed records, duplicate keys (including unknown
keys) and invalid known values still fail closed for fresh admission commands.
Once a legacy/build/lane/pool waiter has read a valid configuration, an invalid reload
retains its last-good thresholds and FIFO order, emits one warning for that
invalid interval, and retries on the next poll. Subsequent valid configuration
updates apply normally. Legacy and build waiters retain a private numeric threshold snapshot;
pool waiters retain only known devbox settings in their existing episode record.
Return operations remain available while configuration is invalid.

## Rebuild-aware runner extension (BC-135–137)

`wait-pool --placement-file JSON` consumes the runner's atomically refreshed
version-1 slot scores, not a lease grant. It selects the minimum remaining wait
plus rebuild time while retaining FIFO and all hard admission checks. A missing
non-rebuildable input is hard ineligibility. Placement tables are emitted once
per minute or when the chosen slot changes. A placement snapshot older than
180 seconds fails closed. Runner settings are documented in devbox-run.md.

`take`/`wait-pool --maintenance` on a devbox slot bypasses only the disk gate and
sets disk cost to zero. This lets GC free space when disks are below 53 GiB;
load, memory, policy and registered row limits remain binding. Normal runs still
preserve the real-space floor. `--extra-disk-gib` adds declared new content to the
configured/per-slot workspace budget.

New reservation records are `[at, cores, memoryGiB, diskGiB, owner]`; owner has
`slot`, `by`, `pid`, `host`, `start`. Reads discard expired/mismatched owners and
deduplicate by slot. Return/reclaim removes the exact owner under the host ledger
lock; acquisition rollback does the same if it published a reservation. Anonymous
legacy three/four-field records remain TTL-bounded until owner rollout archives
them. Quiesce devbox admissions, coordinate all active holders' return, back up
and archive the old ledgers, then publish the matched controller/runner. Do not
archive while old live admissions still need their budget protection.

## Changes in v1.10

- `wait-pool` treats `--exclude-host` and `--exclude-slot` as soft unless the caller supplies `--exclude-reason TEXT`. `DEVBOX_SOFT_EXCLUDE_MINUTES=5` sets the minimum per-wait age. If no allowed matching slot is free and gate-admitted and an excluded matching slot is, the controller announces the available hosts and exposes `self_restricted` and the reason in `res status`. After the threshold, it drops all soft exclusions for that wait without losing its FIFO position, and emits `softExclusionsDropped=<JSON>` on stdout and a journal entry. It still obeys normal FIFO and gate checks. Explicit internal `--hard-exclude-host` and `--hard-exclude-slot`, policy, capability and quarantine checks never loosen. Preferences affect order only.
- An armed owning worker watcher emits one `pool-stalled` alert per reasoned wait over 10 minutes with a current `self_restricted` diagnosis. The alert includes the holder, task, reason and available hosts. Ownership uses the worker thread/account or an explicit owner and unique matching task.
- Enrolled hosts require `freeGiB - reserved_disk_gib - task_disk_gib >= 53`, including when the FIFO load override is active. Each admission reserves disk for 15 minutes, ending immediately on return or stale reclaim (and otherwise expiring after 15 minutes, including stale-metrics fallback), independent of the five-minute CPU and memory budgets. All three budgets end on return; each live slot ownership has at most one reservation. `--disk-gib N` overrides disk cost (zero allowed); `--disk-gib-file JSON` supplies per-slot costs. The runner sends zero for an existing project worktree and configured cost for a new one; direct takes retain configured defaults. The 53 GiB real-space floor still applies. Legacy anonymous ledgers expire at their original TTL and cannot be attributed to a holder. `DEVBOX_HEAVY_DISK_GIB=20` and `DEVBOX_LIGHT_DISK_GIB=2` accept `.<host>` overrides and `.project.<slug>` overrides. Project values take precedence over host values. Missing, invalid or stale `freeGiB` uses the existing static fallback. Status and the admission journal show free and reserved disk. The metrics sampler uses the workspace-root filesystem. Existing runner disk checks and garbage collection retain their thresholds.
- `res retain-remote <id> --by <holder> --pid <holder-pid>` marks a matching locally owned devbox hold as requiring confirmed remote cleanup. A marked light hold stays out of automatic stale reclaim. It remains visible and the owner can return it after confirming cleanup.

For the owner switch, back up the current executable and machine configuration, then stage and atomically rename the new executable and any config updates in the shared directory. Keep the current host enrollment and registry. Publish the runner and watcher from the same revision and re-arm active owner watches. Before rolling back to v1.9, quiesce devbox admissions, disable dynamic admission and atomically restore the previous configuration without the new keys. Archive the v1.10 reservation JSON ledgers before enabling dynamic admission on v1.9, which only understands three/four-field entries. Wait 15 minutes after the last v1.10 admission before archiving if outstanding disk reservations still matter. Resolve marked retained light holds before restoring a controller that cannot recognize the marker.

### Devbox employee disk reserve

Normal devbox placement additionally preserves the stock VAK employee reserve:
`max(2 GiB, ceil(10% of workspace filesystem bytes))`. Free space after the
existing applicable reservations and incoming disk cost must be **above** that
floor; the 53 GiB scheduler floor still applies independently. `res place`
marks a refusal `eligible: false, reason: "employee-disk-reserve"`; direct
claims, pooled claims and `pool-capacity` share the gate. This applies even with
zero disk cost and does not affect explicit cleanup-only maintenance leases.

The Linux sampler and runner metrics publish filesystem size as `diskTotalGiB`
(`totalGiB` is RAM in admission samples). Older samples can use the fresh hardware
probe for the exact registered root. When filesystem size is unavailable, the
prior admission policy remains in force, and `devbox-run` checks the actual
workspace again before launch. Refresh both the sampler and runner at rollout.
Versioned activation and rollback use complete kit worktrees. When staging or
backing up controller files by hand, keep `devbox_disk.py` beside `res` with the
other Python helpers.

An enrolled host can add `inputs-mount=/data00` alongside its `root=` tag to
register a second filesystem. `<root>/inputs` must be a real mount on that
filesystem, not a symlink, and must be on a different device from `root`.
The gate closes ordinary claims when either filesystem lacks a recent,
layout-matching measurement. It preserves the employee reserve independently
on both filesystems. The 53 GiB workspace floor and `--disk-gib` still apply to
the runner filesystem only. Placement charges missing managed inputs to the
input filesystem, including in a weighted batch; each claim holds its declared
reservation until return. Unsplit hosts continue to charge both costs to one
filesystem. Fleet reports list both paths and capacities, and show missing
measurements as unavailable rather than combining free space across disks.

See [split-input rollout](devbox-run.md#split-input-cache-filesystem) for the
migration order. Do not enable the tag with old controllers or samplers active.

### Devbox I/O pressure admission (2026-11-19)

The runner reads Linux `/proc/pressure/io` with each load/memory/disk sample and
caches `io_some_avg10`, `io_some_avg60` and `io_full_avg10` in
`devbox-metrics/<host>.json`. An absent or unreadable PSI file yields null readings.
`res wait-pool devbox-cn --profile browser-cold` requests one
[host-exclusive measured-admission lease](devbox-run.md#protect-a-cold-browser-case).
It cannot be combined with a batch or maintenance claim. The ordinary light and
heavy pools retain their normal gate unless the host is draining for a cold
request or currently holds one.

`DEVBOX_IO_SOME_AVG60_MAX=25` and `DEVBOX_IO_FULL_AVG10_MAX=10` accept numeric
percentages from 0 through 100, with the same `.<host>` override precedence as
other devbox settings. `res check-config` validates both global and host values.
On enrolled hosts with fresh, known PSI, heavy claims close with
`reason=io-pressure` if some avg60 exceeds its maximum or full avg10 exceeds its
maximum. Light claims remain eligible under their usual load/memory/disk checks.
Missing or invalid readings show `io=unknown` and do not refuse admission for I/O.

The I/O closure persists in `devbox-metrics/<host>.io-state.json`, serialized by
its adjacent `.lock` file, independently of atomic sample refreshes. A closed
gate reopens only when both readings are strictly below 80% of their maxima;
unknown samples allow admission while retaining the latch for the next known
sample. A maximum of 100 disables that signal, including its hysteresis; set
both keys to 100 to turn off I/O admission immediately. A zero maximum blocks
any positive reading and requires a configuration change to clear a latched
closure. Status shows `io_some_avg60`, `io_full_avg10` and `io=known|unknown` for
each heavy/light gate. The existing journal and audit denial counters use
`io-pressure`, and queued waiters retry through the normal dynamic gate poll
path. The FIFO load override cannot override I/O pressure.

### Measured devbox host rows

An owner-approved `devbox-host-*` row automatically uses weighted admission;
`DEVBOX_DYNAMIC_HOSTS` applies only to the numbered-row compatibility rollout.
`devbox-hosts.json` is an observed facts cache, not permission to admit a host.
`devbox-run` uses the p75 of the last 21 successful observations within 14 days
for repeat single-lane commands (same project, command and budget class), capped
by any lower explicit request. Cold classes retain the requested or pool default
budget. Kit fixture batches use their per-suite p75 observations and planned
concurrent width; explicit unit-worker batches retain their per-worker contract.

On a dynamic host row, each heavy or light claim's declared CPU cost is reserved
until its hold returns or ownership-proven cleanup completes. Charge the larger
of the full declared total and the measured/pending CPU charge; do not add both.
Live CPU can raise the measured charge but cannot release declared capacity.
Admission, ranking and pool capacity use `min(cores, cores × load-per-core)` as
this host row's CPU limit. Live memory, disk, cleanup ownership and legacy
numbered-row fallback retain their existing rules.
Mini2 facts appear in Mini2 status and audit, not the Linux devbox probe summary.

## Changes in v1.9

- Enrolled CN hosts gate new numbered heavy and light slot claims using Linux's **5-minute load average** and `MemAvailable`. Admit if `load5 + reserved cores + task cores <= cores × load-per-core` and `MemAvailable - reserved GiB - task GiB >= memory floor`. A per-host guard shares the reservation budget between both pools and direct takes. Each admitted start reserves its estimated cost for five minutes, including starts that used static fallback and runs that have already returned. The registered open rows remain the hard cap.
- Default `machine.conf` keys are `DEVBOX_LOAD_PER_CORE=1`, `DEVBOX_MIN_AVAIL_GIB=4`, `DEVBOX_HEAVY_CORES=3`, `DEVBOX_HEAVY_GIB=4`, `DEVBOX_LIGHT_CORES=1`, and `DEVBOX_LIGHT_GIB=2`. Append `.<host>` to any of these six keys for a per-host override, for example `DEVBOX_HEAVY_CORES.10.37.121.175=3`. Enable with `DEVBOX_DYNAMIC_ADMISSION=1` and `DEVBOX_DYNAMIC_HOSTS=10.37.121.175,10.199.23.45,10.199.23.46`. Set the switch to `0` to restore static admission immediately without evicting holders. Publish changes with a sibling temporary file and rename.
- `res` reads `devbox-metrics/<host>.json` locally. Missing, invalid, future-dated or at least five-minute-old samples trigger static admission on that host. An open row tagged `dynamic-only` requires both enrollment and a fresh sample. The rollout marks `devbox-cn-3` and `devbox-cn-4` this way so CN1 keeps its two baseline heavy rows on fallback or shutdown. Back up `resources.tsv` to `resources.tsv.before-dynamic` before opening and tagging those rows. Install the controller before publishing the registry changes and coordinate old waiters before opening the floating rows.
- On measured hosts, queued callers preserve headroom on each host an older compatible waiter can use. A FIFO head observed load-blocked for 20 minutes may bypass the load check for its one acquisition. It still needs available memory, an open compatible row, and all normal runner disk checks. Direct takes and younger waiters have no load override. Gate refusals from direct takes return 2 for load/memory and 3 for closed floating rows. Pool waits continue to their normal timeout or another eligible host.
- A `wait-pool` caller keeps one Python process for the whole wait. Twice a second it compares a few dozen file stats, and it polls again when a hold, cleanup marker or queued waiter disappears, or when the registry, `machine.conf`, box health, host facts, host samples, stale confirmations or its placement file change. Rechecks are one to three seconds apart while changes continue; the 1/2/4/8/15-second backoff (shortened by up to 20% from four seconds on) stays as the fallback, so time-based rules and heartbeats are unchanged. The loop exits and removes its queue record if its shell is killed. Queue records are unchanged, so waiters from older releases share the same FIFO. An older waiter keeps its own backoff, and a newer one behind it can wait up to 15 seconds for it to act.
- `devbox-leases/` keeps every ordinal ever issued, so a pool can hold hundreds of equivalent free slots. One poll evaluates each host and cost once and writes one `gate-deny` line and one admission receipt for it, not one per ordinal. Denial counts in `res audit` and the capacity report are therefore lower than before 2026-12-29 for the same waiting time.
- `res status` shows each host's held/open row counts and `gate=OPEN|CLOSED` for heavy and light with the reason, load5, reserved cores/GiB and available memory. It reports actual holds even if the switch or metrics have since closed a floating row. `log.tsv` records `gate-admit` and `gate-deny` for evaluated dynamic decisions with the same readings and a reason, including `load-override` and static fallback. The runner collects the sample and checks disk space on the host.
- `DEVBOX_LIGHT_STALE_RECLAIM=1` independently opts in to automatic reclaim on `devbox-cn-light`. Only that pool's FIFO head may reclaim an otherwise eligible slot whose hold is strictly older than 15 minutes and whose recorded PID is proven dead on the local `res` host. Admission still applies normal policy, capability, quarantine and any configured load/memory gates. The default and kill switch are `DEVBOX_LIGHT_STALE_RECLAIM=0`. Status shows stale light holds and their reclaim eligibility. A `reclaim-stale` journal entry names the previous holder, which also appears in status while a replacement hold remains active. Heavy numbered slots opt in separately with `DEVBOX_HEAVY_STALE_RECLAIM=1` (default `0`): only the heavy FIFO head may reclaim an old locally dead holder after `devbox-run` confirms zero remote processes and, when recorded, a gone run group. `res` never SSHs; it consumes a confirmation at most 60 seconds old bound to the slot and exact hold-info SHA-256. Missing, expired or mismatched confirmation retains the hold. `devbox-run release-dead --slot <id>` performs the same checks for an explicit orchestrator recovery, independently of the automatic switch.

## Weighted Local And Mini2 Claims

On migrated hosts, `take-build`/`wait-build` acquire a build/lane pair atomically;
`wait-lane` acquires only a lane. Local claims accept `--profile heavy|medium|light`
and `--cores N --mem-gib GiB --disk-gib GiB`; local profile defaults are derived
from hardware. Mini2 uses `wait-pool mini2` with `--profile heavy|light` and the
same explicit weight overrides. A claim retains its full declared reservation
for life, even when measured work materializes or exits.

On the main mini, CPU headroom is the least idle physical-core equivalent over
three one-second Darwin host samples, minus one core of margin and any unbound
or newly admitted reservations (15-second startup allowance). Declared claims
also still count against the configured CPU capacity. Five-minute load remains
diagnostic; it cannot veto an idle host. Missing or stale idle samples close
admission. The memory floor, memory guard, disk and pressure checks are unchanged.

Use `res status` or `res status local` for active main-mini claims (holder, profile,
cores, memory, and the paired lane ID for a build) and the live headroom gate.
`res status local --json` and `res pool-capacity local|local-light|mini2` provide
machine-readable headroom and reservations. `slot-host`, `holder`, `bind`, and
`return` accept the exact acquired IDs; `return-build --by <holder> --pid <wrapper-pid>`
releases that wrapper's pair. A numbered suffix is only a dynamically allocated
handle, not an installed row or capacity limit. Named takes or `HEAVY_BUILD_LANE`
pins still go through weighted admission. An old unweighted hold closes admission
until it is returned. The open gate reports `gate: "headroom"` in pool-capacity;
`claims` estimates how many more claims of the requested profile fit at that instant.

The pre-activation and historical compatibility sections below are not main-mini
capacity rules. For owner-only pruning of obsolete registry rows, see
[resources.md](resources.md#owner-only-cleanup-of-old-main-mini-registry-rows).

## Historical: changes in v1.8

Normal lanes 1/2 now require load1m <=1.25 x physical cores and memorystatus available memory >=12 GiB.
Full builds use a counted `heavy-build` resource (default two, configurable 1..3): the first holder also
requires load1m <=1.5 x cores, while later holders require load1m <=0.6 x cores, >=24 GiB available,
and a checkout/repository identity distinct from every active build. A legacy holder without identity
metadata blocks concurrent admission. Selection is serialized by the private build-admission lock, but
each build still holds one lane and never holds either half while waiting for the other. The blocking FIFO
head may bypass only the new first-holder/lane-1/2 gates after 20 minutes; legacy, concurrent, lane-3,
metrics, occupancy and FIFO checks remain mandatory. Status reports `heavy-build k/N`; return telemetry
records solo/concurrent mode, peak concurrency and duration for fleet comparison. All new gates, the
15..30-second load poll, concurrency cap and override age accept validated `machine.conf` overrides.

## Historical: changes in v1.7

Fresh build/lane transactions cannot adopt a pre-existing hold, including a concurrent wrapper's
same-name hold that appears after the free-directory precheck. They return unavailable or keep waiting,
and roll back only their newly created resources. Same-`--by` single-resource take/wait idempotence
is unchanged, as is `wait-lane` reuse with the same `--by` and holder PID. Holder names remain opaque,
exact strings; no prefix or project/task comparison establishes ownership. Existing-hold diagnostics
from `take` and the same-name build-slot guard name the recorded holder, PID and since time instead
of calling the hold "yours". A shared `--by`
alone cannot identify a wrapper: keep using unique names per run and PID-scoped `return-build` cleanup.
Admission, FIFO, release authorization and the strictly >600-second dead-local-PID reclaim rule are unchanged.

## Historical: changes in v1.6

Lane waits publish the same heartbeat and cleanup records as build waits. While another project
has a live, ready lane waiter and no non-STALE lane, a project holding a lane cannot take an additional one. Eligible
lane waiters proceed FIFO; capped projects yield queue position, and three gate-blocked polls
suspend priority until the next passing poll. Build waiters retain v1.5 priority. Status lists
waiting lanes. Machine gates accept validated optional `machine.conf` overrides. Device holds
and take logs retain adb line counts and adb/devicectl process identities. Review timing rejects
older released episodes when a later held snapshot reuses a name/PID, and marks inconsistent
release/acquisition bounds INVALID with unknown durations only when the release window proves the timing impossible; valid same-minute episodes retain coarse bounds. Review version labels come from this
source contract; they do not establish the installed version.

Resources in `res` (~/.claude/orchestrator/_shared/res):
- `heavy-build` — counted machine-wide full-package build capacity; one logical registry row is backed by internal `heavy-build`, `heavy-build-2` and `heavy-build-3` holds up to the configured 1..3 cap (default 2).
- `heavy-lane-1`, `heavy-lane-2` - the two normal heavy-task lanes.
- `heavy-lane-3` - optional third heavy-task lane; default admission requires load1m <=8 AND available memory >=32 GiB at take time (see machine overrides below). Capacity floats between two and three lanes, not an automatic tuning range for load/memory.

Definitions:
- Full-package build = a full iOS or Android SDK+host-app build: an env verify run (preflight, stage, compile, acceptance), an xcodebuild of the app, a Gradle assemble with native compile. Needs one counted `heavy-build` hold AND one lane, held for the whole run.
- Heavy task = full-package build, SG packaging, a heavy focused test that compiles native code or runs many processes for a sustained period. Needs one lane.
- Remote dev machines (user 2026-11-16, "开发机上不占用 mini 的资源"): a step that executes ON a devbox (render/export, Docker image build, SG image checks, slow suites) is NOT a mini heavy task: it never takes `heavy-build`, a `heavy-lane-*` or `--shared-lock`, and is not subject to `heavy-check`. The mini side (ssh, `git archive | ssh tar`, polling) is light. Devbox capacity is coordinated with machine-scoped `remote` resources shared by all projects. Use `res wait-pool devbox-cn --by <unique wrapper id> --project <slug> --task <task> --for "<step>" --pid <long-lived wrapper pid> --timeout <min>` for heavy steps. It selects any registered `remote` row named `devbox-cn-<number>` (including newly added slots), excluding light slots. Success prints `slot=<id>`: capture that ID, hold only around the remote step, then `res return <id> --by <unique wrapper id>`. Checks under ~5 min use `res wait-pool devbox-cn-light`, which selects `devbox-cn-light` or `devbox-cn-light-<n>`. Each pool has a FIFO queue shown by `res status`, with heartbeat/rejoin and cleanup on signals or timeout. Re-waiting with the same holder/PID/host returns its existing pool slot without changing the hold. A trailing hyphen in the prefix is optional and uses the same queue. No mini resource or heavy gate is acquired. Slots: devbox-cn-1..4 + devbox-cn-light on CN devbox 1 (10.37.121.175, 8 cores/32 GiB; one heavy e2e ≈ 2.5 cores/<3 GiB), devbox-cn-5..6 + devbox-cn-light-2 on CN devbox 2 (10.37.249.249, 8 cores/15 GiB). Devbox ssh always names the devbox account: `ssh wangsiyu.chris@<ip>` (a bare `ssh <ip>` logs in as the local user `bytedance` and fails with "Permission denied (gssapi-with-mic)" even with a valid ticket; BC-87). Kerberos is kept alive on the mini by the launchd job `com.orchestrator.kinit-keeper` (`_shared/kinit-keeper.sh`, every 20 min: `kinit -R` when < 3 h left, else `kinit --keychain --renewable-life=7d`; user 2026-11-17 "以后要么都由你来自动执行 kinit 吧，目标是保持 kinit 永久续期"); agents and workers never run kinit themselves; on a GSSAPI error with the right user, check `_shared/kinit-keeper.log` and tell the rules owner. Remote wrapper standard (BC-83, 2026-11-17): ssh with `-o ServerAliveInterval=15 -o ServerAliveCountMax=4` and one retry on "message authentication code incorrect"/"Corrupted MAC"; run remote steps in their own process group with a pidfile (`setsid`), and on every exit kill that group and confirm it is gone BEFORE `res return` of the slot; a remote owner that acts as a subreaper must reap adopted children continuously while it runs (not only at shutdown), excluding its own Popen children, or zombies make liveness checks lie. SG devbox: none right now (10.199.196.191 retired 2026-11-17, the user is replacing it with a bigger one; `devbox-sg-light` is policy never). A new devbox gets a new res slot only after the rules owner checks ssh as wangsiyu.chris, host fingerprint, cores/RAM/disk and tools. Company remote build services (RemoteX), remote pipelines and CI run on their own capacity: no devbox slot and no mini lock (user 2026-11-16, "remoteX 构建也不需要占 devbox 槽位"); only compile steps that still run on the mini take heavy-build. Access is the user's normal ssh (Kerberos); an ssh auth error is BLOCKED, workers never kinit. Only code and demo/synthetic media go to devboxes: no secrets, no user or colleague media.
- NOT heavy: host unit tests that don't run a full native compile, single-TU compiles, doc/analysis work, device sessions without builds. PPE/staging/TCE/BITS/SCM deploys, remote/cloud pipelines, CI runs, `build-run --env test` procedural deploys and shared remote/CI entry scripts are also NOT heavy: they never take `heavy-build`, a lane or `--shared-lock`, and stay unthrottled (local `res` locks/verify throttles live only in local-only wrappers; `route.mjs --no-local-build` marks the remote case).

Commands (existing single-resource semantics unchanged except the documented PID diagnostics):
- Remote pool health: `res box-health [--json]` reads `<RES_DIR>/box-health.json` without probing. Hosts are parsed from `user@host` in remote resource descriptions. `res quarantine <host> --reason "..."` excludes every slot on that registered box until `res unquarantine <host>` clears quarantine and failure history. `res report-infra <slot> --kind ssh|disk|upload` records a box-level infrastructure failure. Three failures in a rolling 30-minute window quarantine the box for 20 minutes; expiry automatically allows selection again. After an automatic quarantine, the next infrastructure failure starts another 20 minutes even if the old failure window has expired; a good runner probe may call `unquarantine` to reset this history. Manual quarantine remains in force until explicitly cleared. State writes are serialized and atomically published; malformed health state fails pool selection. Disk, SSH and load probes belong to the runner, not res. Existing holds remain owned and can be returned normally.
- Soft placement tags and exclusions: `prefer=vesdk-android,android` raises a slot ahead of untagged slots when `--need` includes either name. For other requests it ranks after untagged slots, so generic work can use it when the other eligible slots are busy. All required capabilities, open policy, quarantine and exclusions still apply. Affinity and capacity order candidates within each tier as described below. `--exclude-slot <id>[,<id>]` and `--exclude-host <ip>[,<ip>]` initially remove candidates before ranking, subject to the v1.10 fallback above. FIFO protects scarce overlapping capacity; a queued waiter may use surplus capacity as described below.
- Remote pool capabilities and affinity: add `caps=node,android-vesdk,...` tags per slot description; slots on the same box may advertise different capabilities. `res wait-pool <prefix> ... --need <cap>[,<cap>]` requires every named capability, keeps FIFO, and fails immediately if no open member has all requested tags. A compatible quarantined or occupied member remains a bounded wait. `--prefer-host <ip>` prefers a free eligible slot there and immediately falls back elsewhere. `--prefer-slot <id>` first prefers that free eligible member, then other members on its host, then the explicit preferred host (if any), then any eligible member. Preferences never override capabilities, quarantine, open policy or FIFO. A named preference may be missing or busy; it does not delay fallback. Membership/health is refreshed each retry and checked again after reservation. Reusing a hold requires the same holder/PID/local host and a member compatible with the current `--need`; quarantine does not revoke a hold. These options acquire no mini resource.
- **Capacity-aware placement.** `DEVBOX_RANK_BY_SPARE=1` ranks measured hosts within each `prefer=<cap>` tier by projected spare cores. Slot/host affinity and verified warmth may lead only within 50% of the best free admitted compatible spare; remaining ties use memory headroom, fresh disk and ID. Unmeasured hosts retain slot-count fallback ordering after measured hosts. `0` restores the legacy affinity-at-nextScore<=0.5 and slot-count ordering (unknown hardware retains soft preferences). Count all registered remote holds, including light and other pools. Hardware comes from fresh metrics, an hourly probe, a positive `cores=` tag or labelled stale hardware; completely unknown hardware has nullable cores and uses held-slot counts, never an assumed eight cores. Stale probe disk is discarded. Status/box-health expose source, probe age/staleness, spare cores, heldSlots, score/nextScore and nullable freeGiB; slot-filtered status shows its host.
- **Warm-slot ties.** Affinity keys use `<repo identity>+<branch/ref>` with caller names scoped beneath that prefix. The identity is `id-<sha256(project:<project>)>` or the runner's explicit identity. New values carry project, repository, refFamily and verifiedWorkspace along with host, slot and time. The runner checks the actual slot receipt before using remembered affinity. Measured placement accepts only verified matching repository markers, and a newer use of the slot invalidates older markers. Legacy markers remain tie-breaks for unmeasured fallback; explicit --warm-cost may backfill a legacy caller marker only through a matching project/repository worktree receipt. Invalid/future timestamps and mismatched hosts/slots are ignored.
- **Surplus-aware FIFO.** A queued caller may take a slot if it leaves the same maximum allocation available to older live waiters. Compute that allocation from current free, open, healthy members and each older waiter's capabilities and exclusions. A still-queued waiter with a compatible claim from its own controller already has a slot. A short per-pool filesystem guard keeps claim metadata and mkdir visible together, then releases before post-claim validation. Recheck against the latest registry, health and waiters after mkdir. Plain remote takes continue to honor the pool reservation.
- **Release/nightly priority.** `res wait-pool devbox-cn|devbox-cn-light … --priority high` changes queue order only. It requires an exact registered `--project`, `--task`, and `--for` tuple (see below); missing/mismatched tuples are usage errors. A reason alone does not grant priority. Registration is an explicit caller contract in `scripts/res/res` (`PRIORITY_CALLERS`), not OS identity verification. The waiter journal and status record `priority=high` and the reason. No existing lease is preempted; capabilities, exclusions and capacity checks still apply. Unflagged requests are normal FIFO. FIFO applies within each class; a normal waiter that has seen three successful high admissions since joining goes ahead of high for overlapping capacity. The two queues share that budget on registered measured hosts; legacy pools count separately. Admission, not a wait, retry, reuse or rolled-back claim, spends budget; a coordinated batch is one admission. Disjoint waiters can still use surplus. A high waiter may not use the measured smaller-claim bypass against a burst-protected normal on an overlapping host.

  | Registered `--project` | `--task` | `--for` |
  | --- | --- | --- |
  | `video-agent` | `vak-ppe-release` | `release:video-agent` |
  | `video-agent` | `vak-web-nightly` | `nightly:video-agent` |
  | `project-orchestrator` | `full-suite` | `release:project-orchestrator` |

- **Rollback and requeue.** Identify the current waiter by its directory or the exact order, holder, PID and host tuple. Refresh its heartbeat before attempting a claim and before the post-claim FIFO check. Rejoin an expired or deleted waiter with its original order. After three fresh claim rollbacks in one pass, move the waiter behind those already queued and log `waiter-yield`. Keep its original start and timeout. A busy slot that produced no claim does not count as a rollback.
- **Exec-light admission.** Each pool attempt, plain remote take or return, and status without device probes runs one Python invocation. The interpreter uses the registry, local lock directories, cached health and waiter metadata. It performs no SSH; remote admission, return and stale confirmation checks remain subprocess-free. Status may run the bounded local process probe for a dead heavy holder with checkout evidence. Backoff sleeps inside the interpreter. The wrapper forwards INT, TERM and HUP and protects cleanup from repeated signals. The heartbeat TTL defaults to 300 seconds and accepts the `RES_WAITER_STALE_SECONDS` override. The hidden `.episode.*` record preserves order and start across waiter deletion and rejoin. Normal completion, timeout or cancellation removes it.
- Fleet reporting: `node scripts/fleet-report.mjs [--since <ISO>|--hours N] [--json]` defaults to 24 hours and reads `RES_DIR`, then `RULES_SHARED`, then the normal shared directory. It replays the full `log.tsv` with `resources.tsv` to pair pre-window holds and waiter starts. It reports per-resource and per-box reserved slot-hours, busy/idle percentages, takes, nearest-rank wait p50/p90/max, current holders, mini/devbox totals, and solo versus concurrent build-duration p50/p90/max. Successful `waiter-start` → `waiter-acquire` pairs determine queue waits; timeout/rejoin records do not count as acquisitions. Build duration samples come only from well-formed return details containing `build_mode`, `peak_concurrent` and `duration_seconds`. The current lock snapshot supplies holders when available. Mini compute totals count lanes, excluding the overlapping counted build capacity. Box/totals denominators use currently open slots over the full window: registry history and CPU usage are not inferred. A box idle over 70% in 09:00–21:00 PST (fixed UTC−08:00, every day) gets a move-work/reduce-slots suggestion; pool p90 over 10 minutes gets an add-slots/move-work suggestion. Unzoned journal times use the collector's local timezone. Optional `devbox-hosts.json` is keyed by IP with `freeGiB` and ISO UTC `probedAt`; absent fields show unknown, and probes older than 24 hours are marked stale. This report never probes or writes shared state. `status.mjs` text includes one line per box; nightly review collects text and JSON reports. Its existing status JSON format is unchanged.
- Full build, one attempt: `res take-build --by <session> --project <slug> --for "<purpose>" --task <id> [--pid <pid>] [--lane heavy-lane-1|heavy-lane-2|heavy-lane-3] [--checkout <path|resource>]` → 0 pair acquired, 2 unavailable, 5 overloaded, 1 usage/metrics error. `--checkout` is optional; otherwise admission infers owned checkout locks, the current Git common directory without invoking Git, then project identity.
- Full build, bounded: `res wait-build` with the same flags and required `--timeout <minutes>` → 0 acquired, 2 timeout; other errors propagate. Acquires one admitted counted build hold AND the first free admitted lane (1, 2, then optional 3), or holds neither before every retry. `--lane` pins a lane without hold-and-wait. The first build adds the per-core first-holder gate; later builds use the stricter concurrent load/memory gate and distinct checkout/repository identity. Both commands retain the legacy heavy gate; lane 3 also checks its stricter gate at acquisition.
- Heavy task, any lane: `res wait-lane --by <session> --project <slug> --for "<purpose>" --task <id> [--pid <pid>] --timeout <minutes>` → selects 1, 2, then 3 if registered and OPEN, without taking `heavy-build`. Repeating it with the same `--by` and holder PID returns the caller's existing lane instead of consuming a second lane.
- Pair release: `res return-build --by <session> [--pid <holder-pid>] [--note "<text>"]` → returns that unique holder’s lanes (3/2/1) before its owned counted build hold; leaves other holders untouched. Optional --pid limits release to that recorded holder PID; the build wrapper uses this to protect preexisting same-name holds. The normal returns also work. Use a unique `--by` for each run, never share it with concurrent heavy tasks or nest/adopt an existing build hold. Success ends with `build-lane=<id>` or `lane=<id>` so a wrapper can capture the selected lane. New command help: `res take-build --help` (legacy help remains byte-preserved).
- Build-waiter fairness (v1.5, extended v1.8): every blocking `wait-build` (including `take-build --wait` callers that map to it) publishes holder/project/task/PID/host/start plus a heartbeat refreshed on each poll. The record is removed on acquire, timeout, INT/TERM/HUP and ordinary exit. Records with a dead local PID or a heartbeat older than 45 seconds (about three maximum poll intervals) are ignored and cleaned. `res status` lists live waiting builds with holder, start time and current blocker (`load`, `gate`, `slot`, `lane` or `FIFO`); only the FIFO head may accumulate the v1.8 load-override timer. The log records `waiter-start`, `waiter-acquire`, `waiter-timeout` and successful `load-override` use.
- Lane reservation (v1.5): when the oldest live build waiter has passed its gate recently and no unrelated established build holds `heavy-build`, another caller may not consume its last free admitted lane. The oldest waiter proceeds; younger build waiters yield FIFO. A plain lane `take` returns 2 with `reserved for waiting build <holder>; retry or use wait-lane`; bounded lane waits keep polling. A pinned waiter reserves only its pinned lane, and lane 3 counts only while OPEN. The post-mkdir check makes simultaneous takers conservative without a new coordination lock. A waiter gate-blocked on its last three polls stops reserving until it passes the gate again. This reservation never grants a lane, evicts a holder, changes load/memory admission, or causes the waiter to hold either half while waiting.
- Lane-waiter fairness (v1.6): blocking `wait-lane` publishes the same fields and lifecycle under `lane-waiters/waiter.*`, with resource `heavy-lane-any` in waiter logs. Dead local PIDs or >45s heartbeat expiry remove priority. Among gate-ready waiters, a foreign waiting project with no non-STALE lane caps a project already holding a lane at one lane. When every waiting project already holds a lane, the oldest ready waiter may take spare capacity. A capped waiter yields FIFO position to eligible projects; it cannot deadlock their queue. A plain additional-lane take returns 2 with a project-priority explanation, and waits poll until eligible. Younger lane waiters yield to the oldest eligible waiter; other callers reserve its last free admitted lane. Build-waiter reservation is checked first, and the oldest ready blocking build waiter keeps priority over the lane queue. No live ready waiter means no cap or reservation; `res status` lists waiting lanes, including their blocker. Publication precedes the project check to cover concurrent takers. Reservations never acquire or evict a hold.
- Try: `res take <id> --by <session> --project <slug> --for "<purpose>" --task <id> [--pid <pid>]` → 0 ok, 2 held (don't block).
- Block: `res wait <id> --by <session> --project <slug> --for "<purpose>" --task <id> [--pid <pid>] --timeout <minutes>` → retries with backoff until taken (0) or timeout (2). For `heavy-*` ids, wait uses the same lane-aware gate as heavy-check with its selected holder PID on every retry; it keeps waiting while load1m exceeds the active limit or available memory is below the configured minimum (default 16 GiB).
- Lane-aware admission: full builds retain the legacy heavy gate, which counts held `heavy-lane-*` directories, including lane 3, excluding STALE holds and holds whose recorded PID equals the caller's holder PID. With no other holds it uses LOAD_LIMIT (default 12); with one or more it uses LOAD_LIMIT_WITH_LANES (default 20), always with MIN_AVAIL_GIB (default 16). Fresh lanes 1/2 instead use load1m <= LANE_LOAD_PER_CORE x physical cores (default 1.25) and LANE_MIN_AVAIL_GIB (default 12). Legacy/remote/incomplete holds remain counted unless their recorded PID equals that PID. Counted build holds do not count as lanes. No gate overrides an occupied lane.
- Gate only: `res heavy-check [--pid <pid>]` → 0 ok, 5 overloaded, 1 metrics/usage error; prints `load1m=... limit=... lanes_held=... avail=...GiB`, memorystatus percentage, page headroom, swap used, and `gate=OK|OVERLOADED`. Default PID is the caller's (`res`'s `$PPID`); wrappers pass the same `--pid $$` as take/wait. Callers using plain `take` must run this check themselves first.
- Available memory = macOS memorystatus level × RAM (`kern.memorystatus_level / 100 * hw.memsize`). Only if the memorystatus sysctl is missing, use (free + inactive + speculative) pages * page size. Page headroom and swap usage are diagnostics, not extra gates. Linux still uses MemAvailable. Invalid/unreadable metrics return 1 without acquiring a hold.
- Machine thresholds (v1.6, extended v1.8): optional `$RES_DIR/machine.conf` is plain `KEY=value` data, with blank lines, whole-line `#` comments and surrounding whitespace allowed. Supported keys/defaults are `LOAD_LIMIT=12`, `LOAD_LIMIT_WITH_LANES=20`, `MIN_AVAIL_GIB=16`, `LANE3_LOAD=8`, `LANE3_AVAIL_GIB=32`, `LANE_LOAD_PER_CORE=1.25`, `LANE_MIN_AVAIL_GIB=12`, `BUILD_LOAD_PER_CORE=1.5`, `BUILD_MAX_CONCURRENCY=2`, `BUILD_CONCURRENT_LOAD_PER_CORE=0.6`, `BUILD_CONCURRENT_MIN_AVAIL_GIB=24`, `LOAD_OVERRIDE_MINUTES=20`, and `LOAD_POLL_SECONDS=15`. Partial overrides keep remaining defaults. Values are positive decimals: load/ratios/minutes at most 1024 except override at most 1440, GiB at most 65536; concurrency is an integer 1..3 and poll seconds an integer 15..30. Held-load limit must be at least idle-load limit; lane 3 load at most idle-load limit and memory at least normal memory; concurrent ratio <= lane ratio <= first-build ratio and concurrent memory >= lane memory. Duplicate keys, malformed keys/lines, unreadable files and invalid known values fail closed on fresh commands. Unknown well-formed uppercase keys (optional dotted suffix) are ignored with one warning naming the key. Running build/lane/pool waiters retain their last-good thresholds after an invalid reload, warn once per invalid interval, keep their FIFO record/order and retry the next poll. A later valid snapshot takes effect; cached known values are waiter-owned and cleaned on exit. Publish the file atomically: write the complete configuration to a temporary file in RES_DIR, terminate every record with a newline, then rename it over machine.conf. Never edit machine.conf in place; the previous file stays active while the temporary file is written. Empty, unterminated or changing snapshots are rejected before applying any overrides. Missing entries select defaults; dangling symlinks, FIFOs and other nonregular entries return 1 for heavy-check and heavy takes. The reader validates its opened descriptor as readable and regular. Configuration reads use Python 3. The controller never creates this file. Each admission reads it anew; heavy-check prints the legacy thresholds, and admission checks also print `admission-policy` with all eight v1.8 values. Configured thresholds use unrounded metrics on Darwin and Linux.
- v1.3 appends `lane3=OPEN|CLOSED` AFTER `gate=...` in Darwin and Linux heavy-check output; all previous fields and ordering remain unchanged. It describes lane-3 admission, NOT ownership/free status. An occupied lane can still report OPEN. A normal gate can be OK while lane3 is CLOSED. Both comparisons use unrounded metrics, so a displayed 8.00/32.00 can still be CLOSED. Old fixed-12 and v1.2 output remain accepted by the sampler with `lane3:null` (unknown, never OPEN).
- Lane-3 `take` checks this stricter gate itself and returns 5 when unavailable (1 for invalid/unreadable metrics). Fresh lane-1/2 takes apply the new v1.8 per-core/memory gate; waits recheck their respective gate before every acquisition and use the configured 15..30-second interval while load-blocked. Lane-3 wait treats a CLOSED lane like overload until bounded timeout (2), including if the gate closes between its check and take. Reclamation is allowed only with the lane's admission gate OPEN and age strictly >600 seconds. No existing holder is evicted if load/memory later changes; return works normally under a CLOSED gate.
- Release: `res return <id> --by <session>` on every exit path. Use a shell `trap 'res return …' EXIT`.
- Holder process (VAK addition): `take` and `wait` accept `--pid <pid>` naming the long-lived holder process; wrappers pass `--pid $$`. Default is the caller's PID (`res`'s `$PPID`), NEVER `res`'s own short-lived PID. A transient launcher exiting does not stale a hold whose recorded holder PID is still alive.
- Hold metadata: existing `by/project/task/for/since/until` keys are unchanged; new keys are `pid`, `host` (local `hostname`), and `start` (hold acquisition time, Unix epoch seconds).
- Crash/stale: take records holder PID, host and start time. STALE means the recorded PID is not alive. `res status` marks a hold STALE when the local-host PID is gone (legacy holds without PID/host and remote-host holds cannot be verified locally). `res wait`/`wait-build`/`wait-lane` auto-reclaim a STALE heavy-* hold older than 10 minutes only after bounded ps/cwd checks find no live work under recorded checkout paths or in a recorded process group/session. A live orphan keeps the hold and capacity occupied (including the solo load override), emits one `stale-build-alive` event per hold, and appears as `STALE-PID (build alive)` in status. Unavailable probes retain path-bearing holds; holds without usable paths retain legacy behavior. Otherwise use the existing `res return --force --note`.
- Order: full builds use `take-build`/`wait-build`, not two independent blocking waits. A private short-lived `.build-admission.lock` serializes counted-slot selection, checkout conflict checks, peak updates and release; it is never a capacity hold. Internally a short attempt takes the selected slot then a free lane using atomic mkdir arbitration; failed attempts and INT/TERM/HUP unwind in reverse. Rollback protection stays armed through cleanup and final process exit: the first cancellation is preserved even while the mkdir verdict is pending, freshly created holds are released, then that signal's 129/130/143 status is returned. A rollback helper interrupted before arming its signal shield is relaunched while its fresh directory remains. An interrupted parent wait reads the completed helper's actual verdict before retrying, so a replacement holder is not mistaken for the released attempt. Genuine cleanup errors return 1 rather than a saved cancellation status. `wait` applies the same fresh-ownership guard through its delayed PID diagnostic; an interrupted idempotent wait preserves the pre-existing hold. There is no sleep/backoff with only one capacity hold. The slot and lane directory creations are not a single filesystem transaction: observers can see a partial in-flight attempt, but contention, failure or signals return its newly created holds before waiting. SIGKILL/crash still relies on the existing STALE recovery. Never hold either capacity resource while waiting for the other.
- Holder PID: `--pid` must name the long-lived wrapper or the long-lived build process itself. Workers never take/wait for heavy locks in a standalone tool call: every tool call has a fresh shell whose `$$` exits when that call returns. Acquisition, build and return must happen in ONE process, using `scripts/heavy-build.sh <command...>` or a wrapper around `take-build`/`wait-build`.
- PID diagnostics: a dead explicit PID warns at fresh take without refusing. Fresh explicit-PID `wait`, `take-build`, `wait-build` and `wait-lane` check once after 2 seconds, after acquisition, and append `pid_warning\tshort-lived pid` if it has died. Plain `take` has no delay; idempotent takes/waits do not rewrite metadata or run the delayed check. The warning says `res: --pid <n> is not a long-lived process; pass the wrapper's $$; use scripts/heavy-build.sh <command...>`. An unavailable process probe does not establish death. A successful acquisition can include this 2-second diagnostic grace period beyond the acquisition timeout.
- Early status: a proven local dead PID with `pid_warning`, or a hold acquired within the last 5 seconds, appears as `STALE?(short-lived pid)` and prints the wrapper fix. Status remains observational. This catches a standalone tool shell that dies only AFTER res returns; a synchronous take cannot predict that later exit. Older unwarned dead holds remain `STALE`. The `?` flags suspect holder selection; the local PID is still proven dead, and the >600s reclaim rule is unchanged.
- Worker liveness: wrappers must exit when their worker dies, using exit/signal traps plus a parent watch. `scripts/heavy-build.sh --watch-pid <pid> <command...>` optionally watches a long-lived worker/follower/agent shell; disappearance terminates its owned command group and returns both holds, including while acquisition is waiting. The watched PID is distinct from the holder PID, which remains the wrapper’s `$$`.
- Same-task successor: after quota exhaustion/crash, verify the predecessor’s project/task ID, local host and dead PID in `res status` and its hold info. The successor of that task returns the predecessor’s STALE lane then slot with `res return <id> --by <predecessor-holder>`, or an explicit `--force --note "same-task takeover <task-id> from <predecessor>"` under the existing rules, then re-takes with its own unique holder and long-lived PID. A young STALE hold need not wait 10 minutes for this coordinated manual return. Never adopt unchanged PID/start metadata or return an active/unverified hold merely because its task ID matches.

## Stable State and Device Interface

Numbered mini details in this section document pre-activation compatibility, not the live main mini.

Default state remains `$HOME/.claude/orchestrator/_shared`; `RES_DIR` overrides it for isolated tests.
`resources.tsv` remains five TAB-separated columns: id/kind/policy/device/description. Internal `heavy-build-2/-3` holds need no registry rows. `log.tsv`
has no header and five columns: local minute timestamp/action/id/holder/note; actions include
take/return/extend/add/note/reclaim and the three waiter lifecycle actions. `locks/<id>.d` presence is the hold; `info` retains nine
TAB-separated keys in order: by/project/task/for/since/until/pid/host/start, with optional appended pid_warning. Build holds append JSON `checkouts` repository identities and exact `checkout_paths`, plus discoverable `pgid`/`session`; paired lanes also carry checkout evidence. Build holds append acquisition `build_mode`, `peak_concurrent`, and an internal committed marker; their return log records the final mode/peak/duration. Device holds append `adb_device_lines` (all stdout lines from `adb devices -l`, including its header and blank lines) and `device_clients` (comma-separated `PID:adb`/`PID:devicectl`, or `none`/`unknown`); the take log carries the same values. Each device snapshot probe has a two-second timeout and uses Python 3; unavailable tools or timeouts produce unknown. The client snapshots and initial explicit-PID diagnostic finish before a fresh lease directory is created, so a hang cannot leave ownership half-published. Snapshot failures never fail the take. Device serials/details and process arguments are discarded; idempotent takes retain the original evidence. No registry migration.
Live waiter records are private controller state under `build-waiters/waiter.*` and `lane-waiters/waiter.*`; callers do not create or remove them.
Status is observational, uses the same columns/notes, and does not reclaim. `until` is informational.
PID reuse counts as alive in the controller; legacy/remote metadata is not automatically reclaimed.
Same-by idempotent take never refreshes PID/start: a replacement process must return/re-take.
For an existing lane-3 hold, same-by re-take returns 0 without a new gate probe even if load/memory later closes
the gate; it does not acquire anew. New lane-3 acquisitions and bounded waits retain their admission checks.

Devices including iphone11/iphone8/s21 retain connection probes, `--offline`, ask-user/never policy,
default ask-user registration, notes and force-return coordination. `add --device -` still creates a
checkout, not a compute claim. Do not register local lane IDs with `res add`.
Legacy CLI help remains unchanged apart from the new `wait-pool` block; non-heavy command semantics and exit codes are unchanged (explicit dead-PID diagnostics also apply to take): 0 success, 2 held/timeout, 3 policy,
4 disconnected, 5 overload, 1 usage/metrics/other error. Tests never use live state or devices.

## Owner Switch

Branch -> all suites -> review -> owner switches -> dated digest notification and caller acknowledgements.
See [resources.md](resources.md#res-ownership) for source provenance, install/rollback and known pitfalls.
Do not merge over or replace the currently installed symlink target before it has been backed up.
Coordinate a quiescent switch; `--force` is an explicit owner override, never permission to kill waiters.
Stage the executable (or symlink) beside its destination and publish it by atomic rename. An in-place
copy can make a running Bash waiter read new source after it has committed a slot.

## Caller Compatibility and Observation

The public entry remains `$HOME/.claude/orchestrator/_shared/res`; callers must not use a private
controller. `RES_COMMAND`, `VESDK_RES_BIN`, and `VAK_VERIFY_RES` retain their public-entry defaults.
Use one long-lived holder PID and a finite timeout in minutes. The maintained `scripts/heavy-build.sh`
defaults to `claim-any` with the declared remote recipes, in devbox → mini2 → main
order among open compatible hosts. Only an explicit `--needs signing|device|private-inputs|simulator-gui`
pins main and records the reason. On main, admission acquires an opaque `build-id`
and `build-lane` atomically or holds neither. Bind the acquired `build-id` to the
workload and return the pair with `res return-build --by <holder> --pid <wrapper-pid>`
after owned-work cleanup. Remote runners hold only their remote lease, and CI or
pipeline submission takes no local claims. Passive observations and quota/idle
hints neither acquire nor release holds, nor change the admission policy.

## Fixture Tests

`node scripts/res/test/run.mjs` runs all registered res suites with scratch HOME, registry and PID probes.
Run the full runner before handoff; selected suites are for triage, not a replacement for full acceptance.
For example, triage a pool failure with
`RES_TEST_SUITE=pools.mjs RES_TEST_NO_WATCHDOG=1 node scripts/res/test/run.mjs`.
The runner supplies `RES_TEST_ROOT` and `RES_SOURCE` to the individual suite and retains its logs;
only the outer watchdog is disabled, not the command's bounded waits or production admission checks.
The pool suite covers capacity and affinity ranking, placement tiers, disk and slot-id ties,
cache fallback, same-repo warm-slot ties, score output, heartbeat expiry, and the three-rollback requeue.
`pool-exec.mjs` checks the external exec budget, legacy notes output and the production 300-second
heartbeat TTL. Historical expiry fixtures use 45 seconds. `pool-surplus.mjs` overlaps eight fresh
claims and checks scarce and mixed-capability FIFO, eligibility changes during a claim and cancellation.
`pool-identity.mjs` checks waiter identity across path changes and preservation of existing holds.
Companion checks run with `node scripts/test/fleet-report-scenarios.mjs` and
`node scripts/test/devbox-run-scenarios.mjs`. Every suite uses scratch state.


### Historical: head override for the base load limit (user 2026-11-18)

`HEAD_OVERRIDE_BASE_LOAD=1` in `machine.conf` (user card: "A 等满 20 分钟后内存达标就放行一个（推荐）"): a mini build-queue FIFO head
blocked by load alone for `LOAD_OVERRIDE_MINUTES` is admitted past the base `LOAD_LIMIT` as well, when memory passes.
It applies to one solo build only: never beside a running heavy build, and lane 3 stays strict. `res status` shows
`blocked=load waiting for load, head override 20 min after HH:MM`. Remove the key to revert.
